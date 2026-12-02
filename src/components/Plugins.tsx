import "../styles/pages.css";
import { useCallback, useEffect, useMemo, useState } from "react";
import { type Locale, useI18n } from "../i18n";
import { api } from "../lib/api";
import { type LocalizedSkillError, localizeBackendError, localizePluginError } from "../lib/errorCode";
import type { ListedPlugin, PluginMcpServerInfo, PluginsView } from "../lib/types";
import { ConfirmBubble } from "./ConfirmBubble";
import { FormDialog, Row } from "./FormDialog";
import { Info } from "./Hint";
import { Icon } from "./Icon";

interface Copy {
  leadInfo: string;
  installBtn: string;
  refreshBtn: string;
  emptyNote: string;
  scopeUser: string;
  scopeLinked: string;
  scopeProject: string;
  mcpReady: (tools: number) => string;
  mcpConnecting: string;
  mcpFailed: string;
  mcpOff: string;
  mcpBundledOff: string;
  envTitle: string;
  envHint: string;
  envAddBtn: string;
  envSaveBtn: string;
  envKeyPlaceholder: string;
  envValPlaceholder: string;
  envClearRow: (key: string) => string;
  envRemoveRow: (key: string) => string;
  hooksBadgeHint: string;
  openRepoTitle: string;
  removeTitle: string;
  removeConfirmLabel: string;
  removeConfirmBtn: string;
  removeConfirmBody: string;
  switchOnTitle: (name: string) => string;
  switchOffTitle: (name: string) => string;
  dialogTitle: string;
  wayFolder: string;
  wayGit: string;
  folderLabel: string;
  folderHint: string;
  pickBtn: string;
  pickDialogTitle: string;
  gitUrlLabel: string;
  gitUrlHint: string;
  subpathLabel: string;
  subpathHint: string;
  scopeLabel: string;
  scopeUserChoice: string;
  scopeProjectChoice: string;
  replaceBtn: string;
  submitBtn: string;
  downloadingBtn: string;
  installingBtn: string;
  cancelBtn: string;
  missingFolder: string;
  tryPromptTitle: string;
}

function copyFor(locale: Locale): Copy {
  if (locale === "en") {
    return {
      leadInfo:
        "A plugin bundle (compatible with Antigravity plugin.json) packages MCP servers, skills, domain rules, subagents, and prompt templates in one directory. You can install into ~/.odg/plugins or link external folders via ~/.odg/plugins.json.",
      installBtn: "Install Plugin",
      refreshBtn: "Refresh",
      emptyNote: "No plugins installed yet. Click “Install Plugin” to add one from a local folder or Git repository.",
      scopeUser: "Global",
      scopeLinked: "Linked",
      scopeProject: "Workspace",
      mcpReady: (tools) => `ready · ${tools} tools`,
      mcpConnecting: "connecting",
      mcpFailed: "failed",
      mcpOff: "off",
      mcpBundledOff: "disabled in bundle",
      envTitle: "Environment Overrides",
      envHint: "Overrides apply to this plugin's MCP servers without modifying plugin files on disk.",
      envAddBtn: "Add Variable",
      envSaveBtn: "Save & Reconnect",
      envKeyPlaceholder: "VARIABLE_NAME",
      envValPlaceholder: "Override value (leave blank to use default)",
      envClearRow: (key) => `Reset ${key || "variable"} to bundle default`,
      envRemoveRow: (key) => `Remove variable ${key || "row"}`,
      hooksBadgeHint: "Bundles hooks.json (lifecycle hook scripts are detected for inspection and not executed automatically)",
      openRepoTitle: "Open repository",
      removeTitle: "Remove plugin",
      removeConfirmLabel: "Remove plugin",
      removeConfirmBtn: "Remove",
      removeConfirmBody: "Delete this plugin directory and disconnect its MCP servers?",
      switchOnTitle: (name) => `Enable ${name}`,
      switchOffTitle: (name) => `Disable ${name}`,
      dialogTitle: "Install Plugin",
      wayFolder: "From Folder",
      wayGit: "From Git",
      folderLabel: "Folder",
      folderHint: "Select a directory containing plugin.json (the original folder is copied and left untouched).",
      pickBtn: "Browse…",
      pickDialogTitle: "Select a folder with plugin.json",
      gitUrlLabel: "Repository URL",
      gitUrlHint: "HTTPS or SSH Git URL, or a GitHub tree URL pointing to a subfolder.",
      subpathLabel: "Subfolder",
      subpathHint: "Optional relative path when the plugin lives inside a monorepo (e.g. plugins/solidworks-cad-suite).",
      scopeLabel: "Install Scope",
      scopeUserChoice: "Global (~/.odg/plugins — available in all workspaces)",
      scopeProjectChoice: "Current Workspace (.odg/plugins — this project only)",
      replaceBtn: "Replace existing",
      submitBtn: "Install",
      downloadingBtn: "Cloning…",
      installingBtn: "Installing…",
      cancelBtn: "Cancel",
      missingFolder: "Select a folder containing plugin.json.",
      tryPromptTitle: "Send or fill this suggested prompt in chat",
    };
  }
  if (locale === "zh-plain") {
    return {
      leadInfo:
        "插件包（兼容 Antigravity plugin.json 规范）可将 MCP 服务、技能（SKILL.md）、领域规则（rules/）、专属子代理（agents/）与提示词模板打包在同一目录中统一启停。既可安装至 ~/.odg/plugins，也可通过 ~/.odg/plugins.json 外挂本地目录。",
      installBtn: "安装插件",
      refreshBtn: "刷新",
      emptyNote: "尚未安装任何插件。点击右上角「安装插件」可从本地文件夹或 Git 仓库导入。",
      scopeUser: "全局",
      scopeLinked: "外挂",
      scopeProject: "工作区",
      mcpReady: (tools) => `已连 · ${tools} 工具`,
      mcpConnecting: "连接中",
      mcpFailed: "连接失败",
      mcpOff: "已停用",
      mcpBundledOff: "包内默认关闭",
      envTitle: "环境变量覆盖",
      envHint: "覆盖值保存在 ~/.odg/settings.json，不会改动插件原目录文件，保存后自动重连 MCP 服务。",
      envAddBtn: "新增变量",
      envSaveBtn: "保存并重连",
      envKeyPlaceholder: "变量名（如 SW2D_SERVER_URL）",
      envValPlaceholder: "覆盖值（留空则沿用插件默认值）",
      envClearRow: (key) => `还原 ${key || "此变量"} 为包内默认值`,
      envRemoveRow: (key) => `移除变量 ${key || "此行"}`,
      hooksBadgeHint: "内含 hooks.json（仅展示识别结果，当前版本不自动执行插件钩子脚本）",
      openRepoTitle: "打开源码仓库",
      removeTitle: "卸载此插件",
      removeConfirmLabel: "卸载此插件",
      removeConfirmBtn: "确认卸载",
      removeConfirmBody: "删除此插件目录并断开其 MCP 服务？",
      switchOnTitle: (name) => `启用「${name}」`,
      switchOffTitle: (name) => `停用「${name}」`,
      dialogTitle: "安装插件",
      wayFolder: "从本地文件夹",
      wayGit: "从 Git 仓库",
      folderLabel: "文件夹",
      folderHint: "含 plugin.json 的目录，会复制进插件目录，原文件夹保持不变。",
      pickBtn: "选择…",
      pickDialogTitle: "选择含 plugin.json 的插件文件夹",
      gitUrlLabel: "仓库地址",
      gitUrlHint: "支持 HTTPS / SSH 仓库地址，或 GitHub 上指向子目录的 tree 链接。",
      subpathLabel: "子目录",
      subpathHint: "可选。当插件位于多包仓库子目录时填写（例如 plugins/solidworks-cad-suite）。",
      scopeLabel: "安装范围",
      scopeUserChoice: "全局（~/.odg/plugins，对所有工作区生效）",
      scopeProjectChoice: "当前工作区（.odg/plugins，仅对当前项目生效）",
      replaceBtn: "覆盖已装同名插件",
      submitBtn: "安装",
      downloadingBtn: "正在克隆…",
      installingBtn: "正在安装…",
      cancelBtn: "取消",
      missingFolder: "请选择一个含 plugin.json 的文件夹。",
      tryPromptTitle: "填入对话输入框试用此示例指令",
    };
  }
  return {
    leadInfo:
      "灵宝（通用插件包，兼容 Antigravity plugin.json 规范）可将 MCP 法器、秘籍（SKILL.md）、洞府规矩（rules/）、专属子分身（agents/）与指令模板收于一囊，一键启停。既可收入 ~/.odg/plugins，亦可在 ~/.odg/plugins.json 中外挂本地目录。",
    installBtn: "收入灵宝",
    refreshBtn: "刷新",
    emptyNote: "尚未收入任何灵宝。点右上角「收入灵宝」，可从本机目录或 Git 仓库纳入。",
    scopeUser: "全局",
    scopeLinked: "外挂",
    scopeProject: "洞府",
    mcpReady: (tools) => `已连 · ${tools} 术`,
    mcpConnecting: "连接中",
    mcpFailed: "未连上",
    mcpOff: "已收起",
    mcpBundledOff: "包内默认关闭",
    envTitle: "环境变量覆写",
    envHint: "覆写项存于 ~/.odg/settings.json，不改动灵宝原目录文件；保存后即刻重连其中法器。",
    envAddBtn: "添一项",
    envSaveBtn: "保存并重连",
    envKeyPlaceholder: "变量名（如 SW2D_SERVER_URL）",
    envValPlaceholder: "覆写值（留空则用包内默认值）",
    envClearRow: (key) => `清空「${key || "此项"}」覆写值`,
    envRemoveRow: (key) => `删去变量「${key || "此项"}」`,
    hooksBadgeHint: "内含 hooks.json（仅作展示，暂不自动执行钩子脚本）",
    openRepoTitle: "打开仓库主页",
    removeTitle: "移除这件灵宝",
    removeConfirmLabel: "移除这件灵宝",
    removeConfirmBtn: "确认移除",
    removeConfirmBody: "删掉这件灵宝的目录，并断开其中的法器？",
    switchOnTitle: (name) => `祭出「${name}」`,
    switchOffTitle: (name) => `收起「${name}」`,
    dialogTitle: "收入灵宝",
    wayFolder: "从文件夹",
    wayGit: "从 Git 仓库",
    folderLabel: "文件夹",
    folderHint: "含 plugin.json 的目录，会整份复制进灵宝目录，原目录不动。",
    pickBtn: "选择…",
    pickDialogTitle: "选一个带 plugin.json 的灵宝文件夹",
    gitUrlLabel: "地址",
    gitUrlHint: "仓库地址，或 GitHub 上指向子目录的链接（需已装 Git，浅克隆最新一次提交）。",
    subpathLabel: "子文件夹",
    subpathHint: "可选。灵宝不在仓库顶层时填写（例如 plugins/solidworks-cad-suite）。",
    scopeLabel: "收入何处",
    scopeUserChoice: "全局（~/.odg/plugins，所有分身皆可用）",
    scopeProjectChoice: "当前洞府（.odg/plugins，仅此洞府可用）",
    replaceBtn: "替换同名灵宝",
    submitBtn: "收入",
    downloadingBtn: "正在下载…",
    installingBtn: "正在收入…",
    cancelBtn: "算了",
    missingFolder: "选一个带 plugin.json 的文件夹。",
    tryPromptTitle: "将此条示例口诀填入对话输入框",
  };
}

function overallMcpLamp(servers: PluginMcpServerInfo[], enabled: boolean): "ready" | "connecting" | "failed" | null {
  const active = servers.filter((s) => !s.disabled_in_bundle);
  if (!enabled || active.length === 0) return null;
  if (active.some((s) => s.state === "failed")) return "failed";
  if (active.some((s) => s.state === "connecting")) return "connecting";
  if (active.some((s) => s.state === "ready")) return "ready";
  return null;
}

interface EnvRow {
  key: string;
  value: string;
  defaultValue?: string;
}

function initialEnvRows(plugin: ListedPlugin): EnvRow[] {
  const defaults = new Map<string, string>();
  for (const srv of plugin.mcp_servers) {
    for (const [k, v] of Object.entries(srv.default_env)) {
      if (!defaults.has(k)) defaults.set(k, v);
    }
  }
  const keys = new Set<string>([...defaults.keys(), ...Object.keys(plugin.user_env)]);
  return [...keys].sort().map((key) => ({
    key,
    value: plugin.user_env[key] ?? "",
    defaultValue: defaults.get(key),
  }));
}

interface PluginCardProps {
  plugin: ListedPlugin;
  held: boolean;
  copy: Copy;
  enMode: boolean;
  onToggle: (plugin: ListedPlugin, enabled: boolean) => Promise<string | null>;
  onSaveEnv: (plugin: ListedPlugin, env: Record<string, string>) => Promise<string | null>;
  onRemove: (plugin: ListedPlugin) => Promise<string | null>;
  onUsePrompt?: (prompt: string) => void;
}

function PluginCard({ plugin, held, copy, enMode, onToggle, onSaveEnv, onRemove, onUsePrompt }: PluginCardProps) {
  const [confirming, setConfirming] = useState(false);
  const [envOpen, setEnvOpen] = useState(false);
  const [envRows, setEnvRows] = useState<EnvRow[]>(() => initialEnvRows(plugin));
  const [wrong, setWrong] = useState<string | null>(null);

  useEffect(() => {
    setEnvRows(initialEnvRows(plugin));
  }, [plugin]);

  const lamp = overallMcpLamp(plugin.mcp_servers, plugin.enabled);
  const scopeLabel =
    plugin.scope === "project" ? copy.scopeProject : plugin.scope === "linked" ? copy.scopeLinked : copy.scopeUser;
  const hasEnvCandidate = plugin.mcp_servers.length > 0 || Object.keys(plugin.user_env).length > 0;
  const failedServers = plugin.enabled ? plugin.mcp_servers.filter((s) => s.state === "failed" && s.error) : [];

  const saveEnv = () => {
    const payload: Record<string, string> = {};
    for (const row of envRows) {
      const k = row.key.trim();
      const v = row.value.trim();
      if (k && v) payload[k] = v;
    }
    setWrong(null);
    void onSaveEnv(plugin, payload).then((err) => {
      if (err) setWrong(err);
      else setEnvOpen(false);
    });
  };

  return (
    <div className={`mcp-card ${plugin.enabled ? "on" : ""} ${lamp === "failed" ? "failed" : ""}`}>
      {plugin.logo_data_url ? (
        <img className="plugin-logo" src={plugin.logo_data_url} alt="" />
      ) : (
        <span className={`seal mcp-seal ${plugin.enabled ? "lit" : ""}`} aria-hidden="true">
          {enMode ? "PL" : "宝"}
        </span>
      )}
      <div className="mcp-body">
        <div className="mcp-head">
          <strong>{plugin.display_name}</strong>
          <span className="mcp-runs mono">
            {plugin.name}
            {plugin.version ? ` · v${plugin.version}` : ""}
          </span>
          <span className="chip kin">{scopeLabel}</span>
          {plugin.author && <span className="mcp-runs">· {plugin.author}</span>}
        </div>
        {plugin.description && (
          <p className="mcp-summary" title={plugin.description}>
            {plugin.description}
          </p>
        )}
        <p className="mcp-launch mono" title={plugin.directory}>
          {plugin.directory}
        </p>

        <div className="plugin-badges">
          {plugin.mcp_servers.map((srv) => {
            const statusText = srv.disabled_in_bundle
              ? copy.mcpBundledOff
              : !plugin.enabled
                ? copy.mcpOff
                : srv.state === "ready"
                  ? copy.mcpReady(srv.tools.length)
                  : srv.state === "connecting"
                    ? copy.mcpConnecting
                    : srv.state === "failed"
                      ? copy.mcpFailed
                      : copy.mcpOff;
            const chipTone =
              plugin.enabled && !srv.disabled_in_bundle
                ? srv.state === "ready"
                  ? "done"
                  : srv.state === "failed"
                    ? "failed"
                    : "busy"
                : "kin";
            return (
              <span
                key={srv.name}
                className={`chip ${chipTone} mono`}
                title={`${srv.transport}: ${srv.target}${srv.tools.length ? `\n${srv.tools.join(", ")}` : ""}`}
              >
                MCP:{srv.name} ({statusText})
              </span>
            );
          })}
          {plugin.skills.map((skill) => (
            <span key={skill.name} className="chip kin mono" title={skill.description}>
              /{skill.name}
            </span>
          ))}
          {plugin.agents.map((agent) => (
            <span key={agent.name} className="chip kin mono" title={agent.description}>
              @{agent.name}
            </span>
          ))}
          {plugin.rules.map((rule) => (
            <span key={rule} className="chip kin mono">
              rules/{rule}
            </span>
          ))}
          {plugin.prompts.map((promptName) => (
            <span key={promptName} className="chip kin mono">
              /{promptName}
            </span>
          ))}
          {plugin.has_hooks && (
            <span className="chip kin mono" title={copy.hooksBadgeHint}>
              hooks.json
            </span>
          )}
        </div>

        {failedServers.map((srv) => (
          <p key={srv.name} className="hint failed" role="alert">
            {srv.name}: {srv.error}
          </p>
        ))}

        {wrong && (
          <p className="hint failed" role="alert">
            {wrong}
          </p>
        )}

        {envOpen && (
          <div className="plugin-env-panel">
            <div className="mcp-head">
              <strong>{copy.envTitle}</strong>
              <span className="mcp-runs">{copy.envHint}</span>
            </div>
            {envRows.map((row, idx) => (
              <div key={idx} className="plugin-env-row">
                <input
                  className="input mono"
                  placeholder={copy.envKeyPlaceholder}
                  value={row.key}
                  disabled={row.defaultValue !== undefined}
                  onChange={(e) =>
                    setEnvRows((rows) => rows.map((r, i) => (i === idx ? { ...r, key: e.target.value } : r)))
                  }
                />
                <input
                  className="input mono"
                  placeholder={row.defaultValue ? `${row.defaultValue}` : copy.envValPlaceholder}
                  value={row.value}
                  onChange={(e) =>
                    setEnvRows((rows) => rows.map((r, i) => (i === idx ? { ...r, value: e.target.value } : r)))
                  }
                />
                <button
                  type="button"
                  className="button text small"
                  title={row.defaultValue !== undefined ? copy.envClearRow(row.key) : copy.envRemoveRow(row.key)}
                  aria-label={row.defaultValue !== undefined ? copy.envClearRow(row.key) : copy.envRemoveRow(row.key)}
                  onClick={() =>
                    setEnvRows((rows) =>
                      row.defaultValue !== undefined
                        ? rows.map((r, i) => (i === idx ? { ...r, value: "" } : r))
                        : rows.filter((_, i) => i !== idx),
                    )
                  }
                >
                  ×
                </button>
              </div>
            ))}
            <div className="actions">
              <button type="button" className="button primary small" disabled={held} onClick={saveEnv}>
                {copy.envSaveBtn}
              </button>
              <button
                type="button"
                className="button outline small"
                disabled={held}
                onClick={() => setEnvRows((rows) => [...rows, { key: "", value: "" }])}
              >
                {copy.envAddBtn}
              </button>
            </div>
          </div>
        )}

        {onUsePrompt && plugin.enabled && plugin.suggested_prompts.length > 0 && (
          <div className="plugin-prompts">
            {plugin.suggested_prompts.slice(0, 4).map((prompt, idx) => (
              <button
                key={idx}
                type="button"
                className="plugin-prompt-chip"
                title={`${copy.tryPromptTitle}\n${prompt}`}
                onClick={() => onUsePrompt(prompt)}
              >
                {prompt}
              </button>
            ))}
          </div>
        )}
      </div>

      <div className="mcp-side">
        {lamp && <span className={`mcp-lamp ${lamp}`} aria-hidden="true" />}
        {hasEnvCandidate && (
          <button
            type="button"
            className="icon-button"
            aria-expanded={envOpen}
            title={copy.envTitle}
            disabled={held}
            onClick={() => setEnvOpen((open) => !open)}
          >
            <Icon name="gear" size={14} />
          </button>
        )}
        {plugin.repository?.startsWith("https://") && (
          <button
            type="button"
            className="icon-button"
            title={copy.openRepoTitle}
            onClick={() => void api.openExternal(plugin.repository!)}
          >
            <Icon name="box-arrow-up-right" size={14} />
          </button>
        )}
        {plugin.removable && (
          <span className="bubble-anchor">
            <button
              type="button"
              className="icon-button danger"
              aria-expanded={confirming}
              title={copy.removeTitle}
              disabled={held}
              onClick={() => setConfirming((v) => !v)}
            >
              <Icon name="trash3" size={14} />
              <span className="sr-only">
                {copy.removeTitle} {plugin.display_name}
              </span>
            </button>
            {confirming && (
              <ConfirmBubble
                label={copy.removeConfirmLabel}
                confirm={copy.removeConfirmBtn}
                onConfirm={() => {
                  setConfirming(false);
                  void onRemove(plugin).then((err) => err && setWrong(err));
                }}
                onCancel={() => setConfirming(false)}
              >
                <p>{copy.removeConfirmBody}</p>
              </ConfirmBubble>
            )}
          </span>
        )}
        <label
          className="mcp-switch"
          title={plugin.enabled ? copy.switchOffTitle(plugin.display_name) : copy.switchOnTitle(plugin.display_name)}
        >
          <input
            type="checkbox"
            role="switch"
            checked={plugin.enabled}
            disabled={held}
            onChange={(e) => {
              setWrong(null);
              void onToggle(plugin, e.target.checked).then((err) => err && setWrong(err));
            }}
          />
          <span className="track" aria-hidden="true" />
          <span className="sr-only">
            {plugin.enabled ? copy.switchOffTitle(plugin.display_name) : copy.switchOnTitle(plugin.display_name)}
          </span>
        </label>
      </div>
    </div>
  );
}

type InstallWay = "folder" | "git";

function PluginDialog({
  sessionId,
  canInstallProject,
  copy,
  enMode,
  onDone,
  onClose,
}: {
  sessionId: string | null;
  canInstallProject: boolean;
  copy: Copy;
  enMode: boolean;
  onDone: (view: PluginsView) => void;
  onClose: () => void;
}) {
  const { locale, t } = useI18n();
  const [way, setWay] = useState<InstallWay>("folder");
  const [folder, setFolder] = useState("");
  const [address, setAddress] = useState("");
  const [within, setWithin] = useState("");
  const [scope, setScope] = useState<"user" | "project">("user");
  const [wrong, setWrong] = useState<LocalizedSkillError | null>(null);
  const [saving, setSaving] = useState(false);

  const modes = useMemo<[InstallWay, string][]>(
    () => [
      ["folder", copy.wayFolder],
      ["git", copy.wayGit],
    ],
    [copy.wayFolder, copy.wayGit],
  );

  const put = (close: () => void, replace = false, inside?: string) => {
    const missing =
      way === "folder"
        ? !folder.trim() && copy.missingFolder
        : !/^(https?:\/\/|git@|ssh:\/\/)/.test(address.trim()) &&
          !address.trim().endsWith(".git") &&
          t("err.skillInvalidSource");
    if (missing) {
      setWrong({ text: missing });
      return;
    }
    setSaving(true);
    setWrong(null);
    const source = way === "folder" ? folder.trim() : address.trim();
    const subpath = (inside ?? within).trim() || null;
    api.installPlugin(source, subpath, canInstallProject ? scope : "user", sessionId, replace).then(
      (view) => {
        setSaving(false);
        onDone(view);
        close();
      },
      (error) => {
        setSaving(false);
        setWrong(localizePluginError(error, locale));
      },
    );
  };

  return (
    <FormDialog
      seal={enMode ? "PL" : "宝"}
      title={copy.dialogTitle}
      modes={modes}
      mode={way}
      onMode={(next) => {
        setWay(next);
        setWithin("");
        setWrong(null);
      }}
      wrong={
        wrong &&
        ((close) => (
          <>
            {wrong.text}
            {wrong.replace && (
              <button
                type="button"
                className="button outline red small"
                disabled={saving}
                onClick={() => put(close, true)}
              >
                {copy.replaceBtn}
              </button>
            )}
            {wrong.choices && (
              <span className="skill-choices">
                {wrong.choices.map((choice) => (
                  <button
                    key={choice}
                    type="button"
                    className="button outline small mono"
                    disabled={saving}
                    onClick={() => {
                      const inside = within.trim() ? `${within.trim().replace(/\/+$/, "")}/${choice}` : choice;
                      setWithin(inside);
                      put(close, false, inside);
                    }}
                  >
                    {choice}
                  </button>
                ))}
              </span>
            )}
          </>
        ))
      }
      onClose={onClose}
      onSubmit={(close) => put(close)}
      actions={(close) => (
        <>
          <button type="submit" className="button primary" disabled={saving}>
            {saving ? (way === "git" ? copy.downloadingBtn : copy.installingBtn) : copy.submitBtn}
          </button>
          <button type="button" className="button text" onClick={close}>
            {copy.cancelBtn}
          </button>
        </>
      )}
    >
      {way === "folder" ? (
        <Row label={copy.folderLabel} htmlFor="plugin-folder" hint={copy.folderHint}>
          <div className="inline wide">
            <input
              id="plugin-folder"
              className="input mono"
              autoFocus
              spellCheck={false}
              placeholder="D:\plugins\solidworks-cad-suite"
              value={folder}
              onChange={(e) => {
                setFolder(e.target.value);
                setWithin("");
                setWrong(null);
              }}
            />
            <button
              type="button"
              className="button outline"
              onClick={() =>
                void api.pickFolder(copy.pickDialogTitle).then((picked) => {
                  if (picked) {
                    setFolder(picked);
                    setWithin("");
                    setWrong(null);
                  }
                })
              }
            >
              {copy.pickBtn}
            </button>
          </div>
        </Row>
      ) : (
        <>
          <Row label={copy.gitUrlLabel} htmlFor="plugin-git-url" hint={copy.gitUrlHint}>
            <input
              id="plugin-git-url"
              className="input mono"
              autoFocus
              spellCheck={false}
              placeholder="https://github.com/org/repo"
              value={address}
              onChange={(e) => {
                setAddress(e.target.value);
                setWrong(null);
              }}
            />
          </Row>
          <Row label={copy.subpathLabel} htmlFor="plugin-subpath" hint={copy.subpathHint}>
            <input
              id="plugin-subpath"
              className="input mono"
              spellCheck={false}
              placeholder="plugins/solidworks-cad-suite"
              value={within}
              onChange={(e) => {
                setWithin(e.target.value);
                setWrong(null);
              }}
            />
          </Row>
        </>
      )}
      {canInstallProject && (
        <Row label={copy.scopeLabel} htmlFor="plugin-scope">
          <select
            id="plugin-scope"
            className="input"
            value={scope}
            onChange={(e) => setScope(e.target.value === "project" ? "project" : "user")}
          >
            <option value="user">{copy.scopeUserChoice}</option>
            <option value="project">{copy.scopeProjectChoice}</option>
          </select>
        </Row>
      )}
    </FormDialog>
  );
}

export interface PluginsPageProps {
  onChanged: () => void;
  embedded?: boolean;
  sessionId?: string | null;
  canInstallProject?: boolean;
  onUsePrompt?: (prompt: string) => void;
}

export function PluginsPage({
  onChanged,
  embedded = false,
  sessionId = null,
  canInstallProject = false,
  onUsePrompt,
}: PluginsPageProps) {
  const { locale, t } = useI18n();
  const copy = useMemo(() => copyFor(locale), [locale]);
  const enMode = locale === "en";
  const [view, setView] = useState<PluginsView | null>(null);
  const [wrong, setWrong] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [adding, setAdding] = useState<number | null>(null);

  const load = useCallback(() => {
    setWrong(null);
    api.listPlugins(sessionId).then(setView, (err) => setWrong(localizeBackendError(err, locale)));
  }, [sessionId, locale]);

  useEffect(() => {
    load();
  }, [load]);

  const handleToggle = (plugin: ListedPlugin, enabled: boolean): Promise<string | null> => {
    setSaving(true);
    return api.switchPlugin(plugin.name, enabled, sessionId).then(
      (next) => {
        setSaving(false);
        setView(next);
        onChanged();
        return null;
      },
      (err) => {
        setSaving(false);
        return localizeBackendError(err, locale);
      },
    );
  };

  const handleSaveEnv = (plugin: ListedPlugin, env: Record<string, string>): Promise<string | null> => {
    setSaving(true);
    return api.savePluginEnv(plugin.name, env, sessionId).then(
      (next) => {
        setSaving(false);
        setView(next);
        onChanged();
        return null;
      },
      (err) => {
        setSaving(false);
        return localizeBackendError(err, locale);
      },
    );
  };

  const handleRemove = (plugin: ListedPlugin): Promise<string | null> => {
    setSaving(true);
    const removeScope = plugin.scope === "project" ? "project" : "user";
    return api.removePlugin(plugin.name, removeScope, sessionId).then(
      (next) => {
        setSaving(false);
        setView(next);
        onChanged();
        return null;
      },
      (err) => {
        setSaving(false);
        return localizeBackendError(err, locale);
      },
    );
  };

  const plugins = view?.plugins ?? [];
  const body = (
    <>
      <section>
        <div className="section-head">
          <h1>
            {t("nav.plugins")}
            <Info>{copy.leadInfo}</Info>
          </h1>
          <div className="actions">
            <button type="button" className="button outline small" disabled={saving} onClick={load}>
              <Icon name="arrow-repeat" size={13} />
              {copy.refreshBtn}
            </button>
            <button
              type="button"
              className="button primary small"
              disabled={saving}
              onClick={() => setAdding((n) => (n ?? 0) + 1)}
            >
              <Icon name="plus-lg" size={13} />
              {copy.installBtn}
            </button>
          </div>
        </div>
        {view?.folder && <p className="mcp-launch mono">{view.folder}</p>}
        {wrong && (
          <p className="hint failed" role="alert">
            {wrong}
          </p>
        )}
      </section>

      <section>
        {plugins.length === 0 ? (
          <p className="muted">{copy.emptyNote}</p>
        ) : (
          <div className="plugin-list">
            {plugins.map((plugin) => (
              <PluginCard
                key={`${plugin.scope}:${plugin.name}`}
                plugin={plugin}
                held={saving}
                copy={copy}
                enMode={enMode}
                onToggle={handleToggle}
                onSaveEnv={handleSaveEnv}
                onRemove={handleRemove}
                onUsePrompt={onUsePrompt}
              />
            ))}
          </div>
        )}
      </section>
    </>
  );

  const modal = adding !== null && (
    <PluginDialog
      key={adding}
      sessionId={sessionId}
      canInstallProject={canInstallProject}
      copy={copy}
      enMode={enMode}
      onDone={(next) => {
        setView(next);
        onChanged();
      }}
      onClose={() => setAdding((now) => (now === adding ? null : now))}
    />
  );

  if (embedded) {
    return (
      <>
        {body}
        {modal}
      </>
    );
  }
  return (
    <div className="settings">
      <div className="settings-inner">{body}</div>
      {modal}
    </div>
  );
}
