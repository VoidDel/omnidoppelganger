import "../styles/pages.css";
import { useCallback, useEffect, useState } from "react";
import { useI18n } from "../i18n";
import { api } from "../lib/api";
import { localizeBackendError } from "../lib/errorCode";
import { isWindowsHost, remoteBadgeLabel, remoteConnectionKey } from "../lib/remote";
import type {
  ContainerInfo,
  ContainerRuntime,
  RemoteBrowseView,
  RemoteConnectionStatus,
  RemoteTarget,
  SavedRemoteProfile,
  SshHostEntry,
  WslDistroInfo,
} from "../lib/types";
import { FormDialog, Row, Segmented } from "./FormDialog";
import { Icon } from "./Icon";

export type RemoteTab = "wsl" | "ssh" | "container" | "saved";

export interface RemoteModalProps {
  initialTab?: RemoteTab;
  connections: RemoteConnectionStatus[];
  onRefreshConnections: () => void;
  onOpenedSession: (sessionId: string) => void;
  onClose: () => void;
}

export function RemoteModal({
  initialTab,
  connections,
  onRefreshConnections,
  onOpenedSession,
  onClose,
}: RemoteModalProps) {
  const { locale, t } = useI18n();
  const winHost = isWindowsHost();
  const defaultTab: RemoteTab = initialTab ?? (winHost ? "wsl" : "ssh");
  const [tab, setTab] = useState<RemoteTab>(defaultTab);

  // Discovery lists
  const [wslDistros, setWslDistros] = useState<WslDistroInfo[]>([]);
  const [sshHosts, setSshHosts] = useState<SshHostEntry[]>([]);
  const [containers, setContainers] = useState<ContainerInfo[]>([]);
  const [profiles, setProfiles] = useState<SavedRemoteProfile[]>([]);
  const [loadingDiscovery, setLoadingDiscovery] = useState(false);

  // Form states per tab
  const [selectedDistro, setSelectedDistro] = useState("");
  const [wslUser, setWslUser] = useState("");

  const [sshDest, setSshDest] = useState("");
  const [sshPort, setSshPort] = useState("");

  const [containerRuntime, setContainerRuntime] = useState<ContainerRuntime>("docker");
  const [containerVia, setContainerVia] = useState<"local" | "wsl" | "ssh">("local");
  const [containerViaWsl, setContainerViaWsl] = useState("");
  const [containerViaSsh, setContainerViaSsh] = useState("");
  const [selectedContainer, setSelectedContainer] = useState("");
  const [selectedContainerImage, setSelectedContainerImage] = useState("");
  const [containerUser, setContainerUser] = useState("");
  const [injectCliKeys, setInjectCliKeys] = useState(false);

  // Active browse state (once connected to a target)
  const [browsingTarget, setBrowsingTarget] = useState<RemoteTarget | null>(null);
  const [browseView, setBrowseView] = useState<RemoteBrowseView | null>(null);
  const [manualPath, setManualPath] = useState("");
  const [showHidden, setShowHidden] = useState(false);
  const [isolated, setIsolated] = useState(false);

  const [busy, setBusy] = useState<"connect" | "open" | "devcontainer" | null>(null);
  const [error, setError] = useState<string | null>(null);

  const loadProfilesAndSsh = useCallback(() => {
    api.listRemoteProfiles().then(setProfiles).catch(() => undefined);
    api.listSshHosts().then(setSshHosts).catch(() => undefined);
  }, []);

  const loadWsl = useCallback(() => {
    if (!winHost) return;
    setLoadingDiscovery(true);
    api
      .listWslDistros()
      .then((list) => {
        setWslDistros(list);
        if (list.length > 0) {
          setSelectedDistro((cur) => cur || list.find((d) => d.is_default)?.name || list[0].name);
          setContainerViaWsl((cur) => cur || list.find((d) => d.is_default)?.name || list[0].name);
        }
      })
      .catch(() => setWslDistros([]))
      .finally(() => setLoadingDiscovery(false));
  }, [winHost]);

  const loadContainers = useCallback(() => {
    setLoadingDiscovery(true);
    const viaWsl = containerVia === "wsl" ? containerViaWsl.trim() || null : null;
    const viaSsh = containerVia === "ssh" ? containerViaSsh.trim() || null : null;
    api
      .listContainers(containerRuntime, viaWsl, viaSsh)
      .then((list) => {
        setContainers(list);
        if (list.length > 0 && !selectedContainer) {
          setSelectedContainer(list[0].name || list[0].id);
          setSelectedContainerImage(list[0].image || "");
        }
      })
      .catch(() => setContainers([]))
      .finally(() => setLoadingDiscovery(false));
  }, [containerRuntime, containerVia, containerViaWsl, containerViaSsh, selectedContainer]);

  useEffect(() => {
    loadProfilesAndSsh();
    if (winHost) loadWsl();
  }, [loadProfilesAndSsh, loadWsl, winHost]);

  useEffect(() => {
    if (tab === "container") {
      loadContainers();
    }
  }, [tab, loadContainers]);

  const currentDraftTarget = (): RemoteTarget | null => {
    if (tab === "wsl") {
      const distro = selectedDistro.trim();
      if (!distro) return null;
      return { kind: "wsl", distro, user: wslUser.trim() || null };
    }
    if (tab === "ssh") {
      const destination = sshDest.trim();
      if (!destination) return null;
      const parsedPort = sshPort.trim() ? Number(sshPort.trim()) : null;
      const port = parsedPort && Number.isInteger(parsedPort) && parsedPort > 0 && parsedPort <= 65535 ? parsedPort : null;
      return { kind: "ssh", destination, port };
    }
    if (tab === "container") {
      const container = selectedContainer.trim();
      if (!container) return null;
      return {
        kind: "container",
        container,
        runtime: containerRuntime,
        user: containerUser.trim() || null,
        image: selectedContainerImage.trim() || null,
        via_wsl: containerVia === "wsl" ? containerViaWsl.trim() || null : null,
        via_ssh: containerVia === "ssh" ? containerViaSsh.trim() || null : null,
      };
    }
    return browsingTarget;
  };

  const browseDirectory = async (target: RemoteTarget, path?: string | null, nextHidden = showHidden) => {
    setError(null);
    setBusy("connect");
    try {
      const view = await api.browseRemoteDir(target, path ?? null, nextHidden);
      setBrowsingTarget(target);
      setBrowseView(view);
      setManualPath(view.path);
      onRefreshConnections();
    } catch (err) {
      setError(localizeBackendError(err, locale));
    } finally {
      setBusy(null);
    }
  };

  const handleSaveProfile = async (target: RemoteTarget, defaultWorkspace?: string | null) => {
    setError(null);
    try {
      const key = remoteConnectionKey(target);
      const existing = profiles.find((p) => remoteConnectionKey(p.target) === key);
      const next = await api.saveRemoteProfile({
        id: existing?.id ?? "",
        name: existing?.name ?? remoteBadgeLabel(target),
        target,
        default_workspace: defaultWorkspace ?? manualPath.trim() ?? existing?.default_workspace ?? null,
        inject_cli_keys: injectCliKeys,
        direct_providers: existing?.direct_providers ?? [],
      });
      setProfiles(next);
      loadProfilesAndSsh();
    } catch (err) {
      setError(localizeBackendError(err, locale));
    }
  };

  const handleOpenRemoteWorkspace = async (close: () => void) => {
    const target = browsingTarget ?? currentDraftTarget();
    const wsPath = manualPath.trim() || browseView?.path || "";
    if (!target) return;
    if (!wsPath) {
      await browseDirectory(target, null, showHidden);
      return;
    }
    setError(null);
    setBusy("open");
    try {
      if (injectCliKeys) {
        await handleSaveProfile(target, wsPath);
      }
      const view = await api.createSession(wsPath, isolated, target);
      onRefreshConnections();
      close();
      onOpenedSession(view.id);
    } catch (err) {
      setError(localizeBackendError(err, locale));
    } finally {
      setBusy(null);
    }
  };

  const handleLaunchDevcontainer = async (close: () => void) => {
    setError(null);
    try {
      const localFolder = await api.pickFolder(t("remote.devcontainerBtn"));
      if (!localFolder) return;
      setBusy("devcontainer");
      const view = await api.launchDevcontainer(localFolder, containerRuntime);
      onRefreshConnections();
      close();
      onOpenedSession(view.id);
    } catch (err) {
      setError(localizeBackendError(err, locale));
    } finally {
      setBusy(null);
    }
  };

  const modes: [RemoteTab, string][] = [
    ...(winHost || wslDistros.length > 0 ? ([[("wsl" as RemoteTab), t("remote.tabWsl")]] as [RemoteTab, string][]) : []),
    ["ssh", t("remote.tabSsh")],
    ["container", t("remote.tabContainer")],
    ["saved", t("remote.tabSaved")],
  ];

  const draftTarget = currentDraftTarget();
  const canBrowseDraft = !!draftTarget && busy === null;
  const canOpenWorkspace = !!(browsingTarget && (manualPath.trim() || browseView?.path)) && busy === null;

  return (
    <FormDialog
      seal={t("remote.seal")}
      title={t("remote.title")}
      modes={modes}
      mode={tab}
      onMode={(next) => {
        setTab(next);
        setError(null);
      }}
      wrong={error}
      onSubmit={(close) => {
        if (browsingTarget && (manualPath.trim() || browseView?.path)) {
          void handleOpenRemoteWorkspace(close);
        } else if (draftTarget) {
          void browseDirectory(draftTarget, null, showHidden);
        }
      }}
      onClose={onClose}
      actions={(close) => (
        <>
          {browsingTarget && (
            <>
              <button
                type="button"
                className="button solid"
                disabled={!canOpenWorkspace}
                onClick={() => void handleOpenRemoteWorkspace(close)}
              >
                <Icon name="folder2-open" size={14} />
                {t("remote.openWorkspaceBtn")}
              </button>
              <button
                type="button"
                className="button outline"
                disabled={busy !== null}
                onClick={() => void handleSaveProfile(browsingTarget, manualPath.trim() || browseView?.path || null)}
              >
                {t("remote.saveProfileBtn")}
              </button>
            </>
          )}
          {!browsingTarget && tab !== "saved" && (
            <button
              type="button"
              className="button solid"
              disabled={!canBrowseDraft}
              onClick={() => draftTarget && void browseDirectory(draftTarget, null, showHidden)}
            >
              <Icon name="plug" size={14} />
              {t("remote.browseBtn")}
            </button>
          )}
          <span className="form-dialog-end">
            <button type="button" className="button text" onClick={close}>
              {t("remote.closeBtn")}
            </button>
          </span>
        </>
      )}
    >
      {busy === "connect" && <p className="hint remote-busy-banner">{t("remote.connecting")}</p>}
      {busy === "devcontainer" && <p className="hint remote-busy-banner">{t("remote.devcontainerLaunching")}</p>}

      {tab === "wsl" && (
        <>
          <p className="remote-lead">{t("remote.wslLead")}</p>
          <Row label={t("remote.tabWsl")} htmlFor="remote-wsl-distro">
            <div className="remote-inline-row">
              {wslDistros.length > 0 ? (
                <select
                  id="remote-wsl-distro"
                  className="input"
                  value={selectedDistro}
                  onChange={(e) => {
                    setSelectedDistro(e.target.value);
                    setBrowsingTarget(null);
                    setBrowseView(null);
                  }}
                >
                  {wslDistros.map((d) => (
                    <option key={d.name} value={d.name}>
                      {d.name} (WSL {d.version} · {d.state}
                      {d.is_default ? " ★" : ""})
                    </option>
                  ))}
                </select>
              ) : (
                <input
                  id="remote-wsl-distro"
                  className="input mono"
                  placeholder="Ubuntu-24.04"
                  value={selectedDistro}
                  onChange={(e) => {
                    setSelectedDistro(e.target.value);
                    setBrowsingTarget(null);
                    setBrowseView(null);
                  }}
                />
              )}
              <button
                type="button"
                className="button outline small"
                disabled={loadingDiscovery}
                onClick={loadWsl}
              >
                <Icon name="arrow-repeat" size={13} />
                {t("remote.refresh")}
              </button>
            </div>
            {wslDistros.length === 0 && !loadingDiscovery && <p className="hint">{t("remote.wslEmpty")}</p>}
          </Row>
          <Row label={t("remote.wslUserLabel")} htmlFor="remote-wsl-user">
            <input
              id="remote-wsl-user"
              className="input mono"
              placeholder={t("remote.wslUserPlaceholder")}
              value={wslUser}
              onChange={(e) => {
                setWslUser(e.target.value);
                setBrowsingTarget(null);
                setBrowseView(null);
              }}
            />
          </Row>
        </>
      )}

      {tab === "ssh" && (
        <>
          <p className="remote-lead">{t("remote.sshLead")}</p>
          <Row label={t("remote.sshDestLabel")} htmlFor="remote-ssh-dest">
            <div className="remote-inline-row">
              <input
                id="remote-ssh-dest"
                className="input mono"
                placeholder={t("remote.sshDestPlaceholder")}
                value={sshDest}
                onChange={(e) => {
                  setSshDest(e.target.value);
                  setBrowsingTarget(null);
                  setBrowseView(null);
                }}
              />
              <input
                aria-label={t("remote.sshPortLabel")}
                className="input short mono"
                placeholder="22"
                value={sshPort}
                onChange={(e) => {
                  setSshPort(e.target.value);
                  setBrowsingTarget(null);
                  setBrowseView(null);
                }}
              />
            </div>
          </Row>
          {sshHosts.length > 0 && (
            <Row label={t("remote.sshConfigHeading")}>
              <div className="remote-chip-list">
                {sshHosts.map((h) => {
                  const activeChip = sshDest.trim() === h.alias;
                  return (
                    <button
                      key={h.alias}
                      type="button"
                      className={`remote-target-chip ${activeChip ? "active" : ""}`}
                      onClick={() => {
                        setSshDest(h.alias);
                        setSshPort(h.port ? String(h.port) : "");
                        const nextTarget: RemoteTarget = {
                          kind: "ssh",
                          destination: h.alias,
                          port: h.port ?? null,
                        };
                        void browseDirectory(nextTarget, null, showHidden);
                      }}
                    >
                      <span className="mono">{h.alias}</span>
                      {h.hostname && <span className="muted"> · {h.user ? `${h.user}@` : ""}{h.hostname}</span>}
                    </button>
                  );
                })}
              </div>
            </Row>
          )}
        </>
      )}

      {tab === "container" && (
        <>
          <p className="remote-lead">{t("remote.containerLead")}</p>
          <Row label={t("remote.containerRuntime")}>
            <div className="remote-inline-row">
              <Segmented
                label={t("remote.containerRuntime")}
                options={[
                  ["docker", "Docker"],
                  ["podman", "Podman"],
                ]}
                value={containerRuntime}
                onChange={(rt) => {
                  setContainerRuntime(rt);
                  setBrowsingTarget(null);
                  setBrowseView(null);
                }}
              />
              <Segmented
                label={t("remote.containerViaLabel")}
                options={[
                  ["local", t("remote.containerViaLocal")],
                  ...(winHost ? ([["wsl", t("remote.containerViaWsl")]] as ["wsl", string][]) : []),
                  ["ssh", t("remote.containerViaSsh")],
                ]}
                value={containerVia}
                onChange={(v) => {
                  setContainerVia(v);
                  setBrowsingTarget(null);
                  setBrowseView(null);
                }}
              />
              <button type="button" className="button outline small" disabled={loadingDiscovery} onClick={loadContainers}>
                <Icon name="arrow-repeat" size={13} />
                {t("remote.refresh")}
              </button>
            </div>
            {containerVia === "wsl" && (
              <input
                className="input mono remote-mt-2"
                aria-label="WSL distro"
                placeholder="Ubuntu-24.04"
                value={containerViaWsl}
                onChange={(e) => setContainerViaWsl(e.target.value)}
              />
            )}
            {containerVia === "ssh" && (
              <input
                className="input mono remote-mt-2"
                aria-label="SSH host"
                placeholder={t("remote.sshDestPlaceholder")}
                value={containerViaSsh}
                onChange={(e) => setContainerViaSsh(e.target.value)}
              />
            )}
          </Row>

          <Row label={t("remote.containerManualLabel")} htmlFor="remote-container-id">
            {containers.length > 0 && (
              <div className="remote-chip-list remote-mb-2">
                {containers.map((c) => {
                  const chosen = selectedContainer === c.name || selectedContainer === c.id;
                  return (
                    <button
                      key={c.id}
                      type="button"
                      className={`remote-target-chip ${chosen ? "active" : ""}`}
                      onClick={() => {
                        const cname = c.name || c.id;
                        setSelectedContainer(cname);
                        setSelectedContainerImage(c.image);
                        const nextTarget: RemoteTarget = {
                          kind: "container",
                          container: cname,
                          runtime: containerRuntime,
                          user: containerUser.trim() || null,
                          image: c.image || null,
                          via_wsl: containerVia === "wsl" ? containerViaWsl.trim() || null : null,
                          via_ssh: containerVia === "ssh" ? containerViaSsh.trim() || null : null,
                        };
                        void browseDirectory(nextTarget, null, showHidden);
                      }}
                    >
                      <span className="mono">{c.name || c.id}</span>
                      <span className="muted"> · {c.image}</span>
                    </button>
                  );
                })}
              </div>
            )}
            <input
              id="remote-container-id"
              className="input mono"
              placeholder="my-dev-container"
              value={selectedContainer}
              onChange={(e) => {
                setSelectedContainer(e.target.value);
                setBrowsingTarget(null);
                setBrowseView(null);
              }}
            />
            {containers.length === 0 && !loadingDiscovery && <p className="hint">{t("remote.containerEmpty")}</p>}
          </Row>

          <Row label={t("remote.containerUserLabel")} htmlFor="remote-container-user">
            <div className="remote-inline-row">
              <input
                id="remote-container-user"
                className="input mono"
                placeholder="vscode / root"
                value={containerUser}
                onChange={(e) => setContainerUser(e.target.value)}
              />
              {containerVia === "local" && (
                <button
                  type="button"
                  className="button outline small"
                  disabled={busy !== null}
                  onClick={() => {
                    const dialogEl = document.querySelector<HTMLDialogElement>("dialog.form-dialog[open]");
                    void handleLaunchDevcontainer(() => dialogEl?.close());
                  }}
                >
                  <Icon name="box-seam" size={13} />
                  {t("remote.devcontainerBtn")}
                </button>
              )}
            </div>
          </Row>
        </>
      )}

      {tab === "saved" && (
        <div className="remote-saved-section">
          {profiles.length === 0 && connections.length === 0 ? (
            <p className="muted">{t("remote.savedEmpty")}</p>
          ) : (
            <div className="remote-saved-list">
              {profiles.map((prof) => {
                const key = remoteConnectionKey(prof.target);
                const status = connections.find((c) => c.key === key);
                const connected = status?.state === "connected";
                return (
                  <div key={prof.id} className="remote-saved-card">
                    <div className="remote-saved-info">
                      <div className="remote-saved-title">
                        <strong>{prof.name}</strong>
                        <span className={`chip ${connected ? "remote-chip-ok" : ""}`}>
                          {connected ? t("remote.connectedBadge") : t("remote.disconnectedBadge")}
                        </span>
                      </div>
                      <div className="mono muted remote-saved-sub">
                        {key}
                        {prof.default_workspace ? ` · ${prof.default_workspace}` : ""}
                      </div>
                    </div>
                    <div className="remote-saved-acts">
                      <button
                        type="button"
                        className="button outline small"
                        disabled={busy !== null}
                        onClick={() => {
                          setInjectCliKeys(!!prof.inject_cli_keys);
                          void browseDirectory(prof.target, prof.default_workspace ?? null, showHidden);
                        }}
                      >
                        {t("remote.browseBtn")}
                      </button>
                      {connected && (
                        <button
                          type="button"
                          className="button text small"
                          onClick={() => {
                            void api.disconnectRemote(key).then(onRefreshConnections);
                            if (browsingTarget && remoteConnectionKey(browsingTarget) === key) {
                              setBrowsingTarget(null);
                              setBrowseView(null);
                            }
                          }}
                        >
                          {t("remote.disconnectBtn")}
                        </button>
                      )}
                      <button
                        type="button"
                        className="icon-button danger"
                        aria-label={`Remove ${prof.name}`}
                        onClick={() => void api.removeRemoteProfile(prof.id).then(setProfiles)}
                      >
                        <Icon name="trash3" size={14} />
                      </button>
                    </div>
                  </div>
                );
              })}

              {connections
                .filter((c) => !profiles.some((p) => remoteConnectionKey(p.target) === c.key))
                .map((conn) => (
                  <div key={conn.key} className="remote-saved-card">
                    <div className="remote-saved-info">
                      <div className="remote-saved-title">
                        <strong>{remoteBadgeLabel(conn.target)}</strong>
                        <span className={`chip ${conn.state === "connected" ? "remote-chip-ok" : ""}`}>
                          {conn.state === "connected"
                            ? t("remote.connectedBadge")
                            : conn.state === "error"
                              ? t("remote.errorBadge")
                              : t("remote.disconnectedBadge")}
                        </span>
                      </div>
                      <div className="mono muted remote-saved-sub">
                        {conn.key}
                        {conn.remote_os ? ` · ${conn.remote_os}/${conn.remote_arch ?? ""}` : ""}
                      </div>
                    </div>
                    <div className="remote-saved-acts">
                      <button
                        type="button"
                        className="button outline small"
                        disabled={busy !== null}
                        onClick={() => void browseDirectory(conn.target, null, showHidden)}
                      >
                        {conn.state === "connected" ? t("remote.browseBtn") : t("remote.reconnectBtn")}
                      </button>
                      {conn.state === "connected" && (
                        <button
                          type="button"
                          className="button text small"
                          onClick={() => void api.disconnectRemote(conn.key).then(onRefreshConnections)}
                        >
                          {t("remote.disconnectBtn")}
                        </button>
                      )}
                    </div>
                  </div>
                ))}
            </div>
          )}
        </div>
      )}

      {browsingTarget && browseView && (
        <div className="remote-browser">
          <div className="remote-browser-head">
            <strong>
              {t("remote.folderHeading")} · {remoteBadgeLabel(browsingTarget)}
            </strong>
            <div className="remote-browser-tools">
              <button
                type="button"
                className="button text small"
                disabled={!browseView.parent || busy !== null}
                onClick={() => browseView.parent && void browseDirectory(browsingTarget, browseView.parent, showHidden)}
              >
                <Icon name="arrow-90deg-left" size={12} />
                {t("remote.folderUp")}
              </button>
              <button
                type="button"
                className="button text small"
                disabled={busy !== null}
                onClick={() => void browseDirectory(browsingTarget, browseView.home, showHidden)}
              >
                {t("remote.folderHome")}
              </button>
              <label className="check remote-browser-check">
                <input
                  type="checkbox"
                  checked={showHidden}
                  onChange={(e) => {
                    const next = e.target.checked;
                    setShowHidden(next);
                    void browseDirectory(browsingTarget, browseView.path, next);
                  }}
                />
                <span>{t("remote.folderHidden")}</span>
              </label>
            </div>
          </div>

          <div className="remote-inline-row">
            <input
              aria-label={t("remote.folderPathLabel")}
              className="input mono"
              value={manualPath}
              onChange={(e) => setManualPath(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter") {
                  e.preventDefault();
                  void browseDirectory(browsingTarget, manualPath.trim(), showHidden);
                }
              }}
            />
            <button
              type="button"
              className="button outline small"
              disabled={busy !== null || !manualPath.trim()}
              onClick={() => void browseDirectory(browsingTarget, manualPath.trim(), showHidden)}
            >
              <Icon name="arrow-repeat" size={13} />
            </button>
          </div>

          <div className="remote-dir-list" role="listbox" aria-label={t("remote.folderHeading")}>
            {browseView.entries.filter((e) => e.is_dir).length === 0 ? (
              <p className="muted remote-dir-empty">{t("remote.folderEmpty")}</p>
            ) : (
              browseView.entries
                .filter((e) => e.is_dir)
                .map((entry) => (
                  <button
                    key={entry.path}
                    type="button"
                    className="remote-dir-item"
                    onClick={() => void browseDirectory(browsingTarget, entry.path, showHidden)}
                  >
                    <Icon name="folder2" size={14} />
                    <span className="mono">{entry.name}</span>
                  </button>
                ))
            )}
          </div>

          <div className="remote-browser-options">
            <label className="check">
              <input type="checkbox" checked={isolated} onChange={(e) => setIsolated(e.target.checked)} />
              <span>{t("remote.isolatedCheck")}</span>
            </label>
            <label className="check">
              <input type="checkbox" checked={injectCliKeys} onChange={(e) => setInjectCliKeys(e.target.checked)} />
              <span>{t("remote.injectCliKeys")}</span>
            </label>
          </div>
        </div>
      )}
    </FormDialog>
  );
}
