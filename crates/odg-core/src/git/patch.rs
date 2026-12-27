//! Hunk- and line-level partial staging, unstaging, and discarding (`WS-2`).
//!
//! Operates directly on raw unified diff output from Git so byte-exact line endings
//! (LF/CRLF), `\ No newline at end of file` markers, and file-mode headers are preserved
//! when piping the reconstructed patch to `git apply`.

use std::collections::HashSet;
use std::fs;
use std::path::Path;

use serde::{Deserialize, Serialize};

use super::{
    git_bytes_with_stdin_and_trust, git_bytes_with_trust, parse_hunk_header, repo_context, stage_with_trust,
    to_repo_rel,
};
use crate::explorer;

pub const ERR_GIT_PATCH_STALE: &str = "ERR_GIT_PATCH_STALE";
pub const ERR_GIT_BINARY_HUNK_UNSUPPORTED: &str = "ERR_GIT_BINARY_HUNK_UNSUPPORTED";
pub const ERR_GIT_EMPTY_SELECTION: &str = "ERR_GIT_EMPTY_SELECTION";

fn coded(code: &str, message: impl std::fmt::Display) -> String {
    format!("[{code}] {message}")
}

/// Identifies a hunk (or a subset of `+`/`-` line indices inside that hunk) to stage, unstage, or discard.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct HunkSelection {
    /// Workspace-relative file path.
    pub path: String,
    /// Zero-based index into `GitDiffView::hunks`.
    pub hunk_index: usize,
    /// Optional zero-based indices into `RichDiffHunk::lines` selecting specific `+`/`-` lines.
    /// When `None`, the entire hunk is applied.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub line_indices: Option<Vec<usize>>,
    /// Optional expected `hunk.header` fingerprint to detect stale diffs caused by concurrent edits.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub expected_header: Option<String>,
}

#[derive(Debug, Clone)]
struct RawDiffLine {
    /// Raw line bytes including original line ending (`\n` or `\r\n`), if present.
    bytes: Vec<u8>,
    /// Leading diff marker (`b'+'`, `b'-'`, `b' '`, or `b'\\'`).
    marker: u8,
}

#[derive(Debug, Clone)]
struct RawHunk {
    /// Header text with trailing `\r`/`\n` stripped (matches `RichDiffHunk::header`).
    header: String,
    old_start: usize,
    new_start: usize,
    /// Lines inside the hunk, including `\ No newline at end of file` markers.
    lines: Vec<RawDiffLine>,
}

struct ParsedRawDiff {
    binary: bool,
    file_headers: Vec<Vec<u8>>,
    hunks: Vec<RawHunk>,
}

fn split_raw_lines(raw: &[u8]) -> Vec<&[u8]> {
    let mut out = Vec::new();
    let mut start = 0usize;
    for (idx, &b) in raw.iter().enumerate() {
        if b == b'\n' {
            out.push(&raw[start..=idx]);
            start = idx + 1;
        }
    }
    if start < raw.len() {
        out.push(&raw[start..]);
    }
    out
}

fn trim_eol_str(bytes: &[u8]) -> String {
    let mut end = bytes.len();
    if end > 0 && bytes[end - 1] == b'\n' {
        end -= 1;
    }
    if end > 0 && bytes[end - 1] == b'\r' {
        end -= 1;
    }
    String::from_utf8_lossy(&bytes[..end]).into_owned()
}

fn parse_raw_unified_diff(raw: &[u8]) -> ParsedRawDiff {
    let mut binary = false;
    let mut file_headers = Vec::new();
    let mut hunks: Vec<RawHunk> = Vec::new();

    for line in split_raw_lines(raw) {
        let trimmed = trim_eol_str(line);
        if trimmed.starts_with("Binary files ") || trimmed.starts_with("GIT binary patch") {
            binary = true;
            continue;
        }
        if let Some((old_start, _old_lines, new_start, _new_lines)) = parse_hunk_header(&trimmed) {
            hunks.push(RawHunk {
                header: trimmed,
                old_start,
                new_start,
                lines: Vec::new(),
            });
            continue;
        }
        if let Some(current) = hunks.last_mut() {
            if let Some(&marker) = line.first()
                && matches!(marker, b'+' | b'-' | b' ' | b'\\')
            {
                current.lines.push(RawDiffLine {
                    bytes: line.to_vec(),
                    marker,
                });
            }
        } else {
            file_headers.push(line.to_vec());
        }
    }

    ParsedRawDiff {
        binary,
        file_headers,
        hunks,
    }
}

/// Reconstruct a single-hunk unified patch suitable for `git apply`.
///
/// When `reverse` is `false` (staging unstaged edits into the index):
/// - Selected `+` stays `+`; unselected `+` is omitted.
/// - Selected `-` stays `-`; unselected `-` becomes a `' '` context line.
///
/// When `reverse` is `true` (unstaging staged edits with `--reverse` or discarding unstaged edits with `--reverse`):
/// - Selected `+` stays `+` (reverse removes it); unselected `+` becomes a `' '` context line (reverse keeps it).
/// - Selected `-` stays `-` (reverse restores it); unselected `-` is omitted.
fn build_hunk_patch(
    file_headers: &[Vec<u8>],
    hunk: &RawHunk,
    line_indices: Option<&[usize]>,
    reverse: bool,
) -> Result<Vec<u8>, String> {
    let selected: Option<HashSet<usize>> = line_indices.map(|ids| ids.iter().copied().collect());

    let mut body: Vec<Vec<u8>> = Vec::new();
    let mut old_count = 0usize;
    let mut new_count = 0usize;
    let mut changed_lines = 0usize;

    // `RichDiffHunk::lines` skips `\ No newline` lines, so track the visible line index separately.
    let mut visible_idx = 0usize;
    let mut last_line_kept = false;

    for raw_line in &hunk.lines {
        if raw_line.marker == b'\\' {
            if last_line_kept {
                body.push(raw_line.bytes.clone());
            }
            continue;
        }

        let is_selected = selected.as_ref().is_none_or(|set| set.contains(&visible_idx));
        visible_idx += 1;

        match raw_line.marker {
            b' ' => {
                old_count += 1;
                new_count += 1;
                body.push(raw_line.bytes.clone());
                last_line_kept = true;
            }
            b'+' => {
                if is_selected {
                    new_count += 1;
                    changed_lines += 1;
                    body.push(raw_line.bytes.clone());
                    last_line_kept = true;
                } else if reverse {
                    let mut ctx = raw_line.bytes.clone();
                    ctx[0] = b' ';
                    old_count += 1;
                    new_count += 1;
                    body.push(ctx);
                    last_line_kept = true;
                } else {
                    last_line_kept = false;
                }
            }
            b'-' => {
                if is_selected {
                    old_count += 1;
                    changed_lines += 1;
                    body.push(raw_line.bytes.clone());
                    last_line_kept = true;
                } else if reverse {
                    last_line_kept = false;
                } else {
                    let mut ctx = raw_line.bytes.clone();
                    ctx[0] = b' ';
                    old_count += 1;
                    new_count += 1;
                    body.push(ctx);
                    last_line_kept = true;
                }
            }
            _ => {
                last_line_kept = false;
            }
        }
    }

    if changed_lines == 0 {
        return Err(coded(ERR_GIT_EMPTY_SELECTION, "所选行中没有可操作的增删改动。"));
    }

    let mut patch = Vec::new();
    for hdr in file_headers {
        patch.extend_from_slice(hdr);
        if !hdr.ends_with(b"\n") {
            patch.push(b'\n');
        }
    }
    let old_start = if old_count == 0 { 0 } else { hunk.old_start };
    let new_start = if new_count == 0 { 0 } else { hunk.new_start };
    patch.extend_from_slice(format!("@@ -{old_start},{old_count} +{new_start},{new_count} @@\n").as_bytes());
    for line in body {
        patch.extend_from_slice(&line);
        if !line.ends_with(b"\n") {
            patch.push(b'\n');
        }
    }
    Ok(patch)
}

fn format_git_path(repo_rel: &str) -> String {
    if repo_rel.contains([' ', '"', '\t']) || !repo_rel.is_ascii() {
        let escaped = repo_rel.replace('\\', "\\\\").replace('"', "\\\"");
        format!("\"{escaped}\"")
    } else {
        repo_rel.to_string()
    }
}

fn is_binary_file(bytes: &[u8]) -> bool {
    bytes.iter().take(8192).any(|&b| b == 0)
}

/// Stage one hunk (or selected lines inside a hunk) of an unstaged file.
pub fn stage_hunk(workspace: &Path, selection: &HunkSelection) -> Result<(), String> {
    stage_hunk_with_trust(workspace, selection, false)
}

/// Stage one hunk (or selected lines) with explicit workspace trust (`!trusted` disables hooks/textconv).
pub fn stage_hunk_with_trust(workspace: &Path, selection: &HunkSelection, trusted: bool) -> Result<(), String> {
    let (top, ws_prefix) = repo_context(workspace).ok_or("当前目录不在 Git 仓库中。")?;
    let (disk_file, clean_rel) = explorer::resolve_confined(workspace, &selection.path, false, false)?;
    let repo_rel = to_repo_rel(workspace, &ws_prefix, &clean_rel)?;

    let tracked = git_bytes_with_trust(&top, trusted, &[], &["ls-files", "--error-unmatch", "--", &repo_rel]).is_ok();
    if !tracked {
        if !disk_file.is_file() {
            return Err(coded(ERR_GIT_PATCH_STALE, "未跟踪文件已不存在，请刷新差异视图。"));
        }
        let bytes = fs::read(&disk_file).map_err(|e| format!("无法读取文件：{e}"))?;
        if is_binary_file(&bytes) {
            return Err(coded(
                ERR_GIT_BINARY_HUNK_UNSUPPORTED,
                "二进制文件不支持按块或按行暂存。",
            ));
        }
        if selection.line_indices.is_none() {
            return stage_with_trust(workspace, &[clean_rel], trusted);
        }
        let selected: HashSet<usize> = selection
            .line_indices
            .as_deref()
            .unwrap_or(&[])
            .iter()
            .copied()
            .collect();
        let raw_lines = split_raw_lines(&bytes);
        let mut chosen: Vec<&[u8]> = Vec::new();
        for (idx, line) in raw_lines.iter().enumerate() {
            if selected.contains(&idx) {
                chosen.push(line);
            }
        }
        if chosen.is_empty() {
            return Err(coded(ERR_GIT_EMPTY_SELECTION, "所选行中没有可暂存的内容。"));
        }
        let b_path = format_git_path(&format!("b/{repo_rel}"));
        let mut patch = Vec::new();
        patch.extend_from_slice(format!("diff --git a/{repo_rel} b/{repo_rel}\n").as_bytes());
        patch.extend_from_slice(b"new file mode 100644\n");
        patch.extend_from_slice(b"--- /dev/null\n");
        patch.extend_from_slice(format!("+++ {b_path}\n").as_bytes());
        patch.extend_from_slice(format!("@@ -0,0 +1,{} @@\n", chosen.len()).as_bytes());
        for line in chosen {
            patch.push(b'+');
            patch.extend_from_slice(line);
            if !line.ends_with(b"\n") {
                patch.push(b'\n');
                patch.extend_from_slice(b"\\ No newline at end of file\n");
            }
        }
        git_bytes_with_stdin_and_trust(
            &top,
            trusted,
            &[],
            &["apply", "--cached", "--whitespace=nowarn", "--recount", "-"],
            &patch,
        )?;
        return Ok(());
    }

    let mut diff_args = vec!["diff", "-U4", "--no-color", "--no-ext-diff"];
    if !trusted {
        diff_args.push("--no-textconv");
    }
    diff_args.extend(["--", &repo_rel]);
    let raw = git_bytes_with_trust(&top, trusted, &["-c", "core.quotepath=false"], &diff_args)?;
    let parsed = parse_raw_unified_diff(&raw);
    if parsed.binary {
        return Err(coded(
            ERR_GIT_BINARY_HUNK_UNSUPPORTED,
            "二进制文件不支持按块或按行暂存。",
        ));
    }
    let hunk = parsed
        .hunks
        .get(selection.hunk_index)
        .ok_or_else(|| coded(ERR_GIT_PATCH_STALE, "差异块已变化，请刷新后再试。"))?;
    if let Some(expected) = selection.expected_header.as_deref()
        && hunk.header != expected
    {
        return Err(coded(
            ERR_GIT_PATCH_STALE,
            "文件内容已变更，差异块与视图不一致，请刷新后再试。",
        ));
    }

    let patch = build_hunk_patch(&parsed.file_headers, hunk, selection.line_indices.as_deref(), false)?;
    git_bytes_with_stdin_and_trust(
        &top,
        trusted,
        &[],
        &["apply", "--cached", "--whitespace=nowarn", "--recount", "-"],
        &patch,
    )?;
    Ok(())
}

/// Unstage one hunk (or selected lines inside a hunk) of a staged file.
pub fn unstage_hunk(workspace: &Path, selection: &HunkSelection) -> Result<(), String> {
    unstage_hunk_with_trust(workspace, selection, false)
}

/// Unstage one hunk (or selected lines) with explicit workspace trust (`!trusted` disables hooks/textconv).
pub fn unstage_hunk_with_trust(workspace: &Path, selection: &HunkSelection, trusted: bool) -> Result<(), String> {
    let (top, ws_prefix) = repo_context(workspace).ok_or("当前目录不在 Git 仓库中。")?;
    let (_, clean_rel) = explorer::resolve_confined(workspace, &selection.path, false, false)?;
    let repo_rel = to_repo_rel(workspace, &ws_prefix, &clean_rel)?;

    let mut diff_args = vec!["diff", "--cached", "-U4", "--no-color", "--no-ext-diff"];
    if !trusted {
        diff_args.push("--no-textconv");
    }
    diff_args.extend(["--", &repo_rel]);
    let raw = git_bytes_with_trust(&top, trusted, &["-c", "core.quotepath=false"], &diff_args)?;
    let parsed = parse_raw_unified_diff(&raw);
    if parsed.binary {
        return Err(coded(
            ERR_GIT_BINARY_HUNK_UNSUPPORTED,
            "二进制文件不支持按块或按行取消暂存。",
        ));
    }
    let hunk = parsed
        .hunks
        .get(selection.hunk_index)
        .ok_or_else(|| coded(ERR_GIT_PATCH_STALE, "暂存差异块已变化，请刷新后再试。"))?;
    if let Some(expected) = selection.expected_header.as_deref()
        && hunk.header != expected
    {
        return Err(coded(
            ERR_GIT_PATCH_STALE,
            "暂存内容已变更，差异块与视图不一致，请刷新后再试。",
        ));
    }

    let patch = build_hunk_patch(&parsed.file_headers, hunk, selection.line_indices.as_deref(), true)?;
    git_bytes_with_stdin_and_trust(
        &top,
        trusted,
        &[],
        &[
            "apply",
            "--cached",
            "--reverse",
            "--whitespace=nowarn",
            "--recount",
            "-",
        ],
        &patch,
    )?;
    Ok(())
}

/// Discard one hunk (or selected lines inside a hunk) of an unstaged file in the working tree.
pub fn discard_hunk(workspace: &Path, selection: &HunkSelection) -> Result<(), String> {
    discard_hunk_with_trust(workspace, selection, false)
}

/// Discard one hunk (or selected lines) with explicit workspace trust (`!trusted` disables hooks/textconv).
pub fn discard_hunk_with_trust(workspace: &Path, selection: &HunkSelection, trusted: bool) -> Result<(), String> {
    let (top, ws_prefix) = repo_context(workspace).ok_or("当前目录不在 Git 仓库中。")?;
    let (disk_file, clean_rel) = explorer::resolve_confined(workspace, &selection.path, false, false)?;
    let repo_rel = to_repo_rel(workspace, &ws_prefix, &clean_rel)?;

    let tracked = git_bytes_with_trust(&top, trusted, &[], &["ls-files", "--error-unmatch", "--", &repo_rel]).is_ok();
    if !tracked {
        if !disk_file.is_file() {
            return Err(coded(ERR_GIT_PATCH_STALE, "未跟踪文件已不存在，请刷新差异视图。"));
        }
        if selection.line_indices.is_none() {
            return explorer::delete_entry(workspace, &clean_rel);
        }
        let bytes = fs::read(&disk_file).map_err(|e| format!("无法读取文件：{e}"))?;
        if is_binary_file(&bytes) {
            return Err(coded(ERR_GIT_BINARY_HUNK_UNSUPPORTED, "二进制文件不支持按行丢弃。"));
        }
        let drop_set: HashSet<usize> = selection
            .line_indices
            .as_deref()
            .unwrap_or(&[])
            .iter()
            .copied()
            .collect();
        let raw_lines = split_raw_lines(&bytes);
        let mut kept = Vec::new();
        let mut dropped = 0usize;
        for (idx, line) in raw_lines.iter().enumerate() {
            if drop_set.contains(&idx) {
                dropped += 1;
            } else {
                kept.extend_from_slice(line);
            }
        }
        if dropped == 0 {
            return Err(coded(ERR_GIT_EMPTY_SELECTION, "所选行中没有可丢弃的内容。"));
        }
        fs::write(&disk_file, kept).map_err(|e| format!("无法写回文件：{e}"))?;
        return Ok(());
    }

    let mut diff_args = vec!["diff", "-U4", "--no-color", "--no-ext-diff"];
    if !trusted {
        diff_args.push("--no-textconv");
    }
    diff_args.extend(["--", &repo_rel]);
    let raw = git_bytes_with_trust(&top, trusted, &["-c", "core.quotepath=false"], &diff_args)?;
    let parsed = parse_raw_unified_diff(&raw);
    if parsed.binary {
        return Err(coded(
            ERR_GIT_BINARY_HUNK_UNSUPPORTED,
            "二进制文件不支持按块或按行丢弃。",
        ));
    }
    let hunk = parsed
        .hunks
        .get(selection.hunk_index)
        .ok_or_else(|| coded(ERR_GIT_PATCH_STALE, "差异块已变化，请刷新后再试。"))?;
    if let Some(expected) = selection.expected_header.as_deref()
        && hunk.header != expected
    {
        return Err(coded(
            ERR_GIT_PATCH_STALE,
            "文件内容已变更，差异块与视图不一致，请刷新后再试。",
        ));
    }

    let patch = build_hunk_patch(&parsed.file_headers, hunk, selection.line_indices.as_deref(), true)?;
    git_bytes_with_stdin_and_trust(
        &top,
        trusted,
        &[],
        &["apply", "--reverse", "--whitespace=nowarn", "--recount", "-"],
        &patch,
    )?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::git::{DiffStage, commit_with_trust, diff_with_trust};

    fn init_repo() -> tempfile::TempDir {
        let dir = tempfile::tempdir().unwrap();
        let run = |args: &[&str]| {
            let status = std::process::Command::new("git")
                .arg("-C")
                .arg(dir.path())
                .args(args)
                .status()
                .unwrap();
            assert!(status.success(), "git {args:?} failed");
        };
        run(&["init", "-q"]);
        run(&["config", "user.name", "tester"]);
        run(&["config", "user.email", "tester@example.com"]);
        run(&["config", "core.autocrlf", "false"]);
        dir
    }

    fn seed_file(dir: &Path, name: &str, content: &[u8]) {
        let p = dir.join(name);
        if let Some(parent) = p.parent() {
            fs::create_dir_all(parent).unwrap();
        }
        fs::write(&p, content).unwrap();
        let status = std::process::Command::new("git")
            .arg("-C")
            .arg(dir)
            .args(["add", "--", name])
            .status()
            .unwrap();
        assert!(status.success());
        let status = std::process::Command::new("git")
            .arg("-C")
            .arg(dir)
            .args(["commit", "-q", "-m", "seed"])
            .status()
            .unwrap();
        assert!(status.success());
    }

    #[test]
    fn git_01_stage_and_unstage_single_hunk_out_of_three() {
        let dir = init_repo();
        let mut lines: Vec<String> = (1..=30).map(|i| format!("line-{i}")).collect();
        seed_file(dir.path(), "app.txt", format!("{}\n", lines.join("\n")).as_bytes());

        lines[1] = "line-2-edited".into();
        lines[14] = "line-15-edited".into();
        lines[28] = "line-29-edited".into();
        fs::write(dir.path().join("app.txt"), format!("{}\n", lines.join("\n"))).unwrap();

        let view = diff_with_trust(dir.path(), "app.txt", DiffStage::Unstaged, None, false).unwrap();
        assert_eq!(view.hunks.len(), 3);

        // Stage only the 2nd hunk (index 1).
        stage_hunk_with_trust(
            dir.path(),
            &HunkSelection {
                path: "app.txt".into(),
                hunk_index: 1,
                line_indices: None,
                expected_header: Some(view.hunks[1].header.clone()),
            },
            false,
        )
        .unwrap();

        let staged = diff_with_trust(dir.path(), "app.txt", DiffStage::Staged, None, false).unwrap();
        assert_eq!(staged.hunks.len(), 1);
        assert!(
            staged.hunks[0]
                .lines
                .iter()
                .any(|l| l.kind == "+" && l.text == "line-15-edited")
        );

        let unstaged = diff_with_trust(dir.path(), "app.txt", DiffStage::Unstaged, None, false).unwrap();
        assert_eq!(unstaged.hunks.len(), 2);

        // Unstage the staged hunk back out cleanly.
        unstage_hunk_with_trust(
            dir.path(),
            &HunkSelection {
                path: "app.txt".into(),
                hunk_index: 0,
                line_indices: None,
                expected_header: Some(staged.hunks[0].header.clone()),
            },
            false,
        )
        .unwrap();
        let staged_after = diff_with_trust(dir.path(), "app.txt", DiffStage::Staged, None, false).unwrap();
        assert!(staged_after.hunks.is_empty());
        let unstaged_after = diff_with_trust(dir.path(), "app.txt", DiffStage::Unstaged, None, false).unwrap();
        assert_eq!(unstaged_after.hunks.len(), 3);
    }

    #[test]
    fn git_02_stage_and_discard_partial_lines_inside_hunk() {
        let dir = init_repo();
        seed_file(dir.path(), "notes.txt", b"a\nb\nc\nd\ne\n");
        fs::write(
            dir.path().join("notes.txt"),
            b"a\nb\nc\nadded-1\nadded-2\nadded-3\nd\ne\n",
        )
        .unwrap();

        let view = diff_with_trust(dir.path(), "notes.txt", DiffStage::Unstaged, None, false).unwrap();
        assert_eq!(view.hunks.len(), 1);
        let add1_idx = view.hunks[0]
            .lines
            .iter()
            .position(|l| l.kind == "+" && l.text == "added-1")
            .unwrap();
        let add3_idx = view.hunks[0]
            .lines
            .iter()
            .position(|l| l.kind == "+" && l.text == "added-3")
            .unwrap();

        stage_hunk_with_trust(
            dir.path(),
            &HunkSelection {
                path: "notes.txt".into(),
                hunk_index: 0,
                line_indices: Some(vec![add1_idx, add3_idx]),
                expected_header: Some(view.hunks[0].header.clone()),
            },
            false,
        )
        .unwrap();

        let staged = diff_with_trust(dir.path(), "notes.txt", DiffStage::Staged, None, false).unwrap();
        let staged_added: Vec<&str> = staged.hunks[0]
            .lines
            .iter()
            .filter(|l| l.kind == "+")
            .map(|l| l.text.as_str())
            .collect();
        assert_eq!(staged_added, vec!["added-1", "added-3"]);

        // Commit staged partial lines; `added-2` should remain unstaged.
        commit_with_trust(dir.path(), "partial commit", false, false).unwrap();
        let remaining = diff_with_trust(dir.path(), "notes.txt", DiffStage::Unstaged, None, false).unwrap();
        assert_eq!(remaining.added, 1);
        assert!(
            remaining.hunks[0]
                .lines
                .iter()
                .any(|l| l.kind == "+" && l.text == "added-2")
        );

        // Discard remaining hunk in working tree.
        discard_hunk_with_trust(
            dir.path(),
            &HunkSelection {
                path: "notes.txt".into(),
                hunk_index: 0,
                line_indices: None,
                expected_header: None,
            },
            false,
        )
        .unwrap();
        let content = fs::read_to_string(dir.path().join("notes.txt")).unwrap();
        assert_eq!(content, "a\nb\nc\nadded-1\nadded-3\nd\ne\n");
    }

    #[test]
    fn git_03_handles_crlf_no_trailing_newline_and_unicode_paths() {
        let dir = init_repo();
        let name = "目录/测试 文件.txt";
        seed_file(dir.path(), name, b"alpha\r\nbeta\r\ngamma");
        fs::write(dir.path().join(name), b"alpha\r\nbeta-changed\r\ngamma-no-eof").unwrap();

        let view = diff_with_trust(dir.path(), name, DiffStage::Unstaged, None, false).unwrap();
        assert_eq!(view.hunks.len(), 1);
        stage_hunk_with_trust(
            dir.path(),
            &HunkSelection {
                path: name.into(),
                hunk_index: 0,
                line_indices: None,
                expected_header: Some(view.hunks[0].header.clone()),
            },
            false,
        )
        .unwrap();

        let staged = diff_with_trust(dir.path(), name, DiffStage::Staged, None, false).unwrap();
        assert_eq!(staged.hunks.len(), 1);
        assert_eq!(staged.added, 2);
        assert_eq!(staged.removed, 2);
    }

    #[test]
    fn git_04_detects_stale_hunk_header() {
        let dir = init_repo();
        seed_file(dir.path(), "stale.txt", b"one\ntwo\n");
        fs::write(dir.path().join("stale.txt"), b"one\ntwo-mod\n").unwrap();

        let err = stage_hunk_with_trust(
            dir.path(),
            &HunkSelection {
                path: "stale.txt".into(),
                hunk_index: 0,
                line_indices: None,
                expected_header: Some("@@ -99,1 +99,1 @@".into()),
            },
            false,
        )
        .unwrap_err();
        assert!(err.contains(ERR_GIT_PATCH_STALE), "unexpected error: {err}");
    }

    #[test]
    fn git_05_rejects_binary_files_for_hunk_ops() {
        let dir = init_repo();
        seed_file(dir.path(), "blob.bin", &[0, 1, 2, 3, 4]);
        fs::write(dir.path().join("blob.bin"), [0, 1, 9, 9, 4]).unwrap();

        let err = stage_hunk_with_trust(
            dir.path(),
            &HunkSelection {
                path: "blob.bin".into(),
                hunk_index: 0,
                line_indices: None,
                expected_header: None,
            },
            false,
        )
        .unwrap_err();
        assert!(err.contains(ERR_GIT_BINARY_HUNK_UNSUPPORTED), "unexpected error: {err}");
    }
}
