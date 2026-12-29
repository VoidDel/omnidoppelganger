import "../styles/studio.css";
import { useCallback, useEffect, useState } from "react";
import { useI18n } from "../i18n";
import { api } from "../lib/api";
import type { AcpAgentConfig, AcpAgentStatus } from "../lib/types";

export interface AcpSettingsSectionProps {
  onChanged?: () => void;
  onError?: (err: unknown) => void;
}

export function AcpSettingsSection({ onChanged, onError }: AcpSettingsSectionProps) {
  const { t } = useI18n();
  const [agents, setAgents] = useState<AcpAgentStatus[]>([]);
  const [loading, setLoading] = useState(false);
  const [localError, setLocalError] = useState<string | null>(null);
  const [testingId, setTestingId] = useState<string | null>(null);
  const [testResult, setTestResult] = useState<Record<string, string>>({});
  const [adding, setAdding] = useState(false);
  const [form, setForm] = useState({ id: "", name: "", command: "", args: "", description: "" });

  const reportError = useCallback(
    (err: unknown) => {
      if (onError) onError(err);
      else setLocalError(String(err));
    },
    [onError],
  );

  const refresh = useCallback(() => {
    setLoading(true);
    api
      .listAcpAgents()
      .then((list) => {
        if (Array.isArray(list)) setAgents(list);
        setLocalError(null);
      })
      .catch((err) => {
        if (onError) onError(err);
      })
      .finally(() => setLoading(false));
  }, [onError]);

  useEffect(() => {
    refresh();
  }, [refresh]);

  const toggleAgent = async (item: AcpAgentStatus) => {
    const next: AcpAgentConfig = {
      id: item.id,
      name: item.name,
      command: item.command,
      args: item.args,
      env: item.env,
      enabled: !item.enabled,
      description: item.description,
    };
    try {
      const updated = await api.saveAcpAgent(next);
      setAgents(updated);
      onChanged?.();
    } catch (err) {
      reportError(err);
    }
  };

  const testAgent = async (item: AcpAgentStatus) => {
    setTestingId(item.id);
    try {
      const caps = await api.testAcpAgent({
        id: item.id,
        name: item.name,
        command: item.command,
        args: item.args,
        env: item.env,
        enabled: item.enabled,
        description: item.description,
      });
      const info = caps.agentInfo?.name
        ? `${caps.agentInfo.name}${caps.agentInfo.version ? ` ${caps.agentInfo.version}` : ""}`
        : "ACP";
      setTestResult((prev) => ({ ...prev, [item.id]: t("acp.testOk", { info }) }));
    } catch (err) {
      setTestResult((prev) => ({ ...prev, [item.id]: String(err) }));
    } finally {
      setTestingId(null);
    }
  };

  const removeCustom = async (id: string) => {
    try {
      const updated = await api.removeAcpAgent(id);
      setAgents(updated);
      onChanged?.();
    } catch (err) {
      reportError(err);
    }
  };

  const submitCustom = async (event: React.FormEvent) => {
    event.preventDefault();
    const args = form.args
      .trim()
      .split(/\s+/)
      .filter(Boolean);
    try {
      const updated = await api.saveAcpAgent({
        id: form.id.trim(),
        name: form.name.trim() || form.id.trim(),
        command: form.command.trim(),
        args,
        env: {},
        enabled: true,
        description: form.description.trim(),
      });
      setAgents(updated);
      setAdding(false);
      setForm({ id: "", name: "", command: "", args: "", description: "" });
      onChanged?.();
    } catch (err) {
      reportError(err);
    }
  };

  return (
    <section className="settings-section acp-section">
      <div className="section-head">
        <div>
          <h2>{t("acp.heading")}</h2>
          <p className="muted">{t("acp.lead")}</p>
        </div>
        <div className="studio-line">
          <button type="button" className="button small outline" disabled={loading} onClick={refresh}>
            {t("acp.detectBtn")}
          </button>
          <button type="button" className="button small primary" onClick={() => setAdding((v) => !v)}>
            {t("acp.addCustomBtn")}
          </button>
        </div>
      </div>

      {adding && (
        <form className="acp-form" onSubmit={submitCustom}>
          <label>
            <span>{t("acp.idLabel")}</span>
            <input
              className="input"
              required
              value={form.id}
              placeholder="my-acp-agent"
              onChange={(e) => setForm((f) => ({ ...f, id: e.target.value }))}
            />
          </label>
          <label>
            <span>{t("acp.nameLabel")}</span>
            <input
              className="input"
              value={form.name}
              placeholder="My Agent (ACP)"
              onChange={(e) => setForm((f) => ({ ...f, name: e.target.value }))}
            />
          </label>
          <label>
            <span>{t("acp.commandLabel")}</span>
            <input
              className="input mono"
              required
              value={form.command}
              placeholder="opencode"
              onChange={(e) => setForm((f) => ({ ...f, command: e.target.value }))}
            />
          </label>
          <label>
            <span>{t("acp.argsLabel")}</span>
            <input
              className="input mono"
              value={form.args}
              placeholder="acp"
              onChange={(e) => setForm((f) => ({ ...f, args: e.target.value }))}
            />
          </label>
          <label>
            <span>{t("acp.descLabel")}</span>
            <input
              className="input"
              value={form.description}
              onChange={(e) => setForm((f) => ({ ...f, description: e.target.value }))}
            />
          </label>
          <div className="studio-line">
            <button type="submit" className="button small primary">
              {t("acp.saveBtn")}
            </button>
            <button type="button" className="button small outline" onClick={() => setAdding(false)}>
              {t("handoff.cancelBtn")}
            </button>
          </div>
        </form>
      )}

      <div className="acp-list">
        {localError && <p role="alert">{localError}</p>}
        {agents.map((item) => (
          <div key={item.id} className={`acp-card${item.enabled ? " on" : ""}`}>
            <div className="acp-card-main">
              <div className="acp-card-title">
                <strong>{item.name}</strong>
                <span className={`board-status-pill ${item.installed ? "running" : ""}`}>
                  {item.installed ? t("acp.installed") : t("acp.notInstalled")}
                </span>
              </div>
              <div className="mono muted">
                {item.command} {item.args.join(" ")}
              </div>
              {item.description && <p className="muted">{item.description}</p>}
              {testResult[item.id] && <p className="mono acp-test-msg">{testResult[item.id]}</p>}
            </div>
            <div className="acp-card-acts">
              <button
                type="button"
                className={`button small ${item.enabled ? "primary" : "outline"}`}
                onClick={() => void toggleAgent(item)}
              >
                {item.enabled ? t("acp.enabled") : t("acp.disabled")}
              </button>
              <button
                type="button"
                className="button small outline"
                disabled={!item.installed || testingId === item.id}
                onClick={() => void testAgent(item)}
              >
                {testingId === item.id ? t("acp.testing") : t("acp.testBtn")}
              </button>
              {!item.builtin && (
                <button type="button" className="button small outline danger-text" onClick={() => void removeCustom(item.id)}>
                  {t("acp.removeBtn")}
                </button>
              )}
            </div>
          </div>
        ))}
      </div>
    </section>
  );
}
