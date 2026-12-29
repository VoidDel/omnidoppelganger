import "../styles/studio.css";
import { useCallback, useEffect, useState } from "react";
import { useI18n } from "../i18n";
import { api } from "../lib/api";
import type { ChannelConfig, ChannelKind, ChannelStatusView } from "../lib/types";

export function ChannelsSettingsSection() {
  const { t } = useI18n();
  const [channels, setChannels] = useState<ChannelStatusView[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [adding, setAdding] = useState(false);
  const [testingId, setTestingId] = useState<string | null>(null);
  const [testMsg, setTestMsg] = useState<Record<string, string>>({});
  const [secretDraft, setSecretDraft] = useState<Record<string, string>>({});
  const [form, setForm] = useState<{
    id: string;
    name: string;
    kind: ChannelKind;
    chatId: string;
    endpointUrl: string;
    senders: string;
    interactiveApproval: boolean;
  }>({
    id: "",
    name: "",
    kind: "webhook",
    chatId: "",
    endpointUrl: "",
    senders: "",
    interactiveApproval: false,
  });

  const refresh = useCallback(() => {
    api
      .listChannels()
      .then((list) => {
        if (Array.isArray(list)) setChannels(list);
        setError(null);
      })
      .catch((err) => setError(String(err)));
  }, []);

  useEffect(() => {
    refresh();
  }, [refresh]);

  const submitChannel = async (event: React.FormEvent) => {
    event.preventDefault();
    const cfg: ChannelConfig = {
      id: form.id.trim(),
      name: form.name.trim() || form.id.trim(),
      kind: form.kind,
      enabled: true,
      interactive_approval: form.interactiveApproval,
      allowed_senders: form.senders
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean),
      chat_id: form.chatId.trim() || null,
      endpoint_url: form.endpointUrl.trim() || null,
    };
    try {
      const updated = await api.saveChannel(cfg);
      setChannels(updated);
      setAdding(false);
      setError(null);
      setForm({
        id: "",
        name: "",
        kind: "webhook",
        chatId: "",
        endpointUrl: "",
        senders: "",
        interactiveApproval: false,
      });
    } catch (err) {
      setError(String(err));
    }
  };

  const toggleEnabled = async (item: ChannelStatusView) => {
    try {
      const updated = await api.saveChannel({
        id: item.id,
        name: item.name,
        kind: item.kind,
        enabled: !item.enabled,
        interactive_approval: item.interactive_approval,
        allowed_senders: item.allowed_senders,
        chat_id: item.chat_id ?? null,
        endpoint_url: item.endpoint_url ?? null,
      });
      setChannels(updated);
      setError(null);
    } catch (err) {
      setError(String(err));
    }
  };

  const saveSecret = async (id: string) => {
    const val = (secretDraft[id] ?? "").trim();
    if (!val) return;
    try {
      const updated = await api.saveChannelSecret(id, val);
      setChannels(updated);
      setSecretDraft((prev) => ({ ...prev, [id]: "" }));
      setError(null);
    } catch (err) {
      setError(String(err));
    }
  };

  const clearSecret = async (id: string) => {
    try {
      const updated = await api.deleteChannelSecret(id);
      setChannels(updated);
      setError(null);
    } catch (err) {
      setError(String(err));
    }
  };

  const testChannel = async (id: string) => {
    setTestingId(id);
    try {
      const msg = await api.testChannel(id);
      setTestMsg((prev) => ({ ...prev, [id]: msg }));
    } catch (err) {
      setTestMsg((prev) => ({ ...prev, [id]: String(err) }));
    } finally {
      setTestingId(null);
    }
  };

  const removeChannel = async (id: string) => {
    try {
      const updated = await api.removeChannel(id);
      setChannels(updated);
      setError(null);
    } catch (err) {
      setError(String(err));
    }
  };

  return (
    <section className="settings-section acp-section">
      <div className="section-head">
        <div>
          <h2>{t("channels.heading")}</h2>
          <p className="muted">{t("channels.lead")}</p>
        </div>
        <button type="button" className="button small primary" onClick={() => setAdding((v) => !v)}>
          {t("channels.addBtn")}
        </button>
      </div>

      {error && <p role="alert">{error}</p>}

      {adding && (
        <form className="acp-form" onSubmit={submitChannel}>
          <label>
            <span>{t("channels.idLabel")}</span>
            <input
              className="input mono"
              required
              value={form.id}
              placeholder="my-webhook"
              onChange={(e) => setForm((f) => ({ ...f, id: e.target.value }))}
            />
          </label>
          <label>
            <span>{t("channels.nameLabel")}</span>
            <input
              className="input"
              value={form.name}
              placeholder="Team Webhook"
              onChange={(e) => setForm((f) => ({ ...f, name: e.target.value }))}
            />
          </label>
          <label>
            <span>{t("channels.kindLabel")}</span>
            <select
              className="input"
              value={form.kind}
              onChange={(e) => setForm((f) => ({ ...f, kind: e.target.value as ChannelKind }))}
            >
              <option value="webhook">Webhook (HMAC-SHA256)</option>
              <option value="telegram">Telegram Bot</option>
              <option value="feishu">Feishu / Lark Bot</option>
            </select>
          </label>
          <label>
            <span>{t("channels.endpointLabel")}</span>
            <input
              className="input mono"
              value={form.endpointUrl}
              placeholder="https://hooks.example.com/odg"
              onChange={(e) => setForm((f) => ({ ...f, endpointUrl: e.target.value }))}
            />
          </label>
          <label>
            <span>{t("channels.chatIdLabel")}</span>
            <input
              className="input mono"
              value={form.chatId}
              placeholder="123456789"
              onChange={(e) => setForm((f) => ({ ...f, chatId: e.target.value }))}
            />
          </label>
          <label>
            <span>{t("channels.sendersLabel")}</span>
            <input
              className="input mono"
              value={form.senders}
              placeholder="user-id-1, user-id-2"
              onChange={(e) => setForm((f) => ({ ...f, senders: e.target.value }))}
            />
          </label>
          <label className="check">
            <input
              type="checkbox"
              checked={form.interactiveApproval}
              onChange={(e) => setForm((f) => ({ ...f, interactiveApproval: e.target.checked }))}
            />
            <span>{t("channels.interactiveLabel")}</span>
          </label>
          <div className="studio-line">
            <button type="submit" className="button small primary">
              {t("channels.saveBtn")}
            </button>
            <button type="button" className="button small outline" onClick={() => setAdding(false)}>
              {t("workflow.cancelBtn")}
            </button>
          </div>
        </form>
      )}

      {channels.length === 0 ? (
        <p className="muted">{t("channels.empty")}</p>
      ) : (
        <div className="acp-list">
          {channels.map((item) => (
            <div key={item.id} className={`acp-card${item.enabled ? " on" : ""}`}>
              <div className="acp-card-main">
                <div className="acp-card-title">
                  <strong>{item.name}</strong>
                  <span className="board-status-pill">{item.kind}</span>
                  <span className={`board-status-pill ${item.has_secret ? "running" : ""}`}>
                    {item.has_secret ? t("channels.secretSet") : t("channels.secretUnset")}
                  </span>
                </div>
                {item.endpoint_url && <div className="mono muted">{item.endpoint_url}</div>}
                <div className="studio-line">
                  <input
                    type="password"
                    className="input mono"
                    placeholder={t("channels.secretPlaceholder")}
                    value={secretDraft[item.id] ?? ""}
                    onChange={(e) => setSecretDraft((prev) => ({ ...prev, [item.id]: e.target.value }))}
                  />
                  <button type="button" className="button small outline" onClick={() => void saveSecret(item.id)}>
                    {t("channels.saveSecretBtn")}
                  </button>
                  {item.has_secret && (
                    <button type="button" className="button small outline" onClick={() => void clearSecret(item.id)}>
                      {t("channels.clearSecretBtn")}
                    </button>
                  )}
                </div>
                {testMsg[item.id] && <p className="mono acp-test-msg">{testMsg[item.id]}</p>}
              </div>
              <div className="acp-card-acts">
                <button
                  type="button"
                  className={`button small ${item.enabled ? "primary" : "outline"}`}
                  onClick={() => void toggleEnabled(item)}
                >
                  {item.enabled ? t("channels.enabled") : t("channels.disabled")}
                </button>
                <button
                  type="button"
                  className="button small outline"
                  disabled={testingId === item.id}
                  onClick={() => void testChannel(item.id)}
                >
                  {testingId === item.id ? t("channels.testing") : t("channels.testBtn")}
                </button>
                <button type="button" className="button small outline danger-text" onClick={() => void removeChannel(item.id)}>
                  {t("channels.removeBtn")}
                </button>
              </div>
            </div>
          ))}
        </div>
      )}
    </section>
  );
}
