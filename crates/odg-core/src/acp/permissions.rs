//! Bridges ACP `session/request_permission` requests into OmniDoppelganger's
//! five-tier permission [`Mode`], `safety.rs` command classifier, and interactive approval cards (`WS-1`).

use std::path::Path;

use crate::events::Decision;
use crate::policy::Mode;
use crate::safety;

use super::protocol::{PermissionOption, PermissionRequest};

/// Outcome of policy evaluation before invoking interactive user approval.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum PermissionDecision {
    /// Automatically choose this ACP `option_id` without interrupting the user.
    AutoSelect(String),
    /// Automatically reject (cancel) without prompting.
    AutoReject,
    /// Prompt the user through ODG's native approval card.
    AskUser {
        tool: String,
        reason: String,
        detail: String,
        allow_once_id: Option<String>,
        allow_always_id: Option<String>,
        reject_id: Option<String>,
    },
}

fn find_option<'a>(options: &'a [PermissionOption], kinds: &[&str]) -> Option<&'a str> {
    for want in kinds {
        if let Some(opt) = options.iter().find(|o| o.kind.eq_ignore_ascii_case(want)) {
            return Some(opt.option_id.as_str());
        }
    }
    None
}

fn is_pure_read_tool(tool: &str) -> bool {
    let lower = tool.to_ascii_lowercase();
    matches!(
        lower.as_str(),
        "read" | "read_file" | "search" | "grep" | "glob" | "find" | "list" | "fetch" | "think"
    )
}

fn is_workspace_edit_tool(tool: &str) -> bool {
    let lower = tool.to_ascii_lowercase();
    matches!(
        lower.as_str(),
        "edit" | "write" | "edit_file" | "write_file" | "delete" | "move"
    )
}

fn is_command_tool(tool: &str) -> bool {
    let lower = tool.to_ascii_lowercase();
    matches!(
        lower.as_str(),
        "execute" | "shell" | "bash" | "command" | "run_command" | "terminal"
    )
}

fn target_path_from_request(req: &PermissionRequest) -> Option<String> {
    let tc = req.tool_call.as_ref().or(req.subject.as_ref())?;
    if let Some(raw) = tc.get("rawInput")
        && let Some(p) = raw
            .get("path")
            .or_else(|| raw.get("file_path"))
            .or_else(|| raw.get("filePath"))
            .and_then(|v| v.as_str())
    {
        return Some(p.to_string());
    }
    if let Some(locs) = tc.get("locations").and_then(|v| v.as_array())
        && let Some(p) = locs.first().and_then(|l| l.get("path")).and_then(|v| v.as_str())
    {
        return Some(p.to_string());
    }
    None
}

fn command_from_request(req: &PermissionRequest) -> Option<String> {
    let tc = req.tool_call.as_ref().or(req.subject.as_ref())?;
    if let Some(raw) = tc.get("rawInput")
        && let Some(cmd) = raw.get("command").or_else(|| raw.get("cmd")).and_then(|v| v.as_str())
    {
        return Some(cmd.to_string());
    }
    None
}

fn lexical_normalize(path: &Path) -> std::path::PathBuf {
    use std::path::Component;
    let mut out = std::path::PathBuf::new();
    for comp in path.components() {
        match comp {
            Component::CurDir => {}
            Component::ParentDir => {
                out.pop();
            }
            other => out.push(other.as_os_str()),
        }
    }
    out
}

fn path_touches_sensitive_or_outside(workspace: &Path, raw: &str) -> bool {
    let ws = workspace
        .canonicalize()
        .unwrap_or_else(|_| lexical_normalize(workspace));
    let candidate = Path::new(raw);
    let abs = if candidate.is_absolute() {
        candidate
            .canonicalize()
            .unwrap_or_else(|_| lexical_normalize(candidate))
    } else {
        lexical_normalize(&ws.join(candidate))
    };
    if !abs.starts_with(&ws) {
        return true;
    }
    abs.components().any(|c| {
        let s = c.as_os_str().to_string_lossy();
        s == ".git" || s == ".odg"
    })
}

/// Evaluate an ACP `session/request_permission` against ODG's mode and safety rules.
pub fn evaluate_permission(
    mode: Mode,
    read_only: bool,
    workspace: &Path,
    req: &PermissionRequest,
) -> PermissionDecision {
    let tool = req.tool_name();
    let detail = req.detail_text();
    let allow_once = find_option(&req.options, &["allow_once", "allow"]).map(str::to_string);
    let allow_always = find_option(&req.options, &["allow_always"]).map(str::to_string);
    let reject = find_option(&req.options, &["reject_once", "reject", "reject_always", "deny"]).map(str::to_string);

    let pick_allow = || allow_once.clone().or_else(|| allow_always.clone());
    let pick_reject = || match reject.clone() {
        Some(id) => PermissionDecision::AutoSelect(id),
        None => PermissionDecision::AutoReject,
    };

    // Read-only subagents and Plan mode never permit mutations or shell execution.
    if read_only || mode == Mode::Plan {
        if is_pure_read_tool(&tool)
            && target_path_from_request(req)
                .as_deref()
                .is_none_or(|p| !path_touches_sensitive_or_outside(workspace, p))
            && let Some(id) = pick_allow()
        {
            return PermissionDecision::AutoSelect(id);
        }
        return pick_reject();
    }

    if mode == Mode::Bypass
        && let Some(id) = pick_allow()
    {
        return PermissionDecision::AutoSelect(id);
    }

    let path_sensitive = target_path_from_request(req)
        .as_deref()
        .is_some_and(|p| path_touches_sensitive_or_outside(workspace, p));

    if mode == Mode::Edit {
        if (is_pure_read_tool(&tool) || is_workspace_edit_tool(&tool))
            && !path_sensitive
            && let Some(id) = pick_allow()
        {
            return PermissionDecision::AutoSelect(id);
        }
    } else if mode == Mode::Auto {
        if (is_pure_read_tool(&tool) || is_workspace_edit_tool(&tool))
            && !path_sensitive
            && let Some(id) = pick_allow()
        {
            return PermissionDecision::AutoSelect(id);
        }
        if is_command_tool(&tool)
            && let Some(cmd) = command_from_request(req)
            && safety::check(&cmd, safety::Dialect::of_this_machine(), workspace).is_ok()
            && let Some(id) = pick_allow()
        {
            return PermissionDecision::AutoSelect(id);
        }
    }

    let reason = if is_command_tool(&tool) {
        "command"
    } else if path_sensitive {
        "outside_write"
    } else if is_workspace_edit_tool(&tool) {
        "edit"
    } else {
        "acp_permission"
    };

    PermissionDecision::AskUser {
        tool: format!("acp:{tool}"),
        reason: reason.to_string(),
        detail,
        allow_once_id: allow_once,
        allow_always_id: allow_always,
        reject_id: reject,
    }
}

/// Map a user [`Decision`] from ODG's approval card back to the chosen ACP `optionId`.
pub fn map_decision_to_option(
    decision: Decision,
    allow_once: Option<&str>,
    allow_always: Option<&str>,
    reject: Option<&str>,
) -> Option<String> {
    match decision {
        Decision::AllowOnce => allow_once.or(allow_always).map(str::to_string),
        Decision::AllowSession | Decision::AllowAlways => allow_always.or(allow_once).map(str::to_string),
        Decision::Deny => reject.map(str::to_string),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn sample_options() -> Vec<PermissionOption> {
        vec![
            PermissionOption {
                option_id: "opt_once".into(),
                name: "Allow Once".into(),
                kind: "allow_once".into(),
            },
            PermissionOption {
                option_id: "opt_always".into(),
                name: "Allow Always".into(),
                kind: "allow_always".into(),
            },
            PermissionOption {
                option_id: "opt_reject".into(),
                name: "Reject".into(),
                kind: "reject_once".into(),
            },
        ]
    }

    #[test]
    fn acp_06_plan_mode_rejects_shell_commands_and_edits() {
        let dir = tempfile::tempdir().unwrap();
        let req = PermissionRequest {
            session_id: "s1".into(),
            title: "Run rm -rf".into(),
            tool_call: Some(json!({ "kind": "execute", "rawInput": { "command": "rm -rf foo" } })),
            options: sample_options(),
            ..Default::default()
        };
        assert_eq!(
            evaluate_permission(Mode::Plan, false, dir.path(), &req),
            PermissionDecision::AutoSelect("opt_reject".into())
        );
    }

    #[test]
    fn edit_mode_auto_allows_workspace_edit_but_asks_for_git_dir_and_commands() {
        let dir = tempfile::tempdir().unwrap();
        let ws_edit = PermissionRequest {
            session_id: "s1".into(),
            title: "Edit src/main.rs".into(),
            tool_call: Some(json!({ "kind": "edit", "rawInput": { "path": "src/main.rs" } })),
            options: sample_options(),
            ..Default::default()
        };
        assert_eq!(
            evaluate_permission(Mode::Edit, false, dir.path(), &ws_edit),
            PermissionDecision::AutoSelect("opt_once".into())
        );

        let git_edit = PermissionRequest {
            session_id: "s1".into(),
            title: "Edit .git/config".into(),
            tool_call: Some(json!({ "kind": "edit", "rawInput": { "path": ".git/config" } })),
            options: sample_options(),
            ..Default::default()
        };
        assert!(matches!(
            evaluate_permission(Mode::Edit, false, dir.path(), &git_edit),
            PermissionDecision::AskUser { .. }
        ));
    }
}
