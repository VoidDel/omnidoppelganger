import "../styles/studio.css";
import { useEffect, useState } from "react";
import { useI18n } from "../i18n";
import { api } from "../lib/api";
import type { HandoffOptions, Provider, SessionItem, SessionView } from "../lib/types";
import { Icon } from "./Icon";

export interface HandoffModalProps {
  session: SessionItem;
  providers: Provider[];
  onHandedOff: (view: SessionView) => void;
  onClose: () => void;
  onError: (err: unknown) => void;
}

export function HandoffModal({ session, providers, onHandedOff, onClose, onError }: HandoffModalProps) {
  const { locale, t } = useI18n();
  const [provider, setProvider] = useState(session.provider);
  const [model, setModel] = useState(session.model);
  const [role, setRole] = useState("@reviewer");
  const [readOnly, setReadOnly] = useState(true);
  const [newWorktree, setNewWorktree] = useState(false);
  const [includeGitDiff, setIncludeGitDiff] = useState(true);
  const [note, setNote] = useState("");
  const [submitting, setSubmitting] = useState(false);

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

  const applyPreset = (preset: "review" | "continue" | "worktree") => {
    if (preset === "review") {
      setRole("@reviewer");
      setReadOnly(true);
      setNewWorktree(false);
      setIncludeGitDiff(true);
    } else if (preset === "continue") {
      setRole("");
      setReadOnly(false);
      setNewWorktree(false);
      setIncludeGitDiff(true);
    } else {
      setRole("");
      setReadOnly(false);
      setNewWorktree(true);
      setIncludeGitDiff(false);
    }
  };

  const handleSubmit = async (event: React.FormEvent) => {
    event.preventDefault();
    if (submitting) return;
    setSubmitting(true);
    const options: HandoffOptions = {
      target_provider: provider,
      target_model: model.trim() || session.model,
      target_role: role.trim() || null,
      read_only: readOnly,
      new_worktree: newWorktree,
      include_git_diff: includeGitDiff,
      note: note.trim() || null,
    };
    try {
      const view = await api.handoffSession(session.id, options);
      onHandedOff(view);
      onClose();
    } catch (err) {
      onError(err);
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div className="modal-scrim" role="presentation" onClick={onClose}>
      <dialog open className="handoff-modal" aria-label={t("handoff.title")} onClick={(e) => e.stopPropagation()}>
        <header className="handoff-head">
          <span className="seal" aria-hidden="true">
            {locale === "en" ? "HO" : "交"}
          </span>
          <h2>{t("handoff.title")}</h2>
          <button type="button" className="icon-button small" aria-label={t("handoff.cancelBtn")} onClick={onClose}>
            <Icon name="x-lg" size={13} />
          </button>
        </header>

        <div className="handoff-body">
          <div className="handoff-presets">
          <button type="button" className="button small outline" onClick={() => applyPreset("review")}>
            {t("handoff.presetReview")}
          </button>
          <button type="button" className="button small outline" onClick={() => applyPreset("continue")}>
            {t("handoff.presetContinue")}
          </button>
          <button type="button" className="button small outline" onClick={() => applyPreset("worktree")}>
            {t("handoff.presetWorktree")}
          </button>
        </div>

        <form className="handoff-form" onSubmit={handleSubmit}>
          <label>
            <span>{t("handoff.roleLabel")}</span>
            <input className="input" value={role} onChange={(e) => setRole(e.target.value)} />
          </label>
          <div className="handoff-row">
            <label>
              <span>{t("handoff.providerLabel")}</span>
              <select
                className="input"
                value={provider}
                onChange={(e) => {
                  const nextProv = e.target.value;
                  setProvider(nextProv);
                  const found = providers.find((p) => p.id === nextProv);
                  if (found && found.models.length > 0) {
                    setModel(found.models[0][0]);
                  }
                }}
              >
                {providers.map((p) => (
                  <option key={p.id} value={p.id}>
                    {p.name}
                  </option>
                ))}
              </select>
            </label>
            <label>
              <span>{t("handoff.modelLabel")}</span>
              <input className="input mono" value={model} onChange={(e) => setModel(e.target.value)} />
            </label>
          </div>
          <label className="handoff-check">
            <input type="checkbox" checked={readOnly} onChange={(e) => setReadOnly(e.target.checked)} />
            <span>{t("handoff.readOnlyCheck")}</span>
          </label>
          <label className="handoff-check">
            <input type="checkbox" checked={newWorktree} onChange={(e) => setNewWorktree(e.target.checked)} />
            <span>{t("handoff.worktreeCheck")}</span>
          </label>
          <label className="handoff-check">
            <input type="checkbox" checked={includeGitDiff} onChange={(e) => setIncludeGitDiff(e.target.checked)} />
            <span>{t("handoff.diffCheck")}</span>
          </label>
          <label>
            <span>{t("handoff.noteLabel")}</span>
            <textarea
              className="input"
              rows={3}
              value={note}
              placeholder={t("handoff.notePlaceholder")}
              onChange={(e) => setNote(e.target.value)}
            />
          </label>
          <footer className="handoff-foot">
            <button type="button" className="button small outline" onClick={onClose}>
              {t("handoff.cancelBtn")}
            </button>
            <button type="submit" className="button small primary" disabled={submitting}>
              {t("handoff.submitBtn")}
            </button>
          </footer>
        </form>
        </div>
      </dialog>
    </div>
  );
}
