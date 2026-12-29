import "../styles/pages.css";
import "../styles/studio.css";
import { Suspense, useCallback, useEffect, useMemo, useState } from "react";
import { useI18n } from "../i18n";
import { api } from "../lib/api";
import { BUILTINS as MCP_BUILTINS, type ServerEntry, parseServers } from "../lib/mcp";
import { SKILL_LOOKS } from "../lib/skillLooks";
import type { ListedPlugin, ListedSkill, McpServer, SettingsView } from "../lib/types";
import { lazyWithRetry } from "./Guard";
import { Icon } from "./Icon";

const PluginsPage = lazyWithRetry(() => import("./Plugins").then((m) => ({ default: m.PluginsPage })));
const SkillsPage = lazyWithRetry(() => import("./Skills").then((m) => ({ default: m.SkillsPage })));
const McpPage = lazyWithRetry(() => import("./Mcp").then((m) => ({ default: m.McpPage })));

export type CapabilitiesTab = "all" | "plugins" | "skills" | "mcp";

export interface CapabilitiesHubPageProps {
  initialTab?: CapabilitiesTab;
  onTabChange?: (tab: CapabilitiesTab) => void;
  settings: SettingsView | null;
  activeSessionId: string | null;
  canInstallProject: boolean;
  onUsePrompt?: (prompt: string) => void;
  onRefresh: () => void;
  onSaveMcp: (cfg: string) => Promise<string | null>;
}

interface HubItem {
  key: string;
  kind: "plugins" | "skills" | "mcp";
  rawName: string;
  title: string;
  slug: string;
  description: string;
  enabled: boolean;
  statusLabel: string;
  statusTone: "on" | "busy" | "failed" | "off";
  scopeLabel: string;
  seal: string;
  logoUrl?: string | null;
  meta?: string;
  canInlineToggle: boolean;
}

const KIND_ORDER: Record<HubItem["kind"], number> = { plugins: 0, skills: 1, mcp: 2 };

export function CapabilitiesHubPage({
  initialTab = "all",
  onTabChange,
  settings,
  activeSessionId,
  canInstallProject,
  onUsePrompt,
  onRefresh,
  onSaveMcp,
}: CapabilitiesHubPageProps) {
  const { locale, t } = useI18n();
  const enMode = locale === "en";
  const [tab, setTab] = useState<CapabilitiesTab>(initialTab);
  const [query, setQuery] = useState("");
  const [kindFilter, setKindFilter] = useState<"all" | "plugins" | "skills" | "mcp">("all");
  const [enabledOnly, setEnabledOnly] = useState(false);
  const [plugins, setPlugins] = useState<ListedPlugin[]>([]);
  const [skills, setSkills] = useState<ListedSkill[]>([]);
  const [loading, setLoading] = useState(true);
  const [togglingKey, setTogglingKey] = useState<string | null>(null);
  const [toggleError, setToggleError] = useState<string | null>(null);

  useEffect(() => {
    setTab(initialTab);
  }, [initialTab]);

  const switchTab = useCallback(
    (next: CapabilitiesTab) => {
      setTab(next);
      setToggleError(null);
      onTabChange?.(next);
    },
    [onTabChange],
  );

  const loadSummary = useCallback(() => {
    setLoading(true);
    Promise.all([
      api.listPlugins(activeSessionId).then((v) => v.plugins, () => [] as ListedPlugin[]),
      api.listSkills().then((v) => v.skills, () => [] as ListedSkill[]),
    ])
      .then(([p, s]) => {
        setPlugins(p);
        setSkills(s);
      })
      .finally(() => setLoading(false));
  }, [activeSessionId]);

  useEffect(() => {
    loadSummary();
  }, [loadSummary]);

  const handleChanged = useCallback(() => {
    onRefresh();
    loadSummary();
  }, [onRefresh, loadSummary]);

  const handleInlineToggle = useCallback(
    async (item: HubItem, nextEnabled: boolean) => {
      if (togglingKey) return;
      setTogglingKey(item.key);
      setToggleError(null);
      try {
        if (item.kind === "plugins") {
          const updated = await api.switchPlugin(item.rawName, nextEnabled, activeSessionId);
          setPlugins(updated.plugins);
          onRefresh();
        } else if (item.kind === "skills") {
          const updated = await api.switchSkill(item.rawName, nextEnabled, false);
          setSkills(updated.skills);
          onRefresh();
        }
      } catch (err) {
        setToggleError(err instanceof Error ? err.message : String(err));
      } finally {
        setTogglingKey(null);
      }
    },
    [togglingKey, activeSessionId, onRefresh],
  );

  const mcpEntries = useMemo(() => {
    const parsed = settings ? parseServers(settings.mcp_config) : {};
    const configured: Record<string, ServerEntry> =
      "error" in parsed && typeof parsed.error === "string" ? {} : (parsed as Record<string, ServerEntry>);
    const serverByName = new Map<string, McpServer>((settings?.mcp_servers ?? []).map((s) => [s.name, s]));
    const seen = new Set<string>();
    const list: {
      name: string;
      title: string;
      desc: string;
      seal: string;
      builtin: boolean;
      enabled: boolean;
      live?: McpServer;
    }[] = [];

    for (const b of MCP_BUILTINS) {
      seen.add(b.id);
      const entry = configured[b.id];
      const live = serverByName.get(b.id);
      list.push({
        name: b.id,
        title: b.name,
        desc: b.summary,
        seal: enMode ? "MC" : b.seal,
        builtin: true,
        enabled: !!entry && !entry.disabled,
        live,
      });
    }
    for (const [name, entry] of Object.entries(configured)) {
      if (seen.has(name)) continue;
      const live = serverByName.get(name);
      list.push({
        name,
        title: name,
        desc: t("cap.mcpNoDesc"),
        seal: enMode ? "MC" : "器",
        builtin: false,
        enabled: !entry.disabled,
        live,
      });
    }
    return list;
  }, [settings, t, enMode]);

  const counts = useMemo(() => {
    const pluginsOn = plugins.filter((p) => p.enabled).length;
    const skillsOn = skills.filter((s) => s.installed).length;
    const mcpOn = mcpEntries.filter((m) => m.enabled).length;
    const totalOn = pluginsOn + skillsOn + mcpOn;
    const totalAll = plugins.length + skills.length + mcpEntries.length;
    return {
      pluginsOn,
      pluginsTotal: plugins.length,
      skillsOn,
      skillsTotal: skills.length,
      mcpOn,
      mcpTotal: mcpEntries.length,
      totalOn,
      totalAll,
    };
  }, [plugins, skills, mcpEntries]);

  const hubItems = useMemo<HubItem[]>(() => {
    const items: HubItem[] = [];

    for (const p of plugins) {
      const scopeLabel =
        p.scope === "project"
          ? t("cap.scopeProject")
          : p.scope === "linked"
            ? t("cap.scopeLinked")
            : t("cap.scopeUser");
      const assetParts: string[] = [];
      if (p.mcp_servers.length > 0) assetParts.push(`MCP ${p.mcp_servers.length}`);
      if (p.skills.length > 0) assetParts.push(`${t("cap.tabSkills")} ${p.skills.length}`);
      if (p.agents.length > 0) assetParts.push(`Agent ${p.agents.length}`);
      items.push({
        key: `plugin:${p.scope}:${p.name}`,
        kind: "plugins",
        rawName: p.name,
        title: p.display_name || p.name,
        slug: p.version ? `${p.name} · v${p.version}` : p.name,
        description: p.description,
        enabled: p.enabled,
        statusLabel: p.enabled ? t("cap.statusEnabled") : t("cap.statusDisabled"),
        statusTone: p.enabled ? "on" : "off",
        scopeLabel,
        seal: enMode ? "PL" : "宝",
        logoUrl: p.logo_data_url,
        meta: assetParts.join(" · ") || undefined,
        canInlineToggle: true,
      });
    }

    for (const s of skills) {
      const look = SKILL_LOOKS[s.name];
      items.push({
        key: `skill:${s.name}`,
        kind: "skills",
        rawName: s.name,
        title: enMode ? s.name : (look?.title ?? s.name),
        slug: `/${s.name}`,
        description: s.description,
        enabled: s.installed,
        statusLabel: s.installed ? t("cap.statusEnabled") : t("cap.statusDisabled"),
        statusTone: s.installed ? "on" : "off",
        scopeLabel: s.builtin ? t("cap.scopeBuiltin") : t("cap.scopeCustom"),
        seal: enMode ? "SK" : (look?.seal ?? "籍"),
        canInlineToggle: s.builtin && !s.edited,
      });
    }

    for (const m of mcpEntries) {
      const state = !m.enabled ? "off" : (m.live?.state ?? "connecting");
      const statusLabel =
        state === "off"
          ? t("cap.statusOff")
          : state === "ready"
            ? t("cap.statusReady", { tools: m.live?.tools.length ?? 0 })
            : state === "failed"
              ? t("cap.statusFailed")
              : t("cap.statusConnecting");
      const statusTone: HubItem["statusTone"] =
        state === "ready" ? "on" : state === "connecting" ? "busy" : state === "failed" ? "failed" : "off";
      items.push({
        key: `mcp:${m.name}`,
        kind: "mcp",
        rawName: m.name,
        title: m.title,
        slug: m.name,
        description: m.desc,
        enabled: m.enabled,
        statusLabel,
        statusTone,
        scopeLabel: m.builtin ? t("cap.scopeBuiltin") : t("cap.scopeCustom"),
        seal: m.seal,
        meta:
          m.live?.state === "ready" && m.live.tools.length > 0
            ? t("cap.toolsCount", { count: m.live.tools.length })
            : undefined,
        canInlineToggle: false,
      });
    }

    return items;
  }, [plugins, skills, mcpEntries, t, enMode]);

  const filteredItems = useMemo(() => {
    const needle = query.trim().toLowerCase();
    const list = hubItems.filter((item) => {
      if (kindFilter !== "all" && item.kind !== kindFilter) return false;
      if (enabledOnly && !item.enabled) return false;
      if (!needle) return true;
      return (
        item.title.toLowerCase().includes(needle) ||
        item.rawName.toLowerCase().includes(needle) ||
        item.slug.toLowerCase().includes(needle) ||
        item.description.toLowerCase().includes(needle)
      );
    });
    return [...list].sort((a, b) => {
      if (a.enabled !== b.enabled) return a.enabled ? -1 : 1;
      return KIND_ORDER[a.kind] - KIND_ORDER[b.kind];
    });
  }, [hubItems, kindFilter, enabledOnly, query]);

  return (
    <div className="cap-hub">
      <header className="cap-head" data-tauri-drag-region>
        <div className="cap-head-top">
          <div className="cap-title-group">
            <span className="seal cap-title-seal" aria-hidden="true">
              {enMode ? "HB" : "阁"}
            </span>
            <div className="cap-title-copy">
              <h1>{t("cap.title")}</h1>
              <p className="muted">{t("cap.subtitle")}</p>
            </div>
          </div>
          <div className="cap-head-actions">
            <span className="cap-summary-pill mono">
              <span className="cap-summary-dot" aria-hidden="true" />
              <span>{t("cap.activeSummary", { on: counts.totalOn, total: counts.totalAll })}</span>
            </span>
            <button
              type="button"
              className="button outline small"
              disabled={loading}
              onClick={handleChanged}
            >
              <Icon name="arrow-repeat" size={13} />
              <span>{t("cap.refreshBtn")}</span>
            </button>
          </div>
        </div>

        <div className="cap-tabs" role="tablist" aria-label={t("cap.title")}>
          {(
            [
              ["all", "layout-grid", t("cap.tabAll"), `${counts.totalAll}`],
              [
                "plugins",
                "box-seam",
                t("cap.tabPlugins"),
                counts.pluginsTotal > 0 ? `${counts.pluginsOn}/${counts.pluginsTotal}` : "0",
              ],
              ["skills", "book", t("cap.tabSkills"), `${counts.skillsOn}/${counts.skillsTotal}`],
              ["mcp", "plug", t("cap.tabMcp"), `${counts.mcpOn}/${counts.mcpTotal}`],
            ] as const
          ).map(([id, icon, label, badge]) => (
            <button
              key={id}
              type="button"
              role="tab"
              aria-selected={tab === id}
              className={`cap-tab ${tab === id ? "active" : ""}`}
              onClick={() => switchTab(id)}
            >
              <Icon name={icon} size={14} />
              <span>{label}</span>
              <span className="cap-tab-count mono">{badge}</span>
            </button>
          ))}
        </div>
      </header>

      <div className="cap-body">
        {tab === "all" && (
          <div className="cap-all-view">
            <div className="cap-toolbar">
              <div className="cap-search-wrap">
                <Icon name="search" size={14} />
                <input
                  type="search"
                  className="cap-search-input"
                  value={query}
                  placeholder={t("cap.searchPlaceholder")}
                  aria-label={t("cap.searchPlaceholder")}
                  onChange={(e) => setQuery(e.target.value)}
                />
                {query && (
                  <button
                    type="button"
                    className="icon-button tiny"
                    aria-label="清空搜索"
                    onClick={() => setQuery("")}
                  >
                    <Icon name="x-lg" size={11} />
                  </button>
                )}
              </div>

              <div className="cap-toolbar-right">
                <div className="cap-seg" role="group" aria-label={t("cap.title")}>
                  {(
                    [
                      ["all", t("cap.filterAll")],
                      ["plugins", t("cap.tabPlugins")],
                      ["skills", t("cap.tabSkills")],
                      ["mcp", t("cap.tabMcp")],
                    ] as const
                  ).map(([id, label]) => (
                    <button
                      key={id}
                      type="button"
                      className={`cap-seg-btn ${kindFilter === id ? "active" : ""}`}
                      onClick={() => setKindFilter(id)}
                    >
                      {label}
                    </button>
                  ))}
                </div>

                <button
                  type="button"
                  className={`cap-toggle-filter ${enabledOnly ? "active" : ""}`}
                  aria-pressed={enabledOnly}
                  onClick={() => setEnabledOnly((v) => !v)}
                >
                  <span className="cap-filter-dot" aria-hidden="true" />
                  <span>{t("cap.filterEnabledOnly")}</span>
                </button>
              </div>
            </div>

            {toggleError && (
              <p className="hint failed" role="alert">
                {toggleError}
              </p>
            )}

            {loading && hubItems.length === 0 ? (
              <p className="muted cap-empty">…</p>
            ) : filteredItems.length === 0 ? (
              <div className="cap-empty-box">
                <p className="muted">{t("cap.emptySearch")}</p>
                {kindFilter === "plugins" && counts.pluginsTotal === 0 && (
                  <button type="button" className="button primary small" onClick={() => switchTab("plugins")}>
                    <Icon name="plus-lg" size={13} />
                    <span>{t("cap.emptyPluginsAction")}</span>
                  </button>
                )}
              </div>
            ) : (
              <div className="cap-grid">
                {filteredItems.map((item) => {
                  const isBusy = togglingKey === item.key;
                  return (
                    <article key={item.key} className={`cap-card ${item.enabled ? "on" : ""}`}>
                      <div className="cap-card-head">
                        {item.logoUrl ? (
                          <img className="cap-card-logo" src={item.logoUrl} alt="" />
                        ) : (
                          <span className={`seal cap-card-seal ${item.enabled ? "lit" : ""}`} aria-hidden="true">
                            {item.seal}
                          </span>
                        )}
                        <div className="cap-card-titles">
                          <strong title={item.title}>{item.title}</strong>
                          {item.slug !== item.title && (
                            <span className="cap-card-slug mono" title={item.slug}>
                              {item.slug}
                            </span>
                          )}
                        </div>
                        {item.canInlineToggle ? (
                          <label
                            className="mcp-switch cap-inline-switch"
                            title={
                              item.enabled
                                ? t("cap.toggleOffSr", { name: item.title })
                                : t("cap.toggleOnSr", { name: item.title })
                            }
                          >
                            <input
                              type="checkbox"
                              role="switch"
                              checked={item.enabled}
                              disabled={isBusy || togglingKey !== null}
                              onChange={(e) => void handleInlineToggle(item, e.target.checked)}
                            />
                            <span className="track" aria-hidden="true" />
                            <span className="sr-only">
                              {item.enabled
                                ? t("cap.toggleOffSr", { name: item.title })
                                : t("cap.toggleOnSr", { name: item.title })}
                            </span>
                          </label>
                        ) : (
                          <span className={`cap-status-badge ${item.statusTone}`}>{item.statusLabel}</span>
                        )}
                      </div>
                      <p className="cap-card-desc" title={item.description}>
                        {item.description}
                      </p>
                      <footer className="cap-card-foot">
                        <span className="cap-card-tags">
                          <span className="cap-tag-pill">{item.scopeLabel}</span>
                          {item.meta && <span className="cap-meta-text">{item.meta}</span>}
                        </span>
                        <button
                          type="button"
                          className="cap-manage-btn"
                          onClick={() => switchTab(item.kind)}
                        >
                          <span>{t("cap.manage")}</span>
                          <Icon name="chevron-right" size={12} />
                        </button>
                      </footer>
                    </article>
                  );
                })}
              </div>
            )}
          </div>
        )}

        {tab === "plugins" && (
          <div className="cap-subpage settings">
            <div className="cap-subpage-inner">
              <Suspense fallback={<div className="viewer-placeholder muted">…</div>}>
                <PluginsPage
                  embedded
                  onChanged={handleChanged}
                  sessionId={activeSessionId}
                  canInstallProject={canInstallProject}
                  onUsePrompt={onUsePrompt}
                />
              </Suspense>
            </div>
          </div>
        )}

        {tab === "skills" && (
          <div className="cap-subpage settings">
            <div className="cap-subpage-inner">
              <Suspense fallback={<div className="viewer-placeholder muted">…</div>}>
                <SkillsPage embedded onChanged={handleChanged} />
              </Suspense>
            </div>
          </div>
        )}

        {tab === "mcp" && settings && (
          <div className="cap-subpage settings">
            <div className="cap-subpage-inner">
              <Suspense fallback={<div className="viewer-placeholder muted">…</div>}>
                <McpPage
                  embedded
                  config={settings.mcp_config}
                  servers={settings.mcp_servers}
                  home={settings.home}
                  settingsView={settings}
                  onRefresh={handleChanged}
                  onSave={onSaveMcp}
                />
              </Suspense>
            </div>
          </div>
        )}
      </div>
    </div>
  );
}
