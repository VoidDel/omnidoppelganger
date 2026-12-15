//! Shared, hardened Git repository fetching, relative subpath validation,
//! and symlink-safe directory tree removal used by plugins, skills, and runtimes.

use std::path::{Component, Path};
use std::process::Stdio;
use std::time::Duration;

use tokio_util::sync::CancellationToken;

/// Caller-supplied structured error codes so plugins and skills preserve their
/// domain-specific `[ERR_*]` contract while sharing one hardened implementation.
#[derive(Debug, Clone, Copy)]
pub struct CloneErrorCodes {
    pub invalid_source: &'static str,
    pub git_missing: &'static str,
    pub clone_failed: &'static str,
    pub clone_timeout: &'static str,
    pub sha_mismatch: &'static str,
    pub item_label: &'static str,
}

fn coded(code: &str, message: impl std::fmt::Display) -> String {
    format!("[{code}] {message}")
}

/// Reject null bytes, `..` segments, absolute roots, and Windows drive prefixes
/// in relative subpaths extracted from manifests, catalog entries, or user inputs.
pub fn validate_relative_subpath(subpath: &str, escape_code: &'static str, label: &str) -> Result<(), String> {
    if subpath.contains('\0') {
        return Err(coded(
            escape_code,
            format!("{label} subpath contains invalid null byte."),
        ));
    }
    if subpath.starts_with(['/', '\\']) || subpath.split(['/', '\\']).any(|seg| seg == "..") {
        return Err(coded(
            escape_code,
            format!("{label} path `{subpath}` must stay inside the source repository without `..`."),
        ));
    }
    for component in Path::new(subpath).components() {
        match component {
            Component::Normal(_) | Component::CurDir => {}
            Component::ParentDir | Component::RootDir | Component::Prefix(_) => {
                return Err(coded(
                    escape_code,
                    format!("{label} path `{subpath}` must stay inside the source repository without `..`."),
                ));
            }
        }
    }
    Ok(())
}

/// Remove a directory tree even when Git objects or packaged assets are read-only
/// (which blocks `remove_dir_all` on Windows), without following symlinks or
/// mutating permissions on external symlink targets.
pub fn remove_tree(root: &Path) {
    if !root.exists() {
        return;
    }
    let mut walk = vec![root.to_path_buf()];
    while let Some(dir) = walk.pop() {
        for entry in std::fs::read_dir(&dir).into_iter().flatten().filter_map(Result::ok) {
            let Ok(ft) = entry.file_type() else {
                continue;
            };
            if ft.is_symlink() {
                continue;
            }
            if ft.is_dir() {
                walk.push(entry.path());
            } else if let Ok(meta) = std::fs::symlink_metadata(entry.path()) {
                let mut perms = meta.permissions();
                #[allow(clippy::permissions_set_readonly_false)]
                perms.set_readonly(false);
                let _ = std::fs::set_permissions(entry.path(), perms);
            }
        }
    }
    let _ = std::fs::remove_dir_all(root);
}

/// Resolve the lowercase `HEAD` commit hash of a cloned Git repository.
pub async fn git_head_sha(repo_dir: &Path, codes: &CloneErrorCodes) -> Result<String, String> {
    let mut cmd = tokio::process::Command::new("git");
    cmd.arg("-C")
        .arg(repo_dir)
        .args(["rev-parse", "HEAD"])
        .env("GIT_TERMINAL_PROMPT", "0")
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    #[cfg(windows)]
    cmd.creation_flags(0x0800_0000);
    let out = cmd
        .output()
        .await
        .map_err(|e| coded(codes.git_missing, format!("Cannot run git rev-parse: {e}")))?;
    if !out.status.success() {
        return Err(coded(
            codes.clone_failed,
            format!(
                "git rev-parse HEAD failed: {}",
                String::from_utf8_lossy(&out.stderr).trim()
            ),
        ));
    }
    Ok(String::from_utf8_lossy(&out.stdout).trim().to_ascii_lowercase())
}

/// Shallow-clone a Git repository with hardened git flags (`core.symlinks=false`,
/// `protocol.file.allow=never`, `core.fsmonitor=false`), rejecting `-`-prefixed
/// arguments, control/whitespace characters, plaintext `http://` URLs, and invalid
/// SHAs. When `commit_sha` is supplied, fetches and verifies the exact commit.
pub async fn clone_repo_pinned(
    url: &str,
    branch: Option<&str>,
    commit_sha: Option<&str>,
    into: &Path,
    cancel: &CancellationToken,
    codes: &CloneErrorCodes,
) -> Result<String, String> {
    if url.is_empty()
        || url.starts_with('-')
        || url.chars().any(|c| c.is_whitespace() || c.is_control())
        || url.to_ascii_lowercase().starts_with("http://")
    {
        return Err(coded(
            codes.invalid_source,
            format!("Refusing unsafe or plaintext Git repository URL `{url}`."),
        ));
    }
    if let Some(branch) = branch
        && (branch.is_empty() || branch.starts_with('-') || branch.chars().any(|c| c.is_whitespace() || c.is_control()))
    {
        return Err(coded(
            codes.invalid_source,
            format!("Refusing unsafe Git branch `{branch}`."),
        ));
    }
    let expected_sha = if let Some(raw_sha) = commit_sha.map(str::trim).filter(|s| !s.is_empty()) {
        if !(7..=64).contains(&raw_sha.len()) || !raw_sha.chars().all(|c| c.is_ascii_hexdigit()) {
            return Err(coded(
                codes.invalid_source,
                format!("Invalid Git commit SHA `{raw_sha}`."),
            ));
        }
        Some(raw_sha.to_ascii_lowercase())
    } else {
        None
    };

    let mut command = tokio::process::Command::new("git");
    command.args([
        "-c",
        "core.symlinks=false",
        "-c",
        "protocol.file.allow=never",
        "-c",
        "core.fsmonitor=false",
        "clone",
        "--depth",
        "1",
        "--quiet",
    ]);
    if let Some(branch) = branch {
        command.args(["--branch", branch]);
    }
    command
        .arg("--")
        .arg(url)
        .arg(into)
        .env("GIT_TERMINAL_PROMPT", "0")
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::piped())
        .kill_on_drop(true);
    #[cfg(windows)]
    command.creation_flags(0x0800_0000);
    let output = tokio::select! {
        output = tokio::time::timeout(Duration::from_secs(180), command.output()) => output,
        () = cancel.cancelled() => return Err("The download was cancelled.".to_string()),
    };
    match output {
        Ok(Ok(out)) if out.status.success() => {}
        Ok(Ok(out)) => {
            return Err(coded(
                codes.clone_failed,
                format!(
                    "`git clone {url}` failed: {}",
                    String::from_utf8_lossy(&out.stderr).trim()
                ),
            ));
        }
        Ok(Err(err)) => {
            return Err(coded(
                codes.git_missing,
                format!(
                    "Cannot run git ({err}): git is required to install a {} from a repository.",
                    codes.item_label
                ),
            ));
        }
        Err(_) => {
            return Err(coded(
                codes.clone_timeout,
                format!("`git clone {url}` timed out after 3 minutes."),
            ));
        }
    }

    let mut head = git_head_sha(into, codes).await?;
    if let Some(expected) = &expected_sha {
        if !head.starts_with(expected) {
            let mut fetch_cmd = tokio::process::Command::new("git");
            fetch_cmd
                .arg("-C")
                .arg(into)
                .args([
                    "-c",
                    "core.symlinks=false",
                    "-c",
                    "protocol.file.allow=never",
                    "-c",
                    "core.fsmonitor=false",
                    "fetch",
                    "--depth",
                    "1",
                    "--quiet",
                    "origin",
                    expected,
                ])
                .env("GIT_TERMINAL_PROMPT", "0")
                .stdin(Stdio::null())
                .stdout(Stdio::null())
                .stderr(Stdio::piped())
                .kill_on_drop(true);
            #[cfg(windows)]
            fetch_cmd.creation_flags(0x0800_0000);
            let fetched = tokio::select! {
                res = tokio::time::timeout(Duration::from_secs(120), fetch_cmd.output()) => res,
                () = cancel.cancelled() => return Err("The download was cancelled.".to_string()),
            };
            if let Ok(Ok(out)) = fetched
                && out.status.success()
            {
                let mut co_cmd = tokio::process::Command::new("git");
                co_cmd
                    .arg("-C")
                    .arg(into)
                    .args([
                        "-c",
                        "core.symlinks=false",
                        "checkout",
                        "--detach",
                        "--quiet",
                        "FETCH_HEAD",
                    ])
                    .env("GIT_TERMINAL_PROMPT", "0")
                    .stdin(Stdio::null())
                    .stdout(Stdio::null())
                    .stderr(Stdio::piped());
                #[cfg(windows)]
                co_cmd.creation_flags(0x0800_0000);
                let _ = co_cmd.output().await;
                head = git_head_sha(into, codes).await?;
            }
        }
        if !head.starts_with(expected) {
            return Err(coded(
                codes.sha_mismatch,
                format!("Repository `{url}` resolved to commit `{head}`, expected pinned SHA `{expected}`."),
            ));
        }
    }
    Ok(head)
}

#[cfg(test)]
mod tests {
    use super::*;

    const TEST_CODES: CloneErrorCodes = CloneErrorCodes {
        invalid_source: "ERR_TEST_INVALID_SOURCE",
        git_missing: "ERR_TEST_GIT_MISSING",
        clone_failed: "ERR_TEST_CLONE_FAILED",
        clone_timeout: "ERR_TEST_CLONE_TIMEOUT",
        sha_mismatch: "ERR_TEST_SHA_MISMATCH",
        item_label: "test item",
    };

    #[test]
    fn validate_relative_subpath_blocks_traversal_roots_and_null_bytes() {
        assert!(validate_relative_subpath("skills/pdf", "ERR_ESCAPE", "Skill").is_ok());
        assert!(validate_relative_subpath("./nested/dir", "ERR_ESCAPE", "Skill").is_ok());
        for bad in [
            "../escape",
            "a/../../b",
            "..\\escape",
            "\\\\server\\share",
            "/etc/passwd",
            "foo\0bar",
        ] {
            let err = validate_relative_subpath(bad, "ERR_ESCAPE", "Skill").unwrap_err();
            assert!(err.starts_with("[ERR_ESCAPE]"), "{bad} -> {err}");
        }
    }

    #[tokio::test]
    async fn clone_repo_pinned_rejects_unsafe_urls_branches_and_shas() {
        let tmp = tempfile::tempdir().unwrap();
        let dest = tmp.path().join("repo");
        let cancel = CancellationToken::new();

        for bad_url in [
            "",
            "--upload-pack=evil",
            "http://insecure.example.com/repo.git",
            "https://example.com/repo.git --config",
        ] {
            let err = clone_repo_pinned(bad_url, None, None, &dest, &cancel, &TEST_CODES)
                .await
                .unwrap_err();
            assert!(err.starts_with("[ERR_TEST_INVALID_SOURCE]"), "{bad_url} -> {err}");
        }

        let err = clone_repo_pinned(
            "https://example.com/repo.git",
            Some("--branch-inject"),
            None,
            &dest,
            &cancel,
            &TEST_CODES,
        )
        .await
        .unwrap_err();
        assert!(err.starts_with("[ERR_TEST_INVALID_SOURCE]"), "{err}");

        for bad_sha in ["short", "zzzzzzz", "--flag1234", &"a".repeat(65)] {
            let err = clone_repo_pinned(
                "https://example.com/repo.git",
                None,
                Some(bad_sha),
                &dest,
                &cancel,
                &TEST_CODES,
            )
            .await
            .unwrap_err();
            assert!(err.starts_with("[ERR_TEST_INVALID_SOURCE]"), "{bad_sha} -> {err}");
        }
    }

    #[cfg(unix)]
    #[test]
    fn remove_tree_never_modifies_permissions_of_symlink_target() {
        use std::os::unix::fs::{PermissionsExt, symlink};

        let tmp = tempfile::tempdir().unwrap();
        let outside = tmp.path().join("secret.txt");
        std::fs::write(&outside, "immutable").unwrap();
        let mut ro = std::fs::metadata(&outside).unwrap().permissions();
        ro.set_mode(0o444);
        std::fs::set_permissions(&outside, ro).unwrap();

        let tree = tmp.path().join("tree");
        std::fs::create_dir_all(&tree).unwrap();
        symlink(&outside, tree.join("escape-link")).unwrap();

        remove_tree(&tree);
        assert!(!tree.exists());
        assert_eq!(std::fs::metadata(&outside).unwrap().permissions().mode() & 0o777, 0o444);
    }
}
