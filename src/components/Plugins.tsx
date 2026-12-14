import "../styles/pages.css";
import { useCallback, useEffect, useMemo, useState } from "react";
import { type Locale, useI18n } from "../i18n";
import { api } from "../lib/api";
import { type LocalizedSkillError, localizeBackendError, localizePluginError } from "../lib/errorCode";
import type {
  ListedPlugin,
  MarketplacePluginView,
  MarketplaceSourceStatus,
  MarketplaceView,
  PluginInstallPreview,
  PluginMcpServerInfo,
  PluginsView,
} from "../lib/types";
import { ConfirmBubble } from "./ConfirmBubble";
import { FormDialog, Row } from "./FormDialog";
import { Info } from "./Hint";
import { Icon } from "./Icon";

interface Copy {
  leadInfo: string;
  tabInstalled: string;
  tabMarketplace: string;
  installBtn: string;
  refreshBtn: string;
  syncAllBtn: string;
  syncingBtn: string;
  addSourceBtn: string;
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
  sourceDialogTitle: string;
  sourceWayRemote: string;
  sourceWayFolder: string;
  sourceUrlLabel: string;
  sourceUrlHint: string;
  sourceFolderHint: string;
  sourcePickDialogTitle: string;
  sourceNameLabel: string;
  sourceNamePlaceholder: string;
  sourceBranchLabel: string;
  sourceBranchHint: string;
  sourceAddSubmit: string;
  sourceAddingBtn: string;
  allSourcesChip: string;
  allCategoriesChip: string;
  syncSourceTitle: (name: string) => string;
  removeSourceTitle: (name: string) => string;
  removeSourceConfirmBody: (name: string) => string;
  marketSearchPlaceholder: string;
  marketSearchAria: string;
  marketEmptySourcesTitle: string;
  marketEmptySourcesBody: string;
  marketEmptyResults: string;
  marketInstallBtn: string;
  marketInstalledBadge: string;
  marketUpdateBtn: (fromVer: string, toVer: string) => string;
  marketPinnedTitle: (sha: string) => string;
  reviewTitleInstall: string;
  reviewTitleUpdate: string;
  reviewConfirmInstall: string;
  reviewConfirmUpdate: string;
  reviewInspectingBtn: string;
  reviewMcpHeading: string;
  reviewMcpWarning: string;
  reviewNoMcp: string;
  reviewUnpinnedWarn: string;
  reviewDiffHeading: string;
  reviewAssetsHeading: string;
  reviewAlreadyInstalledNote: string;
}

function copyFor(locale: Locale): Copy {
  if (locale === "en") {
    return {
      leadInfo:
        "A plugin bundle (compatible with Antigravity plugin.json, Claude Code .claude-plugin/plugin.json, and Gemini CLI gemini-extension.json) packages MCP servers, skills, domain rules, subagents, and prompt templates in one directory. You can install into ~/.odg/plugins, link external folders via ~/.odg/plugins.json, or add third-party marketplaces.",
      tabInstalled: "Installed",
      tabMarketplace: "Marketplaces",
      installBtn: "Install Plugin",
      refreshBtn: "Refresh",
      syncAllBtn: "Sync All",
      syncingBtn: "Syncing…",
      addSourceBtn: "Add Source",
      emptyNote: "No plugins installed yet. Click “Install Plugin” or browse “Marketplaces” to add one.",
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
      wayGit: "From Git / Spec",
      folderLabel: "Folder",
      folderHint: "Select a directory containing plugin.json, .claude-plugin/plugin.json, or gemini-extension.json.",
      pickBtn: "Browse…",
      pickDialogTitle: "Select a plugin folder",
      gitUrlLabel: "Repository or Spec",
      gitUrlHint: "HTTPS / SSH Git URL, GitHub tree URL, or <plugin>@<source> from a configured marketplace.",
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
      missingFolder: "Select a folder containing a plugin manifest.",
      tryPromptTitle: "Send or fill this suggested prompt in chat",
      sourceDialogTitle: "Add Marketplace Source",
      sourceWayRemote: "GitHub / Git / JSON",
      sourceWayFolder: "Local Directory",
      sourceUrlLabel: "Source",
      sourceUrlHint: "Enter owner/repo (e.g. anthropics/claude-plugins-official), a Git URL, or an HTTPS marketplace.json URL.",
      sourceFolderHint: "Select a local directory containing marketplace.json, .claude-plugin/marketplace.json, or plugin subfolders.",
      sourcePickDialogTitle: "Select a local marketplace folder",
      sourceNameLabel: "Display Name",
      sourceNamePlaceholder: "Optional (inferred from catalog or repository)",
      sourceBranchLabel: "Branch / Tag",
      sourceBranchHint: "Optional Git branch or tag (defaults to the repository's default branch).",
      sourceAddSubmit: "Add & Sync",
      sourceAddingBtn: "Syncing…",
      allSourcesChip: "All Sources",
      allCategoriesChip: "All Categories",
      syncSourceTitle: (name) => `Sync marketplace ${name}`,
      removeSourceTitle: (name) => `Remove marketplace ${name}`,
      removeSourceConfirmBody: (name) => `Remove marketplace source “${name}” and clear its cached catalog? Installed plugins are kept.`,
      marketSearchPlaceholder: "Search plugins by name, category, or description…",
      marketSearchAria: "Search marketplace plugins",
      marketEmptySourcesTitle: "No plugin marketplaces configured yet",
      marketEmptySourcesBody:
        "Add a third-party marketplace repository (Claude Code .claude-plugin/marketplace.json, Antigravity marketplace.json, standalone HTTPS JSON catalog, or multi-plugin Git repo). Catalogs are only fetched when you add or sync them.",
      marketEmptyResults: "No marketplace plugins match the current filter.",
      marketInstallBtn: "Install",
      marketInstalledBadge: "Installed",
      marketUpdateBtn: (fromVer, toVer) => `Update ${fromVer} → ${toVer}`,
      marketPinnedTitle: (sha) => `Pinned to Git commit ${sha}`,
      reviewTitleInstall: "Review Plugin Before Installing",
      reviewTitleUpdate: "Review Plugin Update Diff",
      reviewConfirmInstall: "Confirm & Install",
      reviewConfirmUpdate: "Confirm Update",
      reviewInspectingBtn: "Inspecting…",
      reviewMcpHeading: "Bundled MCP Servers",
      reviewMcpWarning: "Confirming will immediately start these local commands or connect to these endpoints.",
      reviewNoMcp: "No MCP servers declared in this bundle.",
      reviewUnpinnedWarn: "Unpinned Git branch: installation will lock to the exact commit SHA shown above.",
      reviewDiffHeading: "Changes vs Installed Version",
      reviewAssetsHeading: "Included Assets",
      reviewAlreadyInstalledNote: "A plugin with this name is already installed. Confirming will overwrite it.",
    };
  }
  if (locale === "zh-plain") {
    return {
      leadInfo:
        "插件包（兼容 Antigravity plugin.json、Claude Code .claude-plugin/plugin.json 与 Gemini CLI gemini-extension.json）可将 MCP 服务、技能、领域规则、专属子代理与命令模板打包统一管理。支持导入本地目录、Git 仓库，或添加第三方插件市场源。",
      tabInstalled: "已安装",
      tabMarketplace: "插件市场",
      installBtn: "安装插件",
      refreshBtn: "刷新",
      syncAllBtn: "同步全部",
      syncingBtn: "同步中…",
      addSourceBtn: "添加插件源",
      emptyNote: "尚未安装任何插件。点击右上角「安装插件」，或切换至「插件市场」浏览安装。",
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
      wayGit: "从 Git / 市场标识",
      folderLabel: "文件夹",
      folderHint: "含 plugin.json、.claude-plugin/plugin.json 或 gemini-extension.json 的目录，原文件夹保持不变。",
      pickBtn: "选择…",
      pickDialogTitle: "选择插件文件夹",
      gitUrlLabel: "仓库地址或标识",
      gitUrlHint: "支持 HTTPS / SSH 仓库地址、GitHub 子目录链接，或已添加市场的 <plugin>@<source> 标识。",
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
      missingFolder: "请选择一个有效的插件文件夹。",
      tryPromptTitle: "填入对话输入框试用此示例指令",
      sourceDialogTitle: "添加插件市场源",
      sourceWayRemote: "GitHub / Git / JSON",
      sourceWayFolder: "本地目录",
      sourceUrlLabel: "源地址",
      sourceUrlHint: "填写 owner/repo（如 anthropics/claude-plugins-official）、Git 仓库地址或 HTTPS marketplace.json 链接。",
      sourceFolderHint: "选择包含 marketplace.json、.claude-plugin/marketplace.json 或多个插件子目录的本地文件夹。",
      sourcePickDialogTitle: "选择本地插件市场目录",
      sourceNameLabel: "显示名称",
      sourceNamePlaceholder: "可选（默认从索引清单或仓库名自动提取）",
      sourceBranchLabel: "分支 / 标签",
      sourceBranchHint: "可选 Git 分支或 Tag（留空使用仓库默认分支）。",
      sourceAddSubmit: "添加并同步",
      sourceAddingBtn: "正在同步…",
      allSourcesChip: "全部来源",
      allCategoriesChip: "全部分类",
      syncSourceTitle: (name) => `同步插件源「${name}」`,
      removeSourceTitle: (name) => `移除插件源「${name}」`,
      removeSourceConfirmBody: (name) => `确定移除插件市场源「${name}」并清理本地索引缓存？已安装的插件不受影响。`,
      marketSearchPlaceholder: "搜索插件名称、分类或功能说明…",
      marketSearchAria: "搜索市场插件",
      marketEmptySourcesTitle: "尚未添加第三方插件市场源",
      marketEmptySourcesBody:
        "支持接入 Claude Code（.claude-plugin/marketplace.json）、Antigravity（marketplace.json）、独立 HTTPS JSON 索引或多插件 Git 仓库。仅在添加或点击同步时联网拉取目录，无后台静默请求。",
      marketEmptyResults: "没有匹配当前筛选条件的市场插件。",
      marketInstallBtn: "安装",
      marketInstalledBadge: "已安装",
      marketUpdateBtn: (fromVer, toVer) => `更新 ${fromVer} → ${toVer}`,
      marketPinnedTitle: (sha) => `已锁定 Git 提交哈希 ${sha}`,
      reviewTitleInstall: "安装前确认插件内容",
      reviewTitleUpdate: "确认插件更新差异",
      reviewConfirmInstall: "确认安装",
      reviewConfirmUpdate: "确认更新",
      reviewInspectingBtn: "正在检视…",
      reviewMcpHeading: "内含 MCP 服务",
      reviewMcpWarning: "确认后将立即启动下列本地命令或连接下列远程端点，请核实命令内容安全可信。",
      reviewNoMcp: "此插件包不含 MCP 服务。",
      reviewUnpinnedWarn: "来源分支未固定提交哈希；本次安装将严格锁定到上方检视的精确提交。",
      reviewDiffHeading: "相对已安装版本的变更",
      reviewAssetsHeading: "包含能力",
      reviewAlreadyInstalledNote: "本地已存在同名插件，确认后将覆盖现有版本。",
    };
  }
  return {
    leadInfo:
      "灵宝（通用插件包，兼容 Antigravity plugin.json、Claude Code .claude-plugin/plugin.json 与 Gemini CLI gemini-extension.json）可将 MCP 法器、秘籍、洞府规矩、专属子分身与口诀模板收于一囊，一键启停。既可收入 ~/.odg/plugins 或外挂目录，亦可接入第三方「灵宝坊」按需采买收入。",
    tabInstalled: "已收入",
    tabMarketplace: "灵宝坊",
    installBtn: "收入灵宝",
    refreshBtn: "刷新",
    syncAllBtn: "同步诸坊",
    syncingBtn: "同步中…",
    addSourceBtn: "添置灵宝源",
    emptyNote: "尚未收入任何灵宝。点右上角「收入灵宝」，或移步「灵宝坊」寻访收入。",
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
    wayGit: "从 Git / 坊市谱名",
    folderLabel: "文件夹",
    folderHint: "含 plugin.json、.claude-plugin/plugin.json 或 gemini-extension.json 的目录，原目录不动。",
    pickBtn: "选择…",
    pickDialogTitle: "选一个灵宝文件夹",
    gitUrlLabel: "地址或谱名",
    gitUrlHint: "Git 仓库地址、GitHub 子目录链接，或已添灵宝坊中的 <灵宝>@<源名> 谱名。",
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
    missingFolder: "选一个含灵宝清单的文件夹。",
    tryPromptTitle: "将此条示例口诀填入对话输入框",
    sourceDialogTitle: "添置灵宝源",
    sourceWayRemote: "GitHub / Git / JSON",
    sourceWayFolder: "本机目录",
    sourceUrlLabel: "源址",
    sourceUrlHint: "可填 owner/repo（如 anthropics/claude-plugins-official）、Git 仓库地址或 HTTPS marketplace.json 链接。",
    sourceFolderHint: "选择含 marketplace.json、.claude-plugin/marketplace.json 或多件灵宝子目录的本机文件夹。",
    sourcePickDialogTitle: "选一个本机灵宝坊目录",
    sourceNameLabel: "坊市名号",
    sourceNamePlaceholder: "可选（留空则取谱录名或仓库名）",
    sourceBranchLabel: "分支 / 标签",
    sourceBranchHint: "可选 Git 分支或 Tag（留空则随仓库默认分支）。",
    sourceAddSubmit: "添置并同步",
    sourceAddingBtn: "正在同步…",
    allSourcesChip: "诸坊全览",
    allCategoriesChip: "诸般品类",
    syncSourceTitle: (name) => `同步灵宝源「${name}」`,
    removeSourceTitle: (name) => `撤去灵宝源「${name}」`,
    removeSourceConfirmBody: (name) => `撤去灵宝源「${name}」并清掉本地缓存谱录？已收入囊中的灵宝不会受影响。`,
    marketSearchPlaceholder: "按名称、品类或功用寻访灵宝…",
    marketSearchAria: "搜索灵宝坊目录",
    marketEmptySourcesTitle: "尚未添置任何灵宝坊源址",
    marketEmptySourcesBody:
      "可接入 Claude Code（.claude-plugin/marketplace.json）、Antigravity（marketplace.json）、HTTPS JSON 谱录或多灵宝 Git 仓库。唯有添置或手动点「同步」时方才联网取谱，绝无后台暗自通联。",
    marketEmptyResults: "未寻得契合当前筛选的灵宝。",
    marketInstallBtn: "收入",
    marketInstalledBadge: "已收入",
    marketUpdateBtn: (fromVer, toVer) => `升炼 ${fromVer} → ${toVer}`,
    marketPinnedTitle: (sha) => `已锁定 Git 提交指纹 ${sha}`,
    reviewTitleInstall: "收入前验看灵宝细目",
    reviewTitleUpdate: "升炼前验看变更差异",
    reviewConfirmInstall: "验明并收入",
    reviewConfirmUpdate: "验明并升炼",
    reviewInspectingBtn: "正在验看…",
    reviewMcpHeading: "随包附带的身外法器（MCP）",
    reviewMcpWarning: "确认收入后将立即启动下列本机命令或连接下列远端地址，请务必核实可信。",
    reviewNoMcp: "此灵宝不附带任何 MCP 法器。",
    reviewUnpinnedWarn: "上游分支未锁定提交指纹；本次收入将严格钉死到上方所见精确提交。",
    reviewDiffHeading: "相较已收版本的变更",
    reviewAssetsHeading: "囊中所含",
    reviewAlreadyInstalledNote: "囊中已有同名灵宝，确认后将覆盖旧版。",
  };
}

function formatPluginMcpError(error: string, locale: Locale): string {
  if (/Python 3 is not installed/i.test(error)) {
    if (locale === "en") return error;
    if (locale === "zh-plain") {
      return "启动失败：未在本机检测到可用的 Python 3（仅发现 Windows 应用商店占位符）。请安装 Python 3，或在「设置 › 扩展能力」中一键安装内置 Python 文档环境后点击右上角「刷新」。";
    }
    return "启动不了：这台电脑上未寻得可用的 Python 3（仅有 Windows 应用商店空壳占位）。请先装好 Python 3，或移步「设置 › 神通 › 文房」一键备好内置 Python 环境，再点右上角「刷新」。";
  }
  if (error.startsWith("cannot start `npx`")) {
    if (locale === "en") return `${error} — Install Node.js (nodejs.org) and click Refresh.`;
    if (locale === "zh-plain") return "启动失败：未检测到 npx，请先安装 Node.js（nodejs.org）后点击「刷新」。";
    return "启动不了：这台电脑上找不到 npx。先装好 Node.js（nodejs.org），再点右上角「刷新」。";
  }
  if (error.startsWith("cannot start `uvx`")) {
    if (locale === "en") return `${error} — Install uv (docs.astral.sh/uv) and click Refresh.`;
    if (locale === "zh-plain") return "启动失败：未检测到 uvx，请先安装 uv（docs.astral.sh/uv）后点击「刷新」。";
    return "启动不了：这台电脑上找不到 uvx。先装好 uv（docs.astral.sh/uv），再点右上角「刷新」。";
  }
  return error;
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
  const { locale } = useI18n();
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
            {srv.name}: {formatPluginMcpError(srv.error ?? "", locale)}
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

function PluginReviewDialog({
  preview,
  replace,
  copy,
  enMode,
  submitting,
  error,
  onConfirm,
  onClose,
}: {
  preview: PluginInstallPreview;
  replace: boolean;
  copy: Copy;
  enMode: boolean;
  submitting: boolean;
  error: string | null;
  onConfirm: () => void;
  onClose: () => void;
}) {
  const isUpdate = replace || preview.already_installed;
  const diff = preview.diff;
  return (
    <FormDialog
      seal={enMode ? "RV" : "验"}
      title={isUpdate ? copy.reviewTitleUpdate : copy.reviewTitleInstall}
      wrong={error && (() => <>{error}</>)}
      onClose={onClose}
      onSubmit={() => {
        if (!submitting) onConfirm();
      }}
      actions={(close) => (
        <>
          <button type="submit" className="button primary" disabled={submitting}>
            {submitting
              ? copy.installingBtn
              : isUpdate
                ? copy.reviewConfirmUpdate
                : copy.reviewConfirmInstall}
          </button>
          <button type="button" className="button text" disabled={submitting} onClick={close}>
            {copy.cancelBtn}
          </button>
        </>
      )}
    >
      <div className="plugin-review-body">
        <p className="mcp-head">
          <strong>{preview.display_name}</strong>
          <span className="mcp-runs mono">
            {preview.name}
            {preview.version ? ` · v${preview.version}` : ""}
          </span>
        </p>
        {preview.description && <p className="muted">{preview.description}</p>}
        <p className="mcp-launch mono">
          {preview.source}
          {preview.subpath ? ` (${preview.subpath})` : ""}
          {preview.git_ref ? ` @${preview.git_ref}` : ""}
          {preview.resolved_commit_sha ? ` #${preview.resolved_commit_sha.slice(0, 12)}` : ""}
        </p>

        {preview.is_git && !preview.sha_pinned && (
          <p className="hint failed" role="status">
            {copy.reviewUnpinnedWarn}
          </p>
        )}

        {preview.already_installed && (
          <p className="hint" role="status">
            {copy.reviewAlreadyInstalledNote}
          </p>
        )}

        <div className="plugin-review-section">
          <strong>{copy.reviewMcpHeading}</strong>
          {preview.mcp_servers.length === 0 ? (
            <p className="muted">{copy.reviewNoMcp}</p>
          ) : (
            <>
              <p className="hint failed">{copy.reviewMcpWarning}</p>
              <ul className="plugin-review-list">
                {preview.mcp_servers.map((srv) => (
                  <li key={srv.name} className="mono">
                    <strong>{srv.name}</strong> [{srv.transport}]: <code>{srv.target}</code>
                    {srv.disabled ? ` (${copy.mcpBundledOff})` : ""}
                  </li>
                ))}
              </ul>
            </>
          )}
        </div>

        {(preview.skills.length > 0 ||
          preview.rules.length > 0 ||
          preview.agents.length > 0 ||
          preview.prompts.length > 0 ||
          preview.has_hooks) && (
          <div className="plugin-review-section">
            <strong>{copy.reviewAssetsHeading}</strong>
            <div className="plugin-badges">
              {preview.skills.map((s) => (
                <span key={`sk-${s}`} className="chip kin mono">
                  /{s}
                </span>
              ))}
              {preview.rules.map((r) => (
                <span key={`rl-${r}`} className="chip kin mono">
                  rules/{r}
                </span>
              ))}
              {preview.agents.map((a) => (
                <span key={`ag-${a}`} className="chip kin mono">
                  @{a}
                </span>
              ))}
              {preview.prompts.map((p) => (
                <span key={`pr-${p}`} className="chip kin mono">
                  /{p}
                </span>
              ))}
              {preview.has_hooks && <span className="chip kin mono">hooks.json</span>}
            </div>
          </div>
        )}

        {diff && (
          <div className="plugin-review-section">
            <strong>{copy.reviewDiffHeading}</strong>
            <p className="mono">
              {diff.previous_version ? `v${diff.previous_version}` : "?"} →{" "}
              {diff.next_version ? `v${diff.next_version}` : "?"}
              {diff.previous_commit_sha && diff.next_commit_sha && diff.previous_commit_sha !== diff.next_commit_sha
                ? ` (#${diff.previous_commit_sha.slice(0, 10)} → #${diff.next_commit_sha.slice(0, 10)})`
                : ""}
            </p>
            <ul className="plugin-review-list mono">
              {diff.added_mcp.map((s) => (
                <li key={`+mcp-${s.name}`}>
                  +MCP {s.name}: <code>{s.target}</code>
                </li>
              ))}
              {diff.changed_mcp.map((s) => (
                <li key={`~mcp-${s.name}`}>
                  ~MCP {s.name}: <code>{s.target}</code>
                </li>
              ))}
              {diff.removed_mcp.map((name) => (
                <li key={`-mcp-${name}`}>-MCP {name}</li>
              ))}
              {diff.added_skills.map((s) => (
                <li key={`+sk-${s}`}>+skill /{s}</li>
              ))}
              {diff.removed_skills.map((s) => (
                <li key={`-sk-${s}`}>-skill /{s}</li>
              ))}
              {diff.added_rules.map((r) => (
                <li key={`+rl-${r}`}>+rule {r}</li>
              ))}
              {diff.removed_rules.map((r) => (
                <li key={`-rl-${r}`}>-rule {r}</li>
              ))}
              {diff.added_agents.map((a) => (
                <li key={`+ag-${a}`}>+agent @{a}</li>
              ))}
              {diff.removed_agents.map((a) => (
                <li key={`-ag-${a}`}>-agent @{a}</li>
              ))}
              {diff.hooks_added && <li>+hooks.json</li>}
              {diff.hooks_removed && <li>-hooks.json</li>}
            </ul>
          </div>
        )}
      </div>
    </FormDialog>
  );
}

type InstallWay = "folder" | "git";

interface PendingReview {
  source: string;
  subpath: string | null;
  scope: "user" | "project";
  replace: boolean;
  preview: PluginInstallPreview;
}

function PluginDialog({
  sessionId,
  canInstallProject,
  copy,
  enMode,
  onPreviewReady,
  onClose,
}: {
  sessionId: string | null;
  canInstallProject: boolean;
  copy: Copy;
  enMode: boolean;
  onPreviewReady: (pending: PendingReview) => void;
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
    const trimmedAddr = address.trim();
    const isSpec = /^[A-Za-z0-9][A-Za-z0-9_-]*@[A-Za-z0-9][A-Za-z0-9_-]*$/.test(trimmedAddr);
    const missing =
      way === "folder"
        ? !folder.trim() && copy.missingFolder
        : !isSpec &&
          !/^(https:\/\/|git@|ssh:\/\/)/.test(trimmedAddr) &&
          !trimmedAddr.endsWith(".git") &&
          t("err.skillInvalidSource");
    if (missing) {
      setWrong({ text: missing });
      return;
    }
    setSaving(true);
    setWrong(null);
    const source = way === "folder" ? folder.trim() : trimmedAddr;
    const subpath = (inside ?? within).trim() || null;
    const effectiveScope = canInstallProject ? scope : "user";
    api.previewPluginInstall(source, subpath, effectiveScope, sessionId).then(
      (preview) => {
        setSaving(false);
        if (preview.already_installed && !replace) {
          setWrong({
            text: copy.reviewAlreadyInstalledNote,
            replace: true,
          });
          return;
        }
        onPreviewReady({
          source,
          subpath,
          scope: effectiveScope,
          replace: replace || preview.already_installed,
          preview,
        });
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

type SourceWay = "remote" | "folder";

function SourceDialog({
  sessionId,
  copy,
  enMode,
  onDone,
  onClose,
}: {
  sessionId: string | null;
  copy: Copy;
  enMode: boolean;
  onDone: (view: MarketplaceView) => void;
  onClose: () => void;
}) {
  const { locale, t } = useI18n();
  const [way, setWay] = useState<SourceWay>("remote");
  const [url, setUrl] = useState("");
  const [folder, setFolder] = useState("");
  const [name, setName] = useState("");
  const [branch, setBranch] = useState("");
  const [wrong, setWrong] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);

  const modes = useMemo<[SourceWay, string][]>(
    () => [
      ["remote", copy.sourceWayRemote],
      ["folder", copy.sourceWayFolder],
    ],
    [copy.sourceWayRemote, copy.sourceWayFolder],
  );

  const submit = (close: () => void) => {
    const locator = way === "folder" ? folder.trim() : url.trim();
    if (!locator) {
      setWrong(way === "folder" ? copy.missingFolder : t("err.pluginSourceInvalid"));
      return;
    }
    setSaving(true);
    setWrong(null);
    api
      .addPluginSource(
        locator,
        name.trim() || null,
        way === "remote" ? branch.trim() || null : null,
        sessionId,
      )
      .then(
        (view) => {
          setSaving(false);
          onDone(view);
          close();
        },
        (err) => {
          setSaving(false);
          setWrong(localizeBackendError(err, locale));
        },
      );
  };

  return (
    <FormDialog
      seal={enMode ? "MK" : "坊"}
      title={copy.sourceDialogTitle}
      modes={modes}
      mode={way}
      onMode={(next) => {
        setWay(next);
        setWrong(null);
      }}
      wrong={wrong ? () => <>{wrong}</> : null}
      onClose={onClose}
      onSubmit={(close) => submit(close)}
      actions={(close) => (
        <>
          <button type="submit" className="button primary" disabled={saving}>
            {saving ? copy.sourceAddingBtn : copy.sourceAddSubmit}
          </button>
          <button type="button" className="button text" onClick={close}>
            {copy.cancelBtn}
          </button>
        </>
      )}
    >
      {way === "folder" ? (
        <Row label={copy.folderLabel} htmlFor="plugin-source-folder" hint={copy.sourceFolderHint}>
          <div className="inline wide">
            <input
              id="plugin-source-folder"
              className="input mono"
              autoFocus
              spellCheck={false}
              placeholder="D:\marketplaces\team-plugins"
              value={folder}
              onChange={(e) => {
                setFolder(e.target.value);
                setWrong(null);
              }}
            />
            <button
              type="button"
              className="button outline"
              onClick={() =>
                void api.pickFolder(copy.sourcePickDialogTitle).then((picked) => {
                  if (picked) {
                    setFolder(picked);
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
          <Row label={copy.sourceUrlLabel} htmlFor="plugin-source-url" hint={copy.sourceUrlHint}>
            <input
              id="plugin-source-url"
              className="input mono"
              autoFocus
              spellCheck={false}
              placeholder="anthropics/claude-plugins-official"
              value={url}
              onChange={(e) => {
                setUrl(e.target.value);
                setWrong(null);
              }}
            />
          </Row>
          <Row label={copy.sourceBranchLabel} htmlFor="plugin-source-branch" hint={copy.sourceBranchHint}>
            <input
              id="plugin-source-branch"
              className="input mono"
              spellCheck={false}
              placeholder="main"
              value={branch}
              onChange={(e) => {
                setBranch(e.target.value);
                setWrong(null);
              }}
            />
          </Row>
        </>
      )}
      <Row label={copy.sourceNameLabel} htmlFor="plugin-source-name">
        <input
          id="plugin-source-name"
          className="input"
          placeholder={copy.sourceNamePlaceholder}
          value={name}
          onChange={(e) => setName(e.target.value)}
        />
      </Row>
    </FormDialog>
  );
}

function SourcePill({
  source,
  active,
  held,
  copy,
  onSelect,
  onSync,
  onRemove,
}: {
  source: MarketplaceSourceStatus;
  active: boolean;
  held: boolean;
  copy: Copy;
  onSelect: () => void;
  onSync: () => void;
  onRemove: () => void;
}) {
  const [confirming, setConfirming] = useState(false);

  return (
    <span
      className={`marketplace-source-pill ${active ? "active" : ""} ${source.last_error ? "failed" : ""}`}
      title={source.last_error ? `${source.url}\n${source.last_error}` : source.url}
    >
      <button type="button" className="marketplace-source-select" onClick={onSelect}>
        {source.last_error && <span className="mcp-lamp failed" aria-hidden="true" />}
        <span>{source.name}</span>
        <span className="mono">({source.plugin_count})</span>
      </button>
      <button
        type="button"
        className="icon-button"
        title={copy.syncSourceTitle(source.name)}
        aria-label={copy.syncSourceTitle(source.name)}
        disabled={held}
        onClick={onSync}
      >
        <Icon name="arrow-repeat" size={12} />
      </button>
      <span className="bubble-anchor">
        <button
          type="button"
          className="icon-button danger"
          aria-expanded={confirming}
          title={copy.removeSourceTitle(source.name)}
          aria-label={copy.removeSourceTitle(source.name)}
          disabled={held}
          onClick={() => setConfirming((v) => !v)}
        >
          <Icon name="trash3" size={12} />
        </button>
        {confirming && (
          <ConfirmBubble
            label={copy.removeSourceTitle(source.name)}
            confirm={copy.removeConfirmBtn}
            onConfirm={() => {
              setConfirming(false);
              onRemove();
            }}
            onCancel={() => setConfirming(false)}
          >
            <p>{copy.removeSourceConfirmBody(source.name)}</p>
          </ConfirmBubble>
        )}
      </span>
    </span>
  );
}

function MarketplaceCard({
  item,
  held,
  installingSpec,
  copy,
  enMode,
  onInstall,
}: {
  item: MarketplacePluginView;
  held: boolean;
  installingSpec: string | null;
  copy: Copy;
  enMode: boolean;
  onInstall: (item: MarketplacePluginView, replace: boolean) => void;
}) {
  const busy = installingSpec === item.spec;
  const shortSha = item.commit_sha ? item.commit_sha.slice(0, 8) : null;

  return (
    <div className={`mcp-card ${item.installed ? "on" : ""}`}>
      <span className={`seal mcp-seal ${item.installed ? "lit" : ""}`} aria-hidden="true">
        {enMode ? "MK" : "坊"}
      </span>
      <div className="mcp-body">
        <div className="mcp-head">
          <strong>{item.display_name}</strong>
          <span className="mcp-runs mono">
            {item.spec}
            {item.version ? ` · v${item.version}` : ""}
          </span>
          {item.category && <span className="chip kin">{item.category}</span>}
          {shortSha && (
            <span className="chip kin mono" title={copy.marketPinnedTitle(item.commit_sha!)}>
              #{shortSha}
            </span>
          )}
          {item.author && <span className="mcp-runs">· {item.author}</span>}
        </div>
        {item.description && (
          <p className="mcp-summary" title={item.description}>
            {item.description}
          </p>
        )}
        <p className="mcp-launch mono" title={item.install_source}>
          {item.source_name} · {item.install_source}
          {item.subpath ? ` (${item.subpath})` : ""}
        </p>

        {(item.mcp_count > 0 ||
          item.skill_count > 0 ||
          item.agent_count > 0 ||
          item.rule_count > 0 ||
          item.prompt_count > 0) && (
          <div className="plugin-badges">
            {item.mcp_count > 0 && <span className="chip kin mono">MCP ×{item.mcp_count}</span>}
            {item.skill_count > 0 && <span className="chip kin mono">SKILL ×{item.skill_count}</span>}
            {item.agent_count > 0 && <span className="chip kin mono">AGENT ×{item.agent_count}</span>}
            {item.rule_count > 0 && <span className="chip kin mono">RULE ×{item.rule_count}</span>}
            {item.prompt_count > 0 && <span className="chip kin mono">CMD ×{item.prompt_count}</span>}
          </div>
        )}
      </div>

      <div className="mcp-side">
        {item.homepage?.startsWith("https://") && (
          <button
            type="button"
            className="icon-button"
            title={copy.openRepoTitle}
            onClick={() => void api.openExternal(item.homepage!)}
          >
            <Icon name="box-arrow-up-right" size={14} />
          </button>
        )}
        {item.has_update ? (
          <button
            type="button"
            className="button primary small"
            disabled={held}
            onClick={() => onInstall(item, true)}
          >
            <Icon name="arrow-repeat" size={12} />
            {busy
              ? copy.installingBtn
              : copy.marketUpdateBtn(
                  item.installed_version ? `v${item.installed_version}` : "?",
                  item.version ? `v${item.version}` : "?",
                )}
          </button>
        ) : item.installed ? (
          <span className="chip done">
            <Icon name="check-lg" size={12} />
            {copy.marketInstalledBadge}
          </span>
        ) : (
          <button
            type="button"
            className="button primary small"
            disabled={held}
            aria-label={`${copy.marketInstallBtn} ${item.display_name}`}
            onClick={() => onInstall(item, false)}
          >
            <Icon name="download" size={12} />
            {busy ? copy.installingBtn : copy.marketInstallBtn}
          </button>
        )}
      </div>
    </div>
  );
}

export interface PluginsPageProps {
  onChanged: () => void;
  embedded?: boolean;
  sessionId?: string | null;
  canInstallProject?: boolean;
  onUsePrompt?: (prompt: string) => void;
}

type PluginsTab = "installed" | "marketplace";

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
  const [tab, setTab] = useState<PluginsTab>("installed");
  const [view, setView] = useState<PluginsView | null>(null);
  const [marketView, setMarketView] = useState<MarketplaceView | null>(null);
  const [wrong, setWrong] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [syncingMarket, setSyncingMarket] = useState(false);
  const [installingSpec, setInstallingSpec] = useState<string | null>(null);
  const [adding, setAdding] = useState<number | null>(null);
  const [addingSource, setAddingSource] = useState<number | null>(null);
  const [pendingReview, setPendingReview] = useState<PendingReview | null>(null);
  const [reviewError, setReviewError] = useState<string | null>(null);
  const [selectedSource, setSelectedSource] = useState<string>("all");
  const [selectedCategory, setSelectedCategory] = useState<string>("all");
  const [searchQuery, setSearchQuery] = useState("");
  const [marketScope, setMarketScope] = useState<"user" | "project">("user");

  const load = useCallback(
    (reconnect = false) => {
      setWrong(null);
      api.listPlugins(sessionId, reconnect).then(setView, (err) => setWrong(localizeBackendError(err, locale)));
    },
    [sessionId, locale],
  );

  const loadMarketplace = useCallback(() => {
    setWrong(null);
    api.listPluginMarketplace(sessionId).then(setMarketView, (err) => setWrong(localizeBackendError(err, locale)));
  }, [sessionId, locale]);

  useEffect(() => {
    load(false);
  }, [load]);

  const anyMcpConnecting = useMemo(
    () =>
      (view?.plugins ?? []).some(
        (p) => p.enabled && p.mcp_servers.some((s) => !s.disabled_in_bundle && s.state === "connecting"),
      ),
    [view],
  );

  useEffect(() => {
    if (!anyMcpConnecting) return;
    const timer = setInterval(() => {
      void api.listPlugins(sessionId).then(setView, () => {});
    }, 1500);
    return () => clearInterval(timer);
  }, [anyMcpConnecting, sessionId]);

  useEffect(() => {
    if (tab === "marketplace" && marketView === null) {
      loadMarketplace();
    }
  }, [tab, marketView, loadMarketplace]);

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
        if (marketView !== null) {
          void api.listPluginMarketplace(sessionId).then(setMarketView, () => {});
        }
        onChanged();
        return null;
      },
      (err) => {
        setSaving(false);
        return localizeBackendError(err, locale);
      },
    );
  };

  const handleSyncSources = (sourceId: string | null) => {
    setSyncingMarket(true);
    setWrong(null);
    api.refreshPluginSources(sourceId, sessionId).then(
      (next) => {
        setSyncingMarket(false);
        setMarketView(next);
      },
      (err) => {
        setSyncingMarket(false);
        setWrong(localizeBackendError(err, locale));
      },
    );
  };

  const handleRemoveSource = (sourceId: string) => {
    setSaving(true);
    setWrong(null);
    api.removePluginSource(sourceId, sessionId).then(
      (next) => {
        setSaving(false);
        setMarketView(next);
        if (selectedSource === sourceId) {
          setSelectedSource("all");
        }
      },
      (err) => {
        setSaving(false);
        setWrong(localizeBackendError(err, locale));
      },
    );
  };

  const handleInstallFromMarket = (item: MarketplacePluginView, replace: boolean) => {
    setSaving(true);
    setInstallingSpec(item.spec);
    setWrong(null);
    setReviewError(null);
    const effectiveScope = canInstallProject ? marketScope : "user";
    api.previewPluginInstall(item.spec, null, effectiveScope, sessionId).then(
      (preview) => {
        setSaving(false);
        setInstallingSpec(null);
        setPendingReview({
          source: item.spec,
          subpath: null,
          scope: effectiveScope,
          replace: replace || preview.already_installed,
          preview,
        });
      },
      (err) => {
        setSaving(false);
        setInstallingSpec(null);
        setWrong(localizeBackendError(err, locale));
      },
    );
  };

  const handleConfirmReview = () => {
    if (!pendingReview) return;
    setSaving(true);
    setReviewError(null);
    const { source, subpath, scope, replace, preview } = pendingReview;
    api
      .installPlugin(source, subpath, scope, sessionId, replace, preview.resolved_commit_sha)
      .then(
        (nextPlugins) => {
          setView(nextPlugins);
          onChanged();
          setPendingReview(null);
          if (marketView !== null) {
            return api.listPluginMarketplace(sessionId).then(
              (nextMarket) => {
                setSaving(false);
                setMarketView(nextMarket);
              },
              () => {
                setSaving(false);
              },
            );
          }
          setSaving(false);
        },
        (err) => {
          setSaving(false);
          setReviewError(localizeBackendError(err, locale));
        },
      );
  };

  const plugins = view?.plugins ?? [];
  const marketSources = marketView?.sources ?? [];
  const marketItems = marketView?.items ?? [];

  const categories = useMemo(() => {
    const set = new Set<string>();
    for (const item of marketItems) {
      if (selectedSource !== "all" && item.source_id !== selectedSource) continue;
      if (item.category) set.add(item.category);
    }
    return [...set].sort();
  }, [marketItems, selectedSource]);

  const filteredMarketItems = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    return marketItems.filter((item) => {
      if (selectedSource !== "all" && item.source_id !== selectedSource) return false;
      if (selectedCategory !== "all" && item.category !== selectedCategory) return false;
      if (!q) return true;
      return (
        item.name.toLowerCase().includes(q) ||
        item.display_name.toLowerCase().includes(q) ||
        item.description.toLowerCase().includes(q) ||
        (item.author?.toLowerCase().includes(q) ?? false) ||
        (item.category?.toLowerCase().includes(q) ?? false) ||
        item.source_name.toLowerCase().includes(q)
      );
    });
  }, [marketItems, selectedSource, selectedCategory, searchQuery]);

  const held = saving || syncingMarket;

  const body = (
    <>
      <section>
        <div className="section-head">
          <h1>
            {t("nav.plugins")}
            <Info>{copy.leadInfo}</Info>
          </h1>
          <div className="actions">
            {tab === "installed" ? (
              <>
                <button type="button" className="button outline small" disabled={held} onClick={() => load(true)}>
                  <Icon name="arrow-repeat" size={13} />
                  {copy.refreshBtn}
                </button>
                <button
                  type="button"
                  className="button primary small"
                  disabled={held}
                  onClick={() => setAdding((n) => (n ?? 0) + 1)}
                >
                  <Icon name="plus-lg" size={13} />
                  {copy.installBtn}
                </button>
              </>
            ) : (
              <>
                <button
                  type="button"
                  className="button outline small"
                  disabled={held || marketSources.length === 0}
                  onClick={() => handleSyncSources(null)}
                >
                  <Icon name="arrow-repeat" size={13} />
                  {syncingMarket ? copy.syncingBtn : copy.syncAllBtn}
                </button>
                <button
                  type="button"
                  className="button primary small"
                  disabled={held}
                  onClick={() => setAddingSource((n) => (n ?? 0) + 1)}
                >
                  <Icon name="plus-lg" size={13} />
                  {copy.addSourceBtn}
                </button>
              </>
            )}
          </div>
        </div>

        <div className="plugin-tabs" role="tablist">
          <button
            type="button"
            role="tab"
            aria-selected={tab === "installed"}
            className={`plugin-tab ${tab === "installed" ? "active" : ""}`}
            onClick={() => {
              setWrong(null);
              setTab("installed");
            }}
          >
            <span>{copy.tabInstalled}</span>
            <span className="plugin-tab-count mono">{plugins.length}</span>
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={tab === "marketplace"}
            className={`plugin-tab ${tab === "marketplace" ? "active" : ""}`}
            onClick={() => {
              setWrong(null);
              setTab("marketplace");
            }}
          >
            <span>{copy.tabMarketplace}</span>
            {marketView !== null && <span className="plugin-tab-count mono">{marketItems.length}</span>}
          </button>
        </div>

        {tab === "installed" && view?.folder && <p className="mcp-launch mono">{view.folder}</p>}
        {wrong && (
          <p className="hint failed" role="alert">
            {wrong}
          </p>
        )}
      </section>

      {tab === "installed" ? (
        <section>
          {plugins.length === 0 ? (
            <p className="muted">{copy.emptyNote}</p>
          ) : (
            <div className="plugin-list">
              {plugins.map((plugin) => (
                <PluginCard
                  key={`${plugin.scope}:${plugin.name}`}
                  plugin={plugin}
                  held={held}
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
      ) : (
        <section>
          {marketSources.length === 0 ? (
            <div className="marketplace-empty">
              <strong>{copy.marketEmptySourcesTitle}</strong>
              <p className="muted">{copy.marketEmptySourcesBody}</p>
              <button
                type="button"
                className="button primary small"
                disabled={held}
                onClick={() => setAddingSource((n) => (n ?? 0) + 1)}
              >
                <Icon name="plus-lg" size={13} />
                {copy.addSourceBtn}
              </button>
            </div>
          ) : (
            <>
              <div className="marketplace-sources">
                <span className={`marketplace-source-pill ${selectedSource === "all" ? "active" : ""}`}>
                  <button
                    type="button"
                    className="marketplace-source-select"
                    onClick={() => {
                      setSelectedSource("all");
                      setSelectedCategory("all");
                    }}
                  >
                    <span>{copy.allSourcesChip}</span>
                    <span className="mono">({marketItems.length})</span>
                  </button>
                </span>
                {marketSources.map((src) => (
                  <SourcePill
                    key={src.id}
                    source={src}
                    active={selectedSource === src.id}
                    held={held}
                    copy={copy}
                    onSelect={() => {
                      setSelectedSource(src.id);
                      setSelectedCategory("all");
                    }}
                    onSync={() => handleSyncSources(src.id)}
                    onRemove={() => handleRemoveSource(src.id)}
                  />
                ))}
              </div>

              {marketSources
                .filter((src) => src.last_error && (selectedSource === "all" || selectedSource === src.id))
                .map((src) => (
                  <p key={src.id} className="hint failed" role="alert">
                    {src.name}: {localizeBackendError(src.last_error, locale)}
                  </p>
                ))}

              <div className="marketplace-toolbar">
                <div className="marketplace-search-wrap">
                  <Icon name="search" size={14} />
                  <input
                    type="search"
                    className="input"
                    aria-label={copy.marketSearchAria}
                    placeholder={copy.marketSearchPlaceholder}
                    value={searchQuery}
                    onChange={(e) => setSearchQuery(e.target.value)}
                  />
                </div>
                {canInstallProject && (
                  <select
                    className="input"
                    aria-label={copy.scopeLabel}
                    value={marketScope}
                    onChange={(e) => setMarketScope(e.target.value === "project" ? "project" : "user")}
                  >
                    <option value="user">{copy.scopeUser}</option>
                    <option value="project">{copy.scopeProject}</option>
                  </select>
                )}
              </div>

              {categories.length > 0 && (
                <div className="marketplace-categories">
                  <button
                    type="button"
                    className={`plugin-prompt-chip ${selectedCategory === "all" ? "active" : ""}`}
                    onClick={() => setSelectedCategory("all")}
                  >
                    {copy.allCategoriesChip}
                  </button>
                  {categories.map((cat) => (
                    <button
                      key={cat}
                      type="button"
                      className={`plugin-prompt-chip ${selectedCategory === cat ? "active" : ""}`}
                      onClick={() => setSelectedCategory(cat)}
                    >
                      {cat}
                    </button>
                  ))}
                </div>
              )}

              {filteredMarketItems.length === 0 ? (
                <p className="muted" style={{ marginTop: "var(--s-3)" }}>
                  {copy.marketEmptyResults}
                </p>
              ) : (
                <div className="plugin-list">
                  {filteredMarketItems.map((item) => (
                    <MarketplaceCard
                      key={item.spec}
                      item={item}
                      held={held}
                      installingSpec={installingSpec}
                      copy={copy}
                      enMode={enMode}
                      onInstall={handleInstallFromMarket}
                    />
                  ))}
                </div>
              )}
            </>
          )}
        </section>
      )}
    </>
  );

  const modal = (
    <>
      {adding !== null && (
        <PluginDialog
          key={`plugin-${adding}`}
          sessionId={sessionId}
          canInstallProject={canInstallProject}
          copy={copy}
          enMode={enMode}
          onPreviewReady={(pending) => {
            setReviewError(null);
            setPendingReview(pending);
          }}
          onClose={() => setAdding((now) => (now === adding ? null : now))}
        />
      )}
      {pendingReview !== null && (
        <PluginReviewDialog
          preview={pendingReview.preview}
          replace={pendingReview.replace}
          copy={copy}
          enMode={enMode}
          submitting={saving}
          error={reviewError}
          onConfirm={handleConfirmReview}
          onClose={() => {
            if (!saving) {
              setPendingReview(null);
              setReviewError(null);
            }
          }}
        />
      )}
      {addingSource !== null && (
        <SourceDialog
          key={`source-${addingSource}`}
          sessionId={sessionId}
          copy={copy}
          enMode={enMode}
          onDone={(nextMarket) => {
            setMarketView(nextMarket);
          }}
          onClose={() => setAddingSource((now) => (now === addingSource ? null : now))}
        />
      )}
    </>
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
