import "../styles/studio.css";
import { useState } from "react";
import { useI18n } from "../i18n";
import { api } from "../lib/api";
import type { Status, WorkflowState } from "../lib/types";

export interface WorkflowTimelineProps {
  sessionId: string;
  workflow: WorkflowState;
  status: Status;
  onOpenSession: (id: string) => void;
  onError: (err: unknown) => void;
}

export function WorkflowTimeline({ sessionId, workflow, status, onOpenSession, onError }: WorkflowTimelineProps) {
  const { t } = useI18n();
  const [feedback, setFeedback] = useState("");
  const [busy, setBusy] = useState(false);

  const active = !workflow.outcome;
  const canGate = active && status === "idle";

  const advance = async (action: "approve" | "retry" | "skip" | "abort") => {
    if (busy) return;
    setBusy(true);
    try {
      const res = await api.advanceWorkflowGate(sessionId, action, feedback.trim() || null);
      setFeedback("");
      if (res.spawned_session_id) {
        onOpenSession(res.spawned_session_id);
      }
    } catch (err) {
      onError(err);
    } finally {
      setBusy(false);
    }
  };

  return (
    <section className="workflow-banner" aria-label={workflow.name}>
      <div className="workflow-banner-head">
        <strong>{workflow.name}</strong>
        {workflow.outcome && (
          <span className={`board-status-pill ${workflow.outcome === "completed" ? "running" : "waiting_approval"}`}>
            {workflow.outcome === "completed" ? t("workflow.completed") : t("workflow.aborted")}
          </span>
        )}
      </div>

      <ol className="workflow-steps">
        {workflow.stages.map((stage, idx) => (
          <li
            key={stage.id}
            className={[
              "workflow-step",
              stage.status,
              idx === workflow.current_stage_index && active && "current",
            ]
              .filter(Boolean)
              .join(" ")}
          >
            <span className="workflow-step-index">{idx + 1}</span>
            <span className="workflow-step-title">{stage.title}</span>
          </li>
        ))}
      </ol>

      {canGate && (
        <div className="workflow-gate">
          <input
            className="input"
            value={feedback}
            placeholder={t("workflow.feedbackPlaceholder")}
            aria-label={t("workflow.feedbackPlaceholder")}
            onChange={(e) => setFeedback(e.target.value)}
          />
          <div className="workflow-gate-acts">
            <button type="button" className="button small primary" disabled={busy} onClick={() => void advance("approve")}>
              {t("workflow.approveNext")}
            </button>
            <button type="button" className="button small outline" disabled={busy} onClick={() => void advance("retry")}>
              {t("workflow.retryStage")}
            </button>
            <button type="button" className="button small outline" disabled={busy} onClick={() => void advance("skip")}>
              {t("workflow.skipStage")}
            </button>
            <button type="button" className="button small danger" disabled={busy} onClick={() => void advance("abort")}>
              {t("workflow.abort")}
            </button>
          </div>
        </div>
      )}
    </section>
  );
}
