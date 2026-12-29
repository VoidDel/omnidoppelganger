import "../styles/pages.css";
import { Suspense, useCallback, useEffect, useEffectEvent, useRef, useState } from "react";
import { LOCALE_OPTIONS, resolveEffectiveLocale, useI18n } from "../i18n";
import { api, type BackgroundJob } from "../lib/api";
import { effortName, effortNote } from "../lib/efforts";
import { localizeBackendError } from "../lib/errorCode";
import { mcpTool, shortCount } from "../lib/fold";
import { modesFor } from "../lib/modes";
import { formatResetIn, quotaWindowLabel, useAntigravityQuota, useKimiQuota } from "../lib/modelUsage";
import { cliOf, enabledProviders } from "../lib/providers";
import type { DaemonStatus, MemorySnapshot, RawListedModel, Settings, SettingsView, UpdateStatus } from "../lib/types";
import { Combo } from "./Combo";
import { AcpSettingsSection } from "./AcpSettingsSection";
import { Logo } from "./Backdrop";
import { ChannelsSettingsSection } from "./ChannelsSettingsSection";
import { ConfirmBubble } from "./ConfirmBubble";
import { lazyWithRetry } from "./Guard";
import { Info } from "./Hint";
import { Icon } from "./Icon";
import { LanguageServersSection } from "./LanguageServers";
import { MemoryViewer } from "./MemoryEditor";
import { normalizeListedModel } from "./Pickers";
import { type AddedProvider as Added, ProvidersSection } from "./ProvidersSection";
import { RuntimeSection } from "./Runtime";
import { UsagePricingSection } from "./UsagePricingSection";

const SkillsPage = lazyWithRetry(() => import("./Skills").then((m) => ({ default: m.SkillsPage })));
const McpPage = lazyWithRetry(() => import("./Mcp").then((m) => ({ default: m.McpPage })));
const PluginsPage = lazyWithRetry(() => import("./Plugins").then((m) => ({ default: m.PluginsPage })));

/**
 * A text field that tracks whether the user has edited it (`dirty`), ignores unrelated concurrent external
 * re-renders while `dirty`, and commits on blur or Enter.
 */
function useDraft(value: string, save: (value: string) => void) {
  const [draft, setDraft] = useState(value);
  const [dirty, setDirty] = useState(false);
  const prevPropRef = useRef(value);

  useEffect(() => {
    if (value !== prevPropRef.current) {
      prevPropRef.current = value;
      setDraft(value);
      setDirty(false);
    } else if (!dirty) {
      setDraft(value);
    }
  }, [value, dirty]);

  const commit = () => {
    const trimmed = draft.trim();
    setDirty(false);
    if (trimmed !== value) {
      save(trimmed);
    } else {
      setDraft(value);
    }
  };

  return {
    value: draft,
    onChange: (event: React.ChangeEvent<HTMLInputElement>) => {
      setDraft(event.target.value);
      setDirty(true);
    },
    onBlur: commit,
    onKeyDown: (event: React.KeyboardEvent<HTMLInputElement>) => event.key === "Enter" && commit(),
  };
}

/** A kept grant as the user reads it: a command's opening words, or an MCP server's tool. */
function grantLabel(grant: string): string {
  const borrowed = grant.startsWith("mcp:") ? mcpTool(grant.slice("mcp:".length)) : null;
  if (grant === "project-trust") return "信任此洞府的项目规矩与秘籍（AGENTS.md / .odg）";
  if (grant === "search") return "向天机阁打探（联网搜索）";
  if (grant.startsWith("web:")) return `网站 ${grant.slice("web:".length)}`;
  if (grant.startsWith("mcp-resource:")) return `读取法器 ${grant.slice("mcp-resource:".length)} 的资源`;
  if (grant.startsWith("lsp:")) return `启动语言服务 ${grant.slice("lsp:".length)}`;
  return borrowed ? `法器 ${borrowed.server} 的 ${borrowed.tool}` : grant.replace(/^command:/, "");
}

/** Who says how large a model's context window is. */
const WINDOW_SOURCES: Record<SettingsView["context_window"]["source"], string> = {
  set: "本尊自己填的",
  provider: "宗门自己报的",
  documented: "照宗门文档记的",
  unknown: "宗门没报，表里也没有，按保守值估的",
};

/** The pages the settings are sorted into: what a 分身 runs on, what it may do, what it can reach, and how the app looks. */
export type SettingsTab = "model" | "ledger" | "memory" | "plugins" | "skills" | "mcp" | "rules" | "tools" | "general" | "look" | "about";

/**
 * Which image model the 分身 paints with: the one chosen, while its provider has a key; else the first that has one.
 * What is in force is said under the choice, and when nothing can paint, what puts it right.
 */
function PainterSection({ view, onSavePatch }: { view: SettingsView; onSavePatch: (patch: Partial<Settings>) => unknown }) {
  const { settings } = view;
  const keyed = (provider: string) => (view.keys[provider]?.source ?? "none") !== "none";
  const providerName = (provider: string) => view.kinds.find((kind) => kind.id === provider)?.name ?? provider;
  const name = (id: string | null) => view.painters.find(([painter]) => painter === id)?.[1] ?? "";
  const options = [
    { value: "", text: "自动：哪家有密钥就请哪家" },
    { value: "off", text: "关闭（不使用丹青）" },
    ...view.painters.map(([id, painter, provider]) => ({ value: id, text: keyed(provider) ? painter : `${painter}（还没有 ${providerName(provider)} 的密钥）` })),
  ];
  return (
    <section>
      <h2>丹青（生成图片）</h2>
      <div className="field">
        <div className="label-line">
          <label htmlFor="painter">请哪家作画</label>
          <Info>
            照片、写实渲染、插画这类代码画不出来的，分身请这里的画师（图像模型）作画，用的是那家宗门的密钥和接口地址：OpenAI 的 GPT Image，或者智谱的 GLM-Image、CogView。每张画都先请示本尊。图表、流程图、图标、海报排版这类，分身照「画图」秘籍用代码画，不走这里。
          </Info>
        </div>
        <div className="inline model-row">
          <Combo id="painter" value={settings.painter} options={options} editable={false} onSave={(painter) => onSavePatch({ painter })} />
        </div>
        {settings.painter !== "off" &&
          (view.painter_ready === null ? (
            <p className="hint missing">还没有 OpenAI 或 GLM（智谱）的密钥，请在「心法」中添加。</p>
          ) : settings.painter && settings.painter !== view.painter_ready ? (
            <p className="hint">{name(settings.painter)} 还没有密钥，眼下请 {name(view.painter_ready)} 作画。</p>
          ) : null)}
      </div>
    </section>
  );
}

function projectDisplayName(workspace: string): string {
  const trimmed = workspace.replace(/[\\/]+$/, "");
  if (!trimmed) return workspace;
  const parts = trimmed.split(/[\\/]/);
  return parts[parts.length - 1] || trimmed;
}

function MemorySection() {
  const [snap, setSnap] = useState<MemorySnapshot | null>(null);
  const [selectedWs, setSelectedWs] = useState<string | null>(null);
  const [removing, setRemoving] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const reqSeqRef = useRef(0);

  const load = useCallback((ws?: string | null) => {
    const seq = ++reqSeqRef.current;
    api.getMemory?.(ws ?? null).then(
      (res) => {
        if (seq === reqSeqRef.current) setSnap(res);
      },
      (err) => {
        if (seq === reqSeqRef.current) setError(String(err));
      },
    );
  }, []);

  useEffect(() => {
    load(selectedWs);
  }, [load, selectedWs]);

  // Auto-refresh when returning from an external editor.
  useEffect(() => {
    const onFocus = () => load(selectedWs);
    window.addEventListener("focus", onFocus);
    return () => window.removeEventListener("focus", onFocus);
  }, [load, selectedWs]);

  const openExternal = (scope: "global" | "project", ws?: string | null, hash?: string | null) => {
    setError(null);
    setNotice(null);
    void api.openMemoryFile(scope, ws ?? null, hash ?? null).catch((err) => setError(String(err)));
  };

  const toggleProject = (ws: string) => {
    setNotice(null);
    setSelectedWs((prev) => (prev === ws ? null : ws));
  };

  const removeProject = (hash: string, ws: string) => {
    setRemoving(null);
    setBusy(true);
    setError(null);
    api
      .deleteProjectMemory(hash, selectedWs === ws ? null : selectedWs)
      .then(
        (res) => {
          setSnap(res);
          if (selectedWs === ws) setSelectedWs(null);
          setNotice("已清除该洞府的铭碑。");
        },
        (err) => setError(String(err)),
      )
      .finally(() => setBusy(false));
  };

  return (
    <>
      <section>
        <div className="usage-head">
          <h2>
            元神殿（global.md）
            <Info>
              跨洞府通用的本尊偏好、回复风格、常用工具与环境习惯。新会话会自动携带精简记忆（不破坏 Prompt Cache），分身也可主动刻入，或用 /remember 全局: 内容 快速记录。
              {snap?.memory_dir ? ` 目录：${snap.memory_dir}` : ""}
            </Info>
          </h2>
          <div className="usage-actions">
            <button type="button" className="button outline small" onClick={() => openExternal("global")}>
              <Icon name="box-arrow-up-right" size={12} />
              打开
            </button>
            <button type="button" className="button outline small" onClick={() => load(selectedWs)}>
              <Icon name="arrow-repeat" size={12} />
              刷新
            </button>
          </div>
        </div>
        <MemoryViewer value={snap?.global ?? ""} emptyText="暂无内容。" />
      </section>

      <section>
        <div className="usage-head">
          <h2>
            洞府铭碑（按洞府隔离）
            <Info>
              按工作区隔离的项目规范、构建命令与架构约定。在任意洞府的对话里输入 /remember 内容，或让分身记住项目约定时会自动沉淀到这里。
            </Info>
          </h2>
          {snap && snap.projects.length > 0 && <span className="memory-badge">{snap.projects.length} 处洞府</span>}
        </div>
        {!snap || snap.projects.length === 0 ? (
          <div className="memory-preview memory-empty-card">
            <p className="memory-empty">暂无洞府铭碑。在任意洞府的对话中使用 /remember 即可沉淀项目约定。</p>
          </div>
        ) : (
          <div className="memory-project-list">
            {snap.projects.map((proj) => {
              const active = selectedWs === proj.workspace;
              const displayName = projectDisplayName(proj.workspace);
              const showFullPath = proj.workspace !== displayName;
              const projectLoaded = snap.project_workspace === proj.workspace;
              return (
                <div className={`memory-project-card ${active ? "is-open" : ""}`} key={proj.hash}>
                  <div className="memory-project-head">
                    <button
                      type="button"
                      className="memory-project-info"
                      aria-expanded={active}
                      onClick={() => toggleProject(proj.workspace)}
                    >
                      <span className="memory-project-icon" aria-hidden="true">
                        <Icon name={active ? "folder2-open" : "folder2"} size={15} />
                      </span>
                      <span className="memory-project-text">
                        <span className="memory-project-title-row">
                          <strong className="memory-project-name">{displayName}</strong>
                          <span className="memory-badge">
                            {proj.lines} 条 · {proj.chars} 字
                          </span>
                        </span>
                        {showFullPath && (
                          <span className="memory-project-path mono" title={proj.workspace}>
                            {proj.workspace}
                          </span>
                        )}
                      </span>
                    </button>
                    <div className="usage-actions memory-project-actions">
                      <button
                        type="button"
                        className={`button outline small ${active ? "is-active" : ""}`}
                        aria-expanded={active}
                        onClick={() => toggleProject(proj.workspace)}
                      >
                        <Icon name={active ? "chevron-down" : "chevron-right"} size={12} />
                        {active ? "收起" : "查看"}
                      </button>
                      <button
                        type="button"
                        className="button outline small"
                        title={`在外部编辑器中打开 ${displayName} 的洞府铭碑`}
                        onClick={() => openExternal("project", proj.workspace, proj.hash)}
                      >
                        <Icon name="box-arrow-up-right" size={12} />
                        打开
                      </button>
                      <span className="bubble-anchor">
                        <button
                          type="button"
                          className="icon-button danger memory-project-delete"
                          aria-expanded={removing === proj.hash}
                          title={`清除 ${displayName} 的洞府铭碑`}
                          disabled={busy}
                          onClick={() => setRemoving(removing === proj.hash ? null : proj.hash)}
                        >
                          <Icon name="trash3" size={14} />
                          <span className="sr-only">删除 {displayName}</span>
                        </button>
                        {removing === proj.hash && (
                          <ConfirmBubble
                            label={`清除 ${displayName} 的洞府铭碑`}
                            confirm="确认删除"
                            onConfirm={() => removeProject(proj.hash, proj.workspace)}
                            onCancel={() => setRemoving(null)}
                          >
                            <p>
                              清除 <strong>{displayName}</strong> 的洞府铭碑？
                            </p>
                            <p className="muted">该洞府下记录的项目规范与约定会被永久删除。</p>
                          </ConfirmBubble>
                        )}
                      </span>
                    </div>
                  </div>
                  {active && (
                    <div className="memory-project-body">
                      {projectLoaded ? (
                        <MemoryViewer value={snap.project} emptyText="暂无内容。" />
                      ) : (
                        <div className="memory-preview">
                          <p className="memory-empty">正在读取…</p>
                        </div>
                      )}
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        )}
        {notice && <p className="hint">{notice}</p>}
        {error && (
          <p className="hint missing" role="alert">
            {error}
          </p>
        )}
      </section>
    </>
  );
}

const jobLabels = { queued: "排队中", running: "执行中", completed: "已完成", failed: "失败", interrupted: "已中断" };

function BackgroundJobs() {
  const [online, setOnline] = useState<boolean | null>(null);
  const [jobs, setJobs] = useState<BackgroundJob[]>([]);
  const [task, setTask] = useState("");
  const [isolated, setIsolated] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [readError, setReadError] = useState("");

  useEffect(() => {
    let stopped = false;
    let timer: ReturnType<typeof setTimeout>;
    async function refresh() {
      try {
        const [active, list] = await api.backgroundJobs();
        if (stopped) return;
        setOnline(active);
        setJobs(list.reverse());
        setReadError("");
      } catch (err) {
        if (stopped) return;
        setOnline(null);
        setReadError(String(err));
      }
      timer = setTimeout(refresh, 3000);
    }
    void refresh();
    return () => {
      stopped = true;
      clearTimeout(timer);
    };
  }, []);

  async function submit() {
    setBusy(true);
    setError("");
    try {
      const folder = await api.pickFolder("选择后台任务的洞府");
      if (!folder) return;
      await api.submitBackground(folder, task, isolated);
      setTask("");
    } catch (err) {
      setError(String(err));
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="field">
      <h3>独立后台任务 · {online === null ? "检测中" : online ? "在线" : "离线"}</h3>
      <p className="hint">
        在终端运行 <code>odg daemon run</code>，保持该进程运行即可完全退出桌面端。上方的托盘自启动不包含此服务。
        后台分身使用默认模型，权限最高为洞府内编辑，需请示的操作自动拒绝。执行期间请勿同时编辑同一会话。
      </p>
      <textarea className="input area" aria-label="后台任务" placeholder="交代后台任务…" value={task} disabled={busy} onChange={(e) => setTask(e.target.value)} />
      <div className="usage-actions">
        <label className="check"><input type="checkbox" checked={isolated} disabled={busy} onChange={(e) => setIsolated(e.target.checked)} />独立 Git 工作树</label>
        <button type="button" className="button primary small" disabled={!online || busy || !task.trim()} onClick={submit}>选择洞府并提交</button>
      </div>
      {(readError || error) && <p role="alert" className="hint missing">{readError || error}</p>}
      {jobs.map((job) => (
        <details key={job.id}>
          <summary>{!online && job.state === "running" ? "等待服务确认" : jobLabels[job.state]} · {job.task.slice(0, 48)}</summary>
          <p className="hint">{job.workspace} · {job.task}</p>
          {job.session && <code>odg --export {job.session}</code>}
          {job.error && <p className="hint missing">{job.error}</p>}
        </details>
      ))}
    </div>
  );
}

function BackgroundDaemonSection({
  closeToTray,
  onToggleCloseToTray,
}: {
  closeToTray: boolean;
  onToggleCloseToTray: (next: boolean) => void;
}) {
  const [daemon, setDaemon] = useState<DaemonStatus | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [linkingCli, setLinkingCli] = useState(false);
  const [cliLinked, setCliLinked] = useState<string | null>(null);
  const [cliError, setCliError] = useState<string | null>(null);
  const isWindowsClient = typeof navigator !== "undefined" && /Win/i.test(navigator.userAgent);

  useEffect(() => {
    api.daemonStatus?.().then(
      (st) => setDaemon(st),
      () => setDaemon(null),
    );
  }, []);

  const linkCli = () => {
    setLinkingCli(true);
    setCliError(null);
    setCliLinked(null);
    api
      .installCliLink()
      .then(
        (linkedPath) => setCliLinked(linkedPath),
        (err) => setCliError(String(err)),
      )
      .finally(() => setLinkingCli(false));
  };

  const toggleDaemon = () => {
    if (!daemon || busy) return;
    setBusy(true);
    setError(null);
    const req = daemon.installed ? api.uninstallDaemon() : api.installDaemon();
    req
      .then(
        (st) => setDaemon(st),
        (err) => setError(String(err)),
      )
      .finally(() => setBusy(false));
  };

  const platformLabel =
    daemon?.platform === "macos"
      ? "macOS LaunchAgent"
      : daemon?.platform === "windows"
        ? "Windows 开机启动项"
        : daemon?.platform === "linux"
          ? "systemd --user 守护服务"
          : "系统后台守护";

  return (
    <>
      <section>
        <h2>后台驻留与守护进程</h2>
        <div className="field">
          <div className="label-line">
            <label className="check">
              <input
                id="close-to-tray"
                type="checkbox"
                checked={closeToTray}
                onChange={(event) => onToggleCloseToTray(event.target.checked)}
              />
              <span>关闭窗口时最小化到系统托盘，不自动退出</span>
            </label>
            <Info>
              开启后，点关闭按钮仅隐藏窗口并驻留在菜单栏 / 系统托盘，定时「功课」会在后台按时唤醒执行并发送系统通知；需要真正退出时，右键托盘图标选「完全退出」。
            </Info>
          </div>
        </div>
        <div className="field">
          <div className="label-line">
            <span>功课后台守护进程（{platformLabel}）</span>
            <Info>
              安装后，开机登录或意外退出时会自动以静默托盘模式唤醒，确保「功课」定时任务在窗口关闭或重启后仍能按时运行；命令行也可使用 odg daemon install 独立运行无头守护进程。
              {daemon?.service_path ? ` 配置文件：${daemon.service_path}` : ""}
            </Info>
            <span className={`chip ${daemon?.installed ? "ready" : ""}`}>
              {daemon ? (daemon.installed ? (daemon.running ? "已安装 · 运行中" : "已安装") : "未安装") : "检测中…"}
            </span>
          </div>
          {error && (
            <p className="hint missing" role="alert">
              {error}
            </p>
          )}
          <div className="usage-actions">
            <button
              type="button"
              className={`button ${daemon?.installed ? "outline" : "primary"} small`}
              disabled={!daemon || busy}
              onClick={toggleDaemon}
            >
              {busy ? "处理中…" : daemon?.installed ? "卸载后台守护" : "安装开机后台守护"}
            </button>
          </div>
        </div>
        <BackgroundJobs />
      </section>
      {!isWindowsClient && (
        <section>
          <h2>命令行工具</h2>
          <div className="field">
            <div className="label-line">
              <span>安装命令行工具 odg</span>
              <Info>
                把本机已装好的 odg 可执行文件（桌面程序同目录，或 /usr/bin、/usr/local/bin）软链接到 ~/.local/bin/odg，之后可在终端直接运行 odg 命令，与桌面端共享配置、密钥与识海记忆。没找到 odg 时会提示先从 GitHub Releases 下载 odg-cli。
              </Info>
            </div>
            <div className="usage-actions">
              <button type="button" className="button outline small" disabled={linkingCli} onClick={linkCli}>
                {linkingCli ? "安装中…" : "安装命令行工具 odg"}
              </button>
            </div>
            {cliLinked && <p className="hint">已软链至 {cliLinked}</p>}
            {cliError && (
              <p className="hint missing" role="alert">
                {cliError}
              </p>
            )}
          </div>
        </section>
      )}
    </>
  );
}

function UpdateSection({ version }: { version?: string }) {
  const { locale, t } = useI18n();
  const [checking, setChecking] = useState(false);
  const [installing, setInstalling] = useState(false);
  const [status, setStatus] = useState<UpdateStatus | null>(null);
  const [error, setError] = useState<string | null>(null);
  const shownVersion = status?.current_version ?? version ?? __APP_VERSION__;

  const checkNow = () => {
    setChecking(true);
    setError(null);
    api
      .checkAppUpdate()
      .then(
        (res) => setStatus(res),
        (err) => setError(localizeBackendError(err, locale)),
      )
      .finally(() => setChecking(false));
  };

  const installNow = () => {
    setInstalling(true);
    setError(null);
    api
      .installAppUpdate()
      .then(
        (installed) => {
          if (!installed && status?.html_url) {
            void api.openExternal(status.html_url);
          }
        },
        (err) => setError(localizeBackendError(err, locale)),
      )
      .finally(() => setInstalling(false));
  };

  return (
    <section className="about-section">
      <div className="about-hero-card">
        <div className="about-hero-top">
          <div className="about-hero-brand">
            <span className="about-hero-logo" aria-hidden="true">
              <Logo size={42} />
            </span>
            <div className="about-hero-meta">
              <strong className="about-hero-name">OmniDoppelganger</strong>
              <p className="muted about-hero-desc">{t("settings.aboutTagline")}</p>
              <div className="who about-hero-version">
                <span>
                  {t("settings.updateCurrent")} <strong className="mono">v{shownVersion}</strong>
                </span>
                {status && !status.has_update && (
                  <span className="muted">· {t("settings.updateUpToDate", { version: status.latest_version })}</span>
                )}
                {status?.has_update && (
                  <span className="muted">
                    · {t("settings.updateAvailable")} <strong className="mono">v{status.latest_version}</strong>
                    {status.published_at
                      ? ` (${new Date(status.published_at).toLocaleDateString(locale === "en" ? "en-US" : "zh-CN")})`
                      : ""}
                  </span>
                )}
              </div>
            </div>
          </div>
          <div className="about-hero-actions">
            <button type="button" className="button outline small" onClick={() => void api.openExternal(REPO_URL)}>
              <Icon name="box-arrow-up-right" size={12} />
              GitHub
            </button>
            <button type="button" className="button outline small" disabled={checking || installing} onClick={checkNow}>
              <Icon name="arrow-repeat" size={12} />
              {checking ? t("settings.updateChecking") : t("settings.updateCheckBtn")}
            </button>
          </div>
        </div>
        {error && (
          <p className="hint failed" style={{ marginTop: "10px" }}>
            {error}
          </p>
        )}
        {status?.has_update && (
          <div className="about-update-box">
            {status.notes && (
              <pre className="mono muted about-update-notes">
                {status.notes}
              </pre>
            )}
            <div className="actions" style={{ marginTop: "6px", flexWrap: "wrap" }}>
              <button type="button" className="button primary small" disabled={installing} onClick={installNow}>
                {installing
                  ? t("settings.updateInstalling")
                  : t("settings.updateInstallBtn", { version: status.latest_version })}
              </button>
              <button type="button" className="button outline small" onClick={() => void api.openExternal(status.html_url)}>
                {t("settings.updateDownloadBtn", { version: status.latest_version })}
              </button>
            </div>
          </div>
        )}
      </div>
    </section>
  );
}

const REPO_URL = "https://github.com/VoidDel/omnidoppelganger";

function HelpSection() {
  const { t } = useI18n();
  const links = [
    { label: t("settings.helpGuide"), hint: t("settings.helpGuideHint"), url: `${REPO_URL}/blob/main/doc/user-guide.md` },
    { label: t("settings.helpFaq"), hint: t("settings.helpFaqHint"), url: `${REPO_URL}/blob/main/doc/faq.md` },
    { label: t("settings.helpPrivacy"), hint: t("settings.helpPrivacyHint"), url: `${REPO_URL}/blob/main/doc/privacy.md` },
    { label: t("settings.helpIssues"), hint: t("settings.helpIssuesHint"), url: `${REPO_URL}/issues/new/choose` },
  ];
  return (
    <section className="about-links-section">
      <h2>
        {t("settings.helpHeading")}
        <Info>{t("settings.helpLead")}</Info>
      </h2>
      <div className="settings-group-card">
        {links.map((item) => (
          <div key={item.url} className="settings-group-row">
            <div className="settings-group-copy">
              <strong>{item.label}</strong>
              <p className="muted">{item.hint}</p>
            </div>
            <button
              type="button"
              className="button outline small"
              onClick={() => void api.openExternal(item.url)}
            >
              <Icon name="box-arrow-up-right" size={12} />
              <span>{t("settings.openLinkBtn")}</span>
            </button>
          </div>
        ))}
      </div>
    </section>
  );
}

interface Props {
  view: SettingsView;
  /** The models a provider serves, asked from the provider itself. */
  listModels: (provider: string) => Promise<RawListedModel[]>;
  onRefresh: () => void;
  onRevoke: (workspace: string, grant: string) => void;
  onSave: (settings: Settings) => unknown;
  onSaveKey: (provider: string, key: string) => unknown;
  onAddProvider: (kind: string, name: string) => Promise<Added>;
  onRemoveProvider: (provider: string) => unknown;
  onSaveMcp?: (config: string) => Promise<string | null>;
  initialTab?: SettingsTab;
  onTabChange?: (tab: SettingsTab) => void;
  activeSessionId?: string | null;
  canInstallProject?: boolean;
  onUsePrompt?: (prompt: string) => void;
  /** Optional close handler when Settings is rendered as a Kettu-style floating modal. */
  onClose?: () => void;
}

export function SettingsPage({
  view,
  onSave,
  onSaveKey,
  onAddProvider,
  onRemoveProvider,
  onRevoke,
  onRefresh,
  listModels,
  onSaveMcp,
  initialTab,
  onTabChange,
  activeSessionId = null,
  canInstallProject = false,
  onUsePrompt,
  onClose,
}: Props) {
  const { locale, setLocale, t } = useI18n();
  const [tab, setTabState] = useState<SettingsTab>(initialTab ?? "model");
  const [ledgerTab, setLedgerTab] = useState<"usage" | "pricing" | "subscription">("usage");
  const [navQuery, setNavQuery] = useState("");
  const searchInputRef = useRef<HTMLInputElement>(null);
  useEffect(() => {
    if (initialTab) setTabState(initialTab);
  }, [initialTab]);
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "f") {
        event.preventDefault();
        searchInputRef.current?.focus();
        searchInputRef.current?.select();
      } else if (event.key === "Escape" && onClose && !document.querySelector("dialog[open]")) {
        if (navQuery) {
          setNavQuery("");
        } else {
          event.preventDefault();
          onClose();
        }
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [onClose, navQuery]);
  const setTab = (next: SettingsTab) => {
    setTabState(next);
    onTabChange?.(next);
  };
  const grants = Object.entries(view.grants);
  const { settings } = view;

  // Dirty-field patch tracking: always merge user-modified keys onto the latest `view.settings` snapshot
  // so concurrent external changes (e.g., top-bar model/mode switches) are never reverted by stale drafts.
  const latestSettingsRef = useRef<Settings>(settings);
  const prevSettingsRef = useRef<Settings>(settings);
  const dirtyPatchRef = useRef<Partial<Settings>>({});

  if (prevSettingsRef.current !== settings) {
    const prev = prevSettingsRef.current;
    for (const key of Object.keys(dirtyPatchRef.current) as (keyof Settings)[]) {
      if (
        JSON.stringify(settings[key]) === JSON.stringify(dirtyPatchRef.current[key]) ||
        JSON.stringify(prev[key]) !== JSON.stringify(settings[key])
      ) {
        delete dirtyPatchRef.current[key];
      }
    }
    prevSettingsRef.current = settings;
  }
  latestSettingsRef.current = settings;

  const savePatch = useCallback(
    (patch: Partial<Settings>, baseOverride?: Settings) => {
      dirtyPatchRef.current = { ...dirtyPatchRef.current, ...patch };
      const base = baseOverride ?? latestSettingsRef.current;
      return onSave({ ...base, ...dirtyPatchRef.current });
    },
    [onSave],
  );

  const chosen = view.providers.find((provider) => provider.id === settings.provider);
  const note = effortNote(chosen, locale);
  // What the chosen provider says it serves, asked again when the provider or its key changes.
  const [served, setServed] = useState<{ models: [string, string][]; why: string | null }>({ models: [], why: null });
  const keyed = view.keys[settings.provider]?.source ?? "none";
  const refreshContext = useEffectEvent(() => onRefresh());
  const [asked, setAsked] = useState(0);
  const [asking, setAsking] = useState(false);
  useEffect(() => {
    let current = true;
    setServed({ models: [], why: null });
    if (keyed === "none") return;
    setAsking(true);
    listModels(settings.provider)
      .then(
        (rawModels) => {
          if (!current) return;
          const models: [string, string][] = rawModels.map((entry) => {
            const m = normalizeListedModel(entry);
            return [m.id, m.name];
          });
          setServed({ models, why: null });
          // The provider may have said how large its models' context windows are: read what is now known.
          refreshContext();
        },
        (error) => current && setServed({ models: [], why: String(error) }),
      )
      .finally(() => current && setAsking(false));
    return () => {
      current = false;
      setAsking(false);
    };
    // `asked` counts the times the user asked for the list again.
  }, [settings.provider, keyed, listModels, asked]);
  // The provider's own list first; the built-in suggestions it does not name after it.
  const suggestions = [...served.models, ...(chosen?.models ?? []).filter(([id]) => !served.models.some(([listed]) => listed === id))];
  /** The most the limit can be for the model new 分身 use: four fifths of its context window. */
  const ceiling = Math.floor(view.context_window.tokens / 5) * 4;
  const timeout = useDraft(String(settings.approval_timeout), (value) => {
    const seconds = Number.parseInt(value, 10);
    if (Number.isFinite(seconds) && seconds >= 0) savePatch({ approval_timeout: seconds });
  });
  const windowKey = `${settings.provider}/${settings.model}`;
  /** Whether the field that corrects the model's window is open, and what is typed in it. */
  const [editingWindow, setEditingWindow] = useState(false);
  const [windowDraft, setWindowDraft] = useState("");
  // Another model has another figure: the field is put away, and starts from that model's own.
  useEffect(() => {
    setEditingWindow(false);
    setWindowDraft(settings.context_windows[windowKey] ? String(settings.context_windows[windowKey]) : "");
  }, [windowKey, settings.context_windows[windowKey]]);
  /** Keep the window typed for this model, or with nothing typed leave it to be found out; then put the field away. */
  const saveWindow = (value: string) => {
    setEditingWindow(false);
    const { [windowKey]: kept, ...others } = latestSettingsRef.current.context_windows;
    const tokens = Number.parseInt(value, 10);
    const next = Number.isFinite(tokens) && tokens > 0 ? tokens : undefined;
    if (next !== kept) savePatch({ context_windows: next ? { ...others, [windowKey]: next } : others });
  };
  const limit = useDraft(String(settings.context_limit), (value) => {
    const tokens = Number.parseInt(value, 10);
    if (Number.isFinite(tokens)) savePatch({ context_limit: tokens });
  });

  const tabs: { id: SettingsTab; group: "app" | "model"; name: string; hint: string; icon: string }[] = [
    { id: "general", group: "app", name: t("settings.tabGeneral"), hint: t("settings.tabGeneralHint"), icon: "gear" },
    { id: "look", group: "app", name: t("settings.tabLook"), hint: t("settings.tabLookHint"), icon: "circle-half" },
    { id: "rules", group: "app", name: t("settings.tabRules"), hint: t("settings.tabRulesHint"), icon: "shield-check" },
    { id: "about", group: "app", name: t("settings.tabAbout"), hint: t("settings.tabAboutHint"), icon: "info-circle" },
    { id: "model", group: "model", name: t("settings.tabModel"), hint: t("settings.tabModelHint"), icon: "journal-text" },
    { id: "ledger", group: "model", name: t("settings.tabLedger"), hint: t("settings.tabLedgerHint"), icon: "bar-chart-fill" },
    { id: "memory", group: "model", name: t("settings.tabMemory"), hint: t("settings.tabMemoryHint"), icon: "brain" },
    { id: "plugins", group: "model", name: t("nav.plugins"), hint: t("nav.pluginsTitle"), icon: "box-seam" },
    { id: "skills", group: "model", name: t("nav.skills"), hint: t("nav.skillsTitle"), icon: "book" },
    { id: "mcp", group: "model", name: t("nav.mcp"), hint: t("nav.mcpTitle"), icon: "bell" },
    { id: "tools", group: "model", name: t("settings.tabTools"), hint: t("settings.tabToolsHint"), icon: "plug" },
  ];
  const navNeedle = navQuery.trim().toLowerCase();
  const filteredTabs = navNeedle
    ? tabs.filter(
        (item) =>
          item.name.toLowerCase().includes(navNeedle) ||
          item.hint.toLowerCase().includes(navNeedle) ||
          item.id.toLowerCase().includes(navNeedle),
      )
    : tabs;
  const appTabs = filteredTabs.filter((item) => item.group === "app");
  const modelTabs = filteredTabs.filter((item) => item.group === "model");
  const activeTabMeta = tabs.find((item) => item.id === tab) ?? tabs[0];
  const lightPapers: {
    value: NonNullable<Settings["light_theme"]>;
    name: string;
    hint: string;
    preview: { side: string; bg: string; card: string; accent: string; line: string };
  }[] = [
    {
      value: "aurora",
      name: t("settings.themeAurora"),
      hint: t("settings.themeAuroraHint"),
      preview: { side: "#EEF2F8", bg: "#F5F7FB", card: "#FFFFFF", accent: "#2F6FED", line: "#DCE2EC" },
    },
    {
      value: "paper",
      name: t("settings.themePaper"),
      hint: t("settings.themePaperHint"),
      preview: { side: "#F0EAE0", bg: "#F7F3EC", card: "#FFFDF9", accent: "#B8641B", line: "#E3DBCE" },
    },
    {
      value: "pure-white",
      name: t("settings.themePureWhite"),
      hint: t("settings.themePureWhiteHint"),
      preview: { side: "#F7F8FA", bg: "#FFFFFF", card: "#FFFFFF", accent: "#2563EB", line: "#E5E7EB" },
    },
    {
      value: "light",
      name: t("settings.themeLight"),
      hint: t("settings.themeLightHint"),
      preview: { side: "#E3EAE5", bg: "#EFF3EF", card: "#FBFCFA", accent: "#1F6F64", line: "#CBD6CF" },
    },
  ];
  const darkPapers: {
    value: NonNullable<Settings["dark_theme"]>;
    name: string;
    hint: string;
    preview: { side: string; bg: string; card: string; accent: string; line: string };
  }[] = [
    {
      value: "midnight",
      name: t("settings.themeMidnight"),
      hint: t("settings.themeMidnightHint"),
      preview: { side: "#12151C", bg: "#0F1115", card: "#161922", accent: "#5B8CFF", line: "#2A3040" },
    },
    {
      value: "graphite",
      name: t("settings.themeGraphite"),
      hint: t("settings.themeGraphiteHint"),
      preview: { side: "#161616", bg: "#121212", card: "#1A1A1A", accent: "#8AB4F8", line: "#2C2C2C" },
    },
    {
      value: "one-dark-pro",
      name: t("settings.themeOneDarkPro"),
      hint: t("settings.themeOneDarkProHint"),
      preview: { side: "#21252B", bg: "#282C34", card: "#2C313C", accent: "#61AFEF", line: "#343A46" },
    },
    {
      value: "dark",
      name: t("settings.themeDark"),
      hint: t("settings.themeDarkHint"),
      preview: { side: "#0B1416", bg: "#101B1D", card: "#1A2A2C", accent: "#6FD0BE", line: "#243638" },
    },
  ];
  const activeUiStyle: NonNullable<Settings["ui_style"]> = settings.ui_style === "talisman" ? "talisman" : "modern";
  const activeLightTheme = settings.light_theme ?? "aurora";
  const activeDarkTheme = settings.dark_theme ?? "midnight";
  const modeOptions = modesFor(locale);
  const currentLocale = resolveEffectiveLocale(settings.locale ?? locale, activeUiStyle);
  const localeCards = LOCALE_OPTIONS.map((opt) => ({
    value: opt.value,
    name:
      opt.value === "zh-CN"
        ? t("settings.localeZhCN")
        : opt.value === "zh-plain"
          ? t("settings.localeZhPlain")
          : t("settings.localeEn"),
    hint:
      opt.value === "zh-CN"
        ? t("settings.localeZhCNHint")
        : opt.value === "zh-plain"
          ? t("settings.localeZhPlainHint")
          : t("settings.localeEnHint"),
  }));

  return (
    <div className="settings settings-shell">
      <aside className="settings-nav" aria-label={t("nav.settings")}>
        <div className="settings-nav-head">
          <h2 className="settings-nav-title">{t("nav.settings")}</h2>
          <div className="settings-nav-search">
            <Icon name="search" size={13} />
            <input
              ref={searchInputRef}
              type="search"
              className="settings-nav-search-input"
              value={navQuery}
              placeholder={t("settings.searchPlaceholder")}
              aria-label={t("settings.searchPlaceholder")}
              onChange={(e) => setNavQuery(e.target.value)}
            />
            {!navQuery && <kbd className="settings-search-kbd">⌘F</kbd>}
          </div>
        </div>
        <div className="settings-nav-scroll">
          {appTabs.length > 0 && (
            <div className="settings-nav-group">
              <span className="settings-nav-group-label">{t("settings.groupApp")}</span>
              <div className="settings-nav-list">
                {appTabs.map((item) => (
                  <button
                    type="button"
                    className="tab"
                    key={item.id}
                    aria-pressed={tab === item.id}
                    title={item.hint}
                    onClick={() => setTab(item.id)}
                  >
                    <Icon name={item.icon} size={15} />
                    <span>{item.name}</span>
                  </button>
                ))}
              </div>
            </div>
          )}
          {modelTabs.length > 0 && (
            <div className="settings-nav-group">
              <span className="settings-nav-group-label">{t("settings.groupModel")}</span>
              <div className="settings-nav-list">
                {modelTabs.map((item) => (
                  <button
                    type="button"
                    className="tab"
                    key={item.id}
                    aria-pressed={tab === item.id}
                    title={item.hint}
                    onClick={() => setTab(item.id)}
                  >
                    <Icon name={item.icon} size={15} />
                    <span>{item.name}</span>
                  </button>
                ))}
              </div>
            </div>
          )}
        </div>
      </aside>
      <div className={tab === "ledger" ? "settings-content no-scroll" : "settings-content"}>
        {onClose && (
          <button
            type="button"
            className="icon-button small settings-close-btn"
            title={`${t("settings.closeAria")} (Esc)`}
            aria-label={t("settings.closeAria")}
            onClick={onClose}
          >
            <Icon name="x-lg" size={15} />
          </button>
        )}
      <div className="settings-inner">
        {tab !== "plugins" && tab !== "skills" && tab !== "mcp" && (
          <header className="settings-page-head">
            <h1>{activeTabMeta.name}</h1>
            <p className="muted">{activeTabMeta.hint}</p>
          </header>
        )}
        {tab === "model" && (
          <>
        <ProvidersSection
          view={view}
          listModels={listModels}
          onSavePatch={savePatch}
          onSaveKey={onSaveKey}
          onAdd={onAddProvider}
          onRemove={onRemoveProvider}
          onRefresh={onRefresh}
        />
        <section className="settings-card">
          <h2>
            {t("settings.defaultAgentHeading")}
            <Info>{t("settings.defaultAgentInfo")}</Info>
          </h2>
          <div className="settings-card-grid">
          <div className="field">
            <div className="label-line">
              <label htmlFor="default-provider">{t("settings.defaultProviderLabel")}</label>
              <Info>{t("settings.defaultProviderInfo")}</Info>
            </div>
            <div className="inline model-row">
              {/* Only the 宗门 in the list above: one that is not set up could not answer. */}
              <Combo
                id="default-provider"
                value={settings.provider}
                options={enabledProviders(view).map((provider) => ({ value: provider.id, text: provider.name, note: view.keys[provider.id]?.source === "none" ? (cliOf(provider) ? "未装 CLI" : "未填密钥") : "" }))}
                editable={false}
                onSave={(id) => savePatch({ provider: id, model: view.providers.find((provider) => provider.id === id)?.models[0]?.[0] ?? "" })}
              />
            </div>
          </div>
          <div className="field">
            <div className="label-line">
              <label htmlFor="default-model">{t("settings.defaultModelLabel")}</label>
              <Info>{t("settings.defaultModelInfo")}</Info>
            </div>
            <div className="inline model-row">
              <Combo
                id="default-model"
                value={settings.model}
                options={suggestions.map(([id, name]) => ({ value: id, text: id, note: name === id ? "" : name }))}
                editable
                mono
                placeholder="填写模型 ID"
                onSave={(value) => savePatch({ model: value })}
              />
              <button
                type="button"
                className={`icon-button ${asking ? "turning" : ""}`}
                disabled={asking || keyed === "none"}
                title={keyed === "none" ? t("settings.modelsNoKey") : asking ? t("settings.modelsAsking", { name: chosen?.name ?? settings.provider }) : t("cap.refreshBtn")}
                onClick={() => setAsked((times) => times + 1)}
              >
                <Icon name="arrow-repeat" size={16} />
                <span className="sr-only">{t("cap.refreshBtn")}</span>
              </button>
            </div>
            {/* How asking the provider for its models stands: said in a line, since it is what the list above holds. */}
            {(asking || served.models.length > 0 || served.why || keyed === "none") && (
              <p className="hint">
                {asking
                  ? t("settings.modelsAsking", { name: chosen?.name ?? settings.provider })
                  : served.models.length > 0
                    ? t("settings.modelsFetched", { name: chosen?.name ?? settings.provider, count: served.models.length })
                    : served.why
                      ? t("settings.modelsFailed", { name: chosen?.name ?? settings.provider, why: served.why })
                      : t("settings.modelsNoKey")}
              </p>
            )}
            {/* How much the model itself can hold, and who says so: a fact about the model, so one line, with the way to correct it kept out of sight. */}
            <p className="hint window-line" id="context-window">
              {settings.model} 的上下文窗口：{shortCount(view.context_window.tokens)} token（{WINDOW_SOURCES[view.context_window.source]}）。
              {!editingWindow && (
                <button type="button" className="inline-link" title="程序查不到或查错了时，自己填一个" onClick={() => setEditingWindow(true)}>
                  改
                </button>
              )}
              {view.context_window.source === "set" && (
                <button type="button" className="inline-link" title="不用自己填的数，回到程序查到的" onClick={() => saveWindow("")}>
                  改回自动
                </button>
              )}
            </p>
          </div>
          </div>
          {editingWindow && (
            <div className="field">
              <div className="label-line">
                <label htmlFor="context-window-set">这门心法一次最多能装多少（token）</label>
                <Info>这是心法自己的硬指标，不是想让对话多长：填得比实际大，请求会被宗门拒掉。留空不改。</Info>
              </div>
              <input
                id="context-window-set"
                className="input mono"
                type="number"
                min={25000}
                step={1000}
                autoFocus
                placeholder={String(view.context_window.tokens)}
                value={windowDraft}
                onChange={(event) => setWindowDraft(event.target.value)}
                onBlur={() => saveWindow(windowDraft)}
                onKeyDown={(event) => {
                  if (event.key === "Enter") saveWindow(windowDraft);
                  if (event.key === "Escape") setEditingWindow(false);
                }}
              />
            </div>
          )}
          <fieldset className="field">
            <legend>
              {t("settings.effortHeading")}
              <Info>{t("settings.effortInfo")}</Info>
            </legend>
            <div className="realms">
              {view.efforts.map((effort) => (
                <label className="realm" key={effort}>
                  <input type="radio" name="realm" checked={settings.effort === effort} onChange={() => savePatch({ effort })} />
                  <span className="name">{effortName(effort, locale)}</span>
                </label>
              ))}
            </div>
            {/* What this provider makes of the realms, where it does not take all five: it changes what a pick does. */}
            {note && <p className="hint">{note}</p>}
          </fieldset>
        </section>

        <section className="settings-card">
          <h2>{t("settings.contextHeading")}</h2>
          <div className="field">
            <div className="label-line">
              <span className="field-label" id="context-limit-label">
                {t("settings.contextLimitLabel")}
              </span>
              <Info>{t("settings.contextLimitInfo")}</Info>
            </div>
            <div className="kinds" role="radiogroup" aria-labelledby="context-limit-label">
              <label className="kind">
                <input type="radio" name="context-limit-kind" checked={settings.context_auto} onChange={() => savePatch({ context_auto: true })} />
                {t("settings.contextAuto")}
              </label>
              <label className="kind">
                <input type="radio" name="context-limit-kind" checked={!settings.context_auto} onChange={() => savePatch({ context_auto: false })} />
                {t("settings.contextCustom")}
              </label>
            </div>
            {!settings.context_auto && (
              <>
                <label htmlFor="context-limit" className="sr-only">
                  {t("settings.contextLimitLabel")} (token)
                </label>
                <input id="context-limit" className="input mono" type="number" min={20000} step={10000} {...limit} />
              </>
            )}
            {/* What 自动 comes to for the model in use: the figure that the field would otherwise show. */}
            {settings.context_auto && (
              <p className="hint">
                {t("settings.contextAutoHint", { model: settings.model, tokens: shortCount(ceiling) })}
              </p>
            )}
          </div>
          {/* Said here only when it matters: the model cannot hold as much as the limit asks for. */}
          {!settings.context_auto && settings.context_limit > ceiling && (
            <p className="hint" id="context-capped">
              {t("settings.contextCappedHint", {
                model: settings.model,
                window: shortCount(view.context_window.tokens),
                tokens: shortCount(ceiling),
              })}
            </p>
          )}
        </section>

        <AcpSettingsSection onChanged={onRefresh} />

          </>
        )}
        {tab === "ledger" && (
          <>
            <div className="segmented ledger-tabs" role="tablist" aria-label={t("settings.ledgerTabsAria")}>
              <button
                type="button"
                role="tab"
                aria-selected={ledgerTab === "usage"}
                onClick={() => setLedgerTab("usage")}
              >
                {t("settings.ledgerUsage")}
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={ledgerTab === "pricing"}
                onClick={() => setLedgerTab("pricing")}
              >
                {t("settings.ledgerPricing")}
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={ledgerTab === "subscription"}
                onClick={() => setLedgerTab("subscription")}
              >
                {t("settings.ledgerSubscription")}
              </button>
            </div>
            {ledgerTab === "usage" && <UsagePricingSection section="usage" chatFolder={view.chat_folder} />}
            {ledgerTab === "pricing" && <UsagePricingSection section="pricing" />}
            {ledgerTab === "subscription" && (
              <ModelUsageSection
                hasAgy={view.keys.antigravity?.source === "cli"}
                kimiProviderId={
                  view.providers.find((p) => p.kind === "moonshot" && (view.keys[p.id]?.source ?? "none") !== "none")?.id ?? null
                }
              />
            )}
          </>
        )}
        {tab === "memory" && <MemorySection />}
        {tab === "plugins" && (
          <Suspense fallback={<div className="viewer-placeholder muted">…</div>}>
            <PluginsPage
              embedded
              onChanged={onRefresh}
              sessionId={activeSessionId}
              canInstallProject={canInstallProject}
              onUsePrompt={onUsePrompt}
            />
          </Suspense>
        )}
        {tab === "skills" && (
          <Suspense fallback={<div className="viewer-placeholder muted">…</div>}>
            <SkillsPage embedded onChanged={onRefresh} />
          </Suspense>
        )}
        {tab === "mcp" && (
          <Suspense fallback={<div className="viewer-placeholder muted">…</div>}>
            <McpPage
              embedded
              config={view.mcp_config}
              servers={view.mcp_servers}
              home={view.home}
              settingsView={view}
              onRefresh={onRefresh}
              onSave={onSaveMcp ?? ((cfg) => api.saveMcpConfig(cfg).then(() => (onRefresh(), null), (e) => String(e)))}
            />
          </Suspense>
        )}
        {tab === "rules" && (
          <>
        <section className="settings-card">
          <h2>
            {t("settings.rulesModeHeading")}
            <Info>{t("settings.rulesModeInfo")}</Info>
          </h2>
          <fieldset className="papers pairs">
            <legend>{t("settings.rulesModeLegend")}</legend>
            {modeOptions.map((option) => (
              <label className="paper" key={option.value}>
                <span className="name">
                  <input type="radio" name="mode" checked={settings.mode === option.value} onChange={() => savePatch({ mode: option.value })} />
                  {option.name}
                </span>
                <span className="muted">{option.hint}</span>
              </label>
            ))}
          </fieldset>
        </section>

        <section className="settings-card">
          <h2>{t("settings.sandboxHeading")}</h2>
          <div className="label-line">
            <label className="check">
              <input type="checkbox" checked={settings.sandbox && !!view.sandbox_support.Ok} disabled={!view.sandbox_support.Ok} onChange={(event) => savePatch({ sandbox: event.target.checked })} />
              <span>{t("settings.sandboxToggle")}</span>
            </label>
            <Info>
              <p>命令只能往工作区和临时目录里写；读文件、联网不受限。连同它启动的一切，比如构建脚本和测试，都改不了工作区之外的文件。</p>
              <p>权限模式照旧：该确认的命令仍需确认。命令确实要往别处写时，会申请在沙箱外运行一次，每次都需你确认。下一条命令起生效。</p>
              {view.sandbox_support.Ok && <p>使用系统自带的 {view.sandbox_support.Ok}。</p>}
            </Info>
          </div>
          {/* Why the box cannot be ticked, where it cannot: that is how things stand, so it is said in the open. */}
          {!view.sandbox_support.Ok && (
            <p className="hint" title={view.sandbox_support.Err}>
              {t("settings.sandboxUnsupported")}
            </p>
          )}
          {/* Nothing to add directories to where nothing is confined. */}
          <div className="field" hidden={!view.sandbox_support.Ok}>
            <div className="label-line">
              <label htmlFor="sandbox-paths">另外准许写入的目录（一行一个）</label>
              <Info>沙箱之外额外允许命令写入的目录，比如包管理器缓存目录。Git 仓库自己的 .git 目录不用填，已自动处理。</Info>
            </div>
            <textarea
              id="sandbox-paths"
              className="input area mono"
              rows={3}
              disabled={!view.sandbox_support.Ok}
              placeholder="比如包管理器的缓存目录"
              key={settings.sandbox_paths.join("\n")}
              defaultValue={settings.sandbox_paths.join("\n")}
              onBlur={(event) => {
                const paths = event.target.value.split("\n").map((line) => line.trim()).filter(Boolean);
                if (paths.join("\n") !== latestSettingsRef.current.sandbox_paths.join("\n")) savePatch({ sandbox_paths: paths });
              }}
            />
          </div>
        </section>

        <section className="settings-card">
          <h2>{t("settings.guardianHeading")}</h2>
          <div className="label-line">
            <label className="check">
              <input type="checkbox" checked={settings.guardian} onChange={(event) => savePatch({ guardian: event.target.checked })} />
              <span>{t("settings.guardianToggle")}</span>
            </label>
            <Info>
              <p>审核模型会先检查自动模式下规则未直接放行的命令：审核通过则自动执行，未通过则转交你确认。其余模式、工作区外修改、联网、安装扩展照旧询问。</p>
              <p>审核模型只查看你的指令、助手的说明和命令本身，不读取文件内容或输出，每次额外消耗约一两千 token。</p>
            </Info>
          </div>
          {settings.guardian && (
            <div className="field">
              <div className="label-line">
                <label htmlFor="guardian-model">{t("settings.guardianModelLabel", { name: chosen?.name ?? settings.provider })}</label>
                <Info>建议挑选响应快且便宜的模型，与当前默认供应商配套；未设时复用会话自身模型。</Info>
              </div>
              <div className="inline model-row">
                <Combo
                  id="guardian-model"
                  value={settings.guardian_models[settings.provider] ?? ""}
                  options={suggestions.map(([id, name]) => ({ value: id, text: id, note: name === id ? "" : name }))}
                  editable
                  mono
                  placeholder={t("settings.guardianModelPlaceholder")}
                  onSave={(model) => {
                    const curProvider = latestSettingsRef.current.provider;
                    const { [curProvider]: _, ...others } = latestSettingsRef.current.guardian_models;
                    savePatch({ guardian_models: model ? { ...others, [curProvider]: model } : others });
                  }}
                />
              </div>
            </div>
          )}
          <div className="field">
            <div className="label-line">
              <label htmlFor="approval-timeout">{t("settings.approvalTimeoutLabel")}</label>
              <Info>超时无人确认则自动拒绝，助手会绕开该步骤继续并回报。填 0 表示一直等待。</Info>
            </div>
            <input id="approval-timeout" className="input mono short" type="number" min={0} step={5} {...timeout} />
          </div>
        </section>

        <section className="settings-card">
          <h2>{t("settings.grantsHeading")}</h2>
          {grants.length === 0 && <p className="muted">{t("settings.grantsEmpty")}</p>}
          {grants.map(([workspace, kept]) => (
            <div className="provider-card" key={workspace}>
              <div className="who">
                <strong className="mono">{workspace}</strong>
                <span className="muted">{t("settings.grantsWorkspaceHint")}</span>
              </div>
              {kept.map((grant) => (
                <div className="provider" key={grant}>
                  <span className="mono">{grantLabel(grant)}</span>
                  <button type="button" className="button text" onClick={() => onRevoke(workspace, grant)}>
                    {t("settings.grantRevoke")}
                  </button>
                </div>
              ))}
            </div>
          ))}
        </section>
          </>
        )}
        {tab === "tools" && (
          <>
        <section className="settings-card">
          <h2>{t("settings.searchHeading")}</h2>
          <div className="field">
            <div className="label-line">
              <label htmlFor="search-engine">{t("settings.searchLabel")}</label>
              <Info>
                默认关闭。选「仅用模型自带搜索」时，使用 Anthropic、OpenAI、Google Gemini、Kimi 或 OpenRouter 时直接调用官方搜索；选智谱通道时走智谱 Web Search API（需 GLM 密钥）。也可在 MCP 中启用 Exa（免密钥）或 Magpie Search。
              </Info>
            </div>
            <div className="inline model-row">
              <Combo
                id="search-engine"
                value={settings.search_engine}
                options={[
                  { value: "off", text: t("settings.searchOff") },
                  { value: "provider", text: t("settings.searchProviderOnly") },
                  ...view.search_engines.map(([id, what]) => ({ value: id, text: what })),
                ]}
                editable={false}
                onSave={(engine) => savePatch({ search_engine: engine })}
              />
            </div>
            {/* Searching does not work yet: said in the open, with what puts it right. */}
            {settings.search_engine !== "off" && settings.search_engine !== "provider" && !view.search_ready && (
              <p className="hint missing">还没有 GLM 的密钥，请先在「心法」中添加，或改选「仅用模型自带搜索」。</p>
            )}
          </div>
        </section>
        <PainterSection view={view} onSavePatch={savePatch} />
        <RuntimeSection />
        <section>
          <div className="label-line">
            <label className="check">
              <input
                id="auto-update-runtime"
                type="checkbox"
                checked={!!settings.auto_update_runtime}
                onChange={(event) => savePatch({ auto_update_runtime: event.target.checked })}
              />
              <span>{t("settings.autoUpdateRuntime")}</span>
            </label>
          </div>
        </section>
        <LanguageServersSection />
          </>
        )}
        {tab === "general" && (
          <>
            <BackgroundDaemonSection
              closeToTray={settings.close_to_tray !== false}
              onToggleCloseToTray={(close_to_tray) => savePatch({ close_to_tray })}
            />
            <ChannelsSettingsSection />
          </>
        )}
        {tab === "look" && (
          <>
        <section className="settings-card">
          <h2>
            {t("settings.appearance")}
            <Info>{t("settings.themeSystemHint")}</Info>
          </h2>
          <fieldset className="papers pairs">
            <legend>{t("settings.uiStyleLegend")}</legend>
            <label className="paper">
              <span className="name">
                <input
                  type="radio"
                  name="ui-style"
                  checked={activeUiStyle === "modern"}
                  onChange={() => {
                    const nextLocale = currentLocale === "en" ? undefined : ("zh-plain" as const);
                    if (nextLocale) setLocale(nextLocale);
                    savePatch({
                      ui_style: "modern",
                      ...(nextLocale ? { locale: nextLocale } : {}),
                      ...(activeLightTheme === "light" ? { light_theme: "aurora" } : {}),
                      ...(activeDarkTheme === "dark" ? { dark_theme: "midnight" } : {}),
                    });
                  }}
                />
                {t("settings.styleModern")}
              </span>
              <span className="muted">{t("settings.styleModernHint")}</span>
            </label>
            <label className="paper">
              <span className="name">
                <input
                  type="radio"
                  name="ui-style"
                  checked={activeUiStyle === "talisman"}
                  onChange={() => {
                    const nextLocale = currentLocale === "en" ? undefined : ("zh-CN" as const);
                    if (nextLocale) setLocale(nextLocale);
                    savePatch({
                      ui_style: "talisman",
                      ...(nextLocale ? { locale: nextLocale } : {}),
                      ...(activeLightTheme === "aurora" || activeLightTheme === "paper" ? { light_theme: "light" } : {}),
                      ...(activeDarkTheme === "midnight" || activeDarkTheme === "graphite" ? { dark_theme: "dark" } : {}),
                    });
                  }}
                />
                {t("settings.styleTalisman")}
              </span>
              <span className="muted">{t("settings.styleTalismanHint")}</span>
            </label>
          </fieldset>
          <div className="field">
            <span className="label-line">{t("settings.themeLegend")}</span>
            <div className="segmented" role="radiogroup" aria-label={t("settings.themeLegend")}>
              {(
                [
                  ["light", t("settings.themeModeLight")],
                  ["dark", t("settings.themeModeDark")],
                  ["system", t("settings.themeSystem")],
                ] as const
              ).map(([mode, label]) => (
                <button
                  key={mode}
                  type="button"
                  role="radio"
                  aria-checked={settings.theme === mode}
                  aria-pressed={settings.theme === mode}
                  onClick={() => savePatch({ theme: mode })}
                >
                  {label}
                </button>
              ))}
            </div>
          </div>
          <fieldset className="tcard-fieldset">
            <legend>{t("settings.themeLightGroup")}</legend>
            <div className="tcard-grid">
              {lightPapers.map((paper) => (
                <label className={`tcard ${activeLightTheme === paper.value ? "active" : ""}`} key={paper.value} title={paper.hint}>
                  <input
                    className="sr-only"
                    type="radio"
                    name="light-paper"
                    checked={activeLightTheme === paper.value}
                    onChange={() => savePatch({ light_theme: paper.value })}
                  />
                  <span className="tcard-prev" aria-hidden="true" style={{ background: paper.preview.bg, borderBottomColor: paper.preview.line }}>
                    <span className="tcard-prev-side" style={{ background: paper.preview.side, borderRightColor: paper.preview.line }}>
                      <i style={{ background: paper.preview.accent, width: "70%" }} />
                      <i style={{ background: paper.preview.line, width: "85%" }} />
                      <i style={{ background: paper.preview.line, width: "60%" }} />
                    </span>
                    <span className="tcard-prev-main">
                      <span className="tcard-prev-card" style={{ background: paper.preview.card, borderColor: paper.preview.line }}>
                        <i style={{ background: paper.preview.accent, width: "42%" }} />
                        <i style={{ background: paper.preview.line, width: "80%" }} />
                      </span>
                      <i style={{ background: paper.preview.line, width: "64%" }} />
                    </span>
                  </span>
                  <span className="tcard-foot">
                    <strong>{paper.name}</strong>
                    <span className="muted">{paper.hint}</span>
                  </span>
                </label>
              ))}
            </div>
          </fieldset>
          <fieldset className="tcard-fieldset">
            <legend>{t("settings.themeDarkGroup")}</legend>
            <div className="tcard-grid">
              {darkPapers.map((paper) => (
                <label className={`tcard ${activeDarkTheme === paper.value ? "active" : ""}`} key={paper.value} title={paper.hint}>
                  <input
                    className="sr-only"
                    type="radio"
                    name="dark-paper"
                    checked={activeDarkTheme === paper.value}
                    onChange={() => savePatch({ dark_theme: paper.value })}
                  />
                  <span className="tcard-prev" aria-hidden="true" style={{ background: paper.preview.bg, borderBottomColor: paper.preview.line }}>
                    <span className="tcard-prev-side" style={{ background: paper.preview.side, borderRightColor: paper.preview.line }}>
                      <i style={{ background: paper.preview.accent, width: "70%" }} />
                      <i style={{ background: paper.preview.line, width: "85%" }} />
                      <i style={{ background: paper.preview.line, width: "60%" }} />
                    </span>
                    <span className="tcard-prev-main">
                      <span className="tcard-prev-card" style={{ background: paper.preview.card, borderColor: paper.preview.line }}>
                        <i style={{ background: paper.preview.accent, width: "42%" }} />
                        <i style={{ background: paper.preview.line, width: "80%" }} />
                      </span>
                      <i style={{ background: paper.preview.line, width: "64%" }} />
                    </span>
                  </span>
                  <span className="tcard-foot">
                    <strong>{paper.name}</strong>
                    <span className="muted">{paper.hint}</span>
                  </span>
                </label>
              ))}
            </div>
          </fieldset>
        </section>
        <section className="settings-card">
          <h2>{t("settings.languageHeading")}</h2>
          <fieldset className="papers">
            <legend>{t("settings.languageLegend")}</legend>
            {localeCards.map((card) => (
              <label className="paper" key={card.value}>
                <span className="name">
                  <input
                    type="radio"
                    name="locale"
                    checked={currentLocale === card.value}
                    onChange={() => {
                      setLocale(card.value);
                      if (card.value === "zh-CN") {
                        savePatch({
                          locale: "zh-CN",
                          ui_style: "talisman",
                          ...(activeLightTheme === "aurora" || activeLightTheme === "paper" ? { light_theme: "light" } : {}),
                          ...(activeDarkTheme === "midnight" || activeDarkTheme === "graphite" ? { dark_theme: "dark" } : {}),
                        });
                      } else if (card.value === "zh-plain") {
                        savePatch({
                          locale: "zh-plain",
                          ui_style: "modern",
                          ...(activeLightTheme === "light" ? { light_theme: "aurora" } : {}),
                          ...(activeDarkTheme === "dark" ? { dark_theme: "midnight" } : {}),
                        });
                      } else {
                        savePatch({ locale: card.value });
                      }
                    }}
                  />
                  {card.name}
                </span>
                <span className="muted">{card.hint}</span>
              </label>
            ))}
          </fieldset>
        </section>
          </>
        )}
        {tab === "about" && (
          <>
        <UpdateSection version={view.version} />
        <HelpSection />
          </>
        )}
      </div>
      </div>
    </div>
  );
}

/** Subscription quota overview in Settings (Antigravity & Kimi Code Coding Plan). */
function ModelUsageSection({ hasAgy, kimiProviderId }: { hasAgy: boolean; kimiProviderId: string | null }) {
  const { t } = useI18n();
  const agyQuota = useAntigravityQuota(hasAgy);
  const kimiQuota = useKimiQuota(kimiProviderId);

  if (!hasAgy && !kimiProviderId) {
    return (
      <section className="ledger-pane">
        <div className="usage-head">
          <h2>
            {t("settings.subscriptionHeading")}
            <Info>自动查询 Antigravity（agy）与 Kimi Code 订阅（/coding/v1/usages）的 5 小时与周限额。</Info>
          </h2>
        </div>
        <div className="ledger-scroll-body">
          <div className="quota-panel">
            <p className="muted ledger-empty">{t("settings.subscriptionEmpty")}</p>
          </div>
        </div>
      </section>
    );
  }

  const loading = agyQuota.loading || kimiQuota.loading;
  const refreshAll = () => {
    if (hasAgy) agyQuota.refresh(true);
    if (kimiProviderId) kimiQuota.refresh(true);
  };

  return (
    <section className="ledger-pane">
      <div className="usage-head">
        <h2>
          订阅额度
          <Info>自动查询 Antigravity（agy）与 Kimi Code 订阅（/coding/v1/usages）的 5 小时与周限额。</Info>
        </h2>
        <div className="usage-actions">
          <button type="button" className="button outline small" disabled={loading} onClick={refreshAll}>
            <Icon name="arrow-repeat" size={12} />
            {loading ? "查询中…" : "刷新"}
          </button>
        </div>
      </div>
      <div className="ledger-scroll-body">
      {hasAgy && (
        <div className="quota-panel">
          <div className="quota-panel-head">
            <span className="field-label">Antigravity 订阅额度</span>
            {agyQuota.error && <span className="file-note failed">{agyQuota.error}</span>}
            {!agyQuota.quota && agyQuota.loading && <span className="muted">正在通过 agy /usage 查询…</span>}
          </div>
          {agyQuota.quota && (
            <div className="quota-groups">
              {agyQuota.quota.groups.map((group) => (
                <div className="quota-group" key={group.name}>
                  <div className="quota-group-title" title={group.description ?? undefined}>
                    {group.name}
                  </div>
                  <div className="quota-buckets">
                    {group.buckets.map((bucket) => {
                      const resetIn = formatResetIn(bucket.reset_time, agyQuota.nowMs);
                      const tone = bucket.remaining_percent < 20 ? "low" : bucket.remaining_percent < 50 ? "mid" : "high";
                      return (
                        <div className="quota-bucket" key={bucket.id || bucket.window}>
                          <div className="quota-bucket-row">
                            <span className="quota-bucket-name">
                              {quotaWindowLabel(bucket.window, bucket.name)}
                              <span className="quota-bucket-meta"> · {resetIn ? `${resetIn}后刷新` : "即将刷新"}</span>
                            </span>
                            <span className={`quota-bucket-pct ${tone}`}>{bucket.remaining_percent}%</span>
                          </div>
                          <div className="quota-bar" aria-hidden="true">
                            <span className={`quota-fill ${tone}`} style={{ width: `${bucket.remaining_percent}%` }} />
                          </div>
                        </div>
                      );
                    })}
                  </div>
                </div>
              ))}
            </div>
          )}
        </div>
      )}
      {kimiProviderId && (
        <div className="quota-panel">
          <div className="quota-panel-head">
            <span className="field-label">Kimi Code 订阅额度</span>
            {kimiQuota.error && <span className="file-note failed">{kimiQuota.error}</span>}
            {!kimiQuota.quota && kimiQuota.loading && <span className="muted">正在查询 Kimi 订阅额度…</span>}
          </div>
          {kimiQuota.quota && (
            <div className="quota-groups">
              {kimiQuota.quota.groups.map((group) => (
                <div className="quota-group" key={group.name}>
                  <div className="quota-group-title" title={group.description ?? undefined}>
                    {group.name}
                  </div>
                  <div className="quota-buckets">
                    {group.buckets.map((bucket) => {
                      const resetIn = formatResetIn(bucket.reset_time, kimiQuota.nowMs);
                      const tone = bucket.remaining_percent < 20 ? "low" : bucket.remaining_percent < 50 ? "mid" : "high";
                      return (
                        <div className="quota-bucket" key={bucket.id || bucket.window}>
                          <div className="quota-bucket-row">
                            <span className="quota-bucket-name">
                              {quotaWindowLabel(bucket.window, bucket.name)}
                              <span className="quota-bucket-meta"> · {resetIn ? `${resetIn}后刷新` : "即将刷新"}</span>
                            </span>
                            <span className={`quota-bucket-pct ${tone}`}>{bucket.remaining_percent}%</span>
                          </div>
                          <div className="quota-bar" aria-hidden="true">
                            <span className={`quota-fill ${tone}`} style={{ width: `${bucket.remaining_percent}%` }} />
                          </div>
                        </div>
                      );
                    })}
                  </div>
                </div>
              ))}
            </div>
          )}
        </div>
      )}
      </div>
    </section>
  );
}
