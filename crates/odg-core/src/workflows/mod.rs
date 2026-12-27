//! Declarative multi-stage workflows (`WS-5`): schema validation, discovery, and event-sourced projection.

pub mod schema;
pub mod state;

pub use schema::{
    ERR_WORKFLOW_BYPASS_FORBIDDEN, ERR_WORKFLOW_INVALID, ERR_WORKFLOW_NOT_FOUND, WorkflowDef, WorkflowGate,
    WorkflowInput, WorkflowSource, WorkflowStage, builtin_workflows, discover_workflows, preview_plugin_workflows,
    render_stage_prompt, validate_workflow,
};
pub use state::{WorkflowStageState, WorkflowState, project_workflow};

#[cfg(test)]
mod tests {
    use super::*;
    use crate::events::{Envelope, Event, WorkflowOutcome, WorkflowStageSpec, WorkflowStageStatus};
    use crate::policy::Mode;
    use std::collections::BTreeMap;

    #[test]
    fn wfl_01_validates_builtins_and_rejects_bypass_mode() {
        for def in builtin_workflows() {
            validate_workflow(&def).unwrap_or_else(|e| panic!("builtin {} invalid: {e}", def.id));
        }

        let mut bad = builtin_workflows().remove(0);
        bad.stages[0].mode = Mode::Bypass;
        let err = validate_workflow(&bad).unwrap_err();
        assert!(err.contains(ERR_WORKFLOW_BYPASS_FORBIDDEN), "unexpected error: {err}");
    }

    #[test]
    fn wfl_02_withholds_project_workflows_until_workspace_is_trusted() {
        let home = tempfile::tempdir().unwrap();
        let ws = tempfile::tempdir().unwrap();
        let proj_dir = ws.path().join(".odg").join("workflows");
        std::fs::create_dir_all(&proj_dir).unwrap();
        let custom = serde_json::json!({
            "schema_version": 1,
            "id": "proj-deploy",
            "name": "Project Deploy Check",
            "stages": [
                { "id": "s1", "title": "Check", "mode": "plan", "read_only": true, "prompt": "Check release" }
            ]
        });
        std::fs::write(proj_dir.join("proj-deploy.json"), custom.to_string()).unwrap();

        let untrusted = discover_workflows(home.path(), None, &[]);
        assert!(!untrusted.iter().any(|w| w.id == "proj-deploy"));

        let trusted = discover_workflows(home.path(), Some(ws.path()), &[]);
        assert!(
            trusted
                .iter()
                .any(|w| w.id == "proj-deploy" && w.source == Some(WorkflowSource::Project))
        );
    }

    #[test]
    fn wfl_04_projects_state_across_restart_and_gate_transitions() {
        let env = |seq: u64, event: Event| Envelope {
            seq,
            ts: "2026-12-27T00:00:00Z".into(),
            event,
        };
        let events = vec![
            env(
                1,
                Event::WorkflowStarted {
                    workflow_id: "feature-dev-review".into(),
                    name: "Feature Dev".into(),
                    inputs: BTreeMap::from([("goal".into(), "add metrics".into())]),
                    stages: vec![
                        WorkflowStageSpec {
                            id: "plan".into(),
                            title: "Plan".into(),
                        },
                        WorkflowStageSpec {
                            id: "implement".into(),
                            title: "Implement".into(),
                        },
                    ],
                },
            ),
            env(
                2,
                Event::WorkflowStageUpdated {
                    stage_id: "plan".into(),
                    status: WorkflowStageStatus::WaitingGate,
                    session_id: Some("sess-1".into()),
                    summary: Some("Plan ready".into()),
                    error: None,
                },
            ),
        ];
        let projected = project_workflow(&events).unwrap();
        assert!(projected.is_active());
        assert_eq!(projected.current_stage_index, 0);
        assert_eq!(projected.stages[0].status, WorkflowStageStatus::WaitingGate);
        assert_eq!(projected.stages[1].status, WorkflowStageStatus::Pending);

        let mut finished = events;
        finished.push(env(
            3,
            Event::WorkflowFinished {
                outcome: WorkflowOutcome::Completed,
            },
        ));
        let done = project_workflow(&finished).unwrap();
        assert!(!done.is_active());
        assert_eq!(done.outcome, Some(WorkflowOutcome::Completed));
    }
}
