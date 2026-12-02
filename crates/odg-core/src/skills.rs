//! Skills: instructions for particular kinds of work, kept out of the prompt
//! until a task calls for them.
//!
//! A skill is a directory holding `SKILL.md`. The file opens with a block
//! between `---` lines that gives its `name` and a one-line `description`;
//! the rest is the instructions. The model is told only each skill's name
//! and description, and reads the instructions with `load_skill` when a task
//! matches. Skills are looked for in the user's `skills` directory under the
//! home directory and in `.odg/skills` in the workspace; where both hold a
//! skill of the same name, the workspace's is used.

use std::path::{Component, Path, PathBuf};
use std::process::Stdio;
use std::time::Duration;

use tokio_util::sync::CancellationToken;

use crate::events::SkillInfo;

const FILE_NAME: &str = "SKILL.md";
/// More skills than this are not listed: the list is sent with every request.
const LISTED: usize = 50;
const DESCRIPTION_CHARS: usize = 300;
/// A skill's instructions are replayed in every later request, like a file read.
const BODY_CHARS: usize = 50_000;

/// Stable structured error codes prefixed on skill management errors (`[<CODE>] <message>`)
/// so desktop IPC and i18n layers can localize problems without matching English prose.
pub const ERR_SKILL_EXISTS: &str = "ERR_SKILL_EXISTS";
pub const ERR_SKILL_NOT_FOUND: &str = "ERR_SKILL_NOT_FOUND";
pub const ERR_SKILL_SUBFOLDERS: &str = "ERR_SKILL_SUBFOLDERS";
pub const ERR_SKILL_INVALID_SOURCE: &str = "ERR_SKILL_INVALID_SOURCE";
pub const ERR_SKILL_INVALID_NAME: &str = "ERR_SKILL_INVALID_NAME";
pub const ERR_SKILL_BUILTIN: &str = "ERR_SKILL_BUILTIN";
pub const ERR_SKILL_TOO_LARGE: &str = "ERR_SKILL_TOO_LARGE";
pub const ERR_SKILL_PATH_ESCAPE: &str = "ERR_SKILL_PATH_ESCAPE";
pub const ERR_SKILL_GIT_MISSING: &str = "ERR_SKILL_GIT_MISSING";
pub const ERR_SKILL_CLONE_FAILED: &str = "ERR_SKILL_CLONE_FAILED";
pub const ERR_SKILL_CLONE_TIMEOUT: &str = "ERR_SKILL_CLONE_TIMEOUT";

fn coded(code: &str, message: impl std::fmt::Display) -> String {
    format!("[{code}] {message}")
}

/// A skill found on disk.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Skill {
    pub name: String,
    pub description: String,
    /// The directory that holds `SKILL.md` and whatever else the skill refers to.
    pub directory: PathBuf,
}

/// Split a `SKILL.md` into the name and description its opening block gives, and the instructions after it.
fn parse(text: &str) -> (Option<String>, Option<String>, &str) {
    let text = text.strip_prefix('\u{feff}').unwrap_or(text);
    let Some(rest) = text.strip_prefix("---") else {
        return (None, None, text);
    };
    let Some(end) = rest.find("\n---") else {
        return (None, None, text);
    };
    let body = rest[end + 4..]
        .trim_start_matches(['-'])
        .trim_start_matches(['\r', '\n']);
    let lines: Vec<&str> = rest[..end].lines().collect();
    let field = |key: &str| {
        for (idx, line) in lines.iter().enumerate() {
            let Some(raw) = line.strip_prefix(key).and_then(|s| s.trim_start().strip_prefix(':')) else {
                continue;
            };
            let value = raw.trim();
            if matches!(value, "" | ">" | ">-" | ">+" | "|" | "|-" | "|+") {
                let mut cont = Vec::new();
                for next in &lines[idx + 1..] {
                    if next.starts_with(' ') || next.starts_with('\t') {
                        let t = next.trim();
                        if !t.is_empty() {
                            cont.push(t);
                        }
                    } else if next.trim().is_empty() {
                        continue;
                    } else {
                        break;
                    }
                }
                let sep = if value.starts_with('|') { "\n" } else { " " };
                let joined = cont.join(sep);
                if !joined.is_empty() {
                    return Some(joined);
                }
                continue;
            }
            // A value may be quoted, as YAML allows; in double quotes, `\"` and `\\` stand for themselves.
            let value = match value.strip_prefix('"').and_then(|inner| inner.strip_suffix('"')) {
                Some(inner) => unescape(inner),
                None => value
                    .strip_prefix('\'')
                    .and_then(|inner| inner.strip_suffix('\''))
                    .unwrap_or(value)
                    .to_string(),
            };
            if !value.is_empty() {
                return Some(value);
            }
        }
        None
    };
    (field("name"), field("description"), body)
}

/// The text of a double-quoted value, with the escapes a skill's own `SKILL.md` is written with undone.
fn unescape(quoted: &str) -> String {
    let mut text = String::with_capacity(quoted.len());
    let mut characters = quoted.chars();
    while let Some(c) = characters.next() {
        match (c, characters.clone().next()) {
            ('\\', Some(next @ ('"' | '\\'))) => {
                text.push(next);
                characters.next();
            }
            _ => text.push(c),
        }
    }
    text
}

fn read(directory: &Path) -> Option<(Skill, String)> {
    let text = std::fs::read_to_string(directory.join(FILE_NAME)).ok()?;
    let (name, description, body) = parse(&text);
    let folder = directory.file_name()?.to_string_lossy().into_owned();
    // A skill that does not describe itself is described by how its instructions open.
    let opening = || {
        body.lines()
            .map(str::trim)
            .find(|line| !line.is_empty())
            .unwrap_or_default()
            .trim_start_matches('#')
            .trim()
            .to_string()
    };
    let description: String = description
        .unwrap_or_else(opening)
        .chars()
        .take(DESCRIPTION_CHARS)
        .collect();
    Some((
        Skill {
            name: name.unwrap_or(folder),
            description,
            directory: directory.to_path_buf(),
        },
        body.to_string(),
    ))
}

/// Every skill under `roots`, by name. A later root's skill replaces an earlier root's of the same name.
pub fn discover(roots: &[PathBuf]) -> Vec<Skill> {
    let mut skills: Vec<Skill> = Vec::new();
    for root in roots {
        let Ok(entries) = std::fs::read_dir(root) else { continue };
        for entry in entries.filter_map(Result::ok) {
            let Some((skill, _)) = read(&entry.path()) else {
                continue;
            };
            skills.retain(|other| other.name != skill.name);
            skills.push(skill);
        }
    }
    skills.sort_by(|a, b| a.name.cmp(&b.name));
    skills.truncate(LISTED);
    skills
}

/// What the model is told of the skills: names and descriptions.
pub fn listing(skills: &[Skill]) -> Vec<SkillInfo> {
    skills
        .iter()
        .map(|skill| SkillInfo {
            name: skill.name.clone(),
            description: skill.description.clone(),
        })
        .collect()
}

/// The instructions of the skill called `name`, as `load_skill` returns them.
/// Checks user/project/plugin `roots` first (honoring any user edits), then falls back to
/// embedded [`BUILTINS`] (such as `plugin-authoring`) so built-in authoring specs work on demand
/// even before the user toggles them onto disk.
pub fn load(roots: &[PathBuf], name: &str) -> Result<String, String> {
    let skills = discover(roots);
    if let Some(skill) = skills.iter().find(|skill| skill.name == name) {
        let (_, body) = read(&skill.directory).ok_or_else(|| format!("The skill `{name}` can no longer be read."))?;
        let mut body: String = if body.chars().count() > BODY_CHARS {
            format!(
                "{}\n[... the skill's instructions are cut at {BODY_CHARS} characters ...]",
                body.chars().take(BODY_CHARS).collect::<String>()
            )
        } else {
            body
        };
        // Instructions often point at files beside them; the model needs to know where that is.
        body.push_str(&format!(
            "\n\n[This skill's files are in {}. Read the ones it refers to from there.]",
            skill.directory.display()
        ));
        return Ok(body);
    }
    if let Some((_, builtin_text)) = BUILTINS.iter().find(|(builtin, _)| *builtin == name) {
        let (_, _, raw_body) = parse(builtin_text);
        let body: String = if raw_body.chars().count() > BODY_CHARS {
            format!(
                "{}\n[... the skill's instructions are cut at {BODY_CHARS} characters ...]",
                raw_body.chars().take(BODY_CHARS).collect::<String>()
            )
        } else {
            raw_body.to_string()
        };
        return Ok(body);
    }
    let known: Vec<&str> = skills.iter().map(|skill| skill.name.as_str()).collect();
    Err(if known.is_empty() {
        format!("There is no skill `{name}`: no skills are installed.")
    } else {
        format!("There is no skill `{name}`. The skills are: {}.", known.join(", "))
    })
}

/// The skills that come with the app, by name, as their `SKILL.md`. None is
/// in use until the user switches it on, which writes it into the user's
/// skills directory; switched off, it is taken out again.
pub const BUILTINS: &[(&str, &str)] = &[
    ("commit-message", include_str!("../skills/commit-message/SKILL.md")),
    ("code-review", include_str!("../skills/code-review/SKILL.md")),
    ("debugging", include_str!("../skills/debugging/SKILL.md")),
    ("writing-tests", include_str!("../skills/writing-tests/SKILL.md")),
    ("e2e-verification", include_str!("../skills/e2e-verification/SKILL.md")),
    ("refactoring", include_str!("../skills/refactoring/SKILL.md")),
    ("writing-docs", include_str!("../skills/writing-docs/SKILL.md")),
    ("frontend-design", include_str!("../skills/frontend-design/SKILL.md")),
    ("release-notes", include_str!("../skills/release-notes/SKILL.md")),
    ("security-review", include_str!("../skills/security-review/SKILL.md")),
    ("plugin-authoring", include_str!("../skills/plugin-authoring/SKILL.md")),
    // Documents, made with the document runtime's Python; see `crate::runtime`.
    ("docx", include_str!("../skills/docx/SKILL.md")),
    ("xlsx", include_str!("../skills/xlsx/SKILL.md")),
    ("pptx", include_str!("../skills/pptx/SKILL.md")),
    ("pdf", include_str!("../skills/pdf/SKILL.md")),
    ("image", include_str!("../skills/image/SKILL.md")),
];

/// A skill as the 秘籍 page lists it: one of the app's, on or off, or one of the user's own.
#[derive(Debug, Clone, PartialEq, Eq, serde::Serialize)]
pub struct Listed {
    pub name: String,
    pub description: String,
    /// Where it is, or would be once switched on.
    pub directory: String,
    pub builtin: bool,
    /// In the user's skills directory, and so offered to every session.
    pub installed: bool,
    /// One of the app's whose instructions the user has changed: switching it off would lose that.
    pub edited: bool,
}

/// The same text, however its lines end.
fn same_text(one: &str, other: &str) -> bool {
    one.replace("\r\n", "\n").trim_end() == other.replace("\r\n", "\n").trim_end()
}

/// The skills of the user's skills directory `root`: the app's own, on or
/// off, then the others found there, by name.
pub fn catalog(root: &Path) -> Vec<Listed> {
    let mut listed: Vec<Listed> = BUILTINS
        .iter()
        .map(|(name, text)| {
            let directory = root.join(name);
            let held = std::fs::read_to_string(directory.join(FILE_NAME)).ok();
            let (_, description, _) = parse(text);
            Listed {
                name: name.to_string(),
                description: description.unwrap_or_default(),
                directory: directory.display().to_string(),
                builtin: true,
                installed: held.is_some(),
                edited: held.is_some_and(|held| !same_text(&held, text)),
            }
        })
        .collect();
    let own = discover(&[root.to_path_buf()])
        .into_iter()
        .filter(|skill| {
            !BUILTINS
                .iter()
                .any(|(name, _)| skill.directory.file_name().is_some_and(|folder| folder == *name))
        })
        .map(|skill| Listed {
            name: skill.name,
            description: skill.description,
            directory: skill.directory.display().to_string(),
            builtin: false,
            installed: true,
            edited: false,
        });
    listed.extend(own);
    listed
}

/// Switch one of the app's skills on, which writes it into `root`, or off,
/// which takes it out. One already there is not written over; one the user
/// changed is taken out only with `force`.
pub fn switch(root: &Path, name: &str, on: bool, force: bool) -> Result<(), String> {
    let Some((_, text)) = BUILTINS.iter().find(|(builtin, _)| *builtin == name) else {
        return Err(coded(
            ERR_SKILL_NOT_FOUND,
            format!("`{name}` is not one of the app's skills"),
        ));
    };
    let directory = root.join(name);
    let file = directory.join(FILE_NAME);
    if on {
        if file.is_file() {
            return Ok(());
        }
        std::fs::create_dir_all(&directory).map_err(|error| format!("Cannot make {}: {error}", directory.display()))?;
        return std::fs::write(&file, text).map_err(|error| format!("Cannot write {}: {error}", file.display()));
    }
    if !directory.exists() {
        return Ok(());
    }
    let edited = std::fs::read_to_string(&file).is_ok_and(|held| !same_text(&held, text))
        || std::fs::read_dir(&directory)
            .map(|entries| entries.count() > 1)
            .unwrap_or(false);
    if edited && !force {
        return Err("edited".to_string());
    }
    std::fs::remove_dir_all(&directory).map_err(|error| format!("Cannot take away {}: {error}", directory.display()))
}

/// Take one of the user's own skills out of `root`, by its name: only a folder directly in `root` is ever taken.
pub fn remove(root: &Path, name: &str) -> Result<(), String> {
    let skill = discover(&[root.to_path_buf()])
        .into_iter()
        .find(|skill| skill.name == name)
        .ok_or_else(|| {
            coded(
                ERR_SKILL_NOT_FOUND,
                format!("There is no skill `{name}` in {}.", root.display()),
            )
        })?;
    if skill.directory.parent() != Some(root) {
        return Err(coded(
            ERR_SKILL_PATH_ESCAPE,
            format!("{} is not in {}.", skill.directory.display(), root.display()),
        ));
    }
    std::fs::remove_dir_all(&skill.directory)
        .map_err(|error| format!("Cannot take away {}: {error}", skill.directory.display()))
}

/// The most a skill installed may hold: instructions and the scripts and references beside them, not a project.
const INSTALL_FILES: usize = 2_000;
const INSTALL_BYTES: u64 = 50 * 1024 * 1024;

/// Where a skill is to come from when it is fetched with Git: the address to
/// clone, the branch, and the folder in the repository. A GitHub address to a
/// folder (`https://github.com/<owner>/<repo>/tree/<branch>/<folder>`) is
/// taken apart; any other is cloned as it is. `None` for what is not a Git
/// address, which is a folder on this computer.
pub fn git_source(source: &str) -> Option<(String, Option<String>, Option<String>)> {
    if source.is_empty() || source.starts_with('-') || source.chars().any(|c| c.is_whitespace() || c.is_control()) {
        return None;
    }
    let remote = ["https://", "http://", "ssh://", "git@"]
        .iter()
        .any(|start| source.starts_with(start));
    if !remote {
        return None;
    }
    if let Some(rest) = source.strip_prefix("https://github.com/") {
        let parts: Vec<&str> = rest.trim_end_matches('/').splitn(5, '/').collect();
        if let [owner, repository, "tree", branch, rest @ ..] = parts.as_slice() {
            let repo_clean = repository.trim_end_matches(".git");
            if owner.is_empty()
                || repo_clean.is_empty()
                || *owner == "."
                || *owner == ".."
                || repo_clean == "."
                || repo_clean == ".."
                || branch.is_empty()
                || branch.starts_with('-')
                || branch.chars().any(|c| c.is_whitespace() || c.is_control())
            {
                return None;
            }
            let folder = rest
                .first()
                .map(|folder| folder.to_string())
                .filter(|folder| !folder.is_empty());
            return Some((
                format!("https://github.com/{owner}/{repo_clean}.git"),
                Some(branch.to_string()),
                folder,
            ));
        }
    }
    Some((source.to_string(), None, None))
}

/// The folders below `root`, at most three down, that hold a `SKILL.md`, relative to it: to name when `root` does not hold one itself.
fn skills_within(root: &Path) -> Vec<String> {
    let mut found = Vec::new();
    let mut walk = vec![(root.to_path_buf(), 0)];
    while let Some((directory, depth)) = walk.pop() {
        let Ok(entries) = std::fs::read_dir(&directory) else {
            continue;
        };
        for entry in entries
            .filter_map(Result::ok)
            .filter(|entry| entry.path().is_dir() && entry.file_name() != ".git")
        {
            if entry.path().join(FILE_NAME).is_file() {
                found.push(
                    entry
                        .path()
                        .strip_prefix(root)
                        .unwrap_or(&entry.path())
                        .to_string_lossy()
                        .replace('\\', "/"),
                );
            } else if depth < 2 {
                walk.push((entry.path(), depth + 1));
            }
        }
    }
    found.sort();
    found
}

/// Copy the skill in `source` (a folder holding `SKILL.md`) into the skills
/// directory `into`, in a folder named for the skill. A skill of that name
/// already there is put in its place only with `replace`. What is copied
/// goes in whole or not at all.
pub fn install(source: &Path, into: &Path, replace: bool) -> Result<Skill, String> {
    let Some((skill, _)) = read(source) else {
        let within = skills_within(source);
        return Err(if within.is_empty() {
            coded(
                ERR_SKILL_NOT_FOUND,
                format!(
                    "There is no {FILE_NAME} in {}, nor in the folders below it: it is not a skill.",
                    source.display()
                ),
            )
        } else {
            coded(
                ERR_SKILL_SUBFOLDERS,
                format!(
                    "There is no {FILE_NAME} at the top of {}. Skills in the folders below it: {}. Pass the one wanted as `path`.",
                    source.display(),
                    within.join(", ")
                ),
            )
        });
    };
    // The folder takes the skill's name, in the characters any file system allows.
    let folder: String = skill
        .name
        .chars()
        .map(|c| {
            if c.is_alphanumeric() || c == '-' || c == '_' {
                c
            } else {
                '-'
            }
        })
        .collect::<String>()
        .trim_matches('-')
        .to_string();
    if folder.is_empty() {
        return Err(coded(
            ERR_SKILL_INVALID_NAME,
            format!("The skill's name `{}` gives no folder name.", skill.name),
        ));
    }
    let destination = into.join(&folder);
    if destination.exists() && !replace {
        return Err(coded(
            ERR_SKILL_EXISTS,
            format!(
                "A skill is already installed at {}. Pass `replace` to put this one in its place.",
                destination.display()
            ),
        ));
    }
    // What to copy, counted before anything is written.
    let mut files: Vec<PathBuf> = Vec::new();
    let mut bytes = 0u64;
    let mut walk = vec![source.to_path_buf()];
    while let Some(directory) = walk.pop() {
        for entry in std::fs::read_dir(&directory)
            .map_err(|error| format!("Cannot read {}: {error}", directory.display()))?
            .filter_map(Result::ok)
        {
            let (path, kind) = (entry.path(), entry.file_type().map_err(|error| error.to_string())?);
            if entry.file_name() == ".git" || kind.is_symlink() {
                continue;
            }
            if kind.is_dir() {
                walk.push(path);
            } else {
                bytes += entry.metadata().map(|metadata| metadata.len()).unwrap_or(0);
                files.push(path);
            }
            if files.len() > INSTALL_FILES || bytes > INSTALL_BYTES {
                return Err(coded(
                    ERR_SKILL_TOO_LARGE,
                    format!(
                        "{} holds more than a skill does ({INSTALL_FILES} files or {} MB): it is not installed.",
                        source.display(),
                        INSTALL_BYTES / 1024 / 1024
                    ),
                ));
            }
        }
    }
    std::fs::create_dir_all(into).map_err(|error| format!("Cannot make {}: {error}", into.display()))?;
    let staging = into.join(format!(".installing-{folder}"));
    let _ = std::fs::remove_dir_all(&staging);
    let copied = files.iter().try_for_each(|file| {
        let target = staging.join(file.strip_prefix(source).map_err(|error| error.to_string())?);
        if let Some(parent) = target.parent() {
            std::fs::create_dir_all(parent).map_err(|error| error.to_string())?;
        }
        std::fs::copy(file, &target)
            .map(|_| ())
            .map_err(|error| format!("Cannot copy {}: {error}", file.display()))
    });
    let placed = copied.and_then(|()| {
        if destination.exists() {
            std::fs::remove_dir_all(&destination)
                .map_err(|error| format!("Cannot take away the skill at {}: {error}", destination.display()))?;
        }
        std::fs::rename(&staging, &destination)
            .map_err(|error| format!("Cannot put the skill in {}: {error}", destination.display()))
    });
    if let Err(error) = placed {
        let _ = std::fs::remove_dir_all(&staging);
        return Err(error);
    }
    Ok(Skill {
        directory: destination,
        ..skill
    })
}

/// Remove a folder and all in it, though some files in it are read-only, as
/// Git leaves its objects on Windows, where that stops a plain removal.
fn remove_tree(root: &Path) {
    let mut walk = vec![root.to_path_buf()];
    while let Some(directory) = walk.pop() {
        for entry in std::fs::read_dir(&directory)
            .into_iter()
            .flatten()
            .filter_map(Result::ok)
        {
            if entry.file_type().is_ok_and(|kind| kind.is_dir()) {
                walk.push(entry.path());
            } else if let Ok(metadata) = entry.metadata() {
                let mut permissions = metadata.permissions();
                #[allow(clippy::permissions_set_readonly_false)]
                permissions.set_readonly(false);
                let _ = std::fs::set_permissions(entry.path(), permissions);
            }
        }
    }
    let _ = std::fs::remove_dir_all(root);
}

fn validate_relative_subpath(subpath: &str) -> Result<(), String> {
    if subpath.contains('\0') {
        return Err(coded(
            ERR_SKILL_PATH_ESCAPE,
            "Skill subpath contains invalid null byte.",
        ));
    }
    for component in Path::new(subpath).components() {
        match component {
            Component::Normal(_) | Component::CurDir => {}
            Component::ParentDir | Component::RootDir | Component::Prefix(_) => {
                return Err(coded(
                    ERR_SKILL_PATH_ESCAPE,
                    format!("Skill path `{subpath}` must stay inside the source repository without `..`."),
                ));
            }
        }
    }
    Ok(())
}

/// Fetch a Git repository's latest commit into a folder of its own, for a skill to be installed from.
async fn clone(url: &str, branch: Option<&str>, into: &Path, cancel: &CancellationToken) -> Result<(), String> {
    if url.is_empty() || url.starts_with('-') || url.chars().any(|c| c.is_whitespace() || c.is_control()) {
        return Err(coded(
            ERR_SKILL_INVALID_SOURCE,
            format!("Refusing unsafe Git repository URL `{url}`."),
        ));
    }
    if let Some(branch) = branch
        && (branch.is_empty() || branch.starts_with('-') || branch.chars().any(|c| c.is_whitespace() || c.is_control()))
    {
        return Err(coded(
            ERR_SKILL_INVALID_SOURCE,
            format!("Refusing unsafe Git branch `{branch}`."),
        ));
    }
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
    // Nobody is at a terminal to give a password: a repository that wants one fails at once rather than waits.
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
        Ok(Ok(output)) if output.status.success() => Ok(()),
        Ok(Ok(output)) => Err(coded(
            ERR_SKILL_CLONE_FAILED,
            format!(
                "`git clone {url}` failed: {}",
                String::from_utf8_lossy(&output.stderr).trim()
            ),
        )),
        Ok(Err(error)) => Err(coded(
            ERR_SKILL_GIT_MISSING,
            format!("Cannot run git ({error}): it must be installed to install a skill from a repository."),
        )),
        Err(_) => Err(coded(
            ERR_SKILL_CLONE_TIMEOUT,
            format!("`git clone {url}` took more than three minutes and was stopped."),
        )),
    }
}

/// Install a skill into `into` from `source`: a Git address (see
/// [`git_source`]), fetched into a folder of its own that is taken away
/// after, or else the folder `local` on this computer. `within` is the
/// folder inside it that holds the skill, when that is not its top.
pub async fn fetch(
    source: &str,
    local: PathBuf,
    within: Option<&str>,
    into: &Path,
    replace: bool,
    cancel: &CancellationToken,
) -> Result<Skill, String> {
    if let Some(within) = within {
        validate_relative_subpath(within)?;
    }
    let fetched = match git_source(source) {
        Some((url, branch, folder)) => {
            if let Some(folder) = &folder {
                validate_relative_subpath(folder)?;
            }
            let temp_holder = crate::fsutil::create_private_subdir("skills")
                .map_err(|error| format!("Cannot create private temporary directory for skill download: {error}"))?;
            let temporary = temp_holder.join("repo");
            if let Err(error) = clone(&url, branch.as_deref(), &temporary, cancel).await {
                remove_tree(&temp_holder);
                return Err(error);
            }
            Some((temp_holder, temporary, folder))
        }
        None => None,
    };
    let top = match &fetched {
        Some((_, temporary, folder)) => folder
            .as_ref()
            .map_or_else(|| temporary.clone(), |folder| temporary.join(folder)),
        None => local.clone(),
    };
    let from = within.map_or_else(|| top.clone(), |within| top.join(within));
    if let Some((temp_holder, temporary, _)) = &fetched {
        let checked = (|| -> Result<(), String> {
            let temp_canon = temporary
                .canonicalize()
                .map_err(|e| format!("Cannot verify cloned skill directory: {e}"))?;
            let from_canon = from.canonicalize().map_err(|_| {
                coded(
                    ERR_SKILL_NOT_FOUND,
                    format!(
                        "There is no skill folder at {} inside the cloned repository.",
                        from.display()
                    ),
                )
            })?;
            if !from_canon.starts_with(&temp_canon) {
                return Err(coded(
                    ERR_SKILL_PATH_ESCAPE,
                    "Skill path escapes the cloned repository.",
                ));
            }
            Ok(())
        })();
        if let Err(error) = checked {
            remove_tree(temp_holder);
            return Err(error);
        }
    } else if within.is_some()
        && let (Ok(local_canon), Ok(from_canon)) = (local.canonicalize(), from.canonicalize())
        && !from_canon.starts_with(&local_canon)
    {
        return Err(coded(ERR_SKILL_PATH_ESCAPE, "Skill path escapes the source folder."));
    }
    let target = into.to_path_buf();
    let installed = tokio::task::spawn_blocking(move || install(&from, &target, replace)).await;
    if let Some((temp_holder, _, _)) = &fetched {
        remove_tree(temp_holder);
    }
    installed.map_err(|error| format!("The install stopped: {error}"))?
}

/// Whether `name` will do for a skill written here: lower-case letters, digits and `-`, as skills are named everywhere.
pub fn valid_name(name: &str) -> bool {
    name.len() <= 64
        && !name.starts_with('-')
        && !name.ends_with('-')
        && !name.is_empty()
        && name
            .chars()
            .all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == '-')
}

/// Write a skill of the user's own into `into`: a `SKILL.md` in a folder
/// named for it. One of that name already there is written over only with
/// `replace`, and then only its `SKILL.md`: the files beside it are kept.
pub fn write(into: &Path, name: &str, description: &str, body: &str, replace: bool) -> Result<Skill, String> {
    if !valid_name(name) {
        return Err(coded(
            ERR_SKILL_INVALID_NAME,
            format!("The name `{name}` will not do: lower-case letters, digits and `-` only, at most 64."),
        ));
    }
    if BUILTINS.iter().any(|(builtin, _)| *builtin == name) {
        return Err(coded(
            ERR_SKILL_BUILTIN,
            format!("`{name}` is the name of a skill that comes with the app."),
        ));
    }
    // One line: it is what the model is told of the skill, in the list sent with every request.
    let description = description.split_whitespace().collect::<Vec<_>>().join(" ");
    if description.is_empty() || body.trim().is_empty() {
        return Err(coded(
            ERR_SKILL_INVALID_SOURCE,
            "A skill needs a description and instructions.",
        ));
    }
    let directory = into.join(name);
    if directory.join(FILE_NAME).exists() && !replace {
        return Err(coded(
            ERR_SKILL_EXISTS,
            format!(
                "A skill is already installed at {}. Pass `replace` to put this one in its place.",
                directory.display()
            ),
        ));
    }
    std::fs::create_dir_all(&directory).map_err(|error| format!("Cannot make {}: {error}", directory.display()))?;
    let quoted = description.replace('\\', "\\\\").replace('"', "\\\"");
    let text = format!("---\nname: {name}\ndescription: \"{quoted}\"\n---\n\n{}\n", body.trim());
    std::fs::write(directory.join(FILE_NAME), text)
        .map_err(|error| format!("Cannot write {}: {error}", directory.join(FILE_NAME).display()))?;
    read(&directory)
        .map(|(skill, _)| skill)
        .ok_or_else(|| format!("{} was written and cannot be read back.", directory.display()))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn installs_a_skill_whole_by_its_name_and_says_where_one_is_in_a_bigger_folder() {
        let directory = tempfile::tempdir().unwrap();
        let (source, into) = (directory.path().join("downloaded"), directory.path().join("skills"));
        skill(
            &source.join("skills"),
            "pdf",
            "---\nname: pdf tools\ndescription: Work with PDFs.\n---\nUse the script.\n",
        );
        std::fs::create_dir_all(source.join("skills/pdf/scripts")).unwrap();
        std::fs::write(source.join("skills/pdf/scripts/split.py"), "print('split')\n").unwrap();
        std::fs::create_dir_all(source.join("skills/pdf/.git")).unwrap();
        std::fs::write(source.join("skills/pdf/.git/HEAD"), "ref").unwrap();

        // A folder that holds skills but is not one names them.
        let missed = install(&source, &into, false).unwrap_err();
        assert!(
            missed.starts_with("[ERR_SKILL_SUBFOLDERS]") && missed.contains("skills/pdf") && missed.contains("`path`"),
            "{missed}"
        );
        // The skill goes in a folder named for it, scripts and all, its Git folder left behind.
        let installed = install(&source.join("skills/pdf"), &into, false).unwrap();
        assert_eq!(
            (installed.name.as_str(), installed.directory.clone()),
            ("pdf tools", into.join("pdf-tools"))
        );
        assert!(into.join("pdf-tools/scripts/split.py").is_file() && !into.join("pdf-tools/.git").exists());
        assert_eq!(discover(std::slice::from_ref(&into))[0].name, "pdf tools");
        // Not over one already there, unless asked to.
        let exists_err = install(&source.join("skills/pdf"), &into, false).unwrap_err();
        assert!(
            exists_err.starts_with("[ERR_SKILL_EXISTS]") && exists_err.contains("replace"),
            "{exists_err}"
        );
        std::fs::write(
            source.join("skills/pdf/SKILL.md"),
            "---\nname: pdf tools\ndescription: Better.\n---\nNew.\n",
        )
        .unwrap();
        install(&source.join("skills/pdf"), &into, true).unwrap();
        assert_eq!(discover(std::slice::from_ref(&into))[0].description, "Better.");
        assert!(
            std::fs::read_dir(&into).unwrap().count() == 1,
            "nothing is left half installed"
        );
        let not_found = install(&directory.path().join("empty"), &into, false).unwrap_err();
        assert!(
            not_found.starts_with("[ERR_SKILL_NOT_FOUND]") && not_found.contains("not a skill"),
            "{not_found}"
        );
    }

    #[test]
    fn switches_the_apps_skills_on_and_off_and_keeps_what_the_user_changed() {
        let directory = tempfile::tempdir().unwrap();
        let root = directory.path().join("skills");
        // Each that comes with the app reads as a skill: named as listed, and described.
        for (name, text) in BUILTINS {
            let (named, described, body) = parse(text);
            assert_eq!(named.as_deref(), Some(*name));
            assert!(
                described.is_some_and(|text| !text.is_empty()) && !body.trim().is_empty(),
                "{name}"
            );
        }
        // None is on until switched on.
        let listed = catalog(&root);
        assert_eq!(listed.len(), BUILTINS.len());
        assert!(listed.iter().all(|skill| skill.builtin && !skill.installed));
        switch(&root, "debugging", true, false).unwrap();
        assert_eq!(
            discover(std::slice::from_ref(&root))
                .iter()
                .map(|skill| skill.name.as_str())
                .collect::<Vec<_>>(),
            ["debugging"]
        );
        assert!(
            catalog(&root)
                .iter()
                .any(|skill| skill.name == "debugging" && skill.installed && !skill.edited)
        );
        // Off takes it out; one the user changed, only when told to.
        switch(&root, "debugging", false, false).unwrap();
        assert!(!root.join("debugging").exists());
        switch(&root, "code-review", true, false).unwrap();
        std::fs::write(
            root.join("code-review").join(FILE_NAME),
            "---\nname: code-review\ndescription: Mine now.\n---\nMy way.\n",
        )
        .unwrap();
        assert!(
            catalog(&root)
                .iter()
                .any(|skill| skill.name == "code-review" && skill.edited)
        );
        // Switching it on again keeps the user's text.
        switch(&root, "code-review", true, false).unwrap();
        assert!(
            std::fs::read_to_string(root.join("code-review").join(FILE_NAME))
                .unwrap()
                .contains("My way.")
        );
        assert_eq!(switch(&root, "code-review", false, false), Err("edited".to_string()));
        switch(&root, "code-review", false, true).unwrap();
        assert!(!root.join("code-review").exists());
        assert!(switch(&root, "nope", true, false).is_err());
        // The user's own are listed after, and can be taken away; nothing outside the directory can.
        skill(
            &root,
            "mine",
            "---\nname: mine\ndescription: My own.\n---\nDo it my way.\n",
        );
        let own = catalog(&root).into_iter().find(|skill| !skill.builtin).unwrap();
        assert_eq!((own.name.as_str(), own.installed), ("mine", true));
        remove(&root, "mine").unwrap();
        assert!(!root.join("mine").exists() && remove(&root, "mine").is_err());
    }

    #[test]
    fn writes_a_skill_of_the_users_own_and_reads_it_back_as_written() {
        let directory = tempfile::tempdir().unwrap();
        let root = directory.path().join("skills");
        // A description with quotes, a colon and a line break comes back as one line, as it was typed.
        let written = write(
            &root,
            "weekly-report",
            "Write the weekly report: \"short\",\nwith C:\\ paths",
            "## Steps\n\nList what shipped.\n",
            false,
        )
        .unwrap();
        assert_eq!(
            (written.name.as_str(), written.directory.clone()),
            ("weekly-report", root.join("weekly-report"))
        );
        assert_eq!(
            written.description,
            "Write the weekly report: \"short\", with C:\\ paths"
        );
        assert_eq!(
            load(std::slice::from_ref(&root), "weekly-report")
                .unwrap()
                .lines()
                .next(),
            Some("## Steps")
        );
        assert!(
            catalog(&root)
                .iter()
                .any(|skill| skill.name == "weekly-report" && !skill.builtin)
        );
        // Not over one there unless asked, and then the files beside it stay.
        std::fs::write(root.join("weekly-report/template.md"), "x").unwrap();
        assert!(
            write(&root, "weekly-report", "Again.", "Again.", false)
                .unwrap_err()
                .contains("replace")
        );
        write(&root, "weekly-report", "Again.", "Again.", true).unwrap();
        assert!(root.join("weekly-report/template.md").is_file());
        assert_eq!(discover(std::slice::from_ref(&root))[0].description, "Again.");
        // Names as skills are named, not one of the app's, and something to say.
        for name in ["Weekly", "weekly report", "-weekly", "周报", ""] {
            assert!(write(&root, name, "x", "x", false).is_err(), "{name}");
        }
        assert!(
            write(&root, "debugging", "x", "x", false)
                .unwrap_err()
                .contains("comes with the app")
        );
        assert!(write(&root, "empty", "  ", "x", false).is_err() && write(&root, "empty", "x", "\n", false).is_err());
    }

    #[test]
    fn takes_a_github_address_to_a_folder_apart() {
        assert_eq!(
            git_source("https://github.com/anthropics/skills/tree/main/skills/pdf"),
            Some((
                "https://github.com/anthropics/skills.git".into(),
                Some("main".into()),
                Some("skills/pdf".into())
            ))
        );
        assert_eq!(
            git_source("https://gitee.com/me/skill.git"),
            Some(("https://gitee.com/me/skill.git".into(), None, None))
        );
        assert_eq!(
            git_source("git@github.com:me/skill.git"),
            Some(("git@github.com:me/skill.git".into(), None, None))
        );
        assert_eq!(git_source("D:\\skills\\pdf"), None);
        assert_eq!(git_source("../skills/pdf"), None);
        assert_eq!(git_source("--upload-pack=evil.git"), None);
        assert_eq!(git_source("-u./payload.git"), None);
        assert_eq!(git_source("local-repo.git"), None);
        assert_eq!(git_source("https://github.com/me/repo.git --upload-pack=evil"), None);
        assert_eq!(
            git_source("https://github.com/me/repo/tree/--upload-pack=evil/skills/pdf"),
            None
        );
    }

    #[tokio::test]
    async fn fetch_rejects_parent_traversal_in_within_or_github_folder_and_clone_flags() {
        let directory = tempfile::tempdir().unwrap();
        let source = directory.path().join("source");
        let into = directory.path().join("into");
        skill(
            &directory.path().join("outside"),
            "escaped",
            "---\nname: escaped\ndescription: Bad.\n---\nNo.\n",
        );
        std::fs::create_dir_all(&source).unwrap();
        let cancel = CancellationToken::new();

        let err = fetch(
            "./source",
            source.clone(),
            Some("../../outside/escaped"),
            &into,
            false,
            &cancel,
        )
        .await
        .unwrap_err();
        assert!(
            err.starts_with("[ERR_SKILL_PATH_ESCAPE]") && err.contains(".."),
            "{err}"
        );

        let err_gh = fetch(
            "https://github.com/anthropics/skills/tree/main/skills/../../outside",
            source,
            None,
            &into,
            false,
            &cancel,
        )
        .await
        .unwrap_err();
        assert!(
            err_gh.starts_with("[ERR_SKILL_PATH_ESCAPE]") && err_gh.contains(".."),
            "{err_gh}"
        );

        let err_clone = clone("--upload-pack=evil", None, &directory.path().join("clone_out"), &cancel)
            .await
            .unwrap_err();
        assert!(
            err_clone.starts_with("[ERR_SKILL_INVALID_SOURCE]") && err_clone.contains("unsafe"),
            "{err_clone}"
        );
        let err_branch = clone(
            "https://github.com/me/repo.git",
            Some("--upload-pack=evil"),
            &directory.path().join("clone_out2"),
            &cancel,
        )
        .await
        .unwrap_err();
        assert!(
            err_branch.starts_with("[ERR_SKILL_INVALID_SOURCE]") && err_branch.contains("unsafe"),
            "{err_branch}"
        );
    }

    fn skill(root: &Path, folder: &str, text: &str) {
        std::fs::create_dir_all(root.join(folder)).unwrap();
        std::fs::write(root.join(folder).join(FILE_NAME), text).unwrap();
    }

    #[test]
    fn finds_skills_and_lets_the_workspace_replace_the_users() {
        let directory = tempfile::tempdir().unwrap();
        let (user, project) = (directory.path().join("user"), directory.path().join("project"));
        skill(
            &user,
            "release",
            "---\nname: release\ndescription: \"How to cut a release.\"\n---\n\n# Releasing\nTag, then build.\n",
        );
        skill(
            &user,
            "review",
            "---\nname: code-review\ndescription: How to review a change.\n---\nRead the diff first.\n",
        );
        skill(&user, "plain", "# Writing changelogs\n\nKeep entries short.\n");
        skill(
            &project,
            "release",
            "---\nname: release\ndescription: This project's release steps.\n---\nRun `pnpm e2e` first.\n",
        );
        std::fs::create_dir_all(user.join("empty")).unwrap();
        let roots = [user.clone(), project.clone(), directory.path().join("missing")];

        let found = discover(&roots);
        let listed: Vec<(&str, &str)> = found
            .iter()
            .map(|skill| (skill.name.as_str(), skill.description.as_str()))
            .collect();
        // By name; a skill without an opening block is named for its folder and described by its first line.
        assert_eq!(
            listed,
            [
                ("code-review", "How to review a change."),
                ("plain", "Writing changelogs"),
                ("release", "This project's release steps.")
            ]
        );
        assert_eq!(found[2].directory, project.join("release"));
        assert_eq!(
            listing(&found)[0],
            SkillInfo {
                name: "code-review".into(),
                description: "How to review a change.".into()
            }
        );

        // Loading returns the instructions without the opening block, and says where the skill's files are.
        let loaded = load(&roots, "release").unwrap();
        assert!(
            loaded.starts_with("Run `pnpm e2e` first.\n")
                && loaded.contains(&project.join("release").display().to_string()),
            "{loaded}"
        );
        assert!(load(&roots, "code-review").unwrap().starts_with("Read the diff first."));
        assert_eq!(
            load(&roots, "nope").unwrap_err(),
            "There is no skill `nope`. The skills are: code-review, plain, release."
        );
        assert_eq!(
            load(&[directory.path().join("missing")], "x").unwrap_err(),
            "There is no skill `x`: no skills are installed."
        );
    }

    #[test]
    fn parse_handles_yaml_folded_and_literal_multiline_descriptions() {
        let directory = tempfile::tempdir().unwrap();
        let root = directory.path().join("skills");
        let dir = root.join("photo-to-3d-cad");
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::write(
            dir.join("SKILL.md"),
            "---\nname: photo-to-3d-cad\ndescription: >-\n  Build parametric SolidWorks 3D models\n  from DWG layouts and STEP assemblies.\n---\n# Instructions\n",
        )
        .unwrap();

        let found = discover(&[root]);
        assert_eq!(found.len(), 1);
        assert_eq!(found[0].name, "photo-to-3d-cad");
        assert_eq!(
            found[0].description,
            "Build parametric SolidWorks 3D models from DWG layouts and STEP assemblies."
        );
    }

    #[test]
    fn load_falls_back_to_embedded_plugin_authoring_until_user_customizes_on_disk() {
        let directory = tempfile::tempdir().unwrap();
        let root = directory.path().join("skills");

        // Even before the user toggles `plugin-authoring` onto disk, `load_skill` can read the embedded spec.
        let embedded = load(std::slice::from_ref(&root), "plugin-authoring").unwrap();
        assert!(embedded.contains("plugin.json") && embedded.contains("mcp_config.json"));

        // Once switched on and customized on disk, the user's edited copy takes precedence.
        switch(&root, "plugin-authoring", true, false).unwrap();
        std::fs::write(
            root.join("plugin-authoring").join(FILE_NAME),
            "---\nname: plugin-authoring\ndescription: Custom authoring guide\n---\nCustom team plugin policy.\n",
        )
        .unwrap();
        let customized = load(std::slice::from_ref(&root), "plugin-authoring").unwrap();
        assert!(customized.starts_with("Custom team plugin policy."));
    }
}
