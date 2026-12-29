import {
  type ComponentProps,
  type Dispatch,
  type ReactNode,
  type SetStateAction,
  Suspense,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import type { useSessionController } from "../hooks/useSessionController";
import type { useWorkbenchState } from "../hooks/useWorkbenchState";
import { useI18n } from "../i18n";
import { api } from "../lib/api";
import { type Row, type Usage, shortCount } from "../lib/fold";
import { turnAt } from "../lib/replay";
import { buildSessionTree } from "../lib/sessionTree";
import { foldWorkflow } from "../lib/workflowView";
import type { SlashCommand } from "../lib/slash";
import type { Envelope, GitStatus, Mode, Provider, QueuedMessage, RemoteConnectionStatus, SessionItem, SettingsView, Status } from "../lib/types";
import { AgentJobsPane } from "./AgentJobsPane";
import { joinWs } from "./AppPanes";
import { AsidePane } from "./AsidePane";
import { type CancelledNextStep, Composer, type ComposerSeed, type QuotePayload } from "./Composer";
import { ChatEmptyStage } from "./EmptyStage";
import { Guard, lazyWithRetry } from "./Guard";
import { ReplayBar } from "./Replay";
import { SessionHeader } from "./SessionHeader";
import { type PanelTab, SidePanel } from "./SidePanel";
import { Studio, type StudioMode } from "./Studio";
import { Transcript } from "./Transcript";
import { Workbench, WorkbenchTabsBar } from "./Workbench";
import { WorkflowTimeline } from "./WorkflowTimeline";

const TerminalPane = lazyWithRetry(() => import("./TerminalPane"));
const DiffViewer = lazyWithRetry(() => import("./DiffViewer").then((m) => ({ default: m.DiffViewer })));

export interface ActiveSessionStageProps {
  active: SessionItem;
  sessions: SessionItem[];
  events: Envelope[];
  queued: QueuedMessage[];
  status: Status;
  rows: Row[];
  stops: number[];
  spent: Usage;
  costUsd: number | null;
  planReady: boolean;
  cancelledNextStep?: CancelledNextStep | null;
  isChatSession: boolean;
  isProjectSession: boolean;
  canAside: boolean;
  settings: SettingsView | null;
  providers: Provider[];
  replay: ReturnType<typeof useSessionController>["replay"];
  setReplay: Dispatch<SetStateAction<ReturnType<typeof useSessionController>["replay"]>>;
  wb: ReturnType<typeof useWorkbenchState>;
  fsRefreshTick: number;
  gitRefreshTick: number;
  sidebarHidden: boolean;
  onShowSidebar: () => void;
  panelHidden: boolean;
  onTogglePanel: () => void;
  /** Keep the panel toggle in the session header (compact drawer layout); otherwise it lives on the panel's rail. */
  panelToggleInHeader: boolean;
  remoteConnections?: RemoteConnectionStatus[];
  onReconnectRemote?: () => void;
  banners: ReactNode;
  drafts: ComponentProps<typeof Composer>["drafts"];
  seed: ComposerSeed | null;
  onClearSeed: () => void;
  slashCommands: SlashCommand[];
  listedCheck: (provider: string) => boolean;
  keyedCheck: (provider: string) => boolean;
  onSaveLimit: (limit: number | "auto") => void;
  onOpenSession: (id: string) => void;
  onOpenSplitSession?: (id: string) => void;
  onLandSubagent?: (id: string) => void;
  onLandSubagentBatch?: (ids: string[]) => Promise<void> | void;
  onForkFrom: (turn?: number, text?: string) => void;
  onOpenHandoff?: () => void;
  onExportSession: (id: string, title: string) => void;
  onDeleteSession: (id: string) => void;
  onRefreshSessions: () => void;
  onSessionUpdated: (item: SessionItem) => void;
  onNote: (note: string) => void;
  onError: (err: unknown) => void;
  onDecide: ComponentProps<typeof Transcript>["onDecide"];
  onAnswer: ComponentProps<typeof Transcript>["onAnswer"];
  onOpenFile: ComponentProps<typeof Transcript>["onOpenFile"];
  onPicture: ComponentProps<typeof Transcript>["onPicture"];
  versionOf: ComponentProps<typeof Transcript>["versionOf"];
  onQuoteIntoMain: (input: QuotePayload) => void;
  onQuoteIntoAside: (input: QuotePayload) => void;
  onGitChanged?: (status: GitStatus) => void;
  onAttachIntoMain: (absPath: string) => void;
  onAttachIntoAside: (absPath: string) => void;
  onAttachImageIntoMain: (image: import("../lib/types").Image) => void;
  onAttachImageIntoAside: (image: import("../lib/types").Image) => void;
  onSwitchMode: (mode: Mode) => Promise<void>;
  onCarryOut: ComponentProps<typeof Composer>["onCarryOut"];
  onSend: ComponentProps<typeof Composer>["onSend"];
  onCancelQueued: (index: number) => void;
  onRecallQueued: (index: number, message: QueuedMessage) => void;
}

function formatTurnDuration(ms: number): string {
  const totalSecs = Math.max(0, Math.floor(ms / 1000));
  const mins = Math.floor(totalSecs / 60);
  const secs = totalSecs % 60;
  return mins > 0 ? `${mins}m ${secs}s` : `${secs}s`;
}

function TurnLiveStatusBar({
  status,
  events,
  spent,
}: {
  status: Status;
  events: Envelope[];
  spent: Usage;
}) {
  const { t } = useI18n();
  const turnStartMs = useMemo(() => {
    for (let i = events.length - 1; i >= 0; i--) {
      if (events[i].type === "turn/start") {
        const parsed = Date.parse(events[i].ts);
        if (!Number.isNaN(parsed)) return parsed;
      }
    }
    return null;
  }, [events]);
  const [nowMs, setNowMs] = useState(() => Date.now());
  useEffect(() => {
    setNowMs(Date.now());
    const timer = window.setInterval(() => setNowMs(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, [turnStartMs, status]);

  const elapsed = turnStartMs ? formatTurnDuration(nowMs - turnStartMs) : null;
  const totalTokens = spent.spent.input + spent.spent.output;
  const waiting = status === "waiting_approval";

  return (
    <div className={`turn-live-bar ${waiting ? "waiting" : "running"}`} role="status" aria-live="polite">
      <span className={`turn-live-dot ${waiting ? "waiting" : "running"}`} aria-hidden="true" />
      {elapsed && <span className="turn-live-stat mono">{elapsed}</span>}
      {totalTokens > 0 && (
        <>
          {elapsed && <span className="turn-live-sep" aria-hidden="true">·</span>}
          <span className="turn-live-stat mono">{t("turnBar.tokens", { count: shortCount(totalTokens) })}</span>
        </>
      )}
      <span className="turn-live-sep" aria-hidden="true">·</span>
      <span className="turn-live-label">{waiting ? t("turnBar.waiting") : t("turnBar.running")}</span>
    </div>
  );
}

export function ActiveSessionStage(props: ActiveSessionStageProps) {
  const { active, replay, wb, canAside, isProjectSession, onError, onOpenFile } = props;
  const { openWorkbenchFile } = wb;
  const { t } = useI18n();

  const handleUndo = useCallback(
    (turn: number) => {
      api.undoTurn(active.id, turn).catch(onError);
    },
    [active.id, onError],
  );

  const handleOpenSource = useCallback(
    (rawPath: string, line?: number) => {
      const normalized = rawPath.replace(/\\/g, "/");
      const ws = active.workspace.replace(/\\/g, "/").replace(/\/+$/, "");
      if (ws && normalized.startsWith(`${ws}/`)) {
        openWorkbenchFile(normalized.slice(ws.length + 1), false, line);
        return;
      }
      if (normalized.startsWith("/") || normalized.startsWith("~/") || /^[A-Za-z]:\//.test(normalized)) {
        onOpenFile?.(rawPath, false).catch(onError);
        return;
      }
      openWorkbenchFile(normalized.replace(/^\.\//, ""), false, line);
    },
    [active.workspace, openWorkbenchFile, onOpenFile, onError],
  );

  const handleDeliverNow = useCallback(() => {
    api.deliverQueued(active.id).catch(onError);
  }, [active.id, onError]);

  const ancestors = active.parent ? buildSessionTree(props.sessions).ancestorsOf(active.id) : [];

  return (
    <>
      <Guard name={t("guard.header")} className="bar" resetKey={active.id}>
        <SessionHeader
          session={active}
          ancestors={ancestors}
          onOpenAncestor={props.onOpenSession}
          parent={props.sessions.find((s) => s.id === active.parent)}
          onOpenParent={() => active.parent && props.onOpenSession(active.parent)}
          source={props.sessions.find((s) => s.id === active.fork?.session)}
          onOpenSource={() => active.fork && props.onOpenSession(active.fork.session)}
          handoffSource={props.sessions.find((s) => s.id === active.handoff_from)}
          onOpenHandoffSource={() => active.handoff_from && props.onOpenSession(active.handoff_from)}
          onFork={() => props.onForkFrom()}
          onHandoff={props.onOpenHandoff}
          onExport={props.rows.length > 0 ? () => props.onExportSession(active.id, active.title) : undefined}
          replaying={!!replay}
          onReplay={() => props.setReplay(replay || props.stops.length === 0 ? null : { at: 0, playing: true, speed: 1 })}
          onLand={() =>
            api.landSession(active.id).then((landed) => {
              props.onNote(
                landed.commits
                  ? `已并回：${landed.commits} 个提交合并进了洞府的 ${landed.into} 分支。`
                  : "这个分身的工作树里没有新的改动，没什么可并回的。",
              );
              props.onRefreshSessions();
            }, props.onError)
          }
          sidebarHidden={props.sidebarHidden}
          onToggleSidebar={props.onShowSidebar}
          panelHidden={props.panelHidden}
          onTogglePanel={props.onTogglePanel}
          showPanelToggle={props.panelToggleInHeader}
          remoteConnections={props.remoteConnections}
          onReconnectRemote={props.onReconnectRemote}
          onError={props.onError}
          onRename={(title) => api.renameSession(active.id, title).then(props.onSessionUpdated, props.onError)}
          onDelete={() => api.deleteSession(active.id).then(() => props.onDeleteSession(active.id), props.onError)}
        />
      </Guard>
      {props.banners}
      {(() => {
        const workflow = foldWorkflow(props.events);
        return workflow && !replay ? (
          <WorkflowTimeline
            sessionId={active.id}
            workflow={workflow}
            status={props.status}
            onOpenSession={props.onOpenSession}
            onError={props.onError}
          />
        ) : null;
      })()}
      {isProjectSession && wb.wbTabs.length > 0 && !replay && (
        <Guard name={t("guard.tabsBar")} resetKey={active.id}>
          <WorkbenchTabsBar
            tabs={wb.wbTabs}
            inWorkbench={wb.showWorkbench}
            activeTabId={wb.activeTabId}
            chatStatus={props.status}
            onSelectChat={() => wb.setInWorkbench(false)}
            onSelectTab={(id) => (wb.setActiveTabId(id), wb.setInWorkbench(true))}
            onMoveTab={wb.moveWorkbenchTab}
            onCloseTab={wb.closeWorkbenchTab}
            onCloseAllTabs={wb.closeAllWorkbenchTabs}
          />
        </Guard>
      )}
      {wb.showWorkbench ? (
        <Guard name={t("guard.workbench")} className="fill" resetKey={active.id}>
          <Workbench
            sessionId={active.id}
            tabs={wb.wbTabs}
            activeTabId={wb.activeTabId}
            refreshTick={props.fsRefreshTick}
            onQuoteToMain={props.onQuoteIntoMain}
            onQuoteToAside={canAside ? props.onQuoteIntoAside : undefined}
            onAttachPath={(rel) => props.onAttachIntoMain(joinWs(active.workspace, rel))}
            onAttachToAside={canAside ? (rel) => props.onAttachIntoAside(joinWs(active.workspace, rel)) : undefined}
            onError={props.onError}
            renderDiff={(tab) => (
              <Suspense fallback={<div className="viewer-placeholder muted">…</div>}>
                <DiffViewer
                  key={tab.id}
                  sessionId={active.id}
                  path={tab.path}
                  stage={tab.stage}
                  commit={tab.commit}
                  repo={tab.repo}
                  refreshTick={props.gitRefreshTick}
                  onOpenSource={(relPath, line) => wb.openWorkbenchFile(relPath, false, line)}
                  onQuoteToMain={props.onQuoteIntoMain}
                  onQuoteToAside={canAside ? props.onQuoteIntoAside : undefined}
                  onGitChanged={props.onGitChanged}
                />
              </Suspense>
            )}
          />
        </Guard>
      ) : (
        <>
          {props.rows.length === 0 && props.queued.length === 0 ? (
            <ChatEmptyStage
              active={active}
              isChatSession={props.isChatSession}
              chatFolder={props.settings?.chat_folder}
              providers={props.providers}
            />
          ) : (
            <Guard name={t("guard.transcript")} className="fill" resetKey={active.id}>
              <Transcript
                key={active.id}
                sessionId={active.id}
                rows={props.rows}
                queued={replay ? [] : props.queued}
                status={replay ? "idle" : props.status}
                mode={active.mode}
                origin={active.parent ? "agent" : active.schedule ? "schedule" : "user"}
                sessions={props.sessions}
                copied={active.fork?.turn ?? 0}
                frozen={!!replay}
                onOpen={props.onOpenSession}
                onOpenSplit={isProjectSession && !replay ? props.onOpenSplitSession : undefined}
                onLandSubagent={!replay ? props.onLandSubagent : undefined}
                onLandSubagentBatch={!replay ? props.onLandSubagentBatch : undefined}
                onDecide={props.onDecide}
                onAnswer={props.onAnswer}
                onUndo={handleUndo}
                onFork={active.parent ? undefined : props.onForkFrom}
                onOpenFile={props.onOpenFile}
                onOpenSource={isProjectSession ? handleOpenSource : undefined}
                onPicture={props.onPicture}
                versionOf={props.versionOf}
                onDeliverNow={replay ? undefined : handleDeliverNow}
                onRecallQueued={replay ? undefined : props.onRecallQueued}
                onCancelQueued={replay ? undefined : props.onCancelQueued}
                onQuoteToMain={replay ? undefined : props.onQuoteIntoMain}
                onQuoteToAside={canAside ? props.onQuoteIntoAside : undefined}
                onAttachToMain={replay ? undefined : props.onAttachIntoMain}
                onAttachToAside={canAside ? props.onAttachIntoAside : undefined}
                onAttachImageToMain={replay ? undefined : props.onAttachImageIntoMain}
                onAttachImageToAside={canAside ? props.onAttachImageIntoAside : undefined}
              />
            </Guard>
          )}
          {replay && (
            <ReplayBar
              at={replay.at}
              count={props.stops.length}
              playing={replay.playing}
              speed={replay.speed}
              turn={turnAt(props.events, props.stops[replay.at] ?? 0)}
              time={new Date(props.events[props.stops[replay.at] ?? 0]?.ts ?? Date.now()).toLocaleTimeString([], {
                hour: "2-digit",
                minute: "2-digit",
                second: "2-digit",
              })}
              onSeek={(at) => props.setReplay((now) => now && { ...now, at })}
              onPlaying={(p) => props.setReplay((now) => now && { ...now, playing: p })}
              onSpeed={(s) => props.setReplay((now) => now && { ...now, speed: s })}
              onExit={() => props.setReplay(null)}
            />
          )}
          {!replay && props.status !== "idle" && (
            <TurnLiveStatusBar status={props.status} events={props.events} spent={props.spent} />
          )}
          <div style={{ display: replay ? "none" : "contents" }}>
            <Guard name={t("guard.composer")} className="under" resetKey={active.id}>
              <Composer
                key={active.id}
                sessionKey={active.id}
                workspace={active.workspace}
                displayWorkspace={active.worktree?.origin}
                branch={active.branch}
                remote={active.remote}
                drafts={props.drafts}
                status={props.status}
                providers={props.providers}
                listed={props.listedCheck}
                keyed={props.keyedCheck}
                providerId={active.provider}
                model={active.model}
                effort={active.effort ?? props.settings?.settings.effort ?? "high"}
                effortSet={active.effort !== null}
                efforts={props.settings?.efforts ?? ["low", "medium", "high", "xhigh", "max"]}
                onEffort={(effort) => api.setEffort(active.id, effort).then(props.onSessionUpdated, props.onError)}
                listModels={api.listModels}
                onModel={(p, m) => api.setModel(active.id, p, m).then(props.onSessionUpdated, props.onError)}
                vision={active.vision}
                mode={active.mode}
                usage={props.spent}
                costUsd={props.costUsd}
                contextLimit={active.context_limit}
                contextCeiling={active.context_ceiling}
                contextSetting={props.settings?.settings.context_limit ?? active.context_limit}
                contextAuto={!!props.settings?.settings.context_auto}
                onLimit={props.onSaveLimit}
                planReady={props.planReady}
                cancelledNextStep={props.cancelledNextStep}
                onMode={(mode) => props.onSwitchMode(mode).catch(props.onError)}
                onCarryOut={props.onCarryOut}
                onSend={props.onSend}
                onStop={() => api.cancelTurn(active.id).catch(props.onError)}
                onCompact={(focus) => api.compactSession(active.id, focus).catch(props.onError)}
                trustable={active.worktree !== null}
                seed={props.seed}
                onSeedConsumed={props.onClearSeed}
                commands={props.slashCommands}
              />
            </Guard>
          </div>
        </>
      )}
    </>
  );
}

export interface AppRightPanelProps {
  onOpenSession: (id: string) => void;
  active: SessionItem | undefined;
  activeId: string | null;
  sessions: SessionItem[];
  status: Status;
  replaying: boolean;
  canAside: boolean;
  isProjectSession: boolean;
  showWorkbench: boolean;
  compactLayout: boolean;
  strip: boolean;
  panelWidth: number;
  sidebarWidth: number;
  files: ComponentProps<typeof SidePanel>["files"];
  runs: ComponentProps<typeof SidePanel>["runs"];
  plan: ComponentProps<typeof SidePanel>["todos"];
  made: ComponentProps<typeof SidePanel>["products"];
  workspaceFilesPane?: ComponentProps<typeof SidePanel>["workspaceFilesPane"];
  gitPane?: ComponentProps<typeof SidePanel>["gitPane"];
  gitCount?: number;
  summonTab: { id: number; tab: PanelTab } | null;
  requestedStudioMode?: { id: number; mode: StudioMode; peerId?: string } | null;
  onLandSession?: (id: string) => void;
  drafts: ComponentProps<typeof Composer>["drafts"];
  providers: Provider[];
  defaultEffort: string;
  efforts: string[];
  contextSetting: number;
  contextAuto: boolean;
  asideSeed: ComposerSeed | null;
  onClearAsideSeed: () => void;
  onRecallAsideQueued: (message: QueuedMessage) => void;
  listedCheck: (provider: string) => boolean;
  keyedCheck: (provider: string) => boolean;
  onSaveLimit: (limit: number | "auto", onDone: () => void) => void;
  onRefreshSessions: () => void;
  onAsideId: (asideId: string | null) => void;
  onForwardFromAside: (text: string) => void;
  onQuoteIntoChat: (input: QuotePayload) => void;
  onResize: (width: number) => void;
  onWiden: () => void;
  /** Fold the open panel to its strip, or open the strip; shown on the panel's own rail (not in compact drawer mode). */
  onTogglePanel: () => void;
  panelExpanded?: boolean;
  onTogglePanelExpand?: () => void;
  onCloseDrawer: () => void;
  onTabActivated?: (tab: PanelTab) => void;
  onInspectFile?: (relPath: string) => void;
  onOpenFile: ComponentProps<typeof SidePanel>["onOpenFile"];
  onRestoreArtifact: ComponentProps<typeof SidePanel>["onRestoreArtifact"];
  onSaveArtifactCopy: ComponentProps<typeof SidePanel>["onSaveArtifactCopy"];
  onError: (err: unknown) => void;
}

export function AppRightPanel(props: AppRightPanelProps) {
  const { active, canAside, replaying, compactLayout } = props;
  const { t } = useI18n();
  const drawerHostRef = useRef<HTMLDivElement>(null);

  // Trap Tab focus inside the drawer and return focus to trigger when rendered as a narrow-screen modal drawer.
  useEffect(() => {
    if (!compactLayout) return;
    const prevFocused = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    const host = drawerHostRef.current;
    const focusables = () =>
      host
        ? [...host.querySelectorAll<HTMLElement>('button:not(:disabled), [href], input:not(:disabled), select:not(:disabled), textarea:not(:disabled), [tabindex]:not([tabindex="-1"])')].filter(
            (el) => el.offsetParent !== null,
          )
        : [];
    requestAnimationFrame(() => {
      if (host && !host.contains(document.activeElement)) {
        focusables()[0]?.focus();
      }
    });
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Tab") return;
      const list = focusables();
      if (list.length === 0) return;
      const first = list[0];
      const last = list[list.length - 1];
      if (event.shiftKey && document.activeElement === first) {
        event.preventDefault();
        last.focus();
      } else if (!event.shiftKey && document.activeElement === last) {
        event.preventDefault();
        first.focus();
      }
    };
    document.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("keydown", onKeyDown);
      prevFocused?.focus();
    };
  }, [compactLayout]);

  return (
    <>
      {compactLayout && <div className="panel-scrim" aria-hidden="true" onClick={props.onCloseDrawer} />}
      <div ref={drawerHostRef} style={{ display: "contents" }}>
        <Guard name={t("guard.panel")} className="panel" resetKey={props.activeId}>
          <SidePanel
            key={JSON.stringify([active?.workspace, replaying])}
            studioPane={active && props.isProjectSession && !replaying ? (
              <Studio
                key={active.id}
                active={active}
                sessions={props.sessions}
                requestedMode={props.requestedStudioMode}
                onOpen={props.onOpenSession}
                onLand={props.onLandSession}
                onError={props.onError}
                onQuote={props.onQuoteIntoChat}
              />
            ) : undefined}
            files={props.files}
            runs={props.runs}
            todos={props.plan}
            products={props.made}
            workspace={active?.workspace}
            width={props.panelWidth}
            sidebarWidth={props.sidebarWidth}
            onResize={props.onResize}
            narrow={props.strip}
            onWiden={props.onWiden}
            working={props.status === "running"}
            frozen={replaying}
            workspaceFilesPane={props.workspaceFilesPane}
            gitPane={props.gitPane}
            gitCount={props.gitCount}
            renderAside={
              canAside && active
                ? (visible) => (
                    <AsidePane
                      key={active.id}
                      main={active}
                      visible={visible}
                      sessions={props.sessions}
                      onAsideId={props.onAsideId}
                      onForward={props.onForwardFromAside}
                      onRecallQueued={props.onRecallAsideQueued}
                      onError={props.onError}
                      renderComposer={({ aside, status: asideStatus, usage: asideUsage, onItem, onSend: sendAside, onStop: stopAside, onCompact: compactAside }) => (
                        <Composer
                          key={aside.id}
                          sessionKey={aside.id}
                          workspace={aside.workspace}
                          drafts={props.drafts}
                          status={asideStatus}
                          providers={props.providers}
                          listed={props.listedCheck}
                          keyed={props.keyedCheck}
                          providerId={aside.provider}
                          model={aside.model}
                          effort={aside.effort ?? props.defaultEffort}
                          effortSet={aside.effort !== null}
                          efforts={props.efforts}
                          onEffort={(effort) => api.setEffort(aside.id, effort).then(onItem, props.onError)}
                          listModels={api.listModels}
                          onModel={(p, m) => api.setModel(aside.id, p, m).then(onItem, props.onError)}
                          vision={aside.vision}
                          mode={aside.mode}
                          usage={asideUsage}
                          contextLimit={aside.context_limit}
                          contextCeiling={aside.context_ceiling}
                          contextSetting={props.contextSetting || aside.context_limit}
                          contextAuto={props.contextAuto}
                          onLimit={(limit) =>
                            props.onSaveLimit(limit, () => {
                              props.onRefreshSessions();
                              api.asideSession(active.id).then(
                                (v) => v && onItem((({ events: _, abandoned_brief: __, ...it }) => it)(v)),
                                () => undefined,
                              );
                            })
                          }
                          planReady={false}
                          onMode={(mode) => api.setMode(aside.id, mode).then(onItem, props.onError)}
                          onCarryOut={() => undefined}
                          onSend={sendAside}
                          onStop={stopAside}
                          onCompact={compactAside}
                          trustable={false}
                          seed={props.asideSeed}
                          onSeedConsumed={props.onClearAsideSeed}
                          commands={[]}
                          aside
                          acceptDrops={visible && props.showWorkbench}
                          placeholder={
                            props.status !== "idle"
                              ? t("composer.asidePlaceholderBusy")
                              : t("composer.asidePlaceholderIdle")
                          }
                        />
                      )}
                    />
                  )
                : undefined
            }
            jobsPane={
              active && !replaying ? (
                <AgentJobsPane sessionId={active.id} runs={props.runs} onSendToChat={props.onQuoteIntoChat} onError={props.onError} />
              ) : undefined
            }
            terminalPane={
              active && !replaying ? (
                <Suspense fallback={<div className="viewer-placeholder muted">…</div>}>
                  <TerminalPane sessionId={active.id} onSendToChat={props.onQuoteIntoChat} onError={props.onError} />
                </Suspense>
              ) : undefined
            }
            summonTab={props.summonTab}
            onInspectFile={props.onInspectFile}
            onOpenFile={props.onOpenFile}
            onRestoreArtifact={props.onRestoreArtifact}
            onSaveArtifactCopy={props.onSaveArtifactCopy}
            onCloseDrawer={compactLayout ? props.onCloseDrawer : undefined}
            onTogglePanel={compactLayout ? undefined : props.onTogglePanel}
            expanded={compactLayout ? false : !!props.panelExpanded}
            onToggleExpand={compactLayout ? undefined : props.onTogglePanelExpand}
            onTabActivated={props.onTabActivated}
          />
        </Guard>
      </div>
    </>
  );
}
