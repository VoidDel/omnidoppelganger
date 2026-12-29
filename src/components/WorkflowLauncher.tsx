import "../styles/studio.css";
import { useEffect, useState } from "react";
import { useI18n } from "../i18n";
import { api } from "../lib/api";
import type { WorkflowDef } from "../lib/types";
import { Icon } from "./Icon";

export interface WorkflowLauncherProps {
  sessionId: string;
  onStarted: () => void;
  onClose: () => void;
  onError: (err: unknown) => void;
}

export function WorkflowLauncher({ sessionId, onStarted, onClose, onError }: WorkflowLauncherProps) {
  const { locale, t } = useI18n();
  const [defs, setDefs] = useState<WorkflowDef[]>([]);
  const [selectedId, setSelectedId] = useState<string>("");
  const [inputs, setInputs] = useState<Record<string, string>>({});
  const [submitting, setSubmitting] = useState(false);

  useEffect(() => {
    api
      .listWorkflows(sessionId)
      .then((list) => {
        setDefs(list);
        if (list.length > 0) {
          setSelectedId(list[0].id);
          const defaults: Record<string, string> = {};
          for (const inp of list[0].inputs) {
            if (inp.default) defaults[inp.key] = inp.default;
          }
          setInputs(defaults);
        }
      })
      .catch(onError);
  }, [sessionId, onError]);

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        onClose();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);

  const current = defs.find((d) => d.id === selectedId) ?? null;

  const selectWorkflow = (def: WorkflowDef) => {
    setSelectedId(def.id);
    const defaults: Record<string, string> = {};
    for (const inp of def.inputs) {
      if (inp.default) defaults[inp.key] = inp.default;
    }
    setInputs(defaults);
  };

  const handleSubmit = async (event: React.FormEvent) => {
    event.preventDefault();
    if (!current || submitting) return;
    setSubmitting(true);
    try {
      await api.startWorkflow(sessionId, current.id, inputs);
      onStarted();
      onClose();
    } catch (err) {
      onError(err);
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div className="modal-scrim" role="presentation" onClick={onClose}>
      <dialog open className="handoff-modal" aria-label={t("workflow.title")} onClick={(e) => e.stopPropagation()}>
        <header className="handoff-head">
          <span className="seal" aria-hidden="true">
            {locale === "en" ? "WF" : "流"}
          </span>
          <h2>{t("workflow.title")}</h2>
          <button type="button" className="icon-button small" aria-label={t("workflow.cancelBtn")} onClick={onClose}>
            <Icon name="x-lg" size={13} />
          </button>
        </header>

        <div className="handoff-body">
          {defs.length === 0 ? (
          <p className="muted">{t("workflow.empty")}</p>
        ) : (
          <form className="handoff-form" onSubmit={handleSubmit}>
            <div className="handoff-presets">
              {defs.map((def) => (
                <button
                  key={def.id}
                  type="button"
                  className={`button small ${def.id === selectedId ? "primary" : "outline"}`}
                  onClick={() => selectWorkflow(def)}
                >
                  {def.name}
                </button>
              ))}
            </div>
            {current && (
              <>
                <p className="muted">{current.description}</p>
                <ol className="workflow-steps">
                  {current.stages.map((s, idx) => (
                    <li key={s.id} className="workflow-step pending">
                      <span className="workflow-step-index">{idx + 1}</span>
                      <span className="workflow-step-title">{s.title}</span>
                    </li>
                  ))}
                </ol>
                {current.inputs.map((inp) => (
                  <label key={inp.key}>
                    <span>
                      {inp.label}
                      {inp.required ? " *" : ""}
                    </span>
                    <input
                      className="input"
                      required={inp.required}
                      value={inputs[inp.key] ?? ""}
                      onChange={(e) => setInputs((prev) => ({ ...prev, [inp.key]: e.target.value }))}
                    />
                  </label>
                ))}
              </>
            )}
            <footer className="handoff-foot">
              <button type="button" className="button small outline" onClick={onClose}>
                {t("workflow.cancelBtn")}
              </button>
              <button type="submit" className="button small primary" disabled={!current || submitting}>
                {t("workflow.launchBtn")}
              </button>
            </footer>
          </form>
        )}
        </div>
      </dialog>
    </div>
  );
}
