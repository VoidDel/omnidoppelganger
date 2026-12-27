//! Pure append-only state projection for declarative multi-stage workflows (`WS-5`).

use std::collections::BTreeMap;

use serde::{Deserialize, Serialize};

use crate::events::{Envelope, Event, WorkflowOutcome, WorkflowStageSpec, WorkflowStageStatus};

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct WorkflowStageState {
    pub id: String,
    pub title: String,
    pub status: WorkflowStageStatus,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub session_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub summary: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct WorkflowState {
    pub workflow_id: String,
    pub name: String,
    pub inputs: BTreeMap<String, String>,
    pub stages: Vec<WorkflowStageState>,
    pub current_stage_index: usize,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub outcome: Option<WorkflowOutcome>,
}

impl WorkflowState {
    pub fn is_active(&self) -> bool {
        self.outcome.is_none()
    }

    pub fn current_stage(&self) -> Option<&WorkflowStageState> {
        self.stages.get(self.current_stage_index)
    }
}

/// Purely project the latest workflow state from a session's event log (`session.v1.jsonl`).
/// Because state is derived purely from append-only events, restarting the app restores exact progress.
pub fn project_workflow(events: &[Envelope]) -> Option<WorkflowState> {
    let mut state: Option<WorkflowState> = None;

    for env in events {
        match &env.event {
            Event::WorkflowStarted {
                workflow_id,
                name,
                inputs,
                stages,
            } => {
                let stage_states = stages
                    .iter()
                    .map(|s: &WorkflowStageSpec| WorkflowStageState {
                        id: s.id.clone(),
                        title: s.title.clone(),
                        status: WorkflowStageStatus::Pending,
                        session_id: None,
                        summary: None,
                        error: None,
                    })
                    .collect();
                state = Some(WorkflowState {
                    workflow_id: workflow_id.clone(),
                    name: name.clone(),
                    inputs: inputs.clone(),
                    stages: stage_states,
                    current_stage_index: 0,
                    outcome: None,
                });
            }
            Event::WorkflowStageUpdated {
                stage_id,
                status,
                session_id,
                summary,
                error,
            } => {
                if let Some(st) = state.as_mut()
                    && let Some(idx) = st.stages.iter().position(|s| s.id == *stage_id)
                {
                    st.stages[idx].status = *status;
                    if session_id.is_some() {
                        st.stages[idx].session_id = session_id.clone();
                    }
                    if summary.is_some() {
                        st.stages[idx].summary = summary.clone();
                    }
                    st.stages[idx].error = error.clone();
                    st.current_stage_index = idx;
                }
            }
            Event::WorkflowFinished { outcome } => {
                if let Some(st) = state.as_mut() {
                    st.outcome = Some(*outcome);
                }
            }
            _ => {}
        }
    }

    state
}
