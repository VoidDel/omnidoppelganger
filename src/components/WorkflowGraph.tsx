import { useEffect, useState } from "react";
import { useI18n } from "../i18n";
import { modeOf } from "../lib/modes";
import type { WorkflowOutcome, WorkflowStage, WorkflowStageState, WorkflowStageStatus } from "../lib/types";
import { Icon } from "./Icon";

interface PreviewProps {
  variant: "preview";
  stages: WorkflowStage[];
  useWorktree?: boolean;
}

interface LiveProps {
  variant: "live";
  stages: WorkflowStageState[];
  currentIndex: number;
  active: boolean;
  outcome?: WorkflowOutcome | null;
  onOpenSession?: (id: string) => void;
}

export type WorkflowGraphProps = PreviewProps | LiveProps;

function statusLabelOf(status: WorkflowStageStatus, t: ReturnType<typeof useI18n>["t"]): string {
  switch (status) {
    case "running":
      return t("wf.statusRunning");
    case "waiting_gate":
      return t("wf.statusWaiting");
    case "passed":
      return t("wf.statusPassed");
    case "failed":
      return t("wf.statusFailed");
    case "skipped":
      return t("wf.statusSkipped");
    default:
      return t("wf.statusPending");
  }
}

function EdgeArrow({ gate, waiting }: { gate?: "auto" | "human_approval"; waiting?: boolean }) {
  const { t } = useI18n();
  return (
    <div className={`wf-edge ${gate === "human_approval" || waiting ? "gated" : ""}`} aria-hidden="true">
      <span className="wf-edge-line" />
      {gate && (
        <span className={`wf-edge-gate ${gate === "human_approval" ? "human" : "auto"}`}>
          {gate === "human_approval" ? `◆ ${t("wf.gateHuman")}` : t("wf.gateAuto")}
        </span>
      )}
      {!gate && waiting && <span className="wf-edge-gate human">◆ {t("wf.gateHuman")}</span>}
      <svg className="wf-edge-arrow" width="10" height="10" viewBox="0 0 10 10">
        <path d="M1 1.5L8.5 5L1 8.5Z" fill="currentColor" />
      </svg>
    </div>
  );
}

export function WorkflowGraph(props: WorkflowGraphProps) {
  const { locale, t } = useI18n();
  const [selectedId, setSelectedId] = useState<string | null>(null);

  const stageKey = props.stages.map((s) => s.id).join("|");
  useEffect(() => {
    setSelectedId((cur) => (cur && props.stages.some((s) => s.id === cur) ? cur : null));
  }, [stageKey, props.stages]);

  const toggleSelect = (id: string) => setSelectedId((cur) => (cur === id ? null : id));

  if (props.variant === "preview") {
    const selected = props.stages.find((s) => s.id === selectedId) ?? null;
    return (
      <div className="wf-graph-wrap">
        <div className="wf-canvas" role="list" aria-label={t("workflow.title")}>
          <div className="wf-terminal start" role="listitem">
            <span className="wf-terminal-dot" aria-hidden="true" />
            <span>{t("wf.startNode")}</span>
            {props.useWorktree && <span className="wf-mini-chip worktree">{t("wf.worktreeBadge")}</span>}
          </div>

          {props.stages.map((stage, idx) => {
            const selectedNow = selected?.id === stage.id;
            const modeMeta = modeOf(stage.mode, locale);
            return (
              <div key={stage.id} className="wf-stage-slot" role="listitem">
                <EdgeArrow gate={idx > 0 ? props.stages[idx - 1].gate : undefined} />
                <button
                  type="button"
                  className={`wf-node preview ${selectedNow ? "selected" : ""}`}
                  aria-pressed={selectedNow}
                  onClick={() => toggleSelect(stage.id)}
                >
                  <div className="wf-node-head">
                    <span className="wf-node-num mono">{idx + 1}</span>
                    <strong className="wf-node-title">{stage.title}</strong>
                  </div>
                  <div className="wf-node-meta">
                    <span className="wf-mini-chip">{modeMeta.name}</span>
                    {stage.read_only && <span className="wf-mini-chip">{t("wf.readOnly")}</span>}
                    {stage.fresh_session && <span className="wf-mini-chip">{t("wf.freshSession")}</span>}
                  </div>
                </button>
              </div>
            );
          })}

          <EdgeArrow gate={props.stages.length > 0 ? props.stages[props.stages.length - 1].gate : undefined} />
          <div className="wf-terminal end" role="listitem">
            <span className="wf-terminal-dot" aria-hidden="true" />
            <span>{t("wf.endNode")}</span>
          </div>
        </div>

        {selected ? (
          <div className="wf-inspector">
            <div className="wf-inspector-head">
              <strong>{selected.title}</strong>
              <div className="wf-inspector-badges">
                <span className="wf-mini-chip">
                  {t("wf.modeLabel")}: {modeOf(selected.mode, locale).name}
                </span>
                <span className={`wf-mini-chip ${selected.gate === "human_approval" ? "human" : ""}`}>
                  {t("wf.gateLabel")}: {selected.gate === "human_approval" ? t("wf.gateHuman") : t("wf.gateAuto")}
                </span>
                {selected.read_only && <span className="wf-mini-chip">{t("wf.readOnly")}</span>}
                {selected.fresh_session && <span className="wf-mini-chip">{t("wf.freshSession")}</span>}
                {selected.role && <span className="wf-mini-chip mono">{selected.role}</span>}
                {selected.model && <span className="wf-mini-chip mono">{selected.model}</span>}
              </div>
            </div>
            <div className="wf-prompt-box">
              <span className="wf-prompt-label">{t("wf.promptLabel")}</span>
              <pre className="wf-prompt-pre mono">{selected.prompt}</pre>
            </div>
          </div>
        ) : (
          <p className="wf-inspect-hint muted">{t("wf.inspectHint")}</p>
        )}
      </div>
    );
  }

  const selectedLive = props.stages.find((s) => s.id === selectedId) ?? null;

  return (
    <div className="wf-graph-wrap live">
      <div className="wf-canvas compact" role="list" aria-label={t("workflow.title")}>
        <div className="wf-terminal start" role="listitem">
          <span className="wf-terminal-dot" aria-hidden="true" />
          <span>{t("wf.startNode")}</span>
        </div>

        {props.stages.map((stage, idx) => {
          const isCurrent = idx === props.currentIndex && props.active;
          const selectedNow = selectedLive?.id === stage.id;
          return (
            <div key={stage.id} className="wf-stage-slot" role="listitem">
              <EdgeArrow waiting={idx > 0 && props.stages[idx - 1].status === "waiting_gate"} />
              <button
                type="button"
                className={[
                  "wf-node",
                  "live",
                  stage.status,
                  isCurrent && "current",
                  selectedNow && "selected",
                ]
                  .filter(Boolean)
                  .join(" ")}
                aria-pressed={selectedNow}
                onClick={() => toggleSelect(stage.id)}
              >
                <div className="wf-node-head">
                  <span className="wf-node-num mono">
                    {stage.status === "passed" ? <Icon name="check-lg" size={10} /> : idx + 1}
                  </span>
                  <strong className="wf-node-title">{stage.title}</strong>
                </div>
                <span className="wf-node-status">{statusLabelOf(stage.status, t)}</span>
              </button>
            </div>
          );
        })}

        <EdgeArrow waiting={props.stages.length > 0 && props.stages[props.stages.length - 1].status === "waiting_gate"} />
        <div
          className={`wf-terminal end ${props.outcome === "completed" ? "completed" : props.outcome === "aborted" ? "aborted" : ""}`}
          role="listitem"
        >
          <span className="wf-terminal-dot" aria-hidden="true" />
          <span>{t("wf.endNode")}</span>
        </div>
      </div>

      {selectedLive && (
        <div className="wf-inspector compact">
          <div className="wf-inspector-head">
            <strong>{selectedLive.title}</strong>
            <div className="wf-inspector-badges">
              <span className="wf-mini-chip">{statusLabelOf(selectedLive.status, t)}</span>
              {selectedLive.session_id && props.onOpenSession && (
                <button
                  type="button"
                  className="button outline small"
                  onClick={() => props.onOpenSession?.(selectedLive.session_id!)}
                >
                  <Icon name="box-arrow-up-right" size={11} />
                  {t("wf.openStageSession")}
                </button>
              )}
            </div>
          </div>
          {selectedLive.summary && (
            <div className="wf-live-note">
              <span className="wf-prompt-label">{t("wf.stageSummary")}</span>
              <p>{selectedLive.summary}</p>
            </div>
          )}
          {selectedLive.error && (
            <div className="wf-live-note error">
              <span className="wf-prompt-label">{t("wf.stageError")}</span>
              <p>{selectedLive.error}</p>
            </div>
          )}
        </div>
      )}
    </div>
  );
}
