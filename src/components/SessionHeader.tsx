import { useEffect, useMemo, useRef, useState } from "react";
import { useI18n } from "../i18n";
import { api } from "../lib/api";
import { remoteBadgeLabel, remoteConnectionKey } from "../lib/remote";
import type { GitBranch, RemoteConnectionStatus, SessionItem } from "../lib/types";
import { ConfirmBubble } from "./ConfirmBubble";
import { Icon } from "./Icon";
import { PortForwardPopover } from "./PortForwardPopover";

function HeaderBranchPicker({
  session,
  busy,
  replaying,
  onBranchSwitched,
  onNote,
  onError,
}: {
  session: SessionItem;
  busy: boolean;
  replaying: boolean;
  onBranchSwitched?: (item: SessionItem) => void;
  onNote?: (note: string) => void;
  onError?: (err: unknown) => void;
}) {
  const { t } = useI18n();
  const [open, setOpen] = useState(false);
  const [branches, setBranches] = useState<GitBranch[]>([]);
  const [loading, setLoading] = useState(false);
  const [switching, setSwitching] = useState(false);
  const [query, setQuery] = useState("");
  const wrapRef = useRef<HTMLSpanElement>(null);

  useEffect(() => {
    setOpen(false);
    setQuery("");
  }, [session.id, session.branch]);

  useEffect(() => {
    if (!open) return;
    const onPointerDown = (event: PointerEvent) => {
      if (wrapRef.current && event.target instanceof Node && wrapRef.current.contains(event.target)) return;
      setOpen(false);
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        setOpen(false);
      }
    };
    window.addEventListener("pointerdown", onPointerDown, true);
    window.addEventListener("keydown", onKeyDown);
    return () => {
      window.removeEventListener("pointerdown", onPointerDown, true);
      window.removeEventListener("keydown", onKeyDown);
    };
  }, [open]);

  const filtered = useMemo(() => {
    const needle = query.trim().toLowerCase();
    const list = needle ? branches.filter((b) => b.name.toLowerCase().includes(needle)) : branches;
    return [...list].sort((a, b) => Number(a.remote) - Number(b.remote));
  }, [branches, query]);

  const trimmed = query.trim();
  const exactExists = trimmed.length > 0 && branches.some((b) => b.name === trimmed);

  if (!session.branch) return null;

  if (session.worktree) {
    return (
      <span className="branch worktree" title={t("header.branchWorktreeTitle")}>
        <Icon name="diagram-2" size={12} />
        <span>{session.branch}</span>
        <span className="chip kin">{t("header.worktreeBadge")}</span>
      </span>
    );
  }

  if (!onBranchSwitched) {
    return (
      <span className="branch" title={t("header.switchBranchTitle")}>
        <Icon name="diagram-2" size={12} />
        {session.branch}
      </span>
    );
  }

  const toggleOpen = () => {
    if (busy || replaying || switching) return;
    const next = !open;
    setOpen(next);
    setQuery("");
    if (next) {
      setLoading(true);
      api
        .gitBranches(session.id)
        .then(setBranches, (err) => {
          setOpen(false);
          onError?.(err);
        })
        .finally(() => setLoading(false));
    }
  };

  const checkout = async (name: string, create = false) => {
    const target = name.trim();
    if (!target || switching) return;
    if (!create && target === session.branch) {
      setOpen(false);
      return;
    }
    setSwitching(true);
    try {
      const updated = await api.gitCheckout(session.id, target, create);
      setOpen(false);
      setQuery("");
      onBranchSwitched(updated);
      onNote?.(t("header.branchSwitchedNote", { branch: updated.branch ?? target }));
    } catch (err) {
      onError?.(err);
    } finally {
      setSwitching(false);
    }
  };

  return (
    <span ref={wrapRef} className="header-branch-wrap">
      <button
        type="button"
        className={`branch branch-trigger ${open ? "open" : ""}`}
        disabled={busy || replaying || switching}
        aria-haspopup="menu"
        aria-expanded={open}
        title={busy ? t("header.branchBusyTitle") : t("header.switchBranchTitle")}
        onClick={toggleOpen}
      >
        <Icon name="diagram-2" size={12} />
        <span>{session.branch}</span>
        <Icon name="chevron-down" size={10} />
      </button>
      {open && (
        <div className="header-branch-menu" role="menu" aria-label={t("header.switchBranchTitle")}>
          <div className="header-branch-search">
            <Icon name="search" size={12} />
            <input
              type="text"
              className="header-branch-input mono"
              autoFocus
              value={query}
              placeholder={t("header.branchSearchPlaceholder")}
              aria-label={t("header.branchSearchPlaceholder")}
              onChange={(e) => setQuery(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter" && trimmed) {
                  e.preventDefault();
                  if (exactExists) void checkout(trimmed, false);
                  else void checkout(trimmed, true);
                }
              }}
            />
          </div>
          {trimmed && !exactExists && (
            <button
              type="button"
              role="menuitem"
              className="header-branch-item create"
              disabled={switching}
              onClick={() => void checkout(trimmed, true)}
            >
              <Icon name="plus-lg" size={12} />
              <span>{t("header.branchCreate", { name: trimmed })}</span>
            </button>
          )}
          <div className="header-branch-list">
            {loading ? (
              <p className="header-branch-empty muted">…</p>
            ) : filtered.length === 0 ? (
              <p className="header-branch-empty muted">{t("header.branchEmpty")}</p>
            ) : (
              filtered.map((b) => (
                <button
                  key={`${b.remote ? "r:" : "l:"}${b.name}`}
                  type="button"
                  role="menuitemradio"
                  aria-checked={b.current}
                  className={`header-branch-item ${b.current ? "current" : ""}`}
                  disabled={switching || b.locked_elsewhere}
                  title={b.locked_elsewhere ? t("header.branchLocked") : b.name}
                  onClick={() => void checkout(b.name, false)}
                >
                  <span className="header-branch-check" aria-hidden="true">
                    {b.current && <Icon name="check-lg" size={12} />}
                  </span>
                  <span className="header-branch-name mono">{b.name}</span>
                  {b.remote && <span className="header-branch-tag">remote</span>}
                  {b.locked_elsewhere && <span className="header-branch-tag">{t("header.branchLocked")}</span>}
                </button>
              ))
            )}
          </div>
        </div>
      )}
    </span>
  );
}

export interface SessionHeaderProps {
  session: SessionItem;
  /** Full ancestor chain from root down to direct parent (for multi-level subagent breadcrumbs). */
  ancestors?: SessionItem[];
  onOpenAncestor?: (id: string) => void;
  /** For a 子分身: the 分身 that set it off, and the way back to it. */
  parent?: SessionItem;
  onOpenParent: () => void;
  /** For a fork: the session it was forked from, when that is still there, and the way to it. */
  source?: SessionItem;
  onOpenSource: () => void;
  /** For an explicit handoff: navigate back to the source session when still present. */
  handoffSource?: SessionItem;
  onOpenHandoffSource?: () => void;
  /** Start a fork of the whole conversation. */
  onFork: () => void;
  /** Open the cross-session handoff modal. */
  onHandoff?: () => void;
  /** Export the session log to a Markdown file. */
  onExport?: () => void;
  /** Whether the session is being replayed, and the way into and out of that. */
  replaying: boolean;
  onReplay: () => void;
  /** For a session in a worktree of its own: bring its work back into the folder. */
  onLand: () => void;
  /** Whether the left sidebar is hidden, and the way to bring it back or put it away. */
  sidebarHidden?: boolean;
  onToggleSidebar?: () => void;
  /** Whether the side panel is put away, and the way to bring it back or put it away. */
  panelHidden: boolean;
  onTogglePanel: () => void;
  /** Whether the panel toggle sits here; when the panel is on screen its own rail holds it instead. */
  showPanelToggle?: boolean;
  remoteConnections?: RemoteConnectionStatus[];
  onReconnectRemote?: () => void;
  /** Called after switching/creating a Git branch directly from the header branch pill. */
  onBranchSwitched?: (item: SessionItem) => void;
  onNote?: (note: string) => void;
  onError?: (err: unknown) => void;
  onRename: (title: string) => void;
  onDelete: () => void;
}

/** The session's title and folder, with renaming and deleting. Deleting asks once more: it cannot be undone. */
export function SessionHeader({
  session,
  ancestors,
  onOpenAncestor,
  parent,
  onOpenParent,
  source,
  onOpenSource,
  handoffSource,
  onOpenHandoffSource,
  onFork,
  onHandoff,
  onExport,
  replaying,
  onReplay,
  onLand,
  sidebarHidden,
  onToggleSidebar,
  panelHidden,
  onTogglePanel,
  showPanelToggle = true,
  remoteConnections,
  onReconnectRemote,
  onBranchSwitched,
  onNote,
  onError,
  onRename,
  onDelete,
}: SessionHeaderProps) {
  const { t } = useI18n();
  const ownsCheckout = !session.parent || (parent && parent.worktree?.checkout !== session.worktree?.checkout);
  const [draft, setDraft] = useState<string | null>(null);
  const [deleting, setDeleting] = useState(false);
  // Another session shown in the same header starts clean.
  useEffect(() => {
    setDraft(null);
    setDeleting(false);
  }, [session.id]);
  const save = () => {
    if (draft !== null && draft.trim() !== session.title) onRename(draft);
    setDraft(null);
  };
  const busy = session.status !== "idle";
  const remoteStatus = session.remote
    ? remoteConnections?.find((c) => c.key === remoteConnectionKey(session.remote!))
    : undefined;
  const remoteOffline = !!session.remote && (remoteStatus?.state === "error" || remoteStatus?.state === "disconnected");
  return (
    <header className="main-header" data-tauri-drag-region="deep">
      {sidebarHidden && onToggleSidebar && (
        <button type="button" className="icon-button" title="展开左侧栏 (Ctrl/Cmd+B)" onClick={onToggleSidebar}>
          <Icon name="layout-sidebar" size={16} />
          <span className="sr-only">展开左侧栏</span>
        </button>
      )}
      {/* The title, and under it in small letters the folder the session works in. */}
      <div className="title-block">
        {draft === null ? (
          <h1>{session.title || t("nav.sessionDefault")}</h1>
        ) : (
          <input
            className="input title-input"
            aria-label="会话名"
            autoFocus
            value={draft}
            placeholder="留空则用第一句话作名"
            onChange={(event) => setDraft(event.target.value)}
            onBlur={save}
            onKeyDown={(event) => {
              if (event.key === "Enter" && !event.nativeEvent.isComposing) save();
              if (event.key === "Escape") setDraft(null);
            }}
          />
        )}
        {/* A session in a worktree shows the folder it stands for; where it really works is one hover away. */}
        <div className="where">
          {session.remote && (
            remoteOffline && onReconnectRemote ? (
              <button
                type="button"
                className="header-remote-pill offline"
                title={remoteStatus?.error || t("remote.reconnectBtn")}
                onClick={onReconnectRemote}
              >
                <Icon name="plug" size={11} />
                <span className="header-remote-pill-text">
                  {remoteBadgeLabel(session.remote)} · {t("remote.reconnectBtn")}
                </span>
              </button>
            ) : (
              <span className="header-remote-pill" title={remoteConnectionKey(session.remote)}>
                <Icon name="plug" size={11} />
                <span className="header-remote-pill-text">{remoteBadgeLabel(session.remote)}</span>
              </span>
            )
          )}
          <span className="path" title={session.worktree ? `独立工作树在 ${session.workspace}` : session.workspace}>
            {session.worktree?.origin ?? session.workspace}
          </span>
          <HeaderBranchPicker
            session={session}
            busy={busy}
            replaying={replaying}
            onBranchSwitched={onBranchSwitched}
            onNote={onNote}
            onError={onError}
          />
          {session.parent && (() => {
            const chain = ancestors && ancestors.length > 0 ? ancestors : parent ? [parent] : [];
            if (chain.length > 1 && onOpenAncestor) {
              return (
                <span className="kin-breadcrumb" aria-label="上级分身路径">
                  <Icon name="arrow-90deg-left" size={11} />
                  {chain.map((anc, idx) => (
                    <span key={anc.id} className="kin-crumb-seg">
                      {idx > 0 && <span className="kin-crumb-sep" aria-hidden="true">›</span>}
                      <button
                        type="button"
                        className="kin-link"
                        title={anc.title || t("header.parentMainDefault")}
                        onClick={() => onOpenAncestor(anc.id)}
                      >
                        {anc.title || (idx === 0 ? t("header.parentMainDefault") : t("header.parentChildLabel"))}
                      </button>
                    </span>
                  ))}
                </span>
              );
            }
            return (
              <button type="button" className="kin-link" title={parent?.title ? t("header.parentFromLabel", { title: parent.title }) : t("header.parentChildLabel")} onClick={onOpenParent}>
                <Icon name="arrow-90deg-left" size={11} />
                {parent?.title ? t("header.parentFromLabel", { title: parent.title }) : t("header.parentChildLabel")}
              </button>
            );
          })()}
          {session.subagent_persona && <span className="chip kin">@{session.subagent_persona}</span>}
          {session.read_only && <span className="chip kin">{t("subagent.readonlyBadge")}</span>}
          {session.fork && (
            <button type="button" className="kin-link" disabled={!source} title={source ? t("header.parentFromLabel", { title: source.title || t("nav.sessionDefault") }) : t("header.forkLabel")} onClick={onOpenSource}>
              <Icon name="signpost-split" size={11} />
              {t("header.forkLabel")}
            </button>
          )}
          {session.handoff_from && (
            <button
              type="button"
              className="kin-link"
              disabled={!handoffSource}
              title={t("handoff.originBadge", { title: session.handoff_from_title || handoffSource?.title || session.handoff_from })}
              onClick={onOpenHandoffSource}
            >
              <Icon name="arrow-90deg-left" size={11} />
              {t("handoff.originBadge", { title: session.handoff_from_title || handoffSource?.title || session.handoff_from })}
            </button>
          )}
        </div>
      </div>
      <span className="spacer" data-tauri-drag-region />
      {draft === null && (
        <>
          {session.remote && onError && <PortForwardPopover target={session.remote} onError={onError} />}
          {/* Pictures to look at, words for a screen reader and for the pointer that rests on one. */}
          <button type="button" className="icon-button" title={t("header.renameTitle")} onClick={() => setDraft(session.title)}>
            <Icon name="pencil" size={15} />
            <span className="sr-only">{t("header.renameTitle")}</span>
          </button>
          <button type="button" className="icon-button replay-toggle" aria-pressed={replaying} title={replaying ? t("header.replayExitTitle") : t("header.replayTitle")} onClick={onReplay}>
            <Icon name="clock-history" size={16} />
            <span className="sr-only">{t("header.replayLabel")}</span>
          </button>
          {!session.parent && (
            <button type="button" className="icon-button" title={t("header.forkTitle")} onClick={onFork}>
              <Icon name="signpost-split" size={16} />
              <span className="sr-only">{t("header.forkLabel")}</span>
            </button>
          )}
          {!session.parent && !session.remote && onHandoff && (
            <button type="button" className="icon-button" title={t("handoff.buttonTitle")} onClick={onHandoff}>
              <Icon name="box-arrow-up-right" size={15} />
              <span className="sr-only">{t("handoff.buttonLabel")}</span>
            </button>
          )}
          {onExport && (
            <button type="button" className="icon-button" title={t("header.exportTitle")} onClick={onExport}>
              <Icon name="download" size={15} />
              <span className="sr-only">{t("header.exportTitle")}</span>
            </button>
          )}
          {session.worktree && ownsCheckout && (
            <button type="button" className="icon-button" disabled={busy} title={busy ? t("header.landBusyTitle") : t("header.landTitle")} onClick={onLand}>
              <Icon name="git" size={16} />
              <span className="sr-only">{t("header.landLabel")}</span>
            </button>
          )}
          <span className="bubble-anchor">
            <button type="button" className="icon-button danger" disabled={busy} aria-expanded={deleting} title={busy ? t("header.landBusyTitle") : t("header.deleteTitle")} onClick={() => setDeleting(!deleting)}>
              <Icon name="trash3" size={15} />
              <span className="sr-only">{t("header.deleteLabel")}</span>
            </button>
            {deleting && (
              <ConfirmBubble label={t("header.deleteTitle")} confirm={t("header.deleteLabel")} onConfirm={onDelete} onCancel={() => setDeleting(false)}>
                <p>{t("header.deleteConfirmBody")}</p>
                {session.worktree && ownsCheckout && (
                  <p>
                    <span className="mono">{session.worktree.branch}</span>
                  </p>
                )}
              </ConfirmBubble>
            )}
          </span>
          {showPanelToggle && (
            <button type="button" className="icon-button panel-toggle" aria-pressed={!panelHidden} title={panelHidden ? t("header.panelExpandTitle") : t("header.panelCollapseTitle")} onClick={onTogglePanel}>
              <Icon name={panelHidden ? "layout-sidebar-reverse" : "layout-sidebar-inset-reverse"} size={16} />
              <span className="sr-only">{panelHidden ? t("header.panelExpandTitle") : t("header.panelCollapseTitle")}</span>
            </button>
          )}
        </>
      )}
    </header>
  );
}
