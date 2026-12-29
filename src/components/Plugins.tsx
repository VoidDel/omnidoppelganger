import "../styles/pages.css";
import { useCallback, useEffect, useMemo, useState } from "react";
import { formatMessage, type Locale, useI18n } from "../i18n";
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
  const tr = (key: Parameters<typeof formatMessage>[1], params?: Record<string, string | number>) =>
    formatMessage(locale, key, params);
  return {
    leadInfo: tr("plugins.leadInfo"),
    tabInstalled: tr("plugins.tabInstalled"),
    tabMarketplace: tr("plugins.tabMarketplace"),
    installBtn: tr("plugins.installBtn"),
    refreshBtn: tr("plugins.refreshBtn"),
    syncAllBtn: tr("plugins.syncAllBtn"),
    syncingBtn: tr("plugins.syncingBtn"),
    addSourceBtn: tr("plugins.addSourceBtn"),
    emptyNote: tr("plugins.emptyNote"),
    scopeUser: tr("plugins.scopeUser"),
    scopeLinked: tr("plugins.scopeLinked"),
    scopeProject: tr("plugins.scopeProject"),
    mcpReady: (tools) => tr("plugins.mcpReady", { tools }),
    mcpConnecting: tr("plugins.mcpConnecting"),
    mcpFailed: tr("plugins.mcpFailed"),
    mcpOff: tr("plugins.mcpOff"),
    mcpBundledOff: tr("plugins.mcpBundledOff"),
    envTitle: tr("plugins.envTitle"),
    envHint: tr("plugins.envHint"),
    envAddBtn: tr("plugins.envAddBtn"),
    envSaveBtn: tr("plugins.envSaveBtn"),
    envKeyPlaceholder: tr("plugins.envKeyPlaceholder"),
    envValPlaceholder: tr("plugins.envValPlaceholder"),
    envClearRow: (key) => tr("plugins.envClearRow", { key: key || tr("plugins.envFallbackItem") }),
    envRemoveRow: (key) => tr("plugins.envRemoveRow", { key: key || tr("plugins.envFallbackItem") }),
    hooksBadgeHint: tr("plugins.hooksBadgeHint"),
    openRepoTitle: tr("plugins.openRepoTitle"),
    removeTitle: tr("plugins.removeTitle"),
    removeConfirmLabel: tr("plugins.removeConfirmLabel"),
    removeConfirmBtn: tr("plugins.removeConfirmBtn"),
    removeConfirmBody: tr("plugins.removeConfirmBody"),
    switchOnTitle: (name) => tr("plugins.switchOnTitle", { name }),
    switchOffTitle: (name) => tr("plugins.switchOffTitle", { name }),
    dialogTitle: tr("plugins.dialogTitle"),
    wayFolder: tr("plugins.wayFolder"),
    wayGit: tr("plugins.wayGit"),
    folderLabel: tr("plugins.folderLabel"),
    folderHint: tr("plugins.folderHint"),
    pickBtn: tr("plugins.pickBtn"),
    pickDialogTitle: tr("plugins.pickDialogTitle"),
    gitUrlLabel: tr("plugins.gitUrlLabel"),
    gitUrlHint: tr("plugins.gitUrlHint"),
    subpathLabel: tr("plugins.subpathLabel"),
    subpathHint: tr("plugins.subpathHint"),
    scopeLabel: tr("plugins.scopeLabel"),
    scopeUserChoice: tr("plugins.scopeUserChoice"),
    scopeProjectChoice: tr("plugins.scopeProjectChoice"),
    replaceBtn: tr("plugins.replaceBtn"),
    submitBtn: tr("plugins.submitBtn"),
    downloadingBtn: tr("plugins.downloadingBtn"),
    installingBtn: tr("plugins.installingBtn"),
    cancelBtn: tr("plugins.cancelBtn"),
    missingFolder: tr("plugins.missingFolder"),
    tryPromptTitle: tr("plugins.tryPromptTitle"),
    sourceDialogTitle: tr("plugins.sourceDialogTitle"),
    sourceWayRemote: tr("plugins.sourceWayRemote"),
    sourceWayFolder: tr("plugins.sourceWayFolder"),
    sourceUrlLabel: tr("plugins.sourceUrlLabel"),
    sourceUrlHint: tr("plugins.sourceUrlHint"),
    sourceFolderHint: tr("plugins.sourceFolderHint"),
    sourcePickDialogTitle: tr("plugins.sourcePickDialogTitle"),
    sourceNameLabel: tr("plugins.sourceNameLabel"),
    sourceNamePlaceholder: tr("plugins.sourceNamePlaceholder"),
    sourceBranchLabel: tr("plugins.sourceBranchLabel"),
    sourceBranchHint: tr("plugins.sourceBranchHint"),
    sourceAddSubmit: tr("plugins.sourceAddSubmit"),
    sourceAddingBtn: tr("plugins.sourceAddingBtn"),
    allSourcesChip: tr("plugins.allSourcesChip"),
    allCategoriesChip: tr("plugins.allCategoriesChip"),
    syncSourceTitle: (name) => tr("plugins.syncSourceTitle", { name }),
    removeSourceTitle: (name) => tr("plugins.removeSourceTitle", { name }),
    removeSourceConfirmBody: (name) => tr("plugins.removeSourceConfirmBody", { name }),
    marketSearchPlaceholder: tr("plugins.marketSearchPlaceholder"),
    marketSearchAria: tr("plugins.marketSearchAria"),
    marketEmptySourcesTitle: tr("plugins.marketEmptySourcesTitle"),
    marketEmptySourcesBody: tr("plugins.marketEmptySourcesBody"),
    marketEmptyResults: tr("plugins.marketEmptyResults"),
    marketInstallBtn: tr("plugins.marketInstallBtn"),
    marketInstalledBadge: tr("plugins.marketInstalledBadge"),
    marketUpdateBtn: (fromVer, toVer) => tr("plugins.marketUpdateBtn", { fromVer, toVer }),
    marketPinnedTitle: (sha) => tr("plugins.marketPinnedTitle", { sha }),
    reviewTitleInstall: tr("plugins.reviewTitleInstall"),
    reviewTitleUpdate: tr("plugins.reviewTitleUpdate"),
    reviewConfirmInstall: tr("plugins.reviewConfirmInstall"),
    reviewConfirmUpdate: tr("plugins.reviewConfirmUpdate"),
    reviewInspectingBtn: tr("plugins.reviewInspectingBtn"),
    reviewMcpHeading: tr("plugins.reviewMcpHeading"),
    reviewMcpWarning: tr("plugins.reviewMcpWarning"),
    reviewNoMcp: tr("plugins.reviewNoMcp"),
    reviewUnpinnedWarn: tr("plugins.reviewUnpinnedWarn"),
    reviewDiffHeading: tr("plugins.reviewDiffHeading"),
    reviewAssetsHeading: tr("plugins.reviewAssetsHeading"),
    reviewAlreadyInstalledNote: tr("plugins.reviewAlreadyInstalledNote"),
  };
}

function formatPluginMcpError(error: string, locale: Locale): string {
  if (/Python 3 is not installed/i.test(error)) {
    return locale === "en" ? error : formatMessage(locale, "plugins.mcpErrPython");
  }
  if (error.startsWith("cannot start `npx`")) {
    return formatMessage(locale, "plugins.mcpErrNpx");
  }
  if (error.startsWith("cannot start `uvx`")) {
    return formatMessage(locale, "plugins.mcpErrUvx");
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
                  className="icon-button small"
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
                  <Icon name="x-lg" size={12} />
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
