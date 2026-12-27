import type { Envelope, WorkflowState } from "./types";

/**
 * Pure projection of declarative workflow state from durable session events (`WS-5`),
 * mirroring `odg_core::workflows::project_workflow`.
 */
export function foldWorkflow(events: Envelope[]): WorkflowState | null {
  let state: WorkflowState | null = null;
  for (const env of events) {
    if (env.type === "workflow/started") {
      state = {
        workflow_id: env.data.workflow_id,
        name: env.data.name,
        inputs: env.data.inputs ?? {},
        stages: env.data.stages.map((s) => ({
          id: s.id,
          title: s.title,
          status: "pending",
          session_id: null,
          summary: null,
          error: null,
        })),
        current_stage_index: 0,
        outcome: null,
      };
    } else if (env.type === "workflow/stage_updated" && state !== null) {
      const cur: WorkflowState = state;
      const idx = cur.stages.findIndex((s) => s.id === env.data.stage_id);
      if (idx >= 0) {
        const prev = cur.stages[idx];
        const nextStages = [...cur.stages];
        nextStages[idx] = {
          ...prev,
          status: env.data.status,
          session_id: env.data.session_id ?? prev.session_id,
          summary: env.data.summary ?? prev.summary,
          error: env.data.error ?? null,
        };
        state = {
          ...cur,
          stages: nextStages,
          current_stage_index: idx,
        };
      }
    } else if (env.type === "workflow/finished" && state !== null) {
      const cur: WorkflowState = state;
      state = {
        ...cur,
        outcome: env.data.outcome,
      };
    }
  }
  return state;
}
