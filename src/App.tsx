import { type CSSProperties, Suspense, useCallback, useEffect, useRef, useState } from "react";
import { AppLeftSidebar, PANEL_STRIP_WIDTH, WorkspaceFilesPane, WorkspaceGitPane, normalizeQuote } from "./components/AppPanes";
import type { QuotePayload } from "./components/Composer";
import { HomeEmptyStage, OpeningSessionStage, SecondaryPageStage, buildJumpActs } from "./components/EmptyStage";
import { Guard, lazyWithRetry } from "./components/Guard";
import { Jump } from "./components/Jump";
import type { PanelTab } from "./components/SidePanel";
import type { StudioMode } from "./components/Studio";
import type { SidebarTab } from "./components/Sidebar";
import type { SettingsTab } from "./components/Settings";
import type { CapabilitiesTab } from "./components/CapabilitiesHubPage";
import { StatusBanners } from "./components/StatusBanners";
import { WindowControls } from "./components/WindowControls";
import { useCompactLayout, useGlobalShortcuts, usePanel, useSidebar, useTheme } from "./hooks/useGlobalShortcuts";
import { useSessionController } from "./hooks/useSessionController";
import { reviewTaskPrompt, useSlashCommands } from "./hooks/useSlashCommands";
import { useWorkbenchState } from "./hooks/useWorkbenchState";
import { useWorkspaceGitSync } from "./hooks/useWorkspaceGitSync";
import { formatMessage, I18nProvider, resolveEffectiveLocale } from "./i18n";
import { api } from "./lib/api";
import { forwarded } from "./lib/aside";
import { hydratePriceCatalog } from "./lib/pricing";
import { isProviderEnabled, isProviderKeyed } from "./lib/providers";
import { remoteConnectionKey } from "./lib/remote";
import type { OpeningMeta } from "./lib/sessionState";

const ActiveSessionStage = lazyWithRetry(() =>
  import("./components/ActiveSessionStage").then((m) => ({ default: m.ActiveSessionStage })),
);
const AppRightPanel = lazyWithRetry(() =>
  import("./components/ActiveSessionStage").then((m) => ({ default: m.AppRightPanel })),
);
const RemoteModal = lazyWithRetry(() =>
  import("./components/RemoteModal").then((m) => ({ default: m.RemoteModal })),
);
const SshAuthModal = lazyWithRetry(() =>
  import("./components/SshAuthModal").then((m) => ({ default: m.SshAuthModal })),
);
const HandoffModal = lazyWithRetry(() =>
  import("./components/HandoffModal").then((m) => ({ default: m.HandoffModal })),
);
const WorkflowLauncher = lazyWithRetry(() =>
  import("./components/WorkflowLauncher").then((m) => ({ default: m.WorkflowLauncher })),
);
const SettingsPage = lazyWithRetry(() =>
  import("./components/Settings").then((m) => ({ default: m.SettingsPage })),
);

export default function App() {
  const ctl = useSessionController();
  const { state, dispatch, fail, refresh, refreshSettings, saved, scheduled, active, activeId, replay, setReplay } = ctl;
  const [jumping, setJumping] = useState<"all" | "files" | null>(null);
  const [remoteModalOpen, setRemoteModalOpen] = useState(false);
  const openRemoteModal = useCallback(() => setRemoteModalOpen(true), []);
  const [handoffOpen, setHandoffOpen] = useState(false);
  const openHandoffModal = useCallback(() => setHandoffOpen(true), []);
  const [workflowOpen, setWorkflowOpen] = useState(false);
  const openWorkflowModal = useCallback(() => setWorkflowOpen(true), []);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [settingsTab, setSettingsTab] = useState<SettingsTab>("model");
  const [capabilitiesTab, setCapabilitiesTab] = useState<CapabilitiesTab>("all");
  const locale = resolveEffectiveLocale(
    state.settings?.settings.locale,
    state.settings?.settings.ui_style ?? "modern",
  );
  useTheme(
    state.settings?.settings.theme,
    state.settings?.settings.light_theme,
    state.settings?.settings.dark_theme,
    state.settings?.settings.ui_style,
  );

  useEffect(() => {
    api.getPriceCatalog().then(hydratePriceCatalog).catch(() => undefined);
  }, []);

  const providers = state.settings?.providers ?? [];
  const defaultProvider = providers.find((provider) => provider.id === state.settings?.settings.provider);
  const missingKey = !!defaultProvider && !isProviderKeyed(defaultProvider.id, providers, state.settings?.keys);
  const inChat = state.page === "chat";
  const compactLayout = useCompactLayout();
  const [sidebar, setSidebar] = useSidebar();
  const [leftTab, setLeftTab] = useState<SidebarTab>("sessions");
  const [panel, setPanel] = usePanel(active?.workspace);
  const [panelExpanded, setPanelExpanded] = useState(false);
  const [drawerOpen, setDrawerOpen] = useState(false);
  const [peek, setPeek] = useState(false);
  const [summonPanelTab, setSummonPanelTab] = useState<{ id: number; tab: PanelTab } | null>(null);
  const [requestedStudioMode, setRequestedStudioMode] = useState<{ id: number; mode: StudioMode; peerId?: string } | null>(null);
  const prevActiveIdRef = useRef(activeId);
  useEffect(() => {
    if (prevActiveIdRef.current !== activeId) {
      prevActiveIdRef.current = activeId;
      setPeek(false);
      setSummonPanelTab(null);
      setDrawerOpen(false);
    }
  });

  const isChatSession = !!active && ctl.chatting(active);
  const isProjectSession = !!active && !isChatSession;
  const activeWorkspace = active?.workspace ?? "";

  const openingSession = state.openingId ? state.sessions.find((s) => s.id === state.openingId) ?? null : null;
  const openingTarget: OpeningMeta | null = openingSession
    ? {
        title: openingSession.title,
        workspace: openingSession.worktree?.origin ?? openingSession.workspace,
        branch: openingSession.branch,
        remote: openingSession.remote,
      }
    : (state.openingMeta ?? null);
  const openingRemoteConnected = openingTarget?.remote
    ? ctl.remoteConnections.some(
        (c) => c.key === remoteConnectionKey(openingTarget.remote!) && c.state === "connected",
      )
    : false;
  const openingImmediate = !!openingTarget?.remote && !openingRemoteConnected;
  const openingKey = state.openingId ?? (state.openingMeta ? `meta:${state.openingMeta.workspace}` : null);
  const [delayedOpening, setDelayedOpening] = useState(false);
  useEffect(() => {
    if (!openingKey || openingImmediate) {
      setDelayedOpening(false);
      return;
    }
    const timer = window.setTimeout(() => setDelayedOpening(true), 150);
    return () => window.clearTimeout(timer);
  }, [openingKey, openingImmediate]);
  const showOpeningStage = inChat && !!openingTarget && (openingImmediate || delayedOpening);

  const git = useWorkspaceGitSync({
    inChat,
    isProjectSession,
    activeId,
    activeWorkspace,
    events: state.events,
    onExternalBranchChange: refresh,
  });

  const wb = useWorkbenchState({
    inChat,
    isProjectSession,
    activeWorkspace,
    replaying: !!replay,
    selectedGitRepo: git.selectedGitRepo,
    leftTab,
    setLeftTab,
  });

  const canAside = !!active && !active.parent && !replay;
  const strip = !compactLayout && (panel.hidden || (ctl.made.length === 0 && ctl.plan.length === 0 && !peek && !panel.pinned));
  const panelHidden = compactLayout ? !drawerOpen : strip;
  const showPanel = inChat && !!active && !showOpeningStage && (!compactLayout || drawerOpen);
  const drawerInert = compactLayout && drawerOpen && showPanel;
  const togglePanel = () => {
    if (compactLayout) setDrawerOpen((o) => (!o && setPeek(true), !o));
    else if (strip) (setPeek(true), setPanel({ ...panel, hidden: false, pinned: true }));
    else setPanel({ ...panel, hidden: true });
  };
  const showWorkbenchRef = useRef(wb.showWorkbench);
  showWorkbenchRef.current = wb.showWorkbench;

  const summonPanel = useCallback(
    (tab: PanelTab) => {
      dispatch({ type: "page", page: "chat" });
      setPanel((cur) => ({ ...cur, hidden: false, pinned: true }));
      setDrawerOpen(true);
      setPeek(true);
      setSummonPanelTab({ id: Date.now(), tab });
    },
    [dispatch, setPanel],
  );
  const summonAside = useCallback(() => summonPanel("chat"), [summonPanel]);
  const summonTerminal = useCallback(() => summonPanel("terminal"), [summonPanel]);
  const summonBoard = useCallback(() => {
    const id = Date.now();
    setRequestedStudioMode({ id, mode: "board" });
    summonPanel("studio");
  }, [summonPanel]);
  const summonSplitPeer = useCallback(
    (peerId: string) => {
      const id = Date.now();
      setRequestedStudioMode({ id, mode: "split", peerId });
      summonPanel("studio");
    },
    [summonPanel],
  );
  const handleLandSession = useCallback(
    (sid: string) => {
      void api.landSession(sid).then((landed) => {
        dispatch({
          type: "note",
          note: landed.commits
            ? `已并回：${landed.commits} 个提交合并进了洞府的 ${landed.into} 分支。`
            : "这个分身的工作树里没有新的改动，没什么可并回的。",
        });
        refresh();
      }, fail);
    },
    [dispatch, refresh, fail],
  );
  const handleLandSubagentBatch = useCallback(
    async (ids: string[]) => {
      try {
        const res = await api.landSubagentWorktrees(ids, false);
        const totalCommits = res.landed.reduce((sum, entry) => sum + entry.commits, 0);
        if (res.failed) {
          dispatch({
            type: "error",
            error: formatMessage(locale, "subagent.landFailedBatch", {
              landed: res.landed.length,
              name: res.failed.name || res.failed.session_id,
              branch: res.failed.branch,
              error: res.failed.error,
            }),
          });
        } else {
          dispatch({
            type: "note",
            note: formatMessage(locale, "subagent.landedBatch", {
              count: res.landed.length,
              commits: totalCommits,
            }),
          });
        }
        refresh();
      } catch (err) {
        fail(err);
      }
    },
    [dispatch, locale, refresh, fail],
  );
  const handleArchiveSubagents = useCallback(
    (parentId: string, archived: boolean) => {
      void api.archiveSubagents(parentId, archived).then((changed) => {
        if (changed.length > 0) {
          dispatch({
            type: "note",
            note: formatMessage(locale, archived ? "subagent.archivedNote" : "subagent.unarchivedNote", {
              count: changed.length,
            }),
          });
        }
        refresh();
      }, fail);
    },
    [dispatch, locale, refresh, fail],
  );
  const handleCleanSubagents = useCallback(
    (parentId: string) => {
      void api.cleanSubagents(parentId).then((deleted) => {
        dispatch({
          type: "note",
          note:
            deleted.length > 0
              ? formatMessage(locale, "subagent.cleanedNote", { count: deleted.length })
              : formatMessage(locale, "subagent.noneCleanable"),
        });
        refresh();
      }, fail);
    },
    [dispatch, locale, refresh, fail],
  );

  const quoteIntoMain = useCallback(
    (input: QuotePayload) => {
      if (wb.showWorkbench) wb.setInWorkbench(false);
      ctl.setSeed({ id: Date.now(), quote: normalizeQuote(input, locale) });
    },
    [wb.showWorkbench, wb.setInWorkbench, ctl.setSeed, locale],
  );
  const quoteIntoAside = useCallback(
    (input: QuotePayload) => {
      if (!canAside) return;
      ctl.setAsideSeed({ id: Date.now(), quote: normalizeQuote(input, locale) });
      summonAside();
    },
    [canAside, summonAside, ctl.setAsideSeed, locale],
  );
  const quoteIntoChat = useCallback(
    (input: QuotePayload) => (wb.showWorkbench && canAside ? quoteIntoAside(input) : quoteIntoMain(input)),
    [wb.showWorkbench, canAside, quoteIntoAside, quoteIntoMain],
  );
  const attachIntoMain = useCallback(
    (absPath: string) => {
      if (wb.showWorkbench) wb.setInWorkbench(false);
      ctl.setSeed({ id: Date.now(), attachPaths: [absPath] });
    },
    [wb.showWorkbench, wb.setInWorkbench, ctl.setSeed],
  );
  const attachIntoAside = useCallback(
    (absPath: string) => {
      if (!canAside) return;
      ctl.setAsideSeed({ id: Date.now(), attachPaths: [absPath] });
      summonAside();
    },
    [canAside, summonAside, ctl.setAsideSeed],
  );
  const attachImageIntoMain = useCallback(
    (image: import("./lib/types").Image) => {
      if (wb.showWorkbench) wb.setInWorkbench(false);
      ctl.setSeed({ id: Date.now(), attachImages: [image] });
    },
    [wb.showWorkbench, wb.setInWorkbench, ctl.setSeed],
  );
  const attachImageIntoAside = useCallback(
    (image: import("./lib/types").Image) => {
      if (!canAside) return;
      ctl.setAsideSeed({ id: Date.now(), attachImages: [image] });
      summonAside();
    },
    [canAside, summonAside, ctl.setAsideSeed],
  );

  const handleForwardFromAside = useCallback(
    (text: string) => {
      ctl.send(forwarded(text, locale));
      if (ctl.stateRef.current.status !== "idle") {
        dispatch({ type: "note", note: formatMessage(locale, "aside.forwardedQueued") });
      } else if (showWorkbenchRef.current) {
        dispatch({ type: "note", note: formatMessage(locale, "aside.forwardedIdle") });
      }
    },
    [ctl.send, ctl.stateRef, dispatch, locale],
  );

  useGlobalShortcuts({
    inChat,
    isProjectSession,
    hasActive: !!active,
    compactLayout,
    drawerOpen,
    setDrawerOpen,
    setJumping,
    setSidebar,
    summonTerminal,
    summonBoard,
  });

  const toOverview = useCallback(() => {
    setSettingsOpen(false);
    refresh();
    dispatch({ type: "page", page: "overview" });
  }, [refresh, dispatch]);
  const toSchedules = useCallback(() => {
    setSettingsOpen(false);
    api.listSchedules().then((schedules) => dispatch({ type: "schedules", schedules }), fail);
    dispatch({ type: "page", page: "schedules" });
  }, [dispatch, fail]);
  const toSettings = useCallback(() => (refreshSettings(), setSettingsOpen(true)), [refreshSettings]);
  const toCapabilities = useCallback(() => (setSettingsOpen(false), setCapabilitiesTab("all"), refreshSettings(), dispatch({ type: "page", page: "capabilities" })), [refreshSettings, dispatch]);
  const toMemory = useCallback(() => (setSettingsTab("memory"), refreshSettings(), setSettingsOpen(true)), [refreshSettings]);
  const toPlugins = useCallback(() => (setSettingsOpen(false), setCapabilitiesTab("plugins"), refreshSettings(), dispatch({ type: "page", page: "capabilities" })), [refreshSettings, dispatch]);
  const toMcp = useCallback(() => (setSettingsOpen(false), setCapabilitiesTab("mcp"), refreshSettings(), dispatch({ type: "page", page: "capabilities" })), [refreshSettings, dispatch]);
  const toSkills = useCallback(() => (setSettingsOpen(false), setCapabilitiesTab("skills"), refreshSettings(), dispatch({ type: "page", page: "capabilities" })), [refreshSettings, dispatch]);
  const usePluginPrompt = useCallback(
    (prompt: string) => {
      setSettingsOpen(false);
      if (active) {
        dispatch({ type: "page", page: "chat" });
        if (wb.showWorkbench) wb.setInWorkbench(false);
        ctl.setSeed({ id: Date.now(), text: prompt });
        return;
      }
      api.startChat().then(
        (view) => {
          ctl.open(view.id);
          ctl.setSeed({ id: Date.now(), text: prompt });
        },
        fail,
      );
    },
    [active, dispatch, wb.showWorkbench, wb.setInWorkbench, ctl.setSeed, ctl.open, fail],
  );
  const showSidebarTab = useCallback(
    (tab: SidebarTab) => {
      if (tab === "files") {
        summonPanel("workspace_files");
        return;
      }
      if (tab === "git") {
        summonPanel("git");
        return;
      }
      dispatch({ type: "page", page: "chat" });
      setSidebar((cur) => ({ ...cur, hidden: false }));
      setLeftTab(tab);
    },
    [dispatch, setSidebar, summonPanel],
  );

  const slashCommands = useSlashCommands({
    active,
    isChatSession,
    status: state.status,
    events: state.events,
    settingsSkills: state.settings?.skills,
    hasRows: ctl.rows.length > 0,
    hasStops: ctl.stops.length > 0,
    fsRefreshTick: git.fsRefreshTick,
    createIn: ctl.createIn,
    openRemote: openRemoteModal,
    summonAside,
    summonTerminal,
    summonBoard,
    openHandoff: openHandoffModal,
    openWorkflow: openWorkflowModal,
    forkFrom: ctl.forkFrom,
    exportSession: ctl.exportSession,
    send: ctl.send,
    showSidebarTab,
    startReplay: () => setReplay({ at: 0, playing: true, speed: 1 }),
    toMcp,
    toSkills,
    toPlugins,
    toMemory,
    toSchedules,
    toSettings,
    onSessionUpdated: (item) => dispatch({ type: "session", item }),
    onNote: (note) => dispatch({ type: "note", note }),
    onError: fail,
  });

  const listedCheck = useCallback(
    (provider: string) => !!state.settings && !!providers.find((known) => known.id === provider && isProviderEnabled(state.settings!, known)),
    [state.settings, providers],
  );
  const keyedCheck = useCallback(
    (provider: string) => isProviderKeyed(provider, providers, state.settings?.keys),
    [providers, state.settings?.keys],
  );

  const saveLimit = (limit: number | "auto", onDone: () => void) => {
    if (!state.settings) return;
    const next = limit === "auto" ? { ...state.settings.settings, context_auto: true } : { ...state.settings.settings, context_limit: limit, context_auto: false };
    saved(api.saveSettings(next)).then(onDone);
  };

  const banners = (
    <StatusBanners
      error={state.error}
      note={state.note}
      active={active}
      replaying={!!replay}
      onDismissError={() => dispatch({ type: "error", error: null })}
      onDismissNote={() => dispatch({ type: "note", note: null })}
      onTrusted={(item, note) => (dispatch({ type: "session", item }), dispatch({ type: "note", note }))}
      onError={fail}
    />
  );

  return (
    <I18nProvider locale={locale}>
      <div
        className={[
          "app",
          showPanel && "with-panel",
          showPanel && panelExpanded && !strip && !compactLayout && "panel-expanded",
          sidebar.hidden && "sidebar-hidden",
        ]
          .filter(Boolean)
          .join(" ")}
        style={{ "--sidebar-width": `${sidebar.width}px`, "--panel-width": `${strip ? PANEL_STRIP_WIDTH : panel.width}px` } as CSSProperties}
      >
        <WindowControls />
        {!sidebar.hidden && (
          <AppLeftSidebar
            inert={drawerInert}
            sessions={state.sessions}
            active={active}
            activeId={activeId}
            openingId={state.openingId}
            isProjectSession={isProjectSession}
            canAside={canAside}
            page={settingsOpen ? "settings" : state.page}
            tab={leftTab}
            onTab={setLeftTab}
            width={sidebar.width}
            onResize={(width) => setSidebar({ ...sidebar, width })}
            status={state.status}
            activeWbFile={wb.activeWbFile}
            fsRefreshTick={git.fsRefreshTick}
            gitRefreshTick={git.gitRefreshTick}
            gitChangeCount={git.gitChangeCount}
            gitBadges={git.gitBadges}
            gitState={git.gitState}
            onSelectGitRepo={git.setSelectedGitRepo}
            onSetGitState={git.setGitState}
            onBumpRefresh={git.bumpRefresh}
            onOpenFile={wb.openWorkbenchFile}
            onOpenDiff={wb.openWorkbenchDiff}
            onAttachMain={attachIntoMain}
            onAttachAside={attachIntoAside}
            onDeletedPath={wb.handleDeletedWorkspacePath}
            onRenamedPath={wb.handleRenamedWorkspacePath}
            onAskReview={() => (ctl.send(reviewTaskPrompt(locale)), wb.showWorkbench && wb.setInWorkbench(false))}
            onHome={ctl.goHome}
            onOverview={toOverview}
            onCapabilities={toCapabilities}
            onMcp={toMcp}
            onSkills={toSkills}
            onSchedules={toSchedules}
            onSettings={toSettings}
            onChat={ctl.chat}
            onOpen={ctl.open}
            onNew={ctl.create}
            onRemote={openRemoteModal}
            onNewIn={ctl.createIn}
            onForkSession={ctl.forkSessionById}
            onDeleteSession={(id) => api.deleteSession(id).then(() => ctl.dispatchDeleted(id), fail)}
            onArchiveSubagents={handleArchiveSubagents}
            onCleanSubagents={handleCleanSubagents}
            onExportSession={ctl.exportSession}
            onCleanScheduled={(ids) => void ctl.cleanScheduledSessions(ids)}
            onSessionUpdated={(item) => dispatch({ type: "session", item })}
            onNote={(note) => dispatch({ type: "note", note })}
            onError={fail}
          />
        )}
        <main className="main" inert={drawerInert || undefined}>
          <div className="stage-drag" data-tauri-drag-region />
          {!(inChat && active && !showOpeningStage) && banners}
          {!inChat ? (
            <SecondaryPageStage
              page={state.page}
              settingsTab={settingsTab}
              onSettingsTabChange={setSettingsTab}
              capabilitiesTab={capabilitiesTab}
              onCapabilitiesTabChange={setCapabilitiesTab}
              settings={state.settings}
              schedules={state.schedules}
              sessions={state.sessions}
              active={active}
              isProjectSession={isProjectSession}
              onUsePrompt={usePluginPrompt}
              saved={saved}
              scheduled={scheduled}
              refreshSettings={refreshSettings}
              onSettingsLoaded={(settings) => dispatch({ type: "settings", settings })}
              onSchedulesLoaded={(schedules) => dispatch({ type: "schedules", schedules })}
              onOpenSession={ctl.open}
              onLandSession={handleLandSession}
              onCleanSessions={(ids) => void ctl.cleanScheduledSessions(ids)}
              onNote={(note) => dispatch({ type: "note", note })}
              onError={fail}
            />
          ) : showOpeningStage && openingTarget ? (
            <OpeningSessionStage target={openingTarget} onCancel={ctl.cancelOpening} />
          ) : active ? (
            <Suspense fallback={null}>
              <ActiveSessionStage
                active={active}
                sessions={state.sessions}
                events={state.events}
                queued={state.queued}
                status={state.status}
                rows={ctl.rows}
                stops={ctl.stops}
                spent={ctl.spent}
                costUsd={ctl.costUsd}
                planReady={ctl.planReady}
                cancelledNextStep={ctl.cancelledNextStep}
                isChatSession={isChatSession}
                isProjectSession={isProjectSession}
                canAside={canAside}
                settings={state.settings}
                providers={providers}
                replay={replay}
                setReplay={setReplay}
                wb={wb}
                fsRefreshTick={git.fsRefreshTick}
                gitRefreshTick={git.gitRefreshTick}
                sidebarHidden={sidebar.hidden}
                onShowSidebar={() => setSidebar((cur) => ({ ...cur, hidden: false }))}
                panelHidden={panelHidden}
                onTogglePanel={togglePanel}
                panelToggleInHeader={compactLayout}
                remoteConnections={ctl.remoteConnections}
                onReconnectRemote={
                  active.remote
                    ? () => {
                        api
                          .connectRemote(active.remote!)
                          .then(() => {
                            ctl.refreshRemoteConnections();
                            ctl.open(active.id);
                          })
                          .catch(fail);
                      }
                    : undefined
                }
                banners={banners}
                drafts={ctl.draftsRef.current}
                seed={ctl.seed}
                onClearSeed={() => ctl.setSeed(null)}
                slashCommands={slashCommands}
                listedCheck={listedCheck}
                keyedCheck={keyedCheck}
                onSaveLimit={(limit) => saveLimit(limit, refresh)}
                onOpenSession={ctl.open}
                onOpenSplitSession={summonSplitPeer}
                onLandSubagent={handleLandSession}
                onLandSubagentBatch={handleLandSubagentBatch}
                onForkFrom={ctl.forkFrom}
                onOpenHandoff={openHandoffModal}
                onExportSession={ctl.exportSession}
                onDeleteSession={ctl.dispatchDeleted}
                onRefreshSessions={refresh}
                onSessionUpdated={(item) => dispatch({ type: "session", item })}
                onNote={(note) => dispatch({ type: "note", note })}
                onError={fail}
                onDecide={ctl.decide}
                onAnswer={ctl.answer}
                onOpenFile={ctl.openFile}
                onPicture={ctl.pictureOf}
                versionOf={ctl.versionOf}
                onQuoteIntoMain={quoteIntoMain}
                onQuoteIntoAside={quoteIntoAside}
                onGitChanged={(nextStatus) => {
                  git.setGitState(nextStatus);
                  git.bumpRefresh();
                }}
                onBranchSwitched={(item) => {
                  dispatch({ type: "session", item });
                  git.bumpRefresh();
                }}
                onAttachIntoMain={attachIntoMain}
                onAttachIntoAside={attachIntoAside}
                onAttachImageIntoMain={attachImageIntoMain}
                onAttachImageIntoAside={attachImageIntoAside}
                onSwitchMode={ctl.switchMode}
                onCarryOut={ctl.carryOut}
                onSend={ctl.send}
                onCancelQueued={ctl.cancelQueued}
                onRecallQueued={ctl.recallQueued}
              />
            </Suspense>
          ) : (
            <HomeEmptyStage
              missingKey={missingKey}
              defaultProviderName={defaultProvider?.name}
              sessions={state.sessions}
              schedules={state.schedules}
              onCreate={ctl.create}
              onRemote={openRemoteModal}
              onChat={ctl.chat}
              onOpenSettings={toSettings}
              onOpenSession={ctl.open}
              onOpenSchedules={toSchedules}
            />
          )}
        </main>
        {jumping && (
          <Guard name={formatMessage(locale, "guard.jump")} resetKey={jumping} onDismiss={() => setJumping(null)}>
            <Jump
              mode={jumping}
              sessions={state.sessions}
              acts={buildJumpActs({ isProjectSession, active, goHome: ctl.goHome, create: ctl.create, openRemote: openRemoteModal, chat: ctl.chat, openLeftTab: showSidebarTab, summonAside, summonTerminal, toPlugins, toSkills, toMcp, toSchedules, toSettings }, locale)}
              onOpen={ctl.open}
              onSearch={api.searchSessions}
              onSearchFiles={isProjectSession && activeId ? (q) => api.searchWorkspaceFiles(activeId, q, 60) : undefined}
              onOpenFile={isProjectSession ? (relPath, line) => (dispatch({ type: "page", page: "chat" }), wb.openWorkbenchFile(relPath, false, line)) : undefined}
              onClose={() => setJumping(null)}
            />
          </Guard>
        )}
        {remoteModalOpen && (
          <Guard name={formatMessage(locale, "guard.remote")} resetKey="remote-modal" onDismiss={() => setRemoteModalOpen(false)}>
            <Suspense fallback={null}>
              <RemoteModal
                connections={ctl.remoteConnections}
                onRefreshConnections={ctl.refreshRemoteConnections}
                onOpenedSession={(sid) => {
                  refresh();
                  ctl.open(sid);
                }}
                onClose={() => setRemoteModalOpen(false)}
              />
            </Suspense>
          </Guard>
        )}
        {handoffOpen && active && (
          <Guard name={formatMessage(locale, "handoff.title")} resetKey={active.id} onDismiss={() => setHandoffOpen(false)}>
            <Suspense fallback={null}>
              <HandoffModal
                session={active}
                providers={providers}
                onHandedOff={(view) => {
                  refresh();
                  ctl.open(view.id);
                  dispatch({ type: "note", note: formatMessage(locale, "handoff.doneNote") });
                }}
                onClose={() => setHandoffOpen(false)}
                onError={fail}
              />
            </Suspense>
          </Guard>
        )}
        {workflowOpen && active && (
          <Guard name={formatMessage(locale, "workflow.title")} resetKey={active.id} onDismiss={() => setWorkflowOpen(false)}>
            <Suspense fallback={null}>
              <WorkflowLauncher
                sessionId={active.id}
                onStarted={() => {
                  if (wb.showWorkbench) wb.setInWorkbench(false);
                }}
                onClose={() => setWorkflowOpen(false)}
                onError={fail}
              />
            </Suspense>
          </Guard>
        )}
        {settingsOpen && state.settings && (
          <div className="settings-scrim" role="presentation" onClick={() => setSettingsOpen(false)}>
            <div
              className="settings-modal"
              role="dialog"
              aria-modal="true"
              aria-label={formatMessage(locale, "nav.settings")}
              onClick={(e) => e.stopPropagation()}
            >
              <Guard name={formatMessage(locale, "guard.settings")} className="fill" resetKey="settings-modal" onDismiss={() => setSettingsOpen(false)}>
                <Suspense fallback={<div className="viewer-placeholder muted">…</div>}>
                  <SettingsPage
                    view={state.settings}
                    onSave={(s) => saved(api.saveSettings(s))}
                    onSaveKey={(provider, key) => saved(api.saveApiKey(provider, key))}
                    onAddProvider={(kind, name) =>
                      api.addProvider(kind, name).then(
                        (added) => (dispatch({ type: "settings", settings: added.view }), added),
                        (e) => (fail(e), null),
                      )
                    }
                    onRemoveProvider={(provider) => saved(api.removeProvider(provider))}
                    onRevoke={(workspace, grant) => saved(api.revokeGrant(workspace, grant))}
                    onSaveMcp={(cfg) => api.saveMcpConfig(cfg).then((s) => (dispatch({ type: "settings", settings: s }), null), (e) => String(e))}
                    initialTab={settingsTab}
                    onTabChange={setSettingsTab}
                    onRefresh={refreshSettings}
                    listModels={api.listModels}
                    activeSessionId={active?.id ?? null}
                    canInstallProject={isProjectSession && Boolean(active?.project_trusted)}
                    onUsePrompt={usePluginPrompt}
                    onClose={() => setSettingsOpen(false)}
                  />
                </Suspense>
              </Guard>
            </div>
          </div>
        )}
        {ctl.sshPrompts.length > 0 && (
          <Guard name={formatMessage(locale, "guard.remote")} resetKey={ctl.sshPrompts[0].id} onDismiss={() => ctl.dismissSshPrompt(ctl.sshPrompts[0].id)}>
            <Suspense fallback={null}>
              <SshAuthModal
                key={ctl.sshPrompts[0].id}
                prompt={ctl.sshPrompts[0]}
                onResolved={ctl.dismissSshPrompt}
              />
            </Suspense>
          </Guard>
        )}
        {showPanel && (
          <Suspense fallback={null}>
            <AppRightPanel
              onOpenSession={ctl.open}
              active={active}
              activeId={activeId}
              sessions={state.sessions}
              status={state.status}
              replaying={!!replay}
              canAside={canAside}
              isProjectSession={isProjectSession}
              showWorkbench={wb.showWorkbench}
              compactLayout={compactLayout}
              strip={strip}
              panelWidth={panel.width}
              sidebarWidth={sidebar.hidden ? 0 : sidebar.width}
              files={ctl.files}
              runs={ctl.runs}
              plan={ctl.plan}
              made={ctl.made}
              workspaceFilesPane={
                isProjectSession && active ? (
                  <WorkspaceFilesPane
                    active={active}
                    activeWbFile={wb.activeWbFile}
                    fsRefreshTick={git.fsRefreshTick}
                    gitBadges={git.gitBadges}
                    canAside={canAside}
                    onOpenFile={wb.openWorkbenchFile}
                    onAttachMain={attachIntoMain}
                    onAttachAside={attachIntoAside}
                    onDeletedPath={wb.handleDeletedWorkspacePath}
                    onRenamedPath={wb.handleRenamedWorkspacePath}
                    onBumpRefresh={git.bumpRefresh}
                    onError={fail}
                  />
                ) : undefined
              }
              gitPane={
                isProjectSession && active ? (
                  <WorkspaceGitPane
                    active={active}
                    status={state.status}
                    gitState={git.gitState}
                    gitRefreshTick={git.gitRefreshTick}
                    onSelectGitRepo={git.setSelectedGitRepo}
                    onSetGitState={git.setGitState}
                    onBumpRefresh={git.bumpRefresh}
                    onSessionUpdated={(item) => dispatch({ type: "session", item })}
                    onOpenDiff={wb.openWorkbenchDiff}
                    onOpenFile={wb.openWorkbenchFile}
                    onAskReview={() => (ctl.send(reviewTaskPrompt(locale)), wb.showWorkbench && wb.setInWorkbench(false))}
                    onNote={(note) => dispatch({ type: "note", note })}
                    onError={fail}
                  />
                ) : undefined
              }
              gitCount={git.gitChangeCount}
              summonTab={summonPanelTab}
              requestedStudioMode={requestedStudioMode}
              onLandSession={handleLandSession}
              drafts={ctl.draftsRef.current}
              providers={providers}
              defaultEffort={state.settings?.settings.effort ?? "high"}
              efforts={state.settings?.efforts ?? ["low", "medium", "high", "xhigh", "max"]}
              contextSetting={state.settings?.settings.context_limit ?? 0}
              contextAuto={!!state.settings?.settings.context_auto}
              asideSeed={ctl.asideSeed}
              onClearAsideSeed={() => ctl.setAsideSeed(null)}
              onRecallAsideQueued={(message) =>
                ctl.setAsideSeed({
                  id: Date.now(),
                  text: message.text,
                  attachPaths: message.files.length > 0 ? message.files : undefined,
                  attachImages: message.images.length > 0 ? message.images : undefined,
                })
              }
              listedCheck={listedCheck}
              keyedCheck={keyedCheck}
              onSaveLimit={saveLimit}
              onRefreshSessions={refresh}
              onAsideId={(aid) => active && aid && ctl.asideIdsRef.current.set(active.id, aid)}
              onForwardFromAside={handleForwardFromAside}
              onQuoteIntoChat={quoteIntoChat}
              onResize={(width) => {
                setPanelExpanded(false);
                setPanel({ ...panel, width });
              }}
              onWiden={() => (setPeek(true), setPanel((cur) => ({ ...cur, hidden: false, pinned: true })))}
              onTogglePanel={togglePanel}
              panelExpanded={panelExpanded}
              onTogglePanelExpand={() => setPanelExpanded((v) => !v)}
              onCloseDrawer={() => setDrawerOpen(false)}
              onTabActivated={(tab) => {
                if (tab === "workspace_files" || tab === "git") git.bumpRefresh();
              }}
              onInspectFile={isProjectSession ? (relPath) => wb.openWorkbenchFile(relPath, false) : undefined}
              onOpenFile={ctl.openFile}
              onRestoreArtifact={ctl.restoreArtifact}
              onSaveArtifactCopy={ctl.saveArtifactCopy}
              onError={fail}
            />
          </Suspense>
        )}
      </div>
    </I18nProvider>
  );
}
