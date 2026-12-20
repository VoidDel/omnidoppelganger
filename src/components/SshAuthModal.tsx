import "../styles/pages.css";
import { useState } from "react";
import { useI18n } from "../i18n";
import { api } from "../lib/api";
import type { SshAuthPrompt } from "../lib/types";
import { FormDialog } from "./FormDialog";

export interface SshAuthModalProps {
  prompt: SshAuthPrompt;
  onResolved: (promptId: string) => void;
}

export function SshAuthModal({ prompt, onResolved }: SshAuthModalProps) {
  const { t } = useI18n();
  const [secret, setSecret] = useState("");
  const [submitting, setSubmitting] = useState(false);

  const isYesNoPrompt = prompt.echo && /\(yes\/no/i.test(prompt.prompt);

  const respond = async (approved: boolean, value: string) => {
    if (submitting) return;
    setSubmitting(true);
    try {
      await api.resolveSshAuth(prompt.id, { approved, value });
    } finally {
      onResolved(prompt.id);
    }
  };

  return (
    <FormDialog
      seal={t("sshAuth.seal")}
      title={prompt.echo ? t("sshAuth.titleConfirm") : t("sshAuth.titleSecret")}
      onSubmit={() => {
        const val = isYesNoPrompt && !secret.trim() ? "yes" : secret;
        void respond(true, val);
      }}
      onClose={() => {
        if (!submitting) {
          void api.resolveSshAuth(prompt.id, { approved: false, value: "" });
          onResolved(prompt.id);
        }
      }}
      actions={() => (
        <>
          <button
            type="button"
            className="button solid"
            disabled={submitting}
            onClick={() => {
              const val = isYesNoPrompt && !secret.trim() ? "yes" : secret;
              void respond(true, val);
            }}
          >
            {isYesNoPrompt ? t("sshAuth.approveBtn") : t("sshAuth.submitBtn")}
          </button>
          <span className="form-dialog-end">
            <button
              type="button"
              className="button text"
              disabled={submitting}
              onClick={() => void respond(false, "")}
            >
              {t("sshAuth.cancelBtn")}
            </button>
          </span>
        </>
      )}
    >
      <div className="ssh-auth-body">
        <p className="muted mono">{t("sshAuth.hostLabel", { host: prompt.destination })}</p>
        <pre className="ssh-auth-prompt mono">{prompt.prompt}</pre>
        {!isYesNoPrompt && (
          <input
            aria-label={prompt.prompt}
            className="input mono"
            type={prompt.echo ? "text" : "password"}
            autoComplete="off"
            placeholder={t("sshAuth.inputPlaceholder")}
            value={secret}
            onChange={(e) => setSecret(e.target.value)}
          />
        )}
      </div>
    </FormDialog>
  );
}
