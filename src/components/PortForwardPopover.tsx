import { useCallback, useEffect, useRef, useState } from "react";
import { useI18n } from "../i18n";
import { api } from "../lib/api";
import { localizeBackendError } from "../lib/errorCode";
import { remoteConnectionKey } from "../lib/remote";
import type { PortForwardInfo, RemoteTarget } from "../lib/types";
import { Icon } from "./Icon";

export interface PortForwardPopoverProps {
  target: RemoteTarget;
  onError: (err: unknown) => void;
}

export function PortForwardPopover({ target, onError }: PortForwardPopoverProps) {
  const { locale, t } = useI18n();
  const [open, setOpen] = useState(false);
  const [forwards, setForwards] = useState<PortForwardInfo[]>([]);
  const [localPort, setLocalPort] = useState("0");
  const [remotePort, setRemotePort] = useState("3000");
  const [busy, setBusy] = useState(false);
  const wrapRef = useRef<HTMLSpanElement>(null);
  const connKey = remoteConnectionKey(target);

  const reload = useCallback(() => {
    api
      .listPortForwards()
      .then((all) => setForwards(all.filter((f) => f.connection_key === connKey)))
      .catch(() => undefined);
  }, [connKey]);

  useEffect(() => {
    reload();
  }, [reload]);

  useEffect(() => {
    if (!open) return;
    reload();
    const onPointer = (e: PointerEvent) => {
      if (wrapRef.current && e.target instanceof Node && wrapRef.current.contains(e.target)) return;
      setOpen(false);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        setOpen(false);
      }
    };
    window.addEventListener("pointerdown", onPointer, true);
    window.addEventListener("keydown", onKey, true);
    return () => {
      window.removeEventListener("pointerdown", onPointer, true);
      window.removeEventListener("keydown", onKey, true);
    };
  }, [open, reload]);

  const handleAdd = async () => {
    const rPort = Number(remotePort.trim());
    const lPort = localPort.trim() ? Number(localPort.trim()) : 0;
    if (!Number.isInteger(rPort) || rPort < 1 || rPort > 65535) return;
    if (!Number.isInteger(lPort) || lPort < 0 || lPort > 65535) return;
    setBusy(true);
    try {
      await api.startPortForward(target, lPort, rPort, "127.0.0.1");
      reload();
    } catch (err) {
      onError(localizeBackendError(err, locale));
    } finally {
      setBusy(false);
    }
  };

  return (
    <span ref={wrapRef} className="bubble-anchor">
      <button
        type="button"
        className={`icon-button ${forwards.length > 0 ? "port-fwd-active" : ""}`}
        aria-expanded={open}
        title={t("ports.buttonTitle")}
        onClick={() => setOpen((v) => !v)}
      >
        <Icon name="link-45deg" size={16} />
        {forwards.length > 0 && <span className="port-fwd-count">{forwards.length}</span>}
        <span className="sr-only">{t("ports.heading")}</span>
      </button>
      {open && (
        <div className="port-fwd-popover" role="dialog" aria-label={t("ports.heading")}>
          <div className="port-fwd-head">
            <strong>{t("ports.heading")}</strong>
          </div>
          <div className="port-fwd-form">
            <input
              aria-label={t("ports.remotePort")}
              className="input short mono"
              placeholder="3000"
              value={remotePort}
              onChange={(e) => setRemotePort(e.target.value)}
            />
            <span className="muted">→</span>
            <input
              aria-label={t("ports.localPort")}
              className="input short mono"
              placeholder="0"
              value={localPort}
              onChange={(e) => setLocalPort(e.target.value)}
            />
            <button type="button" className="button solid small" disabled={busy} onClick={() => void handleAdd()}>
              {t("ports.addBtn")}
            </button>
          </div>
          {forwards.length === 0 ? (
            <p className="muted port-fwd-empty">{t("ports.empty")}</p>
          ) : (
            <ul className="port-fwd-list">
              {forwards.map((f) => (
                <li key={f.id} className="port-fwd-row">
                  <span className="mono">
                    127.0.0.1:{f.local_port} → {f.remote_host}:{f.remote_port}
                  </span>
                  <div className="port-fwd-row-acts">
                    <button
                      type="button"
                      className="icon-button"
                      title={t("ports.openBrowser")}
                      onClick={() => void api.openExternal(`http://127.0.0.1:${f.local_port}`)}
                    >
                      <Icon name="box-arrow-up-right" size={13} />
                    </button>
                    <button
                      type="button"
                      className="icon-button danger"
                      aria-label={t("ports.stopAria", { port: f.local_port })}
                      onClick={() => void api.stopPortForward(f.id).then(reload)}
                    >
                      <Icon name="x-lg" size={12} />
                    </button>
                  </div>
                </li>
              ))}
            </ul>
          )}
        </div>
      )}
    </span>
  );
}
