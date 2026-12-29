import { type ReactNode, useEffect, useMemo, useRef, useState } from "react";
import pkg from "../../package.json";
import { useI18n } from "../i18n";
import { useMenuFocus } from "../lib/menuFocus";
import { remoteConnectionKey, remoteShortTag } from "../lib/remote";
import { buildSessionTree } from "../lib/sessionTree";
import type { RemoteTarget, SessionItem } from "../lib/types";
import { ago } from "../lib/when";
import { Logo } from "./Backdrop";
import { Icon } from "./Icon";
import { Light } from "./Light";

const baseName = (path: string) => path.replace(/[\\/]+$/, "").split(/[\\/]/).pop() || path;

export type SidebarTab = "sessions" | "files" | "git";

export const SIDEBAR_WIDTH = { initial: 236, least: 210, most: 440 };
export const fitSidebar = (width: number) => Math.round(Math.min(Math.max(width, SIDEBAR_WIDTH.least), SIDEBAR_WIDTH.most));

export interface SidebarProps {
  sessions: SessionItem[];
  activeId: string | null;
  /** Session currently being opened/reconnected (shows instant connecting animation in its row). */
  openingId?: string | null;
  /** What the main area shows: a conversation, or one of the pages reached from the foot of this list. */
  page: "chat" | "overview" | "capabilities" | "settings" | "schedules" | "mcp" | "skills" | "plugins";
  /** Optional mode switcher when a project 洞府 is active (`分身 | 文件 | Git`). */
  tab?: SidebarTab;
  onTab?: (tab: SidebarTab) => void;
  filesPane?: ReactNode;
  gitPane?: ReactNode;
  gitCount?: number;
  width?: number;
  onResize?: (width: number) => void;
  inert?: boolean;
  /** Back to the home screen: no 分身 open. */
  onHome: () => void;
  /** Open the full-width global Overview & inline approvals inbox. */
  onOverview?: () => void;
  /** Open the unified Capabilities Hub (Plugins, Skills & MCP marketplace). */
  onCapabilities?: () => void;
  onMcp: () => void;
  onSkills: () => void;
  onSchedules: () => void;
  /** Start a conversation: a 分身 in the folder kept for them. */
  onChat: () => void;
  onOpen: (id: string) => void;
  onNew: () => void;
  onRemote?: () => void;
  /** Start another session in a workspace that already has some, without asking for the folder again; `isolated` gives it a worktree of its own. */
  onNewIn: (workspace: string, isolated: boolean, remote?: RemoteTarget | null) => void;
  onSettings: () => void;
  /** Ids of the sessions that hold the text, in their title, folder, or conversation. */
  onSearch: (query: string) => Promise<string[]>;
  onRenameSession?: (id: string, title: string) => void;
  onForkSession?: (id: string) => void;
  onExportSession?: (id: string, title: string) => void;
  onDeleteSession?: (id: string) => void;
  onArchiveSubagents?: (parentId: string, archived: boolean) => void;
  onCleanSubagents?: (parentId: string) => void;
  onCleanScheduled?: (ids: string[]) => void;
  onRevealWorkspace?: (id: string) => void;
}

/** The time, looked at again every so often, so that what is said of how long ago stays true. */
function useNow(every: number): Date {
  const [now, setNow] = useState(() => new Date());
  useEffect(() => {
    const timer = setInterval(() => setNow(new Date()), every);
    return () => clearInterval(timer);
  }, [every]);
  return now;
}

const FOLDED_KEY = "odg.folded";
const SUBTREE_FOLD_KEY = "odg.subtrees.fold";
const PINNED_KEY = "odg.pinned";
const COMPACT_KEY = "odg.sidebar.compact";

/** Globally pinned session IDs displayed at the top of the sidebar regardless of workspace folding. */
function usePinnedSessions() {
  const [pinned, setPinned] = useState<string[]>(() => {
    try {
      const kept = JSON.parse(localStorage.getItem(PINNED_KEY) ?? "[]");
      return Array.isArray(kept) ? kept.filter((item) => typeof item === "string") : [];
    } catch {
      return [];
    }
  });
  useEffect(() => {
    try {
      localStorage.setItem(PINNED_KEY, JSON.stringify(pinned));
    } catch {
      // ignore storage errors
    }
  }, [pinned]);
  const togglePin = (id: string) =>
    setPinned((prev) => (prev.includes(id) ? prev.filter((item) => item !== id) : [id, ...prev]));
  return [pinned, togglePin] as const;
}

/** Compact single-line sidebar row mode (Kettu-style high density). */
function useCompactSidebar() {
  const [compact, setCompact] = useState<boolean>(() => {
    try {
      return localStorage.getItem(COMPACT_KEY) === "1";
    } catch {
      return false;
    }
  });
  const toggleCompact = () => {
    setCompact((prev) => {
      const next = !prev;
      try {
        localStorage.setItem(COMPACT_KEY, next ? "1" : "0");
      } catch {
        // ignore storage errors
      }
      return next;
    });
  };
  return [compact, toggleCompact] as const;
}

/** Per-parent manual expand/collapse override (`"open"` or `"closed"`). */
function useSubtreeFold() {
  const [overrides, setOverrides] = useState<Record<string, "open" | "closed">>(() => {
    try {
      const kept = JSON.parse(localStorage.getItem(SUBTREE_FOLD_KEY) ?? "{}");
      return kept && typeof kept === "object" && !Array.isArray(kept) ? (kept as Record<string, "open" | "closed">) : {};
    } catch {
      return {};
    }
  });
  useEffect(() => {
    try {
      localStorage.setItem(SUBTREE_FOLD_KEY, JSON.stringify(overrides));
    } catch {
      // ignore storage errors
    }
  }, [overrides]);
  const toggle = (parentId: string, currentlyOpen: boolean) =>
    setOverrides((prev) => ({ ...prev, [parentId]: currentlyOpen ? "closed" : "open" }));
  return [overrides, toggle] as const;
}

/** The 洞府 whose 分身 are put away in the list, as the list was last left. */
function useFolded() {
  const [folded, setFolded] = useState<string[]>(() => {
    try {
      const kept = JSON.parse(localStorage.getItem(FOLDED_KEY) ?? "[]");
      return Array.isArray(kept) ? kept.filter((item) => typeof item === "string") : [];
    } catch {
      return [];
    }
  });
  useEffect(() => {
    try {
      localStorage.setItem(FOLDED_KEY, JSON.stringify(folded));
    } catch {
      // Storage may be unavailable; every 洞府 then starts out open.
    }
  }, [folded]);
  const toggle = (workspace: string) => setFolded((now) => (now.includes(workspace) ? now.filter((item) => item !== workspace) : [...now, workspace]));
  return [folded, toggle] as const;
}

/** A word said, in a bubble: a conversation. */
export const CHAT_ICON = <Icon name="chat-left-text" size={15} />;

export function Sidebar({
  sessions,
  activeId,
  openingId = null,
  page,
  tab = "sessions",
  onTab,
  filesPane,
  gitPane,
  gitCount = 0,
  width = SIDEBAR_WIDTH.initial,
  onResize,
  inert,
  onHome,
  onOverview,
  onCapabilities,
  onMcp: _onMcp,
  onSkills: _onSkills,
  onSchedules,
  onChat,
  onOpen,
  onNew,
  onRemote,
  onNewIn,
  onSettings,
  onSearch,
  onRenameSession,
  onForkSession,
  onExportSession,
  onDeleteSession,
  onArchiveSubagents,
  onCleanSubagents,
  onCleanScheduled,
  onRevealWorkspace,
}: SidebarProps) {
  const { locale, t } = useI18n();
  const now = useNow(30_000);
  const [folded, toggleFolded] = useFolded();
  const [subtreeFold, toggleSubtreeFold] = useSubtreeFold();
  const [pinnedIds, togglePin] = usePinnedSessions();
  const [compact, toggleCompact] = useCompactSidebar();
  const [query, setQuery] = useState("");
  const [dragging, setDragging] = useState(false);
  const held = useRef(false);
  const [menu, setMenu] = useState<{ sessionId: string; x: number; y: number; confirm?: "delete" | "clean" | "cleanSubagents" } | null>(null);
  const [renaming, setRenaming] = useState<{ id: string; draft: string } | null>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  useMenuFocus(!!menu, menuRef, () => setMenu(null));

  useEffect(() => {
    if (!menu) return;
    const closeOnPointer = (event: PointerEvent) => {
      if (menuRef.current && event.target instanceof Node && menuRef.current.contains(event.target)) return;
      setMenu(null);
    };
    const closeOnKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        setMenu(null);
      }
    };
    const close = () => setMenu(null);
    window.addEventListener("pointerdown", closeOnPointer, true);
    window.addEventListener("keydown", closeOnKey, true);
    window.addEventListener("blur", close);
    return () => {
      window.removeEventListener("pointerdown", closeOnPointer, true);
      window.removeEventListener("keydown", closeOnKey, true);
      window.removeEventListener("blur", close);
    };
  }, [menu]);

  const openMenu = (sessionId: string, clientX: number, clientY: number) => {
    const x = Math.max(8, Math.min(clientX, window.innerWidth - 228));
    const y = Math.max(8, Math.min(clientY, window.innerHeight - 236));
    setMenu({ sessionId, x, y });
  };

  const idleScheduledIds = sessions.filter((s) => !!s.schedule && s.status === "idle").map((s) => s.id);
  const menuSession = menu ? sessions.find((s) => s.id === menu.sessionId) ?? null : null;
  /** The sessions the search found; null while nothing is searched for. */
  const [found, setFound] = useState<Set<string> | null>(null);
  useEffect(() => {
    if (!query.trim()) {
      setFound(null);
      return;
    }
    // Wait for a pause in typing, and drop an answer that a later search has overtaken.
    let current = true;
    const timer = setTimeout(() => onSearch(query).then((ids) => current && setFound(new Set(ids)), () => current && setFound(new Set())), 200);
    return () => {
      current = false;
      clearTimeout(timer);
    };
    // A session that appears or is renamed while searching is searched too.
  }, [query, sessions.length, onSearch]);
  const shown = useMemo(
    () => (found ? sessions.filter((session) => found.has(session.id)) : sessions),
    [found, sessions],
  );
  // Build a cycle-safe multi-level tree index (depth 0 = main/orphan, 1 = direct child, 2 = grandchild).
  const tree = useMemo(() => buildSessionTree(shown), [shown]);
  const isChild = (session: SessionItem) => (tree.depthOf.get(session.id) ?? 0) > 0;
  const visibleDescendants = (id: string) =>
    tree.descendantsOf(id, { includeArchived: !!found, activeId });
  const isSubtreeOpen = (parentId: string) => {
    if (found) return true;
    const kids = visibleDescendants(parentId);
    if (kids.length === 0) return false;
    const override = subtreeFold[parentId];
    if (override === "open") return true;
    if (override === "closed") {
      // Always reveal if the active session itself or an approval request lives inside.
      return kids.some((n) => n.session.id === activeId || n.session.status === "waiting_approval");
    }
    return parentId === activeId || kids.some((n) => n.session.id === activeId || n.session.status !== "idle");
  };
  const groups = new Map<string, { session: SessionItem; depth: number }[]>();
  // A session in a worktree of its own is listed with the folder it stands for; remote sessions group per connection.
  const homeOf = (session: SessionItem) => session.worktree?.origin ?? session.workspace;
  const groupKeyOf = (session: SessionItem) =>
    session.remote ? `${remoteConnectionKey(session.remote)}::${homeOf(session)}` : homeOf(session);
  for (const session of shown.filter((s) => !isChild(s))) {
    const key = groupKeyOf(session);
    const expanded = isSubtreeOpen(session.id);
    const rows: { session: SessionItem; depth: number }[] = [
      { session, depth: 0 },
      ...(expanded ? visibleDescendants(session.id).map((n) => ({ session: n.session, depth: n.depth })) : []),
    ];
    groups.set(key, [...(groups.get(key) ?? []), ...rows]);
  }
  const menuStats = menuSession ? tree.statsOf(menuSession.id) : null;
  const menuAllDescendants = menuSession ? tree.descendantsOf(menuSession.id, { includeArchived: true }) : [];
  const menuIdleUnarchivedCount = menuAllDescendants.filter(
    (n) => n.session.status === "idle" && !n.session.archived,
  ).length;
  const menuCleanableCount = menuSession
    ? menuAllDescendants.filter((n) => {
        if (n.session.status !== "idle") return false;
        const ownWt = n.session.worktree && n.session.worktree.checkout !== menuSession.worktree?.checkout;
        return !ownWt;
      }).length
    : 0;
  const titleOf = (session: SessionItem) =>
    session.title || (session.parent ? t("nav.childDefault") : t("nav.sessionDefault"));
  const totalWaiting = sessions.filter((session) => session.status === "waiting_approval").length;
  const totalRunning = sessions.filter((session) => session.status === "running").length;
  const waiting = sessions.filter((session) => session.status === "waiting_approval" && !(page === "chat" && session.id === activeId));
  const pinnedSessions = useMemo(
    () =>
      found
        ? []
        : pinnedIds
            .map((id) => sessions.find((s) => s.id === id))
            .filter((s): s is SessionItem => !!s && !s.aside),
    [found, pinnedIds, sessions],
  );
  const pinnedSet = useMemo(() => new Set(pinnedIds), [pinnedIds]);
  const showSwitcher = page === "chat" && !!filesPane && !!onTab;
  const activeTab: SidebarTab = showSwitcher ? (tab === "git" && !gitPane ? "sessions" : tab) : "sessions";

  return (
    <nav className="sidebar" aria-label={t("nav.sidebarAria")} inert={inert || undefined}>
      <div className="sidebar-drag" data-tauri-drag-region />
      {onResize && (
        <div
          className={`sidebar-edge ${dragging ? "dragging" : ""}`}
          role="separator"
          aria-orientation="vertical"
          aria-label={t("sidebar.resizeAria")}
          aria-valuemin={SIDEBAR_WIDTH.least}
          aria-valuemax={SIDEBAR_WIDTH.most}
          aria-valuenow={width}
          tabIndex={0}
          onPointerDown={(e) => {
            e.currentTarget.setPointerCapture(e.pointerId);
            held.current = true;
            setDragging(true);
          }}
          onPointerMove={(e) => held.current && onResize(fitSidebar(e.clientX))}
          onPointerUp={() => {
            held.current = false;
            setDragging(false);
          }}
          onPointerCancel={() => {
            held.current = false;
            setDragging(false);
          }}
          onDoubleClick={() => onResize(SIDEBAR_WIDTH.initial)}
          onKeyDown={(e) => {
            if (e.key === "ArrowRight") onResize(fitSidebar(width + 24));
            if (e.key === "ArrowLeft") onResize(fitSidebar(width - 24));
          }}
        />
      )}
      <button type="button" className="brand" title={t("nav.homeTitle", { version: pkg.version })} aria-current={page === "chat" && !activeId ? "page" : undefined} onClick={onHome}>
        <Logo />
        <span className="brand-name">OmniDoppelganger</span>
        <span className="brand-version">v{pkg.version}</span>
      </button>
      {showSwitcher && (
        <div className="sidebar-modes" role="tablist" aria-label={t("nav.modeAria")}>
          <button
            type="button"
            role="tab"
            aria-selected={activeTab === "sessions"}
            className={`sidebar-mode ${activeTab === "sessions" ? "active" : ""}`}
            onClick={() => onTab("sessions")}
          >
            {t("nav.tabSessions")}
            {waiting.length > 0 && <span className="seal small">{t("nav.sealAwait")}</span>}
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={activeTab === "files"}
            className={`sidebar-mode ${activeTab === "files" ? "active" : ""}`}
            onClick={() => onTab("files")}
          >
            {t("nav.tabFiles")}
          </button>
          {gitPane && (
            <button
              type="button"
              role="tab"
              aria-selected={activeTab === "git"}
              className={`sidebar-mode ${activeTab === "git" ? "active" : ""}`}
              onClick={() => onTab("git")}
            >
              {t("nav.tabGit")}
              {gitCount > 0 && <span className="mode-badge">{gitCount}</span>}
            </button>
          )}
        </div>
      )}
      {activeTab === "files" && filesPane ? (
        <div className="sidebar-pane">{filesPane}</div>
      ) : activeTab === "git" && gitPane ? (
        <div className="sidebar-pane">{gitPane}</div>
      ) : (
        <>
          <div className="sidebar-new">
        <button type="button" className="button primary" onClick={onNew}>
          <Icon name="plus-lg" size={14} />
          {t("nav.newWorkspace")}
        </button>
        {onRemote && (
          <button
            type="button"
            className="button outline"
            title={t("nav.remoteTitle")}
            aria-label={t("nav.remote")}
            onClick={onRemote}
          >
            <Icon name="plug" size={14} />
          </button>
        )}
        <button type="button" className="button outline" title={t("nav.chatTitle")} onClick={onChat}>
          {CHAT_ICON}
          {t("nav.chat")}
        </button>
      </div>
      {onOverview && (
        <button
          type="button"
          className="row-button sidebar-overview-btn"
          aria-current={page === "overview" ? "page" : undefined}
          title={t("nav.overviewTitle")}
          onClick={onOverview}
        >
          <Icon name="layout-grid" size={15} />
          <span className="sidebar-overview-label">{t("nav.overview")}</span>
          {totalWaiting > 0 ? (
            <span className="overview-badge await" title={`${totalWaiting} · ${t("nav.awaiting")}`}>
              {totalWaiting}
            </span>
          ) : totalRunning > 0 ? (
            <span className="overview-badge busy" title={`${totalRunning} · ${t("nav.running")}`}>
              {totalRunning}
            </span>
          ) : null}
        </button>
      )}
      {sessions.length > 0 && (
        <div className="sidebar-search-row">
          <label htmlFor="session-search" className="sr-only">
            {t("nav.searchSessions")}
          </label>
          <input id="session-search" className="input" type="search" placeholder={t("nav.searchPlaceholder")} value={query} onChange={(event) => setQuery(event.target.value)} />
          <button
            type="button"
            className={`icon-button sidebar-density-btn ${compact ? "active" : ""}`}
            aria-pressed={compact}
            aria-label={t("nav.compactToggle")}
            title={t("nav.compactToggle")}
            onClick={toggleCompact}
          >
            <Icon name="rows" size={14} />
          </button>
        </div>
      )}
      {waiting.length > 0 && (
        <div className="awaiting" role="group" aria-label={t("sidebar.awaitGroupAria")}>
          {waiting.map((session) => (
            // A slip of the talisman's own paper: the request it stands for is on that 分身's page.
            <button type="button" key={session.id} className="await-slip" title={`${titleOf(session)} · ${t("sidebar.awaitTip")}`} onClick={() => onOpen(session.id)}>
              <span className="seal small" aria-hidden="true">
                {t("sidebar.awaitSeal")}
              </span>
              <span className="await-title">{titleOf(session)}</span>
              <span className="await-where">{baseName(homeOf(session))}</span>
            </button>
          ))}
        </div>
      )}
      <div className={`sidebar-scroll ${compact ? "compact" : ""}`}>
        {found && shown.length === 0 && <p className="muted">{t("sidebar.emptySearch")}</p>}
        {pinnedSessions.length > 0 && (
          <div className="group pinned-group">
            <div className="group-head pinned-head">
              <span className="pinned-title">
                <Icon name="pin" size={12} />
                {t("nav.pinnedHeading")}
              </span>
              <span className="group-count">{pinnedSessions.length}</span>
            </div>
            {pinnedSessions.map((session) => {
              const isOpening = session.id === openingId;
              const state = isOpening
                ? "opening"
                : session.status === "waiting_approval"
                  ? "await"
                  : session.status === "running"
                    ? "busy"
                    : "";
              return (
                <div className="session-slot pinned-slot" key={`pin-${session.id}`}>
                  <button
                    type="button"
                    className={`row-button session compact-row ${state}`}
                    aria-current={page === "chat" && (session.id === activeId || isOpening) ? "true" : undefined}
                    aria-busy={isOpening || undefined}
                    title={`${titleOf(session)} · ${baseName(homeOf(session))}`}
                    onClick={() => onOpen(session.id)}
                  >
                    <span className={`row-seal ${state}`} aria-hidden={state ? undefined : "true"}>
                      {(state === "busy" || state === "opening") && <Light />}
                      {state === "opening"
                        ? session.remote
                          ? t("sidebar.connectingSeal")
                          : t("sidebar.openingSeal")
                        : state === "await"
                          ? t("sidebar.awaitSeal")
                          : state === "busy"
                            ? t("sidebar.busySeal")
                            : ""}
                    </span>
                    <span className="row-text">
                      <span className="row-title">{titleOf(session)}</span>
                    </span>
                    {session.worktree && <Icon name="diagram-2" size={12} className="pinned-hint-icon" />}
                    {session.remote && <Icon name="plug" size={12} className="pinned-hint-icon" />}
                  </button>
                  <button
                    type="button"
                    className="session-more pinned-unpin"
                    aria-label={t("nav.unpinSession")}
                    title={t("nav.unpinSession")}
                    onClick={(e) => {
                      e.stopPropagation();
                      togglePin(session.id);
                    }}
                  >
                    <Icon name="pin-off" size={12} />
                  </button>
                </div>
              );
            })}
          </div>
        )}
        {[...groups].map(([groupKey, entries]) => {
          const workspace = homeOf(entries[0].session);
          const groupRemote = entries[0]?.session.remote ?? null;
          // A search opens every 洞府 it found something in.
          const closed = !found && folded.includes(groupKey);
          const asking = entries.filter(({ session }) => session.status === "waiting_approval").length;
          const working = entries.filter(({ session }) => session.status === "running").length;
          const displayLabel = groupRemote
            ? `[${remoteShortTag(groupRemote)}] ${baseName(workspace)}`
            : baseName(workspace);
          return (
            <div className={`group ${closed ? "closed" : ""}`} key={groupKey}>
              <div className="group-head">
                <button type="button" className="group-name" title={`${groupRemote ? `${remoteShortTag(groupRemote)} · ` : ""}${workspace}\n点一下${closed ? "展开" : "收起"}这处洞府的分身`} aria-expanded={!closed} disabled={!!found} onClick={() => toggleFolded(groupKey)}>
                  <Icon name="chevron-right" size={12} className="group-caret" />
                  <span className="group-label">{displayLabel}</span>
                  {/* Put away, the 洞府 still says how many are in it, and whether any is at work or waiting. */}
                  {closed && (
                    <span className="group-count">
                      {asking > 0 && <span className="dot await" title={`${asking} 个候旨`} />}
                      {working > 0 && <span className="dot busy" title={`${working} 个运功中`} />}
                      {entries.length}
                    </span>
                  )}
                </button>
                {/* Offered where Git is: a 分身 with a worktree of its own, to work beside the others without touching their files. */}
                {entries.some(({ session }) => session.branch) && (
                  <button
                    type="button"
                    className="group-add apart"
                    title={t("sidebar.newWorktreeInTitle", { name: baseName(workspace) })}
                    aria-label={t("sidebar.newWorktreeInTitle", { name: baseName(workspace) })}
                    onClick={() => (closed && toggleFolded(groupKey), onNewIn(workspace, true, groupRemote))}
                  >
                    <Icon name="diagram-2" size={14} />
                  </button>
                )}
                <button type="button" className="group-add" title={t("sidebar.newInTitle", { name: baseName(workspace) })} aria-label={t("sidebar.newInTitle", { name: baseName(workspace) })} onClick={() => (closed && toggleFolded(groupKey), onNewIn(workspace, false, groupRemote))}>
                  <Icon name="plus-lg" size={13} />
                </button>
              </div>
              {!closed &&
                entries.map(({ session, depth }) => {
                  const child = depth > 0;
                  const depthClass = depth >= 2 ? "depth-2" : depth === 1 ? "depth-1" : "";
                  const isOpening = session.id === openingId;
                  const state = isOpening
                    ? "opening"
                    : session.status === "waiting_approval"
                      ? "await"
                      : session.status === "running"
                        ? "busy"
                        : "";
                  const subStats = !child ? tree.statsOf(session.id) : null;
                  const subExpanded = !child && isSubtreeOpen(session.id);
                  const visibleChildCount = !child ? visibleDescendants(session.id).length : 0;
                  if (renaming?.id === session.id) {
                    const commitRename = () => {
                      if (renaming.draft.trim() !== session.title) onRenameSession?.(session.id, renaming.draft);
                      setRenaming(null);
                    };
                    return (
                      <div className={`session-rename ${child ? `child ${depthClass}` : ""}`} key={session.id}>
                        <input
                          className="input session-rename-input"
                          aria-label="会话名"
                          autoFocus
                          value={renaming.draft}
                          placeholder="留空则用第一句话作名"
                          onChange={(e) => setRenaming({ id: session.id, draft: e.target.value })}
                          onBlur={commitRename}
                          onKeyDown={(e) => {
                            if (e.key === "Enter" && !e.nativeEvent.isComposing) commitRename();
                            if (e.key === "Escape") setRenaming(null);
                          }}
                        />
                      </div>
                    );
                  }
                  const hasMenu = !!(onRenameSession || onForkSession || onDeleteSession || onRevealWorkspace || onArchiveSubagents || onCleanSubagents);
                  return (
                    <div className={`session-slot ${child ? `child ${depthClass}` : ""} ${menu?.sessionId === session.id ? "menu-open" : ""}`} key={session.id}>
                      <button
                        type="button"
                        className={`row-button session ${child ? `child ${depthClass}` : compact ? "compact-row" : ""} ${state}`}
                        aria-current={page === "chat" && (session.id === activeId || isOpening) ? "true" : undefined}
                        aria-busy={isOpening || undefined}
                        title={compact ? `${titleOf(session)} · ${new Date(session.updated_at).toLocaleString()}` : undefined}
                        onClick={() => onOpen(session.id)}
                        onContextMenu={
                          hasMenu
                            ? (e) => {
                                e.preventDefault();
                                openMenu(session.id, e.clientX, e.clientY);
                              }
                            : undefined
                        }
                      >
                        {/* How it stands, as a seal: 候 in cinnabar while it waits for 本尊, 运 in jade while it works, 连 while connecting, a plain ring at rest. */}
                        <span
                          className={`row-seal ${state}`}
                          title={
                            state === "opening"
                              ? session.remote
                                ? t("nav.connectingRow")
                                : t("nav.openingRow")
                              : state === "await"
                                ? t("sidebar.awaitTip")
                                : state === "busy"
                                  ? t("sidebar.busyTip")
                                  : undefined
                          }
                          aria-hidden={state ? undefined : "true"}
                        >
                          {(state === "busy" || state === "opening") && <Light />}
                          {state === "opening"
                            ? session.remote
                              ? t("sidebar.connectingSeal")
                              : t("sidebar.openingSeal")
                            : state === "await"
                              ? t("sidebar.awaitSeal")
                              : state === "busy"
                                ? t("sidebar.busySeal")
                                : ""}
                        </span>
                        <span className="row-text">
                          <span className="row-title">{titleOf(session)}</span>
                          {/* Under the title, small: when it was last at work, and what kind of 分身 it is. A 子分身 or compact row keeps to one line. */}
                          {!child && !compact && (
                            <span className="row-meta">
                              <span className={`row-when ${isOpening ? "connecting" : ""}`} title={new Date(session.updated_at).toLocaleString()}>
                                {isOpening
                                  ? session.remote
                                    ? t("nav.connectingRow")
                                    : t("nav.openingRow")
                                  : state === "await"
                                    ? t("nav.awaiting")
                                    : state === "busy"
                                      ? t("nav.running")
                                      : ago(session.updated_at, now, locale)}
                              </span>
                              {session.remote && (
                                <span className="chip remote-badge" title={remoteShortTag(session.remote)}>
                                  {remoteShortTag(session.remote)}
                                </span>
                              )}
                              {session.fork && <span className="chip kin" title={t("header.forkTitle")}>{t("sidebar.forkChip")}</span>}
                              {session.schedule && <span className="chip kin" title={session.schedule}>{t("sidebar.scheduleChip")}</span>}
                              {session.worktree && <span className="chip kin" title={session.worktree.branch}>{t("sidebar.worktreeChip")}</span>}
                              {subStats && visibleChildCount > 0 && (
                                <span
                                  role="button"
                                  tabIndex={0}
                                  className={`chip kin subtree-toggle ${subExpanded ? "expanded" : ""}`}
                                  title={t("subagent.foldToggle", { count: visibleChildCount })}
                                  aria-label={t("subagent.foldToggle", { count: visibleChildCount })}
                                  aria-expanded={subExpanded}
                                  onClick={(e) => {
                                    e.stopPropagation();
                                    toggleSubtreeFold(session.id, subExpanded);
                                  }}
                                  onKeyDown={(e) => {
                                    if (e.key === "Enter" || e.key === " ") {
                                      e.preventDefault();
                                      e.stopPropagation();
                                      toggleSubtreeFold(session.id, subExpanded);
                                    }
                                  }}
                                >
                                  <Icon name="chevron-right" size={10} className="subtree-caret" />
                                  {!subExpanded && subStats.waiting > 0 && <span className="dot await" />}
                                  {!subExpanded && subStats.running > 0 && <span className="dot busy" />}
                                  {t("subagent.countChip", { count: visibleChildCount })}
                                </span>
                              )}
                            </span>
                          )}
                        </span>
                        {!child && compact && (
                          <span className="compact-trailing">
                            {session.worktree && <Icon name="diagram-2" size={12} className="pinned-hint-icon" />}
                            {subStats && visibleChildCount > 0 && (
                              <span
                                role="button"
                                tabIndex={0}
                                className={`chip kin subtree-toggle ${subExpanded ? "expanded" : ""}`}
                                title={t("subagent.foldToggle", { count: visibleChildCount })}
                                aria-label={t("subagent.foldToggle", { count: visibleChildCount })}
                                aria-expanded={subExpanded}
                                onClick={(e) => {
                                  e.stopPropagation();
                                  toggleSubtreeFold(session.id, subExpanded);
                                }}
                                onKeyDown={(e) => {
                                  if (e.key === "Enter" || e.key === " ") {
                                    e.preventDefault();
                                    e.stopPropagation();
                                    toggleSubtreeFold(session.id, subExpanded);
                                  }
                                }}
                              >
                                {visibleChildCount}
                              </span>
                            )}
                          </span>
                        )}
                      </button>
                      {hasMenu && !child && (
                        <button
                          type="button"
                          className="session-more"
                          aria-label={titleOf(session)}
                          aria-haspopup="menu"
                          aria-expanded={menu?.sessionId === session.id}
                          title={t("sidebar.manageTitle")}
                          onClick={(e) => {
                            e.stopPropagation();
                            if (menu?.sessionId === session.id) {
                              setMenu(null);
                              return;
                            }
                            const rect = e.currentTarget.getBoundingClientRect();
                            openMenu(session.id, rect.right, rect.bottom + 4);
                          }}
                        >
                          <Icon name="three-dots" size={14} />
                        </button>
                      )}
                    </div>
                  );
                })}
            </div>
          );
        })}
      </div>
        </>
      )}
      <div className="sidebar-foot">
        {onCapabilities && (
          <button
            type="button"
            className="row-button"
            aria-current={page === "capabilities" || page === "plugins" || page === "skills" || page === "mcp" ? "page" : undefined}
            title={t("nav.capabilitiesTitle")}
            onClick={onCapabilities}
          >
            <Icon name="box-seam" size={15} />
            {t("nav.capabilities")}
          </button>
        )}
        <button type="button" className="row-button" aria-current={page === "schedules" ? "page" : undefined} title={t("nav.schedulesTitle")} onClick={onSchedules}>
          <Icon name="clock" size={15} />
          {t("nav.schedules")}
        </button>
        <button type="button" className="row-button" aria-current={page === "settings" ? "page" : undefined} onClick={onSettings}>
          <Icon name="gear" size={15} />
          {t("nav.settings")}
        </button>
      </div>
      {menu && menuSession && (
        <div
          ref={menuRef}
          className="session-menu"
          role="menu"
          aria-label={`「${titleOf(menuSession)}」操作菜单`}
          style={{ left: `${menu.x}px`, top: `${menu.y}px` }}
        >
          {menu.confirm === "delete" ? (
            <div className="session-menu-confirm">
              <p>删除「{titleOf(menuSession)}」及其快照，不可恢复。</p>
              <div className="session-menu-confirm-acts">
                <button type="button" className="button text small" onClick={() => setMenu({ ...menu, confirm: undefined })}>
                  取消
                </button>
                <button
                  type="button"
                  className="button solid small"
                  onClick={() => {
                    const id = menuSession.id;
                    setMenu(null);
                    onDeleteSession?.(id);
                  }}
                >
                  确认删掉
                </button>
              </div>
            </div>
          ) : menu.confirm === "clean" ? (
            <div className="session-menu-confirm">
              <p>一并清理 {idleScheduledIds.length} 个已收功的功课分身？</p>
              <div className="session-menu-confirm-acts">
                <button type="button" className="button text small" onClick={() => setMenu({ ...menu, confirm: undefined })}>
                  取消
                </button>
                <button
                  type="button"
                  className="button solid small"
                  onClick={() => {
                    const ids = [...idleScheduledIds];
                    setMenu(null);
                    onCleanScheduled?.(ids);
                  }}
                >
                  确认清扫
                </button>
              </div>
            </div>
          ) : menu.confirm === "cleanSubagents" ? (
            <div className="session-menu-confirm">
              <p>{t("subagent.cleanConfirm", { count: menuCleanableCount })}</p>
              <div className="session-menu-confirm-acts">
                <button type="button" className="button text small" onClick={() => setMenu({ ...menu, confirm: undefined })}>
                  取消
                </button>
                <button
                  type="button"
                  className="button solid small"
                  onClick={() => {
                    const id = menuSession.id;
                    setMenu(null);
                    onCleanSubagents?.(id);
                  }}
                >
                  确认清理
                </button>
              </div>
            </div>
          ) : (
            <>
              <button
                type="button"
                role="menuitem"
                className="session-menu-item"
                onClick={() => {
                  togglePin(menuSession.id);
                  setMenu(null);
                }}
              >
                {pinnedSet.has(menuSession.id) ? t("nav.unpinSession") : t("nav.pinSession")}
              </button>
              {onRenameSession && (
                <button
                  type="button"
                  role="menuitem"
                  className="session-menu-item"
                  onClick={() => {
                    setRenaming({ id: menuSession.id, draft: menuSession.title });
                    setMenu(null);
                  }}
                >
                  {t("sidebar.renameSession")}
                </button>
              )}
              {!menuSession.parent && onForkSession && (
                <button
                  type="button"
                  role="menuitem"
                  className="session-menu-item"
                  onClick={() => {
                    const id = menuSession.id;
                    setMenu(null);
                    onForkSession(id);
                  }}
                >
                  {t("sidebar.forkSession")}
                </button>
              )}
              {onExportSession && (
                <button
                  type="button"
                  role="menuitem"
                  className="session-menu-item"
                  onClick={() => {
                    const { id, title } = menuSession;
                    setMenu(null);
                    onExportSession(id, title);
                  }}
                >
                  {t("sidebar.exportSession")}
                </button>
              )}
              {onRevealWorkspace && (
                <button
                  type="button"
                  role="menuitem"
                  className="session-menu-item"
                  onClick={() => {
                    const id = menuSession.id;
                    setMenu(null);
                    onRevealWorkspace(id);
                  }}
                >
                  {t("sidebar.revealWorkspace")}
                </button>
              )}
              {onCleanScheduled && menuSession.schedule && idleScheduledIds.length > 1 && (
                <button
                  type="button"
                  role="menuitem"
                  className="session-menu-item"
                  onClick={() => setMenu({ ...menu, confirm: "clean" })}
                >
                  {t("sidebar.cleanScheduled", { count: idleScheduledIds.length })}
                </button>
              )}
              {!menuSession.parent && onArchiveSubagents && menuIdleUnarchivedCount > 0 && (
                <button
                  type="button"
                  role="menuitem"
                  className="session-menu-item"
                  onClick={() => {
                    const id = menuSession.id;
                    setMenu(null);
                    onArchiveSubagents(id, true);
                  }}
                >
                  {t("subagent.archiveMenu", { count: menuIdleUnarchivedCount })}
                </button>
              )}
              {!menuSession.parent && onArchiveSubagents && menuStats && menuStats.archived > 0 && (
                <button
                  type="button"
                  role="menuitem"
                  className="session-menu-item"
                  onClick={() => {
                    const id = menuSession.id;
                    setMenu(null);
                    onArchiveSubagents(id, false);
                  }}
                >
                  {t("subagent.unarchiveMenu", { count: menuStats.archived })}
                </button>
              )}
              {!menuSession.parent && onCleanSubagents && menuCleanableCount > 0 && (
                <button
                  type="button"
                  role="menuitem"
                  className="session-menu-item"
                  onClick={() => setMenu({ ...menu, confirm: "cleanSubagents" })}
                >
                  {t("subagent.cleanMenu", { count: menuCleanableCount })}
                </button>
              )}
              {onDeleteSession && (
                <>
                  <div className="session-menu-sep" role="separator" />
                  <button
                    type="button"
                    role="menuitem"
                    className="session-menu-item danger"
                    disabled={menuSession.status !== "idle"}
                    title={menuSession.status !== "idle" ? t("sidebar.deleteBusyTitle") : undefined}
                    onClick={() => setMenu({ ...menu, confirm: "delete" })}
                  >
                    {t("sidebar.deleteSession")}
                  </button>
                </>
              )}
            </>
          )}
        </div>
      )}
    </nav>
  );
}
