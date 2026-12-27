import type { CliBackend, KeyStatus, Provider, SettingsView } from "./types";

export const CLI_INFO: Record<CliBackend, { bin: string; label: string }> = {
  antigravity: { bin: "agy", label: "Antigravity (agy)" },
  codex: { bin: "codex", label: "Codex CLI (codex)" },
  claude_code: { bin: "claude", label: "Claude Code (claude)" },
  cursor: { bin: "cursor-agent", label: "Cursor Agent (cursor-agent)" },
  grok: { bin: "grok", label: "Grok CLI (grok)" },
  opencode: { bin: "opencode", label: "OpenCode (opencode)" },
};

/** Return the local CLI backend of a provider/kind, or null for HTTP API providers. */
export function cliOf(provider?: { protocol?: Provider["protocol"] } | null): CliBackend | null {
  const proto = provider?.protocol;
  return proto && typeof proto === "object" && "cli" in proto ? proto.cli : null;
}

export function isAcpProvider(provider?: { protocol?: Provider["protocol"] } | null): boolean {
  return provider?.protocol === "acp";
}

/**
 * Whether a provider has credentials ready (or needs none, such as local Ollama, Magpie, ACP, or custom endpoints).
 * Shared by both the main session composer and the side conversation (旁聊) composer.
 */
export function isProviderKeyed(
  providerId: string,
  providers: Pick<Provider, "id" | "kind">[],
  keys: Record<string, KeyStatus> | undefined,
): boolean {
  const kind = providers.find((known) => known.id === providerId)?.kind ?? providerId;
  return (
    (keys?.[providerId]?.source ?? "none") !== "none" ||
    kind.startsWith("custom") ||
    kind === "magpie" ||
    kind === "cpa" ||
    kind === "ollama" ||
    kind === "acp"
  );
}

/**
 * Whether a provider is in the list the user keeps: it has a key or an address of its own, or the user added it
 * beside the first of its kind, or new 分身 come from it (so that a missing key shows). These are the 宗门 the
 * settings list and the model menu offers; the other kinds wait to be added.
 */
export function isSetUp(view: SettingsView, provider: Provider): boolean {
  const { settings } = view;
  return (
    provider.protocol === "acp" ||
    (view.keys[provider.id]?.source ?? "none") !== "none" ||
    !!settings.base_urls[provider.id] ||
    provider.id !== provider.kind ||
    provider.id === settings.provider
  );
}

/** The providers in the list the user keeps, in the order the settings give them. */
export function setUp(view: SettingsView): Provider[] {
  return view.providers.filter((provider) => isSetUp(view, provider));
}

/** Whether a set-up provider is switched on and offered in the 默认分身 and 心法 menus. */
export function isProviderEnabled(view: SettingsView, provider: Provider): boolean {
  return (
    isSetUp(view, provider) &&
    (provider.id === view.settings.provider || !(view.settings.disabled_providers ?? []).includes(provider.id))
  );
}

/** Set-up providers that are currently switched on. */
export function enabledProviders(view: SettingsView): Provider[] {
  return view.providers.filter((provider) => isProviderEnabled(view, provider));
}
