//! Declarative multi-stage workflow orchestration IPC commands (`WS-5`).

use std::collections::BTreeMap;
use std::sync::Arc;

use odg_core::events::{Event, WorkflowOutcome, WorkflowStageSpec, WorkflowStageStatus};
use odg_core::llm::Llm;
use odg_core::policy::Mode;
use odg_core::workflows::{
    ERR_WORKFLOW_NOT_FOUND, WorkflowDef, WorkflowState, discover_workflows, project_workflow, render_stage_prompt,
};
use serde::{Deserialize, Serialize};
use tauri::State;

use crate::commands::sessions::{HandoffOptions, handoff_session_core};
use crate::state::{App, AppCore};

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct WorkflowAdvanceResult {
    pub state: WorkflowState,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub spawned_session_id: Option<String>,
}

pub fn list_workflows_blocking<L: Llm + 'static>(core: &AppCore<L>, session_id: Option<&str>) -> Vec<WorkflowDef> {
    let trusted_ws = core.trusted_workspace_for_session(session_id);
    let settings = core.settings.load();
    let discovered_plugins = odg_core::plugins::discover(Some(&core.home), trusted_ws.as_deref(), &settings.plugins);
    let plugin_roots: Vec<(std::path::PathBuf, String)> = discovered_plugins
        .into_iter()
        .filter(|p| p.enabled)
        .map(|p| (p.directory, p.manifest.name))
        .collect();
    discover_workflows(&core.home, trusted_ws.as_deref(), &plugin_roots)
}

#[tauri::command]
pub async fn list_workflows(app: State<'_, App>, session_id: Option<String>) -> Result<Vec<WorkflowDef>, String> {
    let core = app.0.clone();
    tokio::task::spawn_blocking(move || list_workflows_blocking(&core, session_id.as_deref()))
        .await
        .map_err(|e| e.to_string())
}

pub async fn start_workflow_core<L: Llm + 'static>(
    core: &Arc<AppCore<L>>,
    session_id: &str,
    workflow_id: &str,
    inputs: BTreeMap<String, String>,
) -> Result<WorkflowState, String> {
    let workflows = list_workflows_blocking(core, Some(session_id));
    let def = workflows
        .into_iter()
        .find(|w| w.id == workflow_id)
        .ok_or_else(|| format!("[{ERR_WORKFLOW_NOT_FOUND}] Workflow `{workflow_id}` not found"))?;
    odg_core::workflows::validate_workflow(&def)?;

    let mut resolved_inputs = BTreeMap::new();
    for spec in &def.inputs {
        let val = inputs
            .get(&spec.key)
            .cloned()
            .or_else(|| spec.default.clone())
            .unwrap_or_default();
        if spec.required && val.trim().is_empty() {
            return Err(format!("Workflow input `{}` is required", spec.label));
        }
        resolved_inputs.insert(spec.key.clone(), val);
    }

    let session = core.live(session_id).await?;
    let stage_specs: Vec<WorkflowStageSpec> = def
        .stages
        .iter()
        .map(|s| WorkflowStageSpec {
            id: s.id.clone(),
            title: s.title.clone(),
        })
        .collect();
    session.record_event(Event::WorkflowStarted {
        workflow_id: def.id.clone(),
        name: def.name.clone(),
        inputs: resolved_inputs.clone(),
        stages: stage_specs,
    })?;

    let first = &def.stages[0];
    let target_mode = if first.read_only { Mode::Plan } else { first.mode };
    let _ = session.set_mode(target_mode);
    session.record_event(Event::WorkflowStageUpdated {
        stage_id: first.id.clone(),
        status: WorkflowStageStatus::Running,
        session_id: Some(session.id().to_string()),
        summary: None,
        error: None,
    })?;

    let prompt = render_stage_prompt(&first.prompt, &resolved_inputs, None, None);
    session.send(prompt);

    project_workflow(&session.snapshot()).ok_or_else(|| "failed to project started workflow".to_string())
}

#[tauri::command]
pub async fn start_workflow(
    app: State<'_, App>,
    session_id: String,
    workflow_id: String,
    inputs: BTreeMap<String, String>,
) -> Result<WorkflowState, String> {
    start_workflow_core(&app.0, &session_id, &workflow_id, inputs).await
}

pub async fn advance_workflow_gate_core<L: Llm + 'static>(
    core: &Arc<AppCore<L>>,
    session_id: &str,
    action: &str,
    feedback: Option<String>,
) -> Result<WorkflowAdvanceResult, String> {
    let session = core.live(session_id).await?;
    let snapshot = session.snapshot();
    let current = project_workflow(&snapshot).ok_or("this session has no active workflow")?;
    if !current.is_active() {
        return Err("workflow is already finished".to_string());
    }

    let workflows = list_workflows_blocking(core, Some(session_id));
    let def = workflows
        .into_iter()
        .find(|w| w.id == current.workflow_id)
        .ok_or_else(|| {
            format!(
                "[{ERR_WORKFLOW_NOT_FOUND}] Workflow `{}` not found",
                current.workflow_id
            )
        })?;

    let cur_idx = current.current_stage_index;
    let cur_stage = def.stages.get(cur_idx).ok_or("workflow stage index out of bounds")?;

    match action {
        "abort" => {
            session.record_event(Event::WorkflowStageUpdated {
                stage_id: cur_stage.id.clone(),
                status: WorkflowStageStatus::Failed,
                session_id: Some(session.id().to_string()),
                summary: None,
                error: feedback.or_else(|| Some("Aborted by user".to_string())),
            })?;
            session.record_event(Event::WorkflowFinished {
                outcome: WorkflowOutcome::Aborted,
            })?;
            let state = project_workflow(&session.snapshot()).ok_or("workflow state missing")?;
            Ok(WorkflowAdvanceResult {
                state,
                spawned_session_id: None,
            })
        }
        "retry" => {
            let mode = if cur_stage.read_only {
                Mode::Plan
            } else {
                cur_stage.mode
            };
            let _ = session.set_mode(mode);
            session.record_event(Event::WorkflowStageUpdated {
                stage_id: cur_stage.id.clone(),
                status: WorkflowStageStatus::Running,
                session_id: Some(session.id().to_string()),
                summary: None,
                error: None,
            })?;
            let prompt = render_stage_prompt(&cur_stage.prompt, &current.inputs, None, feedback.as_deref());
            session.send(prompt);
            let state = project_workflow(&session.snapshot()).ok_or("workflow state missing")?;
            Ok(WorkflowAdvanceResult {
                state,
                spawned_session_id: None,
            })
        }
        "approve" | "skip" => {
            let status = if action == "skip" {
                WorkflowStageStatus::Skipped
            } else {
                WorkflowStageStatus::Passed
            };
            let (prior_summary, _) = odg_core::session::build_handoff_summary(&snapshot, None);
            session.record_event(Event::WorkflowStageUpdated {
                stage_id: cur_stage.id.clone(),
                status,
                session_id: Some(session.id().to_string()),
                summary: Some(prior_summary.chars().take(240).collect()),
                error: None,
            })?;

            let next_idx = cur_idx + 1;
            let Some(next_stage) = def.stages.get(next_idx) else {
                session.record_event(Event::WorkflowFinished {
                    outcome: WorkflowOutcome::Completed,
                })?;
                let state = project_workflow(&session.snapshot()).ok_or("workflow state missing")?;
                return Ok(WorkflowAdvanceResult {
                    state,
                    spawned_session_id: None,
                });
            };

            let prompt = render_stage_prompt(
                &next_stage.prompt,
                &current.inputs,
                Some(&prior_summary),
                feedback.as_deref(),
            );

            let spawned_session_id = if next_stage.fresh_session {
                let handed = handoff_session_core(
                    core,
                    session_id,
                    HandoffOptions {
                        target_provider: next_stage.provider.clone(),
                        target_model: next_stage.model.clone(),
                        target_mode: Some(if next_stage.read_only {
                            Mode::Plan
                        } else {
                            next_stage.mode
                        }),
                        target_role: next_stage.role.clone(),
                        read_only: next_stage.read_only,
                        new_worktree: false,
                        include_git_diff: true,
                        note: feedback.clone(),
                        title: Some(format!("[{}] {}", next_stage.title, def.name)),
                    },
                )
                .await?;
                let child_id = handed.item.summary.id.clone();
                if let Ok(child_live) = core.live(&child_id).await {
                    child_live.send(prompt);
                }
                session.record_event(Event::WorkflowStageUpdated {
                    stage_id: next_stage.id.clone(),
                    status: WorkflowStageStatus::Running,
                    session_id: Some(child_id.clone()),
                    summary: None,
                    error: None,
                })?;
                Some(child_id)
            } else {
                let mode = if next_stage.read_only {
                    Mode::Plan
                } else {
                    next_stage.mode
                };
                let _ = session.set_mode(mode);
                session.record_event(Event::WorkflowStageUpdated {
                    stage_id: next_stage.id.clone(),
                    status: WorkflowStageStatus::Running,
                    session_id: Some(session.id().to_string()),
                    summary: None,
                    error: None,
                })?;
                session.send(prompt);
                None
            };

            let state = project_workflow(&session.snapshot()).ok_or("workflow state missing")?;
            Ok(WorkflowAdvanceResult {
                state,
                spawned_session_id,
            })
        }
        other => Err(format!("unknown workflow gate action `{other}`")),
    }
}

#[tauri::command]
pub async fn advance_workflow_gate(
    app: State<'_, App>,
    session_id: String,
    action: String,
    feedback: Option<String>,
) -> Result<WorkflowAdvanceResult, String> {
    advance_workflow_gate_core(&app.0, &session_id, &action, feedback).await
}
