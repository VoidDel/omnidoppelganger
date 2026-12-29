// The agent's realm (境界): how hard the model works on each step, named for the stages of cultivation, lowest
// to highest, one for each of the API's five effort levels. Shared by the settings, where the default is set, and
// the composer, where one 分身 is set apart from it.

import { formatMessage, getCurrentLocale, type Locale, type MessageKey } from "../i18n";
import { cliOf } from "./providers";
import type { Provider } from "./types";

export const EFFORT_NAMES: Record<string, string> = { low: "练气", medium: "筑基", high: "金丹", xhigh: "元婴", max: "化神" };

/** What each realm is for, in a few words. */
export const EFFORT_HINTS: Record<string, string> = {
  low: "推演最浅，最快最省，适合查找、小改",
  medium: "稍作推演，日常的活",
  high: "推演得深，多数编码任务用这一档",
  xhigh: "推演更深，难题、大改动",
  max: "推演到底，最慢最费灵石",
};

const KNOWN_EFFORTS = new Set(["low", "medium", "high", "xhigh", "max"]);

export function effortName(level: string, locale: Locale = getCurrentLocale()): string {
  if (!KNOWN_EFFORTS.has(level)) return level;
  return formatMessage(locale, `effort.${level}.name` as MessageKey);
}

export function effortHint(level: string, locale: Locale = getCurrentLocale()): string | undefined {
  if (!KNOWN_EFFORTS.has(level)) return undefined;
  return formatMessage(locale, `effort.${level}.hint` as MessageKey);
}

/** How a provider's effort setting lands, for a note under the realms. */
export function effortNote(provider: Provider | undefined, locale: Locale = getCurrentLocale()): string {
  if (!provider || provider.protocol === "anthropic" || provider.protocol === "gemini" || provider.protocol === "responses") return "";
  const cli = cliOf(provider);
  if (cli) {
    switch (cli) {
      case "antigravity":
        return locale === "en"
          ? "Antigravity maps your effort level to the highest supported reasoning tier of the chosen model."
          : locale === "zh-plain"
            ? "Antigravity 会按当前模型支持的推理档位自动匹配（超出上限时回落至最高支持档）。"
            : "Antigravity 会按当前心法支持的思考档位自动对应模型版本（超出上限时自动落在最高支持档）。";
      case "claude_code":
        return "";
      case "codex":
        return locale === "en"
          ? "Codex CLI supports up to xhigh; max maps to xhigh."
          : locale === "zh-plain"
            ? "Codex CLI 最高支持高强（xhigh），极限档按高强处理。"
            : "Codex CLI 最高到元婴（xhigh），化神按元婴算。";
      case "cursor":
      case "grok":
      case "opencode":
        return locale === "en"
          ? "This CLI does not take a separate effort flag and runs with the model's default reasoning depth."
          : locale === "zh-plain"
            ? "此 CLI 暂不支持单独传入推理强度，将按所选模型的默认思考深度运行。"
            : "这个 CLI 暂不单独传境界参数，按所选心法的默认思考深度运行。";
    }
  }
  if (typeof provider.protocol !== "object" || !("chat" in provider.protocol)) return "";
  switch (provider.protocol.chat) {
    case "deep_seek":
      return locale === "en"
        ? "DeepSeek maps effort to 3 tiers: low, high, and max."
        : locale === "zh-plain"
          ? "DeepSeek 仅支持极速、深入、极限三档：标准与高强按深入处理。"
          : "DeepSeek 只分低、高、极三档：筑基和元婴按金丹算。";
    case "kimi":
    case "glm":
      return locale === "en"
        ? `${provider.name} maps effort to 3 tiers: low, high, and max.`
        : locale === "zh-plain"
          ? `${provider.name} 仅支持低、高、极三档：标准按深入处理，高强按极限处理。`
          : `${provider.name} 只分低、高、极三档：筑基按金丹算，元婴按化神算。`;
    default:
      return locale === "en"
        ? "This provider may not accept an effort parameter, so it uses its default reasoning depth."
        : locale === "zh-plain"
          ? "此服务未必支持推理强度参数，因此不发送，按服务端默认配置运行。"
          : "这个服务不一定认境界，所以不发送，按服务自己的默认推演。";
  }
}
