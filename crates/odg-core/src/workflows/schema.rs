//! Declarative multi-stage workflow schema, built-in templates, validation, and discovery (`WS-5`).

use std::collections::{BTreeMap, HashSet};
use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};

use crate::policy::Mode;

pub const ERR_WORKFLOW_INVALID: &str = "ERR_WORKFLOW_INVALID";
pub const ERR_WORKFLOW_BYPASS_FORBIDDEN: &str = "ERR_WORKFLOW_BYPASS_FORBIDDEN";
pub const ERR_WORKFLOW_NOT_FOUND: &str = "ERR_WORKFLOW_NOT_FOUND";

fn coded(code: &str, msg: impl std::fmt::Display) -> String {
    format!("[{code}] {msg}")
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum WorkflowSource {
    Builtin,
    Global,
    Plugin(String),
    Project,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct WorkflowInput {
    pub key: String,
    pub label: String,
    #[serde(default)]
    pub required: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub default: Option<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum WorkflowGate {
    #[default]
    Auto,
    HumanApproval,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct WorkflowStage {
    pub id: String,
    pub title: String,
    #[serde(default)]
    pub mode: Mode,
    #[serde(default)]
    pub read_only: bool,
    #[serde(default)]
    pub fresh_session: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub role: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub provider: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub model: Option<String>,
    pub prompt: String,
    #[serde(default)]
    pub gate: WorkflowGate,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct WorkflowDef {
    #[serde(default = "default_schema_version")]
    pub schema_version: u32,
    pub id: String,
    pub name: String,
    #[serde(default)]
    pub description: String,
    #[serde(default)]
    pub inputs: Vec<WorkflowInput>,
    #[serde(default)]
    pub use_worktree: bool,
    pub stages: Vec<WorkflowStage>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub source: Option<WorkflowSource>,
}

fn default_schema_version() -> u32 {
    1
}

/// Validate a parsed workflow definition. Strictly forbids `Mode::Bypass` in templates.
pub fn validate_workflow(def: &WorkflowDef) -> Result<(), String> {
    if def.schema_version != 1 {
        return Err(coded(
            ERR_WORKFLOW_INVALID,
            format!("unsupported workflow schema_version {}", def.schema_version),
        ));
    }
    let id = def.id.trim();
    if id.is_empty()
        || id.len() > 64
        || !id
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, '-' | '_' | '.'))
    {
        return Err(coded(ERR_WORKFLOW_INVALID, format!("invalid workflow id `{id}`")));
    }
    if def.name.trim().is_empty() {
        return Err(coded(ERR_WORKFLOW_INVALID, "workflow name must not be empty"));
    }
    if def.stages.is_empty() || def.stages.len() > 16 {
        return Err(coded(ERR_WORKFLOW_INVALID, "workflow must define 1..=16 stages"));
    }
    let mut seen_stages = HashSet::new();
    for stage in &def.stages {
        let sid = stage.id.trim();
        if sid.is_empty() || !seen_stages.insert(sid.to_string()) {
            return Err(coded(
                ERR_WORKFLOW_INVALID,
                format!("invalid or duplicate stage id `{sid}`"),
            ));
        }
        if stage.mode == Mode::Bypass {
            return Err(coded(
                ERR_WORKFLOW_BYPASS_FORBIDDEN,
                format!("stage `{sid}` cannot declare bypass mode"),
            ));
        }
        if stage.prompt.trim().is_empty() {
            return Err(coded(
                ERR_WORKFLOW_INVALID,
                format!("stage `{sid}` prompt must not be empty"),
            ));
        }
    }
    Ok(())
}

/// Render `{{key}}` placeholders in a stage prompt template safely.
pub fn render_stage_prompt(
    template: &str,
    inputs: &BTreeMap<String, String>,
    prior_summary: Option<&str>,
    feedback: Option<&str>,
) -> String {
    let mut rendered = template.to_string();
    for (k, v) in inputs {
        rendered = rendered.replace(&format!("{{{{{k}}}}}"), v);
    }
    if let Some(prev) = prior_summary.map(str::trim).filter(|s| !s.is_empty()) {
        rendered.push_str("\n\n[Previous stage summary]\n");
        rendered.push_str(prev);
    }
    if let Some(extra) = feedback.map(str::trim).filter(|s| !s.is_empty()) {
        rendered.push_str("\n\n[User gate feedback]\n");
        rendered.push_str(extra);
    }
    rendered
}

/// Built-in curated workflow templates bundled with OmniDoppelganger.
pub fn builtin_workflows() -> Vec<WorkflowDef> {
    vec![
        WorkflowDef {
            schema_version: 1,
            id: "feature-dev-review".into(),
            name: "Feature Dev & Independent Review".into(),
            description: "Plan (gate) -> Implement & test -> Read-only review (gate)".into(),
            inputs: vec![
                WorkflowInput {
                    key: "goal".into(),
                    label: "Feature goal".into(),
                    required: true,
                    default: None,
                },
                WorkflowInput {
                    key: "verify_cmd".into(),
                    label: "Verification command".into(),
                    required: false,
                    default: Some("cargo test".into()),
                },
            ],
            use_worktree: true,
            stages: vec![
                WorkflowStage {
                    id: "plan".into(),
                    title: "Design & Plan".into(),
                    mode: Mode::Plan,
                    read_only: true,
                    fresh_session: false,
                    role: Some("@architect".into()),
                    provider: None,
                    model: None,
                    prompt: "Analyze the codebase and present a concrete implementation plan for:\n{{goal}}".into(),
                    gate: WorkflowGate::HumanApproval,
                },
                WorkflowStage {
                    id: "implement".into(),
                    title: "Implement & Test".into(),
                    mode: Mode::Edit,
                    read_only: false,
                    fresh_session: false,
                    role: None,
                    provider: None,
                    model: None,
                    prompt: "Implement the approved plan cleanly with unit tests, and run: {{verify_cmd}}".into(),
                    gate: WorkflowGate::Auto,
                },
                WorkflowStage {
                    id: "review".into(),
                    title: "Independent Review".into(),
                    mode: Mode::Plan,
                    read_only: true,
                    fresh_session: true,
                    role: Some("@reviewer".into()),
                    provider: None,
                    model: None,
                    prompt: "Review the current uncommitted changes for bugs, edge cases, and security issues.".into(),
                    gate: WorkflowGate::HumanApproval,
                },
            ],
            source: Some(WorkflowSource::Builtin),
        },
        WorkflowDef {
            schema_version: 1,
            id: "bugfix-tdd".into(),
            name: "Bugfix (TDD)".into(),
            description: "Diagnose -> Failing test + minimal fix -> Verify (gate)".into(),
            inputs: vec![WorkflowInput {
                key: "symptom".into(),
                label: "Bug description".into(),
                required: true,
                default: None,
            }],
            use_worktree: false,
            stages: vec![
                WorkflowStage {
                    id: "diagnose".into(),
                    title: "Root Cause Analysis".into(),
                    mode: Mode::Plan,
                    read_only: true,
                    fresh_session: false,
                    role: Some("@debugger".into()),
                    provider: None,
                    model: None,
                    prompt: "Locate the root cause of this bug and identify the exact files involved:\n{{symptom}}"
                        .into(),
                    gate: WorkflowGate::HumanApproval,
                },
                WorkflowStage {
                    id: "fix".into(),
                    title: "Test & Minimal Fix".into(),
                    mode: Mode::Edit,
                    read_only: false,
                    fresh_session: false,
                    role: None,
                    provider: None,
                    model: None,
                    prompt: "Write a regression test reproducing the bug, apply a minimal fix, and verify tests pass."
                        .into(),
                    gate: WorkflowGate::HumanApproval,
                },
            ],
            source: Some(WorkflowSource::Builtin),
        },
        WorkflowDef {
            schema_version: 1,
            id: "security-audit-pipeline".into(),
            name: "Security Audit Pipeline".into(),
            description: "Surface scan -> Deep read-only audit -> Actionable report".into(),
            inputs: vec![WorkflowInput {
                key: "scope".into(),
                label: "Audit scope".into(),
                required: false,
                default: Some("entire workspace".into()),
            }],
            use_worktree: false,
            stages: vec![
                WorkflowStage {
                    id: "scan".into(),
                    title: "Attack Surface Scan".into(),
                    mode: Mode::Plan,
                    read_only: true,
                    fresh_session: false,
                    role: Some("@security".into()),
                    provider: None,
                    model: None,
                    prompt: "Map entry points, trust boundaries, auth/permission checks, and external I/O in: {{scope}}"
                        .into(),
                    gate: WorkflowGate::Auto,
                },
                WorkflowStage {
                    id: "audit".into(),
                    title: "Deep Audit & Report".into(),
                    mode: Mode::Plan,
                    read_only: true,
                    fresh_session: false,
                    role: Some("@security".into()),
                    provider: None,
                    model: None,
                    prompt: "Inspect high-risk paths for injection, path traversal, auth bypass, and secrets leakage. Deliver a prioritized P0/P1/P2 report."
                        .into(),
                    gate: WorkflowGate::HumanApproval,
                },
            ],
            source: Some(WorkflowSource::Builtin),
        },
    ]
}

fn load_dir_workflows(dir: &Path, root_guard: &Path, source: WorkflowSource) -> Vec<WorkflowDef> {
    if !dir.is_dir() {
        return Vec::new();
    }
    let guard_canon = root_guard.canonicalize().unwrap_or_else(|_| root_guard.to_path_buf());
    let Ok(entries) = std::fs::read_dir(dir) else {
        return Vec::new();
    };
    let mut out = Vec::new();
    for entry in entries.flatten() {
        let path = entry.path();
        if path.extension().and_then(|e| e.to_str()) != Some("json") {
            continue;
        }
        // Never follow symlinks escaping the containing directory / trusted root.
        let Ok(canon) = path.canonicalize() else {
            continue;
        };
        if !canon.starts_with(&guard_canon) || !canon.is_file() {
            continue;
        }
        let Ok(raw) = std::fs::read_to_string(&canon) else {
            continue;
        };
        if let Ok(mut def) = serde_json::from_str::<WorkflowDef>(&raw)
            && validate_workflow(&def).is_ok()
        {
            def.source = Some(source.clone());
            out.push(def);
        }
    }
    out
}

/// Scan workflow template filenames inside a candidate plugin directory (for `PluginInstallPreview`).
pub fn preview_plugin_workflows(plugin_dir: &Path) -> Vec<String> {
    let wf_dir = plugin_dir.join("workflows");
    load_dir_workflows(&wf_dir, plugin_dir, WorkflowSource::Plugin(String::new()))
        .into_iter()
        .map(|w| w.id)
        .collect()
}

/// Discover all workflows available to a session: built-in + global (`~/.odg/workflows`)
/// + enabled plugin bundles + trusted project (`.odg/workflows`, strictly gated on trust).
pub fn discover_workflows(
    home: &Path,
    trusted_workspace: Option<&Path>,
    plugin_roots: &[(PathBuf, String)],
) -> Vec<WorkflowDef> {
    let mut by_id: BTreeMap<String, WorkflowDef> = BTreeMap::new();
    for def in builtin_workflows() {
        by_id.insert(def.id.clone(), def);
    }
    for def in load_dir_workflows(&home.join("workflows"), home, WorkflowSource::Global) {
        by_id.insert(def.id.clone(), def);
    }
    for (dir, plugin_name) in plugin_roots {
        for def in load_dir_workflows(&dir.join("workflows"), dir, WorkflowSource::Plugin(plugin_name.clone())) {
            by_id.insert(def.id.clone(), def);
        }
    }
    if let Some(ws) = trusted_workspace {
        for def in load_dir_workflows(&ws.join(".odg").join("workflows"), ws, WorkflowSource::Project) {
            by_id.insert(def.id.clone(), def);
        }
    }
    by_id.into_values().collect()
}
