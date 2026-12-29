import { Suspense, useEffect, useState } from "react";
import { formatMessage, getCurrentLocale, type Locale, useI18n } from "../i18n";
import { api } from "../lib/api";
import { modeHintFor, modeOf } from "../lib/modes";
import { cliOf } from "../lib/providers";
import { remoteBadgeLabel } from "../lib/remote";
import type { OpeningMeta, State } from "../lib/sessionState";
import type { Provider, Schedule, SessionItem, SettingsView } from "../lib/types";
import { Logo, Mountains } from "./Backdrop";
import { Combo } from "./Combo";
import { ConfirmBubble } from "./ConfirmBubble";
import { Desk } from "./Desk";
import { FormDialog } from "./FormDialog";
import { Guard, lazyWithRetry } from "./Guard";
import { Info } from "./Hint";
import { Icon } from "./Icon";
import type { SidebarTab } from "./Sidebar";
import type { SettingsTab } from "./Settings";
import type { CapabilitiesTab } from "./CapabilitiesHubPage";
import { CHAT_ICON } from "./Sidebar";
import { sameDiffView, sameFileView } from "../lib/refresh";

export { Combo, ConfirmBubble, FormDialog, Info, sameDiffView, sameFileView };

const SettingsPage = lazyWithRetry(() => import("./Settings").then((m) => ({ default: m.SettingsPage })));
const McpPage = lazyWithRetry(() => import("./Mcp").then((m) => ({ default: m.McpPage })));
const SkillsPage = lazyWithRetry(() => import("./Skills").then((m) => ({ default: m.SkillsPage })));
const PluginsPage = lazyWithRetry(() => import("./Plugins").then((m) => ({ default: m.PluginsPage })));
const SchedulesPage = lazyWithRetry(() => import("./Schedules").then((m) => ({ default: m.SchedulesPage })));
const OverviewPage = lazyWithRetry(() => import("./OverviewPage").then((m) => ({ default: m.OverviewPage })));
const CapabilitiesHubPage = lazyWithRetry(() =>
  import("./CapabilitiesHubPage").then((m) => ({ default: m.CapabilitiesHubPage })),
);

export interface SecondaryPageStageProps {
  page: State["page"];
  settingsTab?: SettingsTab;
  onSettingsTabChange?: (tab: SettingsTab) => void;
  capabilitiesTab?: CapabilitiesTab;
  onCapabilitiesTabChange?: (tab: CapabilitiesTab) => void;
  settings: SettingsView | null;
  schedules: Schedule[];
  sessions: SessionItem[];
  active: SessionItem | undefined;
  isProjectSession?: boolean;
  onUsePrompt?: (prompt: string) => void;
  saved: (req: Promise<SettingsView>) => Promise<unknown>;
  scheduled: (req: Promise<Schedule[]>) => Promise<string | null>;
  refreshSettings: () => void;
  onSettingsLoaded: (settings: SettingsView) => void;
  onSchedulesLoaded: (schedules: Schedule[]) => void;
  onOpenSession: (id: string) => void;
  onLandSession?: (id: string) => void;
  onCleanSessions: (ids: string[]) => void;
  onNote?: (note: string) => void;
  onError: (error: unknown) => void;
}

export function SecondaryPageStage({
  page,
  settingsTab,
  onSettingsTabChange,
  capabilitiesTab,
  onCapabilitiesTabChange,
  settings,
  schedules,
  sessions,
  active,
  isProjectSession = false,
  onUsePrompt,
  saved,
  scheduled,
  refreshSettings,
  onSettingsLoaded,
  onSchedulesLoaded,
  onOpenSession,
  onLandSession,
  onCleanSessions,
  onNote,
  onError,
}: SecondaryPageStageProps) {
  const { t } = useI18n();
  if (page === "overview") {
    return (
      <Guard name={t("overview.title")} className="fill" resetKey={page}>
        <Suspense fallback={<div className="viewer-placeholder muted">…</div>}>
          <OverviewPage
            sessions={sessions}
            onOpenSession={onOpenSession}
            onLandSession={onLandSession}
            onNote={onNote ?? (() => undefined)}
            onError={onError}
          />
        </Suspense>
      </Guard>
    );
  }
  if (page === "capabilities") {
    return (
      <Guard name={t("cap.title")} className="fill" resetKey={page}>
        <Suspense fallback={<div className="viewer-placeholder muted">…</div>}>
          <CapabilitiesHubPage
            initialTab={capabilitiesTab}
            onTabChange={onCapabilitiesTabChange}
            settings={settings}
            activeSessionId={active?.id ?? null}
            canInstallProject={isProjectSession && Boolean(active?.project_trusted)}
            onUsePrompt={onUsePrompt}
            onRefresh={refreshSettings}
            onSaveMcp={(cfg) => api.saveMcpConfig(cfg).then((s) => (onSettingsLoaded(s), null), (e) => String(e))}
          />
        </Suspense>
      </Guard>
    );
  }
  if (page === "settings" && settings) {
    return (
      <Guard name={t("guard.settings")} className="fill" resetKey={page}>
        <Suspense fallback={<div className="viewer-placeholder muted">…</div>}>
          <SettingsPage
            view={settings}
            onSave={(s) => saved(api.saveSettings(s))}
            onSaveKey={(provider, key) => saved(api.saveApiKey(provider, key))}
            onAddProvider={(kind, name) =>
              api.addProvider(kind, name).then(
                (added) => (onSettingsLoaded(added.view), added),
                (e) => (onError(e), null),
              )
            }
            onRemoveProvider={(provider) => saved(api.removeProvider(provider))}
            onRevoke={(workspace, grant) => saved(api.revokeGrant(workspace, grant))}
            onSaveMcp={(cfg) => api.saveMcpConfig(cfg).then((s) => (onSettingsLoaded(s), null), (e) => String(e))}
            initialTab={settingsTab}
            onTabChange={onSettingsTabChange}
            onRefresh={refreshSettings}
            listModels={api.listModels}
            activeSessionId={active?.id ?? null}
            canInstallProject={isProjectSession && Boolean(active?.project_trusted)}
            onUsePrompt={onUsePrompt}
          />
        </Suspense>
      </Guard>
    );
  }
  if (page === "plugins") {
    return (
      <Guard name={t("guard.plugins")} className="fill" resetKey={page}>
        <Suspense fallback={<div className="viewer-placeholder muted">…</div>}>
          <PluginsPage
            onChanged={refreshSettings}
            sessionId={active?.id ?? null}
            canInstallProject={isProjectSession && Boolean(active?.project_trusted)}
            onUsePrompt={onUsePrompt}
          />
        </Suspense>
      </Guard>
    );
  }
  if (page === "mcp" && settings) {
    return (
      <Guard name={t("guard.mcp")} className="fill" resetKey={page}>
        <Suspense fallback={<div className="viewer-placeholder muted">…</div>}>
          <McpPage
            config={settings.mcp_config}
            servers={settings.mcp_servers}
            home={settings.home}
            settingsView={settings}
            onRefresh={refreshSettings}
            onSave={(cfg) => api.saveMcpConfig(cfg).then((s) => (onSettingsLoaded(s), null), (e) => String(e))}
          />
        </Suspense>
      </Guard>
    );
  }
  if (page === "skills") {
    return (
      <Guard name={t("guard.skills")} className="fill" resetKey={page}>
        <Suspense fallback={<div className="viewer-placeholder muted">…</div>}>
          <SkillsPage onChanged={refreshSettings} />
        </Suspense>
      </Guard>
    );
  }
  if (page === "schedules") {
    return (
      <Guard name={t("guard.schedules")} className="fill" resetKey={page}>
        <Suspense fallback={<div className="viewer-placeholder muted">…</div>}>
          <SchedulesPage
            schedules={schedules}
            sessions={sessions}
            mode={settings?.settings.mode ?? "edit"}
            workspace={active ? (active.worktree?.origin ?? active.workspace) : (sessions.find((s) => !s.parent)?.workspace ?? "")}
            onOpen={onOpenSession}
            onPick={api.pickWorkspace}
            onSave={(schedule) => scheduled(api.saveSchedule(schedule))}
            onDelete={(id) => scheduled(api.deleteSchedule(id))}
            onRun={(id) =>
              api.runSchedule(id).then(
                (list) => {
                  onSchedulesLoaded(list);
                  const lastRun = list.find((s) => s.id === id)?.last;
                  if (lastRun?.session && !lastRun.error) onOpenSession(lastRun.session);
                  return lastRun?.error ?? null;
                },
                (e) => String(e),
              )
            }
            onCleanSessions={onCleanSessions}
          />
        </Suspense>
      </Guard>
    );
  }
  return null;
}

export interface HomeEmptyStageProps {
  missingKey: boolean;
  defaultProviderName?: string;
  sessions: SessionItem[];
  schedules: Schedule[];
  onCreate: () => void;
  onRemote?: () => void;
  onChat: () => void;
  onOpenSettings: () => void;
  onOpenSession: (id: string) => void;
  onOpenSchedules: () => void;
}

export function HomeEmptyStage({
  missingKey,
  defaultProviderName,
  sessions,
  schedules,
  onCreate,
  onRemote,
  onChat,
  onOpenSettings,
  onOpenSession,
  onOpenSchedules,
}: HomeEmptyStageProps) {
  const { t } = useI18n();
  return (
    <>
      <Mountains />
      <div className="empty">
        <Logo size={64} alive />
        <h1>{t("home.title")}</h1>
        <p>{t("home.lead")}</p>
        {missingKey && <p className="muted">{t("home.missingKey", { provider: defaultProviderName ?? "" })}</p>}
        <div className="actions">
          <button type="button" className="button primary" onClick={onCreate}>
            {t("home.pickWorkspace")}
          </button>
          {onRemote && (
            <button type="button" className="button outline" onClick={onRemote}>
              {t("home.connectRemote")}
            </button>
          )}
          <button type="button" className="button outline" onClick={onChat}>
            {CHAT_ICON}
            {t("home.startChat")}
          </button>
          {missingKey && (
            <button type="button" className="button outline" onClick={onOpenSettings}>
              {t("home.fillKey")}
            </button>
          )}
        </div>
        <Desk sessions={sessions} schedules={schedules} onOpen={onOpenSession} onSchedules={onOpenSchedules} />
      </div>
    </>
  );
}

export interface OpeningSessionStageProps {
  target: OpeningMeta;
  onCancel: () => void;
}

/** Immediate connecting/loading stage shown while reconnecting to a remote session or opening a slow session. */
export function OpeningSessionStage({ target, onCancel }: OpeningSessionStageProps) {
  const { t } = useI18n();
  const [elapsed, setElapsed] = useState(0);
  useEffect(() => {
    setElapsed(0);
    const timer = window.setInterval(() => setElapsed((sec) => sec + 1), 1000);
    return () => window.clearInterval(timer);
  }, [target.workspace, target.title, target.remote]);

  const isRemote = !!target.remote;
  const remoteLabel = target.remote ? remoteBadgeLabel(target.remote) : "";
  const heading = target.title?.trim() || (isRemote ? t("opening.remoteTitle") : t("opening.localTitle"));

  return (
    <>
      <Mountains />
      <div className="opening-stage" role="status" aria-live="polite" aria-busy="true">
        <div className="opening-card">
          <div className={`opening-seal ${isRemote ? "remote" : ""}`} aria-hidden="true">
            <span className="opening-ripple" />
            <span className="opening-ripple delay" />
            <svg className="opening-orbit" viewBox="0 0 68 68">
              <circle className="opening-orbit-track" cx="34" cy="34" r="30" fill="none" strokeWidth="1.75" />
              <circle
                className="opening-orbit-arc"
                cx="34"
                cy="34"
                r="30"
                fill="none"
                strokeWidth="2.25"
                strokeLinecap="round"
                strokeDasharray="52 140"
              />
            </svg>
            <span className="opening-core">
              {isRemote ? <Icon name="plug" size={20} className="opening-icon" /> : <Logo size={26} />}
            </span>
          </div>
          <div className="opening-heading">
            <h2>{heading}</h2>
            {isRemote && (
              <span className="header-remote-pill">
                <Icon name="plug" size={11} />
                <span className="header-remote-pill-text">{remoteLabel}</span>
              </span>
            )}
          </div>
          <div className="opening-meta mono">
            <span className="opening-path" title={target.workspace}>
              {target.workspace}
            </span>
            {target.branch && (
              <span className="opening-branch">
                <Icon name="diagram-2" size={12} />
                {target.branch}
              </span>
            )}
          </div>
          <p className="opening-hint">
            {isRemote ? t("opening.remoteHint", { target: remoteLabel }) : t("opening.localHint")}
            {elapsed >= 2 && <span className="opening-elapsed"> · {t("opening.elapsed", { seconds: elapsed })}</span>}
          </p>
          <div className="opening-progress" aria-hidden="true">
            <span className="opening-progress-bar" />
          </div>
          <div className="opening-acts">
            <button type="button" className="button outline small" onClick={onCancel}>
              {t("opening.cancel")}
            </button>
          </div>
        </div>
      </div>
    </>
  );
}

export interface ChatEmptyStageProps {
  active: SessionItem;
  isChatSession: boolean;
  chatFolder?: string;
  providers: Provider[];
}

export function ChatEmptyStage({ active, isChatSession, chatFolder, providers }: ChatEmptyStageProps) {
  const { locale, t } = useI18n();
  if (isChatSession) {
    return (
      <div className="empty">
        <h1>{t("chatEmpty.chatTitle")}</h1>
        <p>
          {t("chatEmpty.chatBodyPrefix")}
          <span className="mono">{chatFolder}</span>
          {t("chatEmpty.chatBodySuffix")}
        </p>
      </div>
    );
  }
  const activeCli = cliOf(providers.find((known) => known.id === active.provider));
  return (
    <div className="empty">
      <h1>{t("chatEmpty.projectTitle")}</h1>
      <p>
        {t("chatEmpty.projectMode", {
          mode: modeOf(active.mode, locale).name,
          hint: modeHintFor(active.mode, activeCli, locale),
        })}
        {active.mode === "bypass"
          ? t("chatEmpty.bypassNote")
          : activeCli
            ? t("chatEmpty.cliNote")
            : t("chatEmpty.safetyNote")}{" "}
        {t("chatEmpty.shiftTabHint")}
      </p>
    </div>
  );
}

export interface JumpActsOptions {
  isProjectSession: boolean;
  active: SessionItem | undefined;
  goHome: () => void;
  create: () => Promise<void>;
  openRemote?: () => void;
  chat: () => void;
  openLeftTab: (tab: SidebarTab) => void;
  summonAside: () => void;
  summonTerminal: () => void;
  toPlugins?: () => void;
  toSkills: () => void;
  toMcp: () => void;
  toSchedules: () => void;
  toSettings: () => void;
}

export function buildJumpActs(
  {
    isProjectSession,
    active,
    goHome,
    create,
    openRemote,
    chat,
    openLeftTab,
    summonAside,
    summonTerminal,
    toPlugins,
    toSkills,
    toMcp,
    toSchedules,
    toSettings,
  }: JumpActsOptions,
  locale: Locale = getCurrentLocale(),
) {
  const tr = (key: Parameters<typeof formatMessage>[1]) => formatMessage(locale, key);
  const enMode = locale === "en";
  return [
    { id: "home", name: tr("jump.actHome"), hint: tr("jump.actHomeHint"), seal: enMode ? "HM" : "山", run: goHome },
    { id: "new", name: tr("jump.actNew"), hint: tr("jump.actNewHint"), seal: enMode ? "WS" : "辟", run: () => void create() },
    ...(openRemote
      ? [{ id: "remote", name: tr("jump.actRemote"), hint: tr("jump.actRemoteHint"), seal: enMode ? "RM" : "远", run: openRemote }]
      : []),
    { id: "chat", name: tr("jump.actChat"), hint: tr("jump.actChatHint"), seal: enMode ? "CH" : "谈", run: chat },
    ...(isProjectSession
      ? [
          { id: "files", name: tr("jump.actFiles"), hint: tr("jump.actFilesHint"), seal: enMode ? "FL" : "卷", run: () => openLeftTab("files") },
          { id: "git", name: tr("jump.actGit"), hint: tr("jump.actGitHint"), seal: enMode ? "GT" : "版", run: () => openLeftTab("git") },
        ]
      : []),
    ...(active && !active.parent
      ? [{ id: "aside", name: tr("jump.actAside"), hint: tr("jump.actAsideHint"), seal: enMode ? "AS" : "旁", run: summonAside }]
      : []),
    ...(active
      ? [{ id: "terminal", name: tr("jump.actTerminal"), hint: tr("jump.actTerminalHint"), seal: enMode ? "SH" : "端", run: summonTerminal }]
      : []),
    ...(toPlugins
      ? [{ id: "plugins", name: tr("jump.actPlugins"), hint: tr("jump.actPluginsHint"), seal: enMode ? "PL" : "宝", run: toPlugins }]
      : []),
    { id: "skills", name: tr("jump.actSkills"), hint: tr("jump.actSkillsHint"), seal: enMode ? "SK" : "籍", run: toSkills },
    { id: "mcp", name: tr("jump.actMcp"), hint: tr("jump.actMcpHint"), seal: enMode ? "MC" : "器", run: toMcp },
    { id: "schedules", name: tr("jump.actSchedules"), hint: tr("jump.actSchedulesHint"), seal: enMode ? "CR" : "课", run: toSchedules },
    { id: "settings", name: tr("jump.actSettings"), hint: tr("jump.actSettingsHint"), seal: enMode ? "ST" : "设", run: toSettings },
  ];
}
