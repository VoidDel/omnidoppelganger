import "../styles/pages.css";
import "../styles/studio.css";
import { Suspense, useCallback, useEffect, useMemo, useState } from "react";
import { useI18n } from "../i18n";
import { api } from "../lib/api";
import { BUILTINS as MCP_BUILTINS, parseServers } from "../lib/mcp";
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
  title: string;
  slug: string;
  description: string;
  enabled: boolean;
  statusLabel: string;
  statusTone: "on" | "busy" | "failed" | "off";
  scopeLabel: string;
  seal: string;
  meta?: string;
}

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

  useEffect(() => {
    setTab(initialTab);
  }, [initialTab]);

  const switchTab = useCallback(
    (next: CapabilitiesTab) => {
      setTab(next);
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

  const mcpEntries = useMemo(() => {
    const parsed = settings ? parseServers(settings.mcp_config) : {};
    const configured: Record<string, import("../lib/mcp").ServerEntry> =
      "error" in parsed && typeof parsed.error === "string" ? {} : (parsed as Record<string, import("../lib/mcp").ServerEntry>);
    const serverByName = new Map<string, McpServer>((settings?.mcp_servers ?? []).map((s) => [s.name, s]));
    const seen = new Set<string>();
    const list: { name: string; title: string; desc: string; builtin: boolean; enabled: boolean; live?: McpServer }[] = [];

    for (const b of MCP_BUILTINS) {
      seen.add(b.id);
      const entry = configured[b.id];
      const live = serverByName.get(b.id);
      list.push({
        name: b.id,
        title: b.name,
        desc: b.summary,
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
        builtin: false,
        enabled: !entry.disabled,
        live,
      });
    }
    return list;
  }, [settings, t]);

  const counts = useMemo(() => {
    const pluginsOn = plugins.filter((p) => p.enabled).length;
    const skillsOn = skills.filter((s) => s.installed).length;
    const mcpOn = mcpEntries.filter((m) => m.enabled).length;
    return {
      pluginsOn,
      pluginsTotal: plugins.length,
      skillsOn,
      skillsTotal: skills.length,
      mcpOn,
      mcpTotal: mcpEntries.length,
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
        title: p.display_name || p.name,
        slug: p.version ? `${p.name} · v${p.version}` : p.name,
        description: p.description,
        enabled: p.enabled,
        statusLabel: p.enabled ? t("cap.statusEnabled") : t("cap.statusDisabled"),
        statusTone: p.enabled ? "on" : "off",
        scopeLabel,
        seal: enMode ? "PL" : "宝",
        meta: assetParts.join(" · ") || undefined,
      });
    }

    for (const s of skills) {
      items.push({
        key: `skill:${s.name}`,
        kind: "skills",
        title: s.name,
        slug: `/${s.name}`,
        description: s.description,
        enabled: s.installed,
        statusLabel: s.installed ? t("cap.statusEnabled") : t("cap.statusDisabled"),
        statusTone: s.installed ? "on" : "off",
        scopeLabel: s.builtin ? t("cap.scopeBuiltin") : t("cap.scopeCustom"),
        seal: enMode ? "SK" : "籍",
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
        title: m.title,
        slug: m.name,
        description: m.desc,
        enabled: m.enabled,
        statusLabel,
        statusTone,
        scopeLabel: m.builtin ? t("cap.scopeBuiltin") : t("cap.scopeCustom"),
        seal: enMode ? "MC" : "器",
        meta: m.live?.state === "ready" && m.live.tools.length > 0 ? t("cap.toolsCount", { count: m.live.tools.length }) : undefined,
      });
    }

    return items;
  }, [plugins, skills, mcpEntries, t, enMode]);

  const filteredItems = useMemo(() => {
    const needle = query.trim().toLowerCase();
    return hubItems.filter((item) => {
      if (kindFilter !== "all" && item.kind !== kindFilter) return false;
      if (enabledOnly && !item.enabled) return false;
      if (!needle) return true;
      return (
        item.title.toLowerCase().includes(needle) ||
        item.slug.toLowerCase().includes(needle) ||
        item.description.toLowerCase().includes(needle)
      );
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
            <div>
              <h1>{t("cap.title")}</h1>
              <p className="muted">{t("cap.subtitle")}</p>
            </div>
          </div>
          <div className="cap-stats">
            <span className="cap-stat-pill">
              <Icon name="box-seam" size={12} />
              <span>{t("cap.statPlugins", { on: counts.pluginsOn, total: counts.pluginsTotal })}</span>
            </span>
            <span className="cap-stat-pill">
              <Icon name="book" size={12} />
              <span>{t("cap.statSkills", { on: counts.skillsOn, total: counts.skillsTotal })}</span>
            </span>
            <span className="cap-stat-pill">
              <Icon name="plug" size={12} />
              <span>{t("cap.statMcp", { on: counts.mcpOn, total: counts.mcpTotal })}</span>
            </span>
          </div>
        </div>

        <div className="cap-tabs" role="tablist" aria-label={t("cap.title")}>
          {(
            [
              ["all", t("cap.tabAll"), hubItems.length],
              ["plugins", t("cap.tabPlugins"), counts.pluginsTotal],
              ["skills", t("cap.tabSkills"), counts.skillsTotal],
              ["mcp", t("cap.tabMcp"), counts.mcpTotal],
            ] as const
          ).map(([id, label, count]) => (
            <button
              key={id}
              type="button"
              role="tab"
              aria-selected={tab === id}
              className={`cap-tab ${tab === id ? "active" : ""}`}
              onClick={() => switchTab(id)}
            >
              <span>{label}</span>
              <span className="cap-tab-count mono">{count}</span>
            </button>
          ))}
        </div>
      </header>

      <div className="cap-body">
        {tab === "all" && (
          <div className="cap-all-view">
            <div className="cap-toolbar">
              <div className="marketplace-search-wrap">
                <Icon name="search" size={14} />
                <input
                  type="search"
                  className="input"
                  value={query}
                  placeholder={t("cap.searchPlaceholder")}
                  aria-label={t("cap.searchPlaceholder")}
                  onChange={(e) => setQuery(e.target.value)}
                />
              </div>
              <div className="cap-filter-pills" role="group">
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
                    className={`chip ${kindFilter === id ? "active" : ""}`}
                    onClick={() => setKindFilter(id)}
                  >
                    {label}
                  </button>
                ))}
                <button
                  type="button"
                  className={`chip ${enabledOnly ? "active" : ""}`}
                  aria-pressed={enabledOnly}
                  onClick={() => setEnabledOnly((v) => !v)}
                >
                  {t("cap.filterEnabledOnly")}
                </button>
              </div>
            </div>

            {loading && hubItems.length === 0 ? (
              <p className="muted cap-empty">…</p>
            ) : filteredItems.length === 0 ? (
              <p className="muted cap-empty">{t("cap.emptySearch")}</p>
            ) : (
              <div className="cap-grid">
                {filteredItems.map((item) => (
                  <article key={item.key} className={`cap-card ${item.enabled ? "on" : ""}`}>
                    <div className="cap-card-head">
                      <span className={`seal cap-card-seal ${item.enabled ? "lit" : ""}`} aria-hidden="true">
                        {item.seal}
                      </span>
                      <div className="cap-card-titles">
                        <strong>{item.title}</strong>
                        {item.slug !== item.title && <span className="cap-card-slug mono">{item.slug}</span>}
                      </div>
                      <span className={`cap-status-badge ${item.statusTone}`}>{item.statusLabel}</span>
                    </div>
                    <p className="cap-card-desc" title={item.description}>
                      {item.description}
                    </p>
                    <footer className="cap-card-foot">
                      <span className="cap-card-tags">
                        <span className="chip">{item.scopeLabel}</span>
                        {item.meta && <span className="muted">{item.meta}</span>}
                      </span>
                      <button
                        type="button"
                        className="button outline small"
                        onClick={() => switchTab(item.kind)}
                      >
                        {t("cap.manage")}
                      </button>
                    </footer>
                  </article>
                ))}
              </div>
            )}
          </div>
        )}

        {tab === "plugins" && (
          <div className="cap-subpage">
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
        )}

        {tab === "skills" && (
          <div className="cap-subpage">
            <Suspense fallback={<div className="viewer-placeholder muted">…</div>}>
              <SkillsPage embedded onChanged={handleChanged} />
            </Suspense>
          </div>
        )}

        {tab === "mcp" && settings && (
          <div className="cap-subpage">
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
        )}
      </div>
    </div>
  );
}
