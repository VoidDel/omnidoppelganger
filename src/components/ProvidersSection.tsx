import { useEffect, useMemo, useRef, useState } from "react";
import { useI18n } from "../i18n";
import { api } from "../lib/api";
import { CLI_INFO, cliOf, isAcpProvider, isProviderKeyed, setUp } from "../lib/providers";
import type {
  KeyStatus,
  KimiOAuthStart,
  KimiRegion,
  Provider,
  ProviderKind,
  RawListedModel,
  Settings,
  SettingsView,
} from "../lib/types";
import { Combo } from "./Combo";
import { ConfirmBubble } from "./ConfirmBubble";
import { Info } from "./Hint";
import { Icon } from "./Icon";

const NO_KEY: KeyStatus = { source: "none", preview: null, plaintext: false };

export type AddedProvider = { id: string; view: SettingsView } | null;

type ProviderCategory = "cloud" | "cli" | "local";

function categoryOf(item: { id?: string; kind?: string; protocol?: Provider["protocol"] }): ProviderCategory {
  if (cliOf(item) !== null || isAcpProvider(item)) return "cli";
  const k = item.kind ?? item.id ?? "";
  if (k === "ollama" || k === "magpie" || k === "cpa") return "local";
  return "cloud";
}

function protocolTagOf(item: { id?: string; kind?: string; protocol?: Provider["protocol"] }): string {
  const cli = cliOf(item);
  if (cli) return CLI_INFO[cli].bin;
  if (item.protocol === "acp") return "ACP";
  if (item.protocol === "anthropic") return "Anthropic";
  if (item.protocol === "responses") return "Responses";
  if (item.protocol === "gemini") return "Gemini";
  const k = item.kind ?? item.id ?? "";
  if (k === "ollama" || k === "magpie" || k === "cpa") return "Local";
  return "OpenAI";
}

function sealOf(item: { id?: string; kind?: string; name: string; protocol?: Provider["protocol"] }, enMode: boolean): string {
  const cat = categoryOf(item);
  if (cat === "cli") return enMode ? "CL" : "器";
  if (cat === "local") return enMode ? "LO" : "本";
  const ch = item.name.trim()[0]?.toUpperCase();
  return ch && /[A-Z0-9]/.test(ch) ? ch : enMode ? "AI" : "宗";
}

function KeyLine({ provider, status }: { provider: { key_env: string | null; protocol?: Provider["protocol"] }; status: KeyStatus }) {
  const cli = cliOf(provider);
  const cliBin = cli ? CLI_INFO[cli].bin : null;
  return (
    <>
      {status.source === "saved" && <span className="muted">{status.plaintext ? "密钥存在本机的明文文件里，只显示开头和结尾" : "密钥已存进系统凭据管理器，只显示开头和结尾"}</span>}
      {status.source === "env" && <span className="muted">正在用环境变量 {provider.key_env} 里的密钥</span>}
      {status.source === "cli" && <span className="muted">复用本机 {cliBin ?? "CLI"} 登录凭据（无需 API 密钥）</span>}
      {status.source === "oauth" && <span className="muted">已通过 Kimi OAuth 账号登录（自动刷新令牌）</span>}
      {status.source === "none" && (
        <span className="muted">
          {cliBin
            ? `未检测到本机 ${cliBin} CLI，请先安装并在终端运行 ${cliBin} 完成登录`
            : `还没有密钥${provider.key_env ? `，也可以在启动前设置环境变量 ${provider.key_env}` : ""}`}
        </span>
      )}
      {status.preview && <span className="mono">{status.preview}</span>}
    </>
  );
}

/**
 * Whether the first provider of `kind` is not set up yet (no key, no address, not the default, not named), so that
 * adding one of the kind puts that one in the list rather than another beside it. As the core decides it.
 */
function firstFree(view: SettingsView, kind: string): boolean {
  const { settings } = view;
  return (
    (view.keys[kind] ?? NO_KEY).source === "none" &&
    !settings.base_urls[kind] &&
    settings.provider !== kind &&
    !settings.provider_names[kind]
  );
}

interface KeyDialogProps {
  /** The provider whose name, key and address are set; null to add one. */
  provider: Provider | null;
  /** Optional pre-selected provider kind id when adding from the quick-add catalog. */
  initialKind?: string;
  view: SettingsView;
  onSavePatch: (patch: Partial<Settings>, baseOverride?: Settings) => unknown;
  onSaveKey: (provider: string, key: string) => unknown;
  onAdd: (kind: string, name: string) => Promise<AddedProvider>;
  onRefresh: () => void;
  onClose: () => void;
}

/**
 * The modal for adding or editing a provider: visual kind picker when adding, show/hide API key toggle,
 * Kimi OAuth login flow, and preset/custom endpoint selector.
 */
function KeyDialog({ provider, initialKind, view, onSavePatch, onSaveKey, onAdd, onRefresh, onClose }: KeyDialogProps) {
  const { t } = useI18n();
  const dialog = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    dialog.current?.showModal();
    dialog.current?.querySelector<HTMLInputElement>("#key-value")?.focus();
  }, []);

  const { settings } = view;
  const [picked, setPicked] = useState(provider?.kind ?? initialKind ?? view.kinds[0]?.id ?? "");
  const [kindCat, setKindCat] = useState<"all" | ProviderCategory>(() => {
    if (!initialKind) return "all";
    const found = view.kinds.find((k) => k.id === initialKind);
    return found ? categoryOf(found) : "all";
  });
  const kind = view.kinds.find((one) => one.id === (provider?.kind ?? picked));
  const [name, setName] = useState(provider?.name ?? "");
  const [key, setKey] = useState("");
  const [showKey, setShowKey] = useState(false);
  const [address, setAddress] = useState(provider ? (settings.base_urls[provider.id] ?? "") : "");
  const [wrong, setWrong] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [kimiRegion, setKimiRegion] = useState<KimiRegion>(() =>
    (provider ? (settings.base_urls[provider.id] ?? "") : "").includes(".ai") ? "global" : "mainland-cn",
  );
  const [oauthFlow, setOauthFlow] = useState<KimiOAuthStart | null>(null);
  const [oauthBusy, setOauthBusy] = useState(false);
  const [oauthMsg, setOauthMsg] = useState<string | null>(null);
  const activeFlowRef = useRef<string | null>(null);
  activeFlowRef.current = oauthFlow?.flow_id ?? null;

  useEffect(() => {
    return () => {
      if (activeFlowRef.current) {
        void api.kimiOAuthCancel(activeFlowRef.current);
      }
    };
  }, []);

  useEffect(() => {
    if (!oauthFlow) return;
    let cancelled = false;
    let timer: number | undefined;
    const schedule = (delaySec: number) => {
      timer = window.setTimeout(async () => {
        if (cancelled) return;
        try {
          const res = await api.kimiOAuthPoll(oauthFlow.flow_id);
          if (cancelled) return;
          if (res.authenticated) {
            setOauthFlow(null);
            setOauthMsg(res.nickname ? `已登录 Kimi 账号：${res.nickname}` : "Kimi OAuth 登录成功");
            onRefresh();
            onClose();
            return;
          }
          if (res.ended) {
            setOauthFlow(null);
            setWrong(
              res.ended === "expired"
                ? "授权码已过期，请重新点击登录。"
                : res.ended === "denied"
                  ? "已在浏览器中取消 Kimi 授权。"
                  : null,
            );
            return;
          }
          schedule(Math.max(res.interval || oauthFlow.interval || 5, 2));
        } catch (err) {
          if (!cancelled) {
            setOauthFlow(null);
            setWrong(String(err));
          }
        }
      }, delaySec * 1000);
    };
    schedule(Math.max(oauthFlow.interval || 5, 2));
    return () => {
      cancelled = true;
      if (timer !== undefined) window.clearTimeout(timer);
    };
  }, [oauthFlow, onRefresh, onClose]);

  const visibleKinds = useMemo(() => {
    if (kindCat === "all") return view.kinds;
    return view.kinds.filter((k) => categoryOf(k) === kindCat);
  }, [view.kinds, kindCat]);

  if (!kind) return null;
  const target = provider?.id ?? (firstFree(view, kind.id) ? kind.id : null);
  const status = target ? (view.keys[target] ?? NO_KEY) : NO_KEY;
  const cli = cliOf(kind);
  const isCli = cli !== null;
  const isKimi = kind.id === "moonshot";
  const isLocalGateway = kind.id === "magpie" || kind.id === "cpa" || kind.id === "ollama";
  const takesAddress = target !== "anthropic" && !isCli;

  const startKimiOAuth = async () => {
    setWrong(null);
    setOauthMsg(null);
    setOauthBusy(true);
    try {
      const started = await api.kimiOAuthStart(kimiRegion, provider?.id ?? null, name.trim() || null);
      setOauthFlow(started);
      void api.openExternal(started.verification_uri).catch(() => {
        window.open(started.verification_uri, "_blank", "noopener,noreferrer");
      });
    } catch (err) {
      setWrong(String(err));
    } finally {
      setOauthBusy(false);
    }
  };

  const cancelKimiOAuth = async () => {
    const id = oauthFlow?.flow_id ?? null;
    setOauthFlow(null);
    if (id) {
      await api.kimiOAuthCancel(id).catch(() => {});
    }
  };

  const logoutKimiOAuth = async () => {
    if (!target) return;
    setOauthBusy(true);
    setWrong(null);
    try {
      await api.kimiOAuthLogout(target);
      onRefresh();
    } catch (err) {
      setWrong(String(err));
    } finally {
      setOauthBusy(false);
    }
  };

  const save = async () => {
    const url = takesAddress ? address.trim() : "";
    if (!isCli && !isLocalGateway && !key.trim() && status.source === "none") return setWrong("先把密钥粘贴进来。");
    if (cli && status.source === "none")
      return setWrong(`未检测到本机 ${CLI_INFO[cli].bin} CLI，请先安装并在终端运行 ${CLI_INFO[cli].bin} 完成登录。`);
    if (takesAddress && !kind.base_url && !url) return setWrong("这个宗门没有默认的接口地址，要填上。");
    setBusy(true);
    let id = provider?.id;
    let base = settings;
    if (!id) {
      const added = await onAdd(kind.id, name.trim());
      if (!added) return setBusy(false);
      ({ id } = added);
      base = added.view.settings;
    }
    if (key.trim()) await onSaveKey(id, key);
    const { [id]: _url, ...otherUrls } = base.base_urls;
    const { [id]: _name, ...otherNames } = base.provider_names;
    const renamed = provider && name.trim() && name.trim() !== provider.name;
    const names = renamed
      ? name.trim() === kind.name && id === kind.id
        ? otherNames
        : { ...otherNames, [id]: name.trim() }
      : base.provider_names;
    const effectiveUrl = url || (isLocalGateway && !key.trim() && status.source === "none" ? kind.base_url : "");
    const urls = effectiveUrl ? { ...otherUrls, [id]: effectiveUrl } : otherUrls;
    if (effectiveUrl !== (base.base_urls[id] ?? "") || names !== base.provider_names) {
      await onSavePatch({ base_urls: urls, provider_names: names }, id === provider?.id ? undefined : base);
    }
    setBusy(false);
    onClose();
  };

  return (
    <dialog ref={dialog} className="dialog form-dialog sect-dialog" aria-labelledby="key-dialog-title" onClose={onClose}>
      <form
        method="dialog"
        onSubmit={(event) => {
          event.preventDefault();
          void save();
        }}
      >
        <div className="form-dialog-head">
          <h2 id="key-dialog-title">{provider ? t("sect.editTitle", { name: provider.name }) : t("sect.addBtn")}</h2>
          <span className="spacer" />
          <button type="button" className="icon-button small" aria-label={t("remote.closeBtn")} onClick={onClose}>
            <Icon name="x-lg" size={14} />
          </button>
        </div>

        <div className="form-dialog-body sect-dialog-body">
          {!provider && (
            <div className="field">
              <div className="sect-picker-head">
                <span className="field-label">{t("sect.pickKind")}</span>
                <div className="cap-seg" role="group">
                  {(
                    [
                      ["all", t("sect.catAll")],
                      ["cloud", t("sect.catCloud")],
                      ["cli", t("sect.catCli")],
                      ["local", t("sect.catLocal")],
                    ] as const
                  ).map(([id, label]) => (
                    <button
                      key={id}
                      type="button"
                      className={`cap-seg-btn ${kindCat === id ? "active" : ""}`}
                      onClick={() => setKindCat(id)}
                    >
                      {label}
                    </button>
                  ))}
                </div>
              </div>
              <div className="sect-kind-grid" role="radiogroup" aria-label="哪种宗门">
                {visibleKinds.map((one) => {
                  const selected = one.id === picked;
                  const alreadyAdded = !firstFree(view, one.id);
                  return (
                    <button
                      key={one.id}
                      type="button"
                      role="radio"
                      aria-checked={selected}
                      className={`sect-kind-tile ${selected ? "selected" : ""}`}
                      onClick={() => {
                        setPicked(one.id);
                        setAddress("");
                        setWrong(null);
                      }}
                    >
                      <span className="sect-kind-name">{one.name}</span>
                      <span className="sect-kind-meta">
                        <span className="sect-proto-tag mono">{protocolTagOf(one)}</span>
                        {alreadyAdded && <span className="sect-added-dot">{t("sect.badgeAdded")}</span>}
                      </span>
                    </button>
                  );
                })}
              </div>
            </div>
          )}

          <div className="field">
            <div className="label-line">
              <label htmlFor="key-name">名字</label>
              <Info>
                在宗门列表和心法菜单里显示的名字。同一种宗门加了几个时，靠它分清；不填就用「{kind.name}」
                {target === kind.id ? "" : "加上编号"}。
              </Info>
            </div>
            <input
              id="key-name"
              className="input"
              placeholder={kind.name}
              value={name}
              onChange={(event) => setName(event.target.value)}
            />
          </div>

          {isKimi && (
            <div className="field">
              <div className="label-line">
                <label htmlFor="kimi-oauth-region">Kimi 账号 OAuth 登录（免填 API 密钥，支持自动刷新与订阅额度）</label>
              </div>
              <div className="inline">
                <Combo
                  id="kimi-oauth-region"
                  value={kimiRegion}
                  options={[
                    { value: "mainland-cn", text: "中国大陆站", note: "kimi.com" },
                    { value: "global", text: "国际站", note: "kimi.ai" },
                  ]}
                  editable={false}
                  onSave={(v) => setKimiRegion(v === "global" ? "global" : "mainland-cn")}
                />
                {!oauthFlow ? (
                  <button
                    type="button"
                    className="button primary compact"
                    disabled={oauthBusy || busy}
                    onClick={() => void startKimiOAuth()}
                  >
                    {oauthBusy ? "请求授权中…" : status.source === "oauth" ? "重新 OAuth 登录" : "OAuth 账号登录"}
                  </button>
                ) : (
                  <button type="button" className="button text compact" onClick={() => void cancelKimiOAuth()}>
                    取消授权
                  </button>
                )}
                {status.source === "oauth" && !oauthFlow && (
                  <button
                    type="button"
                    className="button text compact"
                    disabled={oauthBusy}
                    onClick={() => void logoutKimiOAuth()}
                  >
                    退出登录
                  </button>
                )}
              </div>
              {oauthFlow && (
                <div className="hint" role="status">
                  <span>
                    设备验证码：<strong className="mono">{oauthFlow.user_code}</strong>{" "}
                  </span>
                  <button
                    type="button"
                    className="inline-link"
                    onClick={() =>
                      void api.openExternal(oauthFlow.verification_uri).catch(() => {
                        window.open(oauthFlow.verification_uri, "_blank", "noopener,noreferrer");
                      })
                    }
                  >
                    打开浏览器授权
                  </button>
                  <span className="muted">（等待浏览器确认授权…）</span>
                </div>
              )}
              {oauthMsg && <p className="hint">{oauthMsg}</p>}
            </div>
          )}

          <div className="field">
            {!isCli && (
              <>
                <label htmlFor="key-value">
                  {status.source === "saved"
                    ? "换一个密钥（不换就留空）"
                    : isKimi
                      ? "或使用 API 密钥（可选）"
                      : isLocalGateway
                        ? "API 密钥（可选，本机服务默认免密）"
                        : "API 密钥"}
                </label>
                <div className="sect-key-input-wrap">
                  <input
                    id="key-value"
                    className="input mono"
                    type={showKey ? "text" : "password"}
                    autoComplete="off"
                    autoFocus
                    placeholder={isLocalGateway ? "留空即可；若开启了鉴权再填写" : "粘贴密钥"}
                    value={key}
                    onChange={(event) => setKey(event.target.value)}
                  />
                  <button
                    type="button"
                    className="icon-button small sect-eye-btn"
                    title={showKey ? t("sect.hideKey") : t("sect.showKey")}
                    aria-label={showKey ? t("sect.hideKey") : t("sect.showKey")}
                    onClick={() => setShowKey((v) => !v)}
                  >
                    <Icon name={showKey ? "eye-slash" : "eye"} size={14} />
                  </button>
                </div>
              </>
            )}
            <p className="hint key-line">
              <KeyLine provider={{ ...kind, key_env: target === kind.id ? kind.key_env : null }} status={status} />
            </p>
          </div>

          {takesAddress && (
            <div className="field">
              <label htmlFor="key-address">{kind.base_url ? "接口地址（留空用默认）" : "接口地址（必填）"}</label>
              {kind.other_urls.length > 0 ? (
                <Combo
                  id="key-address"
                  value={address}
                  options={[
                    ...(kind.base_url ? [{ value: kind.base_url, text: kind.base_url, note: "默认" }] : []),
                    ...kind.other_urls.map(([url, what]) => ({ value: url, text: url, note: what })),
                  ]}
                  editable={true}
                  mono
                  placeholder={
                    kind.base_url || (kind.protocol === "anthropic" ? "https://example.com/anthropic" : "https://example.com/v1")
                  }
                  onSave={(v) => setAddress(v)}
                  onDraftChange={(v) => setAddress(v)}
                />
              ) : (
                <input
                  id="key-address"
                  className="input mono"
                  placeholder={
                    kind.base_url || (kind.protocol === "anthropic" ? "https://example.com/anthropic" : "https://example.com/v1")
                  }
                  value={address}
                  onChange={(event) => setAddress(event.target.value)}
                />
              )}
              {kind.protocol === "anthropic" && !kind.base_url && (
                <p className="hint">填到 /v1 之前为止，请求会发到「地址/v1/messages」，和 ANTHROPIC_BASE_URL 的写法一样。</p>
              )}
            </div>
          )}

          {wrong && (
            <p className="hint failed" role="alert">
              {wrong}
            </p>
          )}
        </div>

        <div className="form-dialog-foot">
          <button type="button" className="button text" onClick={onClose}>
            {t("sect.cancelBtn")}
          </button>
          <button type="submit" className="button primary" disabled={busy}>
            {t("sect.saveBtn")}
          </button>
        </div>
      </form>
    </dialog>
  );
}

export interface ProvidersSectionProps {
  view: SettingsView;
  listModels: (provider: string) => Promise<RawListedModel[]>;
  onSavePatch: (patch: Partial<Settings>, baseOverride?: Settings) => unknown;
  onSaveKey: (provider: string, key: string) => unknown;
  onAdd: (kind: string, name: string) => Promise<AddedProvider>;
  onRemove: (provider: string) => unknown;
  onRefresh: () => void;
}

/**
 * Kettu-inspired provider card grid with category filter, 1-click connection test, 1-click Set as Default,
 * and a quick-add catalog of unconfigured provider kinds.
 */
export function ProvidersSection({
  view,
  listModels,
  onSavePatch,
  onSaveKey,
  onAdd,
  onRemove,
  onRefresh,
}: ProvidersSectionProps) {
  const { locale, t } = useI18n();
  const enMode = locale === "en";
  const { settings } = view;
  const [editing, setEditing] = useState<{ mode: "new"; kind?: string } | { mode: "edit"; id: string } | null>(null);
  const [removing, setRemoving] = useState<string | null>(null);
  const [catFilter, setCatFilter] = useState<"all" | ProviderCategory>("all");
  const [catalogExpanded, setCatalogExpanded] = useState(false);
  const [testingId, setTestingId] = useState<string | null>(null);
  const [testResults, setTestResults] = useState<Record<string, { ok: boolean; text: string }>>({});

  const statusOf = (provider: Provider) => view.keys[provider.id] ?? NO_KEY;
  const listed = setUp(view);

  const enabledCount = useMemo(
    () =>
      listed.filter(
        (p) => p.id === settings.provider || !(settings.disabled_providers ?? []).includes(p.id),
      ).length,
    [listed, settings.provider, settings.disabled_providers],
  );

  const availableCategories = useMemo(() => {
    const set = new Set<ProviderCategory>(listed.map((p) => categoryOf(p)));
    return set;
  }, [listed]);

  const filteredListed = useMemo(() => {
    const rows = catFilter === "all" ? listed : listed.filter((p) => categoryOf(p) === catFilter);
    return [...rows].sort((a, b) => {
      if (a.id === settings.provider) return -1;
      if (b.id === settings.provider) return 1;
      const aOn = !(settings.disabled_providers ?? []).includes(a.id);
      const bOn = !(settings.disabled_providers ?? []).includes(b.id);
      if (aOn !== bOn) return aOn ? -1 : 1;
      return 0;
    });
  }, [listed, catFilter, settings.provider, settings.disabled_providers]);

  const unconfiguredKinds = useMemo<ProviderKind[]>(() => {
    return view.kinds.filter((k) => firstFree(view, k.id));
  }, [view]);

  const shownCatalog = catalogExpanded ? unconfiguredKinds : unconfiguredKinds.slice(0, 6);

  const remove = async (provider: Provider) => {
    setRemoving(null);
    await onRemove(provider.id);
  };

  const toggle = (provider: Provider, on: boolean) => {
    const current = settings.disabled_providers ?? [];
    const next = on ? current.filter((id) => id !== provider.id) : current.includes(provider.id) ? current : [...current, provider.id];
    void onSavePatch({ disabled_providers: next });
  };

  const setAsDefault = (provider: Provider) => {
    const nextModel = provider.models[0]?.[0] ?? settings.model;
    const disabled = (settings.disabled_providers ?? []).filter((id) => id !== provider.id);
    void onSavePatch({ provider: provider.id, model: nextModel, disabled_providers: disabled });
  };

  const testProvider = async (provider: Provider) => {
    if (testingId) return;
    setTestingId(provider.id);
    try {
      const models = await listModels(provider.id);
      setTestResults((prev) => ({
        ...prev,
        [provider.id]: {
          ok: true,
          text: models.length > 0 ? t("sect.testOk", { count: models.length }) : t("sect.testOkEmpty"),
        },
      }));
    } catch (err) {
      setTestResults((prev) => ({
        ...prev,
        [provider.id]: {
          ok: false,
          text: err instanceof Error ? err.message : String(err),
        },
      }));
    } finally {
      setTestingId(null);
    }
  };

  const kindBadge = (k: ProviderKind): string | null => {
    if (k.id === "moonshot") return t("sect.badgeOauth");
    if (categoryOf(k) === "cli") return t("sect.badgeCli");
    if (categoryOf(k) === "local") return t("sect.badgeLocal");
    return null;
  };

  return (
    <section className="sect-section">
      <div className="section-head sect-head">
        <div className="sect-head-left">
          <h2>
            {t("sect.heading")}
            <Info>
              密钥存进系统的凭据管理器（Windows 凭据管理器、macOS 钥匙串、Linux 的 Secret Service），只显示开头和结尾；凭据管理器用不了时，才退回 {view.home} 目录里的明文文件。
            </Info>
          </h2>
          <span className="sect-count-pill mono">
            {t("sect.activeCount", { on: enabledCount, total: listed.length })}
          </span>
        </div>
        <div className="sect-head-right">
          {availableCategories.size > 1 && (
            <div className="cap-seg" role="group" aria-label={t("sect.heading")}>
              {(
                [
                  ["all", t("sect.catAll")],
                  ["cloud", t("sect.catCloud")],
                  ["cli", t("sect.catCli")],
                  ["local", t("sect.catLocal")],
                ] as const
              )
                .filter(([id]) => id === "all" || availableCategories.has(id))
                .map(([id, label]) => (
                  <button
                    key={id}
                    type="button"
                    className={`cap-seg-btn ${catFilter === id ? "active" : ""}`}
                    onClick={() => setCatFilter(id)}
                  >
                    {label}
                  </button>
                ))}
            </div>
          )}
          <button
            type="button"
            className="button primary compact"
            title={t("sect.addBtn")}
            onClick={() => setEditing({ mode: "new" })}
          >
            <Icon name="plus-lg" size={13} />
            {t("sect.addBtn")}
          </button>
        </div>
      </div>

      <ul className="sect-grid">
        {filteredListed.map((provider) => {
          const status = statusOf(provider);
          const cli = cliOf(provider);
          const isDefault = provider.id === settings.provider;
          const enabled = isDefault || !(settings.disabled_providers ?? []).includes(provider.id);
          const ready = isProviderKeyed(provider.id, view.providers, view.keys);
          const address = settings.base_urls[provider.id];
          const removable =
            status.source === "saved" ||
            status.source === "oauth" ||
            !!address ||
            provider.id !== provider.kind ||
            !!settings.provider_names[provider.id];
          const presetLabel = address
            ? address === provider.base_url
              ? "默认地址"
              : (provider.other_urls.find(([u]) => u === address)?.[1] ?? address)
            : provider.base_url
              ? "默认地址"
              : "未填地址";
          const shown = provider.id === "anthropic" || cli ? "" : presetLabel;
          const shownIsUrl = shown.startsWith("http://") || shown.startsWith("https://");
          const testRes = testResults[provider.id];
          const isTesting = testingId === provider.id;

          return (
            <li
              key={provider.id}
              className={[
                "sect-card",
                !enabled && "off",
                isDefault && "default",
                enabled && !ready && "missing",
              ]
                .filter(Boolean)
                .join(" ")}
            >
              <div className="sect-card-top">
                <span className={`seal sect-card-seal ${enabled && ready ? "lit" : ""}`} aria-hidden="true">
                  {sealOf(provider, enMode)}
                </span>
                <div className="sect-card-title-wrap">
                  <div className="sect-card-title-row">
                    <strong>{provider.name}</strong>
                    {isDefault && (
                      <span className="chip busy" title={t("settings.defaultAgentHeading")}>
                        {t("sect.defaultBadge")}
                      </span>
                    )}
                    <span className="sect-proto-tag mono">{protocolTagOf(provider)}</span>
                  </div>
                  <div className={`sect-card-auth ${status.source === "none" && !ready ? "missing" : ""}`}>
                    <span
                      className={`sect-lamp ${!enabled ? "off" : ready ? "on" : "missing"}`}
                      aria-hidden="true"
                    />
                    <span className="sect-auth-text">
                      {status.source === "saved" && <span className="mono">{status.preview}</span>}
                      {status.source === "env" && (
                        <>
                          环境变量 <span className="mono">{provider.key_env}</span>
                        </>
                      )}
                      {status.source === "cli" && (
                        <>
                          本机 CLI <span className="mono">{status.preview}</span>
                        </>
                      )}
                      {status.source === "oauth" && (
                        <>
                          OAuth
                          {status.preview ? (
                            <>
                              {" "}
                              · <span className="mono">{status.preview}</span>
                            </>
                          ) : (
                            ""
                          )}
                        </>
                      )}
                      {status.source === "none" &&
                        (cli
                          ? `未装 ${CLI_INFO[cli].bin}`
                          : categoryOf(provider) === "local"
                            ? t("sect.badgeLocal")
                            : "未填密钥")}
                    </span>
                  </div>
                </div>
                <label
                  className="mcp-switch"
                  title={
                    isDefault
                      ? "当前默认宗门不能直接停用；先在下面「默认分身」里换一家再停用"
                      : enabled
                        ? `停用 ${provider.name}：保留密钥或 CLI，不在心法菜单中列出`
                        : `启用 ${provider.name}`
                  }
                >
                  <input
                    type="checkbox"
                    role="switch"
                    checked={enabled}
                    disabled={isDefault}
                    onChange={(event) => toggle(provider, event.target.checked)}
                  />
                  <span className="track" aria-hidden="true" />
                  <span className="sr-only">
                    {enabled ? "停用" : "启用"} {provider.name}
                  </span>
                </label>
              </div>

              {(shown || testRes) && (
                <div className="sect-card-meta">
                  {shown && (
                    <span className={`sect-url-pill ${shownIsUrl ? "mono" : ""}`} title={address || provider.base_url || undefined}>
                      <Icon name="link-45deg" size={12} />
                      <span>{shown}</span>
                    </span>
                  )}
                  {testRes && (
                    <span className={`sect-test-pill ${testRes.ok ? "ok" : "err"}`} title={testRes.text}>
                      {testRes.text}
                    </span>
                  )}
                </div>
              )}

              <div className="sect-card-foot">
                <div className="sect-card-quick">
                  {!isDefault && enabled && ready && (
                    <button
                      type="button"
                      className="sect-text-btn"
                      onClick={() => setAsDefault(provider)}
                    >
                      {t("sect.setDefault")}
                    </button>
                  )}
                  {ready && (
                    <button
                      type="button"
                      className="sect-text-btn"
                      disabled={isTesting || testingId !== null}
                      onClick={() => void testProvider(provider)}
                    >
                      <Icon name="arrow-repeat" size={11} />
                      <span>{isTesting ? t("sect.testingBtn") : t("sect.testBtn")}</span>
                    </button>
                  )}
                </div>
                <div className="sect-card-icons">
                  <button
                    type="button"
                    className="icon-button small"
                    title={`改 ${provider.name} 的密钥或地址`}
                    onClick={() => setEditing({ mode: "edit", id: provider.id })}
                  >
                    <Icon name="pencil" size={14} />
                    <span className="sr-only">改 {provider.name}</span>
                  </button>
                  <span className="bubble-anchor">
                    <button
                      type="button"
                      className="icon-button small danger"
                      disabled={!removable}
                      aria-expanded={removing === provider.id}
                      title={
                        removable
                          ? `删掉 ${provider.name}：存着的密钥、地址和名字`
                          : status.source === "env"
                            ? "密钥来自环境变量，这里删不了"
                            : "没有可删的"
                      }
                      onClick={() => setRemoving(removing === provider.id ? null : provider.id)}
                    >
                      <Icon name="trash3" size={14} />
                      <span className="sr-only">删除 {provider.name}</span>
                    </button>
                    {removing === provider.id && (
                      <ConfirmBubble
                        label={`删掉 ${provider.name}`}
                        confirm="确认删除"
                        onConfirm={() => void remove(provider)}
                        onCancel={() => setRemoving(null)}
                      >
                        <p>{provider.name} 存着的密钥、地址和名字都会删掉。</p>
                      </ConfirmBubble>
                    )}
                  </span>
                </div>
              </div>
            </li>
          );
        })}
      </ul>

      {unconfiguredKinds.length > 0 && (
        <div className="sect-catalog">
          <div className="sect-catalog-head">
            <div>
              <strong className="sect-catalog-title">{t("sect.catalogTitle")}</strong>
              <p className="muted sect-catalog-hint">{t("sect.catalogHint")}</p>
            </div>
            {unconfiguredKinds.length > 6 && (
              <button
                type="button"
                className="button outline small"
                onClick={() => setCatalogExpanded((v) => !v)}
              >
                {catalogExpanded
                  ? t("sect.catalogCollapse")
                  : t("sect.catalogExpand", { count: unconfiguredKinds.length })}
              </button>
            )}
          </div>
          <div className="sect-catalog-grid">
            {shownCatalog.map((k) => {
              const badge = kindBadge(k);
              return (
                <button
                  key={k.id}
                  type="button"
                  className="sect-catalog-tile"
                  onClick={() => setEditing({ mode: "new", kind: k.id })}
                >
                  <span className="seal sect-catalog-seal" aria-hidden="true">
                    {sealOf(k, enMode)}
                  </span>
                  <span className="sect-catalog-copy">
                    <strong>{k.name}</strong>
                    <span className="sect-catalog-sub">
                      <span className="mono">{protocolTagOf(k)}</span>
                      {badge && <span>· {badge}</span>}
                    </span>
                  </span>
                  <Icon name="plus-lg" size={12} />
                </button>
              );
            })}
          </div>
        </div>
      )}

      {editing && (
        <KeyDialog
          provider={
            editing.mode === "edit"
              ? (view.providers.find((provider) => provider.id === editing.id) ?? null)
              : null
          }
          initialKind={editing.mode === "new" ? editing.kind : undefined}
          view={view}
          onSavePatch={onSavePatch}
          onSaveKey={onSaveKey}
          onAdd={onAdd}
          onRefresh={onRefresh}
          onClose={() => setEditing(null)}
        />
      )}
    </section>
  );
}
