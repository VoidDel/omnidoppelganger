import "../styles/composer.css";
import { type CSSProperties, useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import { type MessageKey, formatMessage, getCurrentLocale, useI18n } from "../i18n";
import { api } from "../lib/api";
import { effortHint, effortName, effortNote } from "../lib/efforts";
import { launchFrom } from "../lib/flight";
import { type Usage, documentLabel, fileSize, shortCount } from "../lib/fold";
import { allTokens, cooldownRemainingMs, findModelUsage, formatCooldown, formatResetIn, quotaGroupForModel, quotaWindowLabel, todayTokens, useModelUsage, useProviderQuota } from "../lib/modelUsage";
import { modeHintFor, modesFor, nextMode } from "../lib/modes";
import {
  IMAGE_MAX_BYTES,
  imageExtensionOf,
  prepareImage,
  prepareImageFromBase64,
} from "../lib/imageWork";
import { type PasteKind, detectPasteKind, nextPastedFilename, pastedClipboardImages, shouldCollapsePaste } from "../lib/paste";
import { estimateTokensUsd, formatUsd } from "../lib/pricing";
import { CLI_INFO, cliOf } from "../lib/providers";
import { type Offer, type SlashChoice, type SlashCommand, completion, offers, parse } from "../lib/slash";
import type { FoundFile, Image, Mode, Picked, Provider, RawListedModel, Status } from "../lib/types";
import { Mark } from "./Backdrop";
import { Icon } from "./Icon";
import { Light } from "./Light";
import { PasteViewer } from "./PasteViewer";
import { CHECK, LIMITS, ModePicker, ModelList, Popup } from "./Pickers";
import { Viewer, imageSource } from "./Viewer";

// What a message may carry, as the core checks it: these formats, this many, this large.
const IMAGES_PER_MESSAGE = 8;
const FILES_PER_MESSAGE = 10;

/** An image waiting in the composer, optionally carrying thumbnail, disk path, scaling info, or animated GIF state. */
export type PendingImage = Image & {
  name?: string;
  path?: string;
  thumb?: string | null;
  bytes?: number;
  scaled?: { width: number; height: number } | null;
  animated?: boolean;
};

/** A file waiting to be sent with the message. */
export type Pending = Extract<Picked, { kind: "file" }> & {
  /** Present when this file was created from a collapsed long paste in the composer. */
  pasted?: {
    content: string;
    kind: PasteKind;
    label: string;
    lines: number;
  };
};

export interface ComposerQuote {
  id: string;
  label: string;
  meta?: string;
  content: string;
}

export type ComposerQuoteInput = Omit<ComposerQuote, "id">;

export interface StructuredQuote {
  kind: "job" | "terminal" | "code" | "diff";
  path?: string;
  lineRange?: [number, number];
  language?: string | null;
  stage?: "unstaged" | "staged" | "commit";
  commit?: string | null;
  added?: number;
  removed?: number;
  jobId?: string;
  command?: string;
  content: string;
}

export type QuotePayload = StructuredQuote | ComposerQuoteInput | string;

export interface ComposerSeed {
  id: number;
  text?: string;
  append?: boolean;
  attachPaths?: string[];
  attachImages?: Image[];
  quote?: ComposerQuoteInput;
}

export interface ComposerDraft {
  text: string;
  images: PendingImage[];
  files: Pending[];
  quotes?: ComposerQuote[];
}

export type CancelledSuggestionKind = "after_edits" | "after_command" | "plan_mode" | "resume" | "redirect";

export interface CancelledNextStep {
  /** Unique key for the cancelled turn (e.g. turn number) so dismissing hides it only for that turn. */
  key: string;
  /** Predicted next-step intent based on what happened before the user stopped/recalled the agent. */
  kind: CancelledSuggestionKind;
}

const CANCELLED_PROMPT_KEYS: Record<CancelledSuggestionKind, MessageKey> = {
  after_edits: "prompt.cancelledAfterEdits",
  after_command: "prompt.cancelledAfterCommand",
  plan_mode: "prompt.cancelledPlan",
  resume: "prompt.cancelledResume",
  redirect: "prompt.cancelledRedirect",
};

/** Why a path could not be attached, localized via the active i18n dictionary. */
const REFUSAL_KEYS: Record<Extract<Picked, { kind: "refused" }>["why"], MessageKey> = {
  missing: "composer.refuseMissing",
  directory: "composer.refuseDirectory",
  binary: "composer.refuseBinary",
  too_large: "composer.refuseTooLarge",
  image_too_large: "composer.refuseImageTooLarge",
  doc_unreadable: "composer.refuseDocUnreadable",
  doc_locked: "composer.refuseDocLocked",
  doc_no_text: "composer.refuseDocNoText",
  doc_old_format: "composer.refuseDocOldFormat",
};

function refusalMessage(why: Extract<Picked, { kind: "refused" }>["why"], name: string): string {
  return formatMessage(getCurrentLocale(), REFUSAL_KEYS[why], { name });
}

/** A sheet of paper with its corner turned: a file. */
const FILE_ICON = <Icon name="file-earmark-text" size={14} />;

/** A folder icon for attached directories. */
const FOLDER_ICON = <Icon name="folder2" size={14} />;

function pasteIcon(kind: PasteKind) {
  if (kind === "svg") return <Icon name="image" size={14} />;
  if (kind === "markdown") return <Icon name="filetype-md" size={14} />;
  if (kind === "html" || kind === "xml" || kind === "json") return <Icon name="code-slash" size={14} />;
  return FILE_ICON;
}

export interface ComposerProps {
  status: Status;
  /** Every provider this build knows, whether each is in the list the user keeps, and whether each has a key: the 心法 menu offers those in the list. */
  providers: Provider[];
  listed: (provider: string) => boolean;
  keyed: (provider: string) => boolean;
  /** The id of the provider the session is on, which this build may no longer list. */
  providerId: string;
  /** The id of the model the session is on. */
  model: string;
  /** The realm the session works at, whether it was set for it (else it follows the settings), and those there are. */
  effort: string;
  effortSet: boolean;
  efforts: string[];
  onEffort: (effort: string) => void;
  /** Whether the model takes pictures; null when that is not known, in which case they are sent. */
  vision: boolean | null;
  mode: Mode;
  usage: Usage;
  /** Estimated accumulated USD API cost across this session's turns, when known. */
  costUsd?: number | null;
  /** The number of tokens at which the conversation is compacted, the most it can be for this model, and the limit as set. */
  contextLimit: number;
  contextCeiling: number;
  contextSetting: number;
  /** Whether the limit follows each model's own window. */
  contextAuto: boolean;
  /** Set the limit, for every session. */
  onLimit: (limit: number | "auto") => void;
  /** Have the 分身 summarize the conversation now, optionally preserving `focus` topics. */
  onCompact: (focus?: string) => void;
  onModel: (provider: string, model: string) => void;
  listModels: (provider: string) => Promise<RawListedModel[]>;
  /** The last turn in plan mode ended with the 分身's answer: offer to carry it out. */
  planReady: boolean;
  /** Predicted next-step ghost suggestion inside the input box after stopping/recalling the agent ("收回分身"). */
  cancelledNextStep?: CancelledNextStep | null;
  onMode: (mode: Mode) => void;
  /** Switch to `mode`, then tell the 分身 to carry out its plan. */
  onCarryOut: (mode: Mode) => void;
  /** `files`: the paths of the files attached. */
  onSend: (text: string, images: Image[], files: string[]) => void;
  onStop: () => void;
  /** Whether 全权托付 (bypass mode) may be switched on in this composer. */
  trustable?: boolean;
  /** Session id + shared draft map so moving between center chat and side chat keeps typed words and attachments intact. */
  sessionKey?: string;
  /** Session workspace directory for `@` file mention autocomplete and attachment resolution. */
  workspace?: string;
  drafts?: Map<string, ComposerDraft>;
  /** Words, quote chips, or file paths to put in the box (from fork, file tree attach, or code/chat quote); a new `id` applies it. */
  seed: ComposerSeed | null;
  /** Clear `seed` in the parent once consumed so remounting or switching sessions never re-applies a stale seed. */
  onSeedConsumed?: () => void;
  /** The "/" commands the window gives, beside the box's own (心法, 境界, 禁制, 凝练); skills among them. */
  commands: SlashCommand[];
  /** What the empty box says, in place of the main conversation's own words. */
  placeholder?: string;
  /** Whether files dragged onto the window attach to this box (defaults to true). */
  acceptDrops?: boolean;
  /** Side-chat (旁聊) composer: hides slash-command button, mode picker, and context stones. */
  aside?: boolean;
}

/** Detect an active `@file` mention token immediately before `caret` in `text`. */
function findAtMention(text: string, caret: number): { start: number; query: string } | null {
  const before = text.slice(0, caret);
  const match = before.match(/(?:^|[\s([{"'（【，。、；：！？])@([^\s@]*)$/);
  if (!match) return null;
  const query = match[1];
  return { start: caret - query.length - 1, query };
}

/** The order the "/" menu lists the commands in; any not named here (a skill's) come after, as given. */
const COMMAND_ORDER = ["new", "aside", "fork", "compact", "usage", "model", "effort", "mode", "trust", "files", "git", "terminal", "rename", "replay", "export", "init", "review", "plugins", "skills", "mcp", "schedule", "settings"];

/**
 * How full the conversation is, as five 灵石 lit one after another: each stands for a fifth of the room there is
 * before it is summarized. They are jade, turn gold past seven tenths, and cinnabar past nine, where the last one beats.
 */
/** Circular context-usage ring + explicit percentage (or token count for CLI models), replacing vague diamonds. */
function ContextRing({ part, contextTokens, cli }: { part: number; contextTokens: number; cli: boolean }) {
  const full = Math.min(Math.max(part, 0), 1);
  const pct = Math.round(full * 100);
  const tone = !cli && full >= 0.9 ? "hot" : !cli && full >= 0.7 ? "warm" : "";
  const r = 5.5;
  const circ = 2 * Math.PI * r;
  const offset = circ * (1 - (cli ? (contextTokens > 0 ? 0.35 : 0) : full));
  return (
    <span className={`ctx-ring ${full > 0 || contextTokens > 0 ? "used" : ""} ${tone}`} aria-hidden="true">
      <svg width="14" height="14" viewBox="0 0 14 14">
        <circle className="ctx-ring-track" cx="7" cy="7" r={r} fill="none" strokeWidth="1.7" />
        <circle
          className="ctx-ring-fill"
          cx="7"
          cy="7"
          r={r}
          fill="none"
          strokeWidth="1.7"
          strokeDasharray={circ}
          strokeDashoffset={offset}
          strokeLinecap="round"
          transform="rotate(-90 7 7)"
        />
      </svg>
      <span className="ctx-ring-pct mono">{cli ? shortCount(contextTokens) : `${pct}%`}</span>
    </span>
  );
}

const STASH_KEY = "odg.promptStash";

interface StashedPrompt {
  id: string;
  text: string;
  ts: number;
}

function usePromptStash() {
  const [items, setItems] = useState<StashedPrompt[]>(() => {
    try {
      const raw = JSON.parse(localStorage.getItem(STASH_KEY) ?? "[]");
      return Array.isArray(raw)
        ? raw.filter((x): x is StashedPrompt => x && typeof x.id === "string" && typeof x.text === "string")
        : [];
    } catch {
      return [];
    }
  });
  const persist = (next: StashedPrompt[]) => {
    setItems(next);
    try {
      localStorage.setItem(STASH_KEY, JSON.stringify(next));
    } catch {
      // ignore storage errors
    }
  };
  const save = (text: string) => {
    const trimmed = text.trim();
    if (!trimmed) return;
    persist([{ id: `st-${Date.now().toString(36)}`, text: trimmed, ts: Date.now() }, ...items].slice(0, 12));
  };
  const remove = (id: string) => persist(items.filter((x) => x.id !== id));
  return { items, save, remove };
}

/** How tall the box to type in stands with nothing in it, in pixels: as it starts, the least, and where it is kept. */
const BOX = { initial: 54, least: 28, key: "odg.composer" };
/** The most it may be made, or grow to with what is typed: it leaves the conversation most of the window. */
const tallest = () => Math.max(BOX.initial, Math.round(window.innerHeight * 0.55));
const fitBox = (height: number) => Math.round(Math.min(Math.max(height, BOX.least), tallest()));

/** The height the box was last left at. */
function useBoxHeight() {
  const [height, setHeight] = useState(() => {
    try {
      const kept = Number(localStorage.getItem(BOX.key));
      return kept > 0 ? fitBox(kept) : BOX.initial;
    } catch {
      return BOX.initial;
    }
  });
  useEffect(() => {
    try {
      localStorage.setItem(BOX.key, String(height));
    } catch {
      // Storage may be unavailable; the box then starts out as it does the first time.
    }
  }, [height]);
  return [height, setHeight] as const;
}

export function Composer(props: ComposerProps) {
  const uid = useId();
  const inputId = props.aside ? `${uid}-input` : "composer-input";
  const slashMenuId = `${uid}-slash-menu`;
  const atMenuId = `${uid}-at-menu`;
  const { locale, t } = useI18n();
  const { status, providers, listed, keyed, providerId, model, effort, effortSet, efforts, vision, mode, usage, contextLimit, contextCeiling, contextSetting, contextAuto, planReady } = props;
  const { entries: modelUsage, nowMs, refresh: refreshModelUsage, clearCooldown } = useModelUsage(`${status}:${usage.spent.input}:${usage.spent.output}:${providerId}:${model}`);
  const activeModelStat = findModelUsage(modelUsage, providerId, model);
  const activeCooldownMs = cooldownRemainingMs(activeModelStat, nowMs);
  const provider = providers.find((known) => known.id === providerId);
  const isMagpieProvider =
    providerId === "magpie" || providerId.startsWith("magpie:") || providerId.startsWith("magpie-") || providerId.startsWith("magpie_");
  const isKimiProvider =
    keyed(providerId) &&
    (provider?.kind === "moonshot" ||
      providerId === "moonshot" ||
      providerId.startsWith("moonshot:") ||
      providerId.startsWith("moonshot-") ||
      providerId.startsWith("moonshot_"));
  const isAgyProvider = providerId === "antigravity";
  const quotaSource = props.aside
    ? null
    : isMagpieProvider
      ? ({ kind: "magpie", providerId } as const)
      : isKimiProvider
        ? ({ kind: "kimi", providerId } as const)
        : isAgyProvider
          ? ({ kind: "antigravity" } as const)
          : null;
  const agyQuota = useProviderQuota(quotaSource);
  const activeQuotaGroup = quotaSource ? quotaGroupForModel(agyQuota.quota, model) : undefined;
  const { onLimit, onCompact, onModel, onEffort, listModels, onMode, onCarryOut, onSend, onStop, cancelledNextStep, seed, onSeedConsumed, trustable = true, sessionKey, workspace, drafts, commands: given, placeholder, acceptDrops = true, aside = false } = props;
  const cli = cliOf(provider);
  const providerName = provider?.name ?? providerId;
  const limits = [...LIMITS.filter((limit) => limit < contextCeiling), contextCeiling];
  const savedDraft = sessionKey ? drafts?.get(sessionKey) : undefined;
  const [text, setText] = useState(() => savedDraft?.text ?? "");
  const [caret, setCaret] = useState(0);
  const [atItems, setAtItems] = useState<FoundFile[]>([]);
  const [atChosen, setAtChosen] = useState(0);
  const [atDismissed, setAtDismissed] = useState<string | null>(null);
  const [dismissedGhostKey, setDismissedGhostKey] = useState<string | null>(null);
  const atMenuList = useRef<HTMLDivElement>(null);
  const input = useRef<HTMLTextAreaElement>(null);
  // WKWebView can emit compositionend before the Enter that confirms an IME candidate. Keep the guard through
  // that keydown; the timeout also releases it when a candidate was chosen with the pointer instead.
  const imeComposing = useRef(false);
  const imeReset = useRef<number | null>(null);
  useEffect(
    () => () => {
      if (imeReset.current !== null) window.clearTimeout(imeReset.current);
    },
    [],
  );
  const [height, setHeight] = useBoxHeight();
  const [dragging, setDragging] = useState(false);
  const stash = usePromptStash();
  /** Where a drag of the box's top edge began: pointer Y, visible height, content floor, and saved height. */
  const held = useRef<{ y: number; height: number; floor: number; saved: number; grown: boolean } | null>(null);
  // The box is as tall as it was left, and taller while what is typed needs more, up to what leaves the conversation room.
  useLayoutEffect(() => {
    const box = input.current;
    if (!box) return;
    box.style.height = `${height}px`;
    box.style.height = `${Math.min(Math.max(box.scrollHeight, height), tallest())}px`;
  }, [text, height]);
  const [images, setImages] = useState<PendingImage[]>(() => savedDraft?.images ?? []);
  /** Which of the pictures to go with the message is being looked at full size. */
  const [viewing, setViewing] = useState<number | null>(null);
  /** Path of the pasted text/SVG/HTML block currently opened in the preview modal. */
  const [viewingPaste, setViewingPaste] = useState<string | null>(null);
  /** Files to go with the message, each by its path. */
  const [files, setFiles] = useState<Pending[]>(() => savedDraft?.files ?? []);
  /** Quoted snippets (from conversation, code viewer, diff, or terminal) shown as compact blockquote chips. */
  const [quotes, setQuotes] = useState<ComposerQuote[]>(() => savedDraft?.quotes ?? []);
  /** Last attachment highlighted by Backspace in an empty composer (second Backspace deletes it). */
  const [selectedAttachment, setSelectedAttachment] = useState<
    { kind: "image"; index: number } | { kind: "file"; path: string } | { kind: "quote"; id: string } | null
  >(null);
  useEffect(() => {
    if (!sessionKey || !drafts) return;
    if (!text && images.length === 0 && files.length === 0 && quotes.length === 0) drafts.delete(sessionKey);
    else drafts.set(sessionKey, { text, images, files, quotes });
  }, [sessionKey, drafts, text, images, files, quotes]);
  /** Why something was not taken, until the next attempt. */
  const [refused, setRefused] = useState<string | null>(null);
  /** Active `!command` currently executing in the session workspace. */
  const [runningInline, setRunningInline] = useState<string | null>(null);
  /** Files are being dragged over the window: the box shows it will take them. */
  const [dropping, setDropping] = useState(false);
  const busy = status !== "idle";
  const empty = !text.trim() && images.length === 0 && files.length === 0 && quotes.length === 0;
  const sender = useRef<HTMLButtonElement>(null);
  const inlineRaw =
    !aside && sessionKey && text.startsWith("!") && !text.startsWith("!!") && !text.includes("\n")
      ? text.slice(1)
      : null;
  const runInline = (rawCmd: string) => {
    if (!sessionKey || runningInline) return;
    const cmd = rawCmd.trim();
    if (!cmd) {
      setRefused("在 ! 后面输入要在洞府执行的命令，例如 !git status");
      return;
    }
    setRunningInline(cmd);
    setRefused(null);
    setText("");
    api
      .runInlineCommand(sessionKey, cmd)
      .then(
        (res) => {
          const body = res.output.trim() || "（无输出）";
          const statusNote = res.timed_out
            ? "（超时 15s）"
            : res.exit_code !== null && res.exit_code !== 0
              ? `（退出码 ${res.exit_code}）`
              : "";
          const content = `在洞府执行 \`${res.command}\`${statusNote} 的输出：\n\`\`\`text\n${body}\n\`\`\``;
          const lines = res.output ? res.output.trimEnd().split(/\r?\n/).length : 0;
          const meta = res.timed_out
            ? "超时"
            : res.exit_code !== null && res.exit_code !== 0
              ? `退出码 ${res.exit_code}`
              : lines > 0
                ? `${lines} 行`
                : "无输出";
          const shortLabel = `! ${res.command.length > 28 ? `${res.command.slice(0, 28)}…` : res.command}`;
          setQuotes((prev) => [...prev, { id: `cmd-${Date.now()}`, label: shortLabel, meta, content }]);
          requestAnimationFrame(() => input.current?.focus());
        },
        (err) => {
          setText(`!${cmd}`);
          setRefused(t("composer.commandFailed", { detail: String(err) }));
        },
      )
      .finally(() => setRunningInline(null));
  };
  const submit = () => {
    if (inlineRaw !== null && images.length === 0 && files.length === 0 && quotes.length === 0) {
      runInline(inlineRaw);
      return;
    }
    if (empty) return;
    // The token on the button flies to the message's place in the conversation.
    launchFrom(sender.current);
    const quoteBlock = quotes.map((q) => q.content.trim()).filter(Boolean).join("\n\n");
    const combinedText = quoteBlock ? (text.trim() ? `${quoteBlock}\n\n${text}` : quoteBlock) : text;

    const degraded = images.filter((img) => vision === false || img.animated === true);
    const directImages: Image[] = images
      .filter((img) => vision !== false && img.animated !== true)
      .map(({ media_type, data }) => ({ media_type, data }));
    const baseFilePaths = files.map((file) => file.path);
    const needsStaging = degraded.some((img) => !img.path);

    const finishSend = (finalImages: Image[], finalFiles: string[]) => {
      onSend(combinedText, finalImages, finalFiles);
      setText("");
      setImages([]);
      setFiles([]);
      setQuotes([]);
      setSelectedAttachment(null);
      setViewingPaste(null);
      setRefused(null);
    };

    if (!needsStaging) {
      const degradedPaths = degraded.map((img) => img.path!).filter(Boolean);
      finishSend(directImages, [...baseFilePaths, ...degradedPaths]);
      return;
    }

    // Stage clipboard-pasted degraded images (animated GIFs or images on non-vision models) to disk
    // so the agent can inspect them via file path tools without losing frames or being rejected.
    void (async () => {
      const extraPaths: string[] = [];
      const existingNames = new Set(files.map((f) => f.name));
      for (let i = 0; i < degraded.length; i++) {
        const img = degraded[i];
        if (img.path) {
          extraPaths.push(img.path);
          continue;
        }
        const ext = imageExtensionOf(img.media_type);
        const filename = img.name || nextPastedFilename(ext, existingNames);
        existingNames.add(filename);
        try {
          const staged = await api.savePastedBytes(filename, img.data);
          if (staged.kind === "file") {
            extraPaths.push(staged.path);
          } else {
            setRefused(t("composer.imageFallbackFailed", { detail: filename }));
            return;
          }
        } catch (err) {
          setRefused(t("composer.imageFallbackFailed", { detail: String(err) }));
          return;
        }
      }
      finishSend(directImages, [...baseFilePaths, ...extraPaths]);
    })();
  };

  // The "/" commands: the box's own, for what it holds the controls of, and the window's.
  /** Changed to open the 心法 menu, from "/model". */
  const [modelSummon, setModelSummon] = useState(0);
  /** Changed to open the 灵石 / 用量 menu, from "/usage". */
  const [usageSummon, setUsageSummon] = useState(0);
  const localizedModes = modesFor(locale);
  const effortChoices: SlashChoice[] = efforts.map((level) => ({
    value: level,
    label: effortName(level, locale),
    hint: effortHint(level, locale),
  }));
  const modeChoices: SlashChoice[] = localizedModes.map((one) => ({
    value: one.value,
    label: one.name,
    hint: modeHintFor(one.value, cli, locale),
  }));
  const picked = (choices: SlashChoice[], arg: string, what: string) =>
    choices.find((choice) => choice.value === arg.toLowerCase() || choice.label === arg) ?? `没有「${arg}」这一${what}：可选 ${choices.map((choice) => choice.label).join("、")}。`;
  const own: SlashCommand[] = [
    {
      name: "compact",
      label: t("slash.compact.label"),
      aliases: ["凝练", "摘要", "压缩"],
      arg: t("slash.compact.arg"),
      hint: t("slash.compact.hint"),
      unavailable: busy ? t("slash.compact.busy") : usage.context === 0 ? t("slash.compact.empty") : undefined,
      run: (arg) => onCompact(arg.trim() || undefined),
    },
    {
      name: "remember",
      label: t("composer.rememberLabel"),
      aliases: ["记住", "记忆", "识海", "元神殿", "铭碑"],
      arg: t("composer.rememberArg"),
      hint: t("composer.rememberHint"),
      run: (arg) => {
        const raw = arg.trim();
        if (!raw) return t("composer.rememberExample");
        let scope: "global" | "project" = workspace ? "project" : "global";
        let entry = raw;
        const prefix = raw.match(/^(全局|global|元神殿)\s*[:：]\s*(.+)$/i);
        if (prefix) {
          scope = "global";
          entry = prefix[2].trim();
        }
        if (!entry) return t("composer.rememberEmpty");
        void api.appendMemoryEntry(scope, workspace ?? null, entry).then(
          () =>
            setRefused(
              scope === "global"
                ? t("composer.rememberSavedGlobal", { entry })
                : t("composer.rememberSavedProject", { entry }),
            ),
          (err) => setRefused(t("composer.rememberFailed", { detail: String(err) })),
        );
      },
    },
    {
      name: "model",
      label: t("slash.model.label"),
      aliases: ["心法", "功法", "模型"],
      hint: t("slash.model.hint"),
      unavailable: busy ? t("slash.model.busy") : undefined,
      run: () => setModelSummon((count) => count + 1),
    },
    {
      name: "effort",
      label: t("slash.effort.label"),
      aliases: ["境界", "推理强度"],
      hint: t("slash.effort.hint"),
      arg: t("slash.effort.arg"),
      choices: effortChoices,
      run: (arg) => {
        const choice = picked(effortChoices, arg, "档境界");
        if (typeof choice === "string") return choice;
        onEffort(choice.value);
      },
    },
    {
      name: "mode",
      label: t("slash.mode.label"),
      aliases: ["禁制", "权限模式"],
      hint: t("slash.mode.hint"),
      arg: t("slash.mode.arg"),
      choices: modeChoices,
      run: (arg) => {
        const choice = picked(modeChoices, arg, "种禁制");
        if (typeof choice === "string") return choice;
        onMode(choice.value as Mode);
      },
    },
    ...(!given.some((c) => c.name === "usage")
      ? [
          {
            name: "usage",
            label: t("slash.usage.label"),
            aliases: ["用量", "额度", "灵石"],
            hint: t("slash.usage.hint"),
            run: () => {
              refreshModelUsage();
              if (quotaSource) agyQuota.refresh(true);
              setUsageSummon((n) => n + 1);
            },
          },
        ]
      : []),
  ];
  const rank = (command: SlashCommand) => (COMMAND_ORDER.includes(command.name) ? COMMAND_ORDER.indexOf(command.name) : COMMAND_ORDER.length);
  const commands = [...own, ...given.filter((g) => !own.some((o) => o.name === g.name))].sort((a, b) => rank(a) - rank(b));
  /** The text the menu was put away for with Escape: shown again once the text changes. */
  const [dismissed, setDismissed] = useState<string | null>(null);
  /** The menu opened with the "/" button: every command, whatever the box holds, until one is taken or it is put away. */
  const [browsing, setBrowsing] = useState(false);
  const menu = browsing ? offers(commands, "/") : dismissed === text ? [] : offers(commands, text);
  const [chosen, setChosen] = useState(0);
  // What is typed takes over from the button's menu.
  useEffect(() => {
    setChosen(0);
    setBrowsing(false);
  }, [text]);
  const menuList = useRef<HTMLDivElement>(null);
  // Kept in sight as the choice moves. In braces: scrolling now answers with a promise, which an effect must not
  // hand back, or it is taken for the effect's cleanup and called when the choice next changes.
  useEffect(() => {
    menuList.current?.querySelector('[aria-selected="true"]')?.scrollIntoView({ block: "nearest" });
  }, [chosen]);
  /**
   * Do a command with what follows it, and empty the box of the command typed there; or say why it was not done.
   * With `keep`, the box is left as it is: the command came from the button, and what the box holds is not it.
   */
  const perform = (command: SlashCommand, arg: string, keep = false) => {
    if (command.unavailable) return setRefused(command.unavailable);
    const why = command.run(arg);
    if (typeof why === "string") return setRefused(why);
    if (!keep) setText("");
    setRefused(null);
  };
  /** Take an offer: a value is done at once; a command is done, unless it wants something yet to be written, which it is completed to wait for. */
  const accept = (offer: Offer) => {
    if (offer.command.unavailable) return setRefused(offer.command.unavailable);
    if (offer.kind === "choice") return perform(offer.command, offer.choice.value);
    // Opened with the button, the menu is not about what the box holds: the command is taken as if "/" alone were typed.
    const typed = browsing ? parse("/") : parse(text);
    const fromButton = browsing;
    setBrowsing(false);
    const argRequired = !!offer.command.arg && !offer.command.arg.startsWith("[");
    if ((!typed?.named && (argRequired || offer.command.choices)) || (offer.command.choices && !typed?.arg)) {
      setText(completion(offer));
      input.current?.focus();
      return;
    }
    perform(offer.command, typed?.arg ?? "", fromButton);
  };
  /**
   * Attach pasted images: runs Web Worker auto-scaling (≤2000px, ≤3.7 MB), format conversion,
   * 2× WebP thumbnailing, and animated GIF preservation. Non-vision models and animated GIFs
   * still attach with a warning indicator and automatically degrade to file paths on send.
   */
  const attach = async (pasted: File[]) => {
    setRefused(null);
    setSelectedAttachment(null);
    const taken: PendingImage[] = [];
    for (const file of pasted) {
      if (images.length + taken.length >= IMAGES_PER_MESSAGE) {
        setRefused(t("composer.imageLimit", { max: IMAGES_PER_MESSAGE }));
        break;
      }
      try {
        const prepared = await prepareImage(file, file.type);
        taken.push({
          ...prepared.image,
          name: file.name || undefined,
          thumb: prepared.thumb,
          bytes: prepared.bytes,
          scaled: prepared.scaled,
          animated: prepared.animated || undefined,
        });
      } catch (err) {
        const code = err instanceof Error ? err.message : "";
        if (code === "unsupported_type") setRefused(t("composer.imageTypeOnly"));
        else if (code === "image_too_large") setRefused(t("composer.imageMaxSize"));
        else setRefused(t("composer.attachFailed", { detail: String(err) }));
      }
    }
    if (taken.length) setImages((current) => [...current, ...taken].slice(0, IMAGES_PER_MESSAGE));
  };
  const attachPastedText = (pastedText: string) => {
    setRefused(null);
    if (files.length >= FILES_PER_MESSAGE) {
      setRefused(t("composer.fileLimitPaste", { max: FILES_PER_MESSAGE }));
      setText((prev) => prev + pastedText);
      return;
    }
    const detected = detectPasteKind(pastedText);
    const name = nextPastedFilename(
      detected.ext,
      files.map((file) => file.name),
    );
    api.savePastedFile(name, pastedText).then(
      (picked) => {
        if (picked.kind === "file") {
          setFiles((current) => {
            if (current.length >= FILES_PER_MESSAGE) {
              setRefused(t("composer.fileLimitExtra", { max: FILES_PER_MESSAGE }));
              return current;
            }
            return [
              ...current,
              {
                ...picked,
                pasted: { content: pastedText, kind: detected.kind, label: detected.label, lines: detected.lines },
              },
            ];
          });
        } else if (picked.kind === "refused") {
          setRefused(refusalMessage(picked.why, picked.name));
        }
      },
      () => {
        // Fallback when not running in Tauri or temp write fails: never lose the user's pasted text.
        setText((prev) => prev + pastedText);
      },
    );
  };
  const activePaste = viewingPaste ? files.find((file) => file.path === viewingPaste && file.pasted) : undefined;
  /** Take what was picked or dropped: files by their paths, pictures as pictures; say why of whatever is not taken. */
  const take = (paths: string[]) => {
    if (paths.length === 0) return;
    setRefused(null);
    setSelectedAttachment(null);
    api.attachFiles(paths).then(
      async (picked) => {
        const whys: string[] = [];
        const pictures = picked.filter((one) => one.kind === "image");
        const papers: Pending[] = [...picked.filter((one) => one.kind === "file")];
        for (const one of picked) if (one.kind === "refused") whys.push(refusalMessage(one.why, one.name));

        if (pictures.length > 0) {
          const readyImages: PendingImage[] = [];
          for (const pic of pictures) {
            try {
              const prepared = await prepareImageFromBase64(pic.image, { animated: pic.animated });
              readyImages.push({
                ...prepared.image,
                name: pic.name,
                path: pic.path,
                thumb: prepared.thumb,
                bytes: prepared.bytes,
                scaled: prepared.scaled,
                animated: prepared.animated || undefined,
              });
            } catch {
              // If an exotic image format or huge image cannot be transcoded in the WebView,
              // degrade gracefully to a path-only file attachment instead of blocking the user.
              if (pic.path) {
                papers.push({
                  kind: "file",
                  path: pic.path,
                  name: pic.name,
                  bytes: Math.floor((pic.image.data.length * 3) / 4),
                  inline: false,
                });
              } else {
                whys.push(t("composer.imageMaxSize"));
              }
            }
          }
          if (readyImages.length > 0) {
            setImages((current) => {
              if (current.length + readyImages.length > IMAGES_PER_MESSAGE) {
                setRefused(t("composer.imageLimitExtra", { max: IMAGES_PER_MESSAGE }));
              }
              return [...current, ...readyImages].slice(0, IMAGES_PER_MESSAGE);
            });
          }
        }
        if (papers.length > 0)
          setFiles((current) => {
            // The same file picked twice is attached once.
            const fresh = papers.filter((one, at) => !current.some((had) => had.path === one.path) && papers.findIndex((other) => other.path === one.path) === at);
            if (current.length + fresh.length > FILES_PER_MESSAGE) {
              setRefused(t("composer.fileLimitExtra", { max: FILES_PER_MESSAGE }));
            }
            return [...current, ...fresh].slice(0, FILES_PER_MESSAGE);
          });
        if (whys.length > 0) setRefused(whys.join(""));
      },
      (error) => setRefused(t("composer.attachFailed", { detail: String(error) })),
    );
  };
  const taking = useRef(take);
  taking.current = take;
  const lastSeedId = useRef<number | null>(null);
  useEffect(() => {
    if (!seed || lastSeedId.current === seed.id) return;
    lastSeedId.current = seed.id;
    if (seed.attachPaths && seed.attachPaths.length > 0) {
      taking.current(seed.attachPaths);
    }
    if (seed.attachImages && seed.attachImages.length > 0) {
      const incoming = seed.attachImages;
      setImages((current) => {
        if (current.length + incoming.length > IMAGES_PER_MESSAGE) {
          setRefused(t("composer.imageLimitExtra", { max: IMAGES_PER_MESSAGE }));
        }
        return [...current, ...incoming].slice(0, IMAGES_PER_MESSAGE);
      });
    }
    if (seed.quote) {
      const incoming = seed.quote;
      setQuotes((prev) => (prev.some((q) => q.content === incoming.content) ? prev : [...prev, { id: String(seed.id), ...incoming }]));
    }
    if (seed.text !== undefined) {
      const incoming = seed.text;
      setText((prev) => (seed.append && prev.trim() ? `${prev.trimEnd()}\n\n${incoming}` : incoming));
    }
    onSeedConsumed?.();
    requestAnimationFrame(() => input.current?.focus());
  }, [seed, onSeedConsumed, t]);
  // Files dragged from the system onto the window are attached where they are dropped.
  useEffect(() => {
    if (!acceptDrops) {
      setDropping(false);
      return;
    }
    const stop = api.onFilesDragged(({ over, dropped }) => {
      setDropping(over);
      taking.current(dropped);
    });
    return () => {
      stop.then((unlisten) => unlisten()).catch(() => undefined);
    };
  }, [acceptDrops]);
  const atMention = sessionKey && workspace && menu.length === 0 ? findAtMention(text, caret) : null;
  const atKey = atMention ? `${atMention.start}:${atMention.query}` : null;
  const atQuery = atMention?.query;
  const atActive = !!atMention && atDismissed !== atKey;

  useEffect(() => {
    if (!atActive || atQuery === undefined || !sessionKey) {
      setAtItems([]);
      return;
    }
    let cancelled = false;
    const timer = setTimeout(
      () => {
        api.searchWorkspaceFiles(sessionKey, atQuery, 24).then(
          (list) => {
            if (cancelled) return;
            setAtItems(list);
            setAtChosen(0);
          },
          () => {
            if (!cancelled) setAtItems([]);
          },
        );
      },
      atQuery ? 80 : 0,
    );
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [atActive, atQuery, sessionKey]);

  useEffect(() => {
    if (!atActive || atItems.length === 0) return;
    const active = atMenuList.current?.querySelector<HTMLElement>('[aria-selected="true"]');
    active?.scrollIntoView({ block: "nearest" });
  }, [atChosen, atActive, atItems.length]);

  const acceptAt = (file: FoundFile) => {
    if (!atMention) return;
    const replacement = `@${file.path} `;
    const nextText = `${text.slice(0, atMention.start)}${replacement}${text.slice(caret)}`;
    const nextCaret = atMention.start + replacement.length;
    setText(nextText);
    setCaret(nextCaret);
    setAtItems([]);
    setAtDismissed(null);
    if (workspace) {
      const sep = workspace.includes("\\") ? "\\" : "/";
      const abs = `${workspace.replace(/[\\/]+$/, "")}${sep}${file.path.replace(/\//g, sep)}`;
      if (!files.some((item) => item.path === abs)) {
        taking.current([abs]);
      }
    }
    requestAnimationFrame(() => {
      const el = input.current;
      if (el) {
        el.focus();
        el.setSelectionRange(nextCaret, nextCaret);
      }
    });
  };

  return (
    <div className="composer">
      <div className="composer-status" role="status">
        {runningInline && status === "idle" && (
          <>
            <Mark state="working" size={18} />
            <span>
              {t("composer.statusInline")} <code className="mono">!{runningInline}</code>…
            </span>
          </>
        )}
        {status === "running" && (
          <>
            <Mark state="working" size={18} />
            <span>{t("composer.statusRunning")}</span>
          </>
        )}
        {status === "waiting_approval" && (
          <>
            <Mark state="waiting" size={18} />
            <span>{t("composer.statusWaiting")}</span>
          </>
        )}
        {mode === "bypass" && status === "idle" && !planReady && (
          <span className="trusted-note">{t("composer.statusBypass")}</span>
        )}
        {cli && mode !== "bypass" && status === "idle" && !planReady && (
          <span>
            {CLI_INFO[cli].label}：{modeHintFor(mode, cli, locale)}。
          </span>
        )}
        {status === "idle" && planReady && (
          <>
            <span>{t("composer.planReady")}</span>
            {localizedModes.filter((option) => option.value === "edit" || option.value === "auto").map((option) => (
              <button type="button" key={option.value} className="button outline small" onClick={() => onCarryOut(option.value)}>
                {t("composer.carryOutBtn", { mode: option.name })}
              </button>
            ))}
          </>
        )}
      </div>
      {/* The frame carries the light round the box: jade and gold while working, cinnabar and gold in 全权托付, cinnabar held while waiting. */}
      <div className={`composer-frame ${status === "running" ? "working" : status === "waiting_approval" ? "waiting" : ""} ${mode === "bypass" ? "trusted" : ""}`}>
        {status === "running" && <Light aura />}
        <div className={`composer-box ${mode === "bypass" ? "trusted" : ""} ${dropping ? "dropping" : ""}`}>
          {dropping && <div className="drop-note">{t("composer.dropNote")}</div>}
          {/* The box's top edge, to drag: up makes more room to write in, down gives it back to the conversation. */}
          <div
            className={`composer-grip ${dragging ? "dragging" : ""}`}
            role="separator"
            aria-orientation="horizontal"
            aria-label={t("composer.gripAria")}
            aria-valuenow={height}
            tabIndex={0}
            onPointerDown={(event) => {
              event.currentTarget.setPointerCapture(event.pointerId);
              const box = input.current;
              const current = box?.offsetHeight ?? height;
              let content = BOX.least;
              if (box && text.length > 0) {
                const prev = box.style.height;
                box.style.height = "0px";
                content = box.scrollHeight;
                box.style.height = prev;
              }
              const floor = Math.max(BOX.least, Math.min(content, tallest()));
              // From the height the box is seen at, which is more than the one it was left at while what is typed needs more.
              held.current = { y: event.clientY, height: current, floor, saved: height, grown: current > height };
              setDragging(true);
            }}
            onPointerMove={(event) => {
              if (!held.current) return;
              const raw = held.current.height + held.current.y - event.clientY;
              // A box grown by what is typed in it cannot be dragged smaller than that: keep the saved height unchanged.
              if (held.current.grown && raw < held.current.height) {
                setHeight(held.current.saved);
                return;
              }
              setHeight(fitBox(Math.max(held.current.floor, raw)));
            }}
            onPointerUp={() => ((held.current = null), setDragging(false))}
            onPointerCancel={() => ((held.current = null), setDragging(false))}
            onDoubleClick={() => setHeight(BOX.initial)}
            onKeyDown={(event) => {
              if (event.key === "ArrowUp") setHeight(fitBox(height + 24));
              if (event.key === "ArrowDown") setHeight(fitBox(height - 24));
            }}
          />
          {viewing !== null && images.length > 0 && <Viewer images={images} at={viewing} whose="要附的" onClose={() => setViewing(null)} />}
          {activePaste?.pasted && (
            <PasteViewer
              item={{ name: activePaste.name, bytes: activePaste.bytes, ...activePaste.pasted }}
              onClose={() => setViewingPaste(null)}
              onExpandToInput={() => {
                const snippet = activePaste.pasted?.content ?? "";
                const removedPath = activePaste.path;
                setFiles((current) => current.filter((had) => had.path !== removedPath));
                void api.removePastedFile(removedPath);
                setText((prev) => (prev ? `${prev}\n${snippet}` : snippet));
                setViewingPaste(null);
                requestAnimationFrame(() => input.current?.focus());
              }}
            />
          )}
          {quotes.length > 0 && (
            <div className="composer-quotes" aria-label={t("composer.quotesAria")}>
              {quotes.map((quote) => {
                const isSelected = selectedAttachment?.kind === "quote" && selectedAttachment.id === quote.id;
                return (
                  <span className={`quote-chip${isSelected ? " selected" : ""}`} key={quote.id} title={quote.content.trim()}>
                    <Icon name="quote" size={13} />
                    <span className="quote-chip-label mono">{quote.label}</span>
                    {quote.meta && <span className="quote-chip-meta">{quote.meta}</span>}
                    <button
                      type="button"
                      className="quote-chip-remove"
                      aria-label={`移除引用 ${quote.label}`}
                      onClick={() => {
                        setSelectedAttachment(null);
                        setQuotes((prev) => prev.filter((item) => item.id !== quote.id));
                      }}
                    >
                      <Icon name="x-lg" size={11} />
                    </button>
                  </span>
                );
              })}
            </div>
          )}
          {(images.length > 0 || files.length > 0 || refused) && (
            <div className="attachments">
              {images.map((image, index) => {
                const isAnimated = image.animated === true;
                const degradedToLink = vision === false || isAnimated;
                const isSelected = selectedAttachment?.kind === "image" && selectedAttachment.index === index;
                const tipParts = [
                  image.name || `Image ${index + 1}`,
                  image.bytes ? fileSize(image.bytes) : null,
                  image.scaled ? t("composer.imageScaledTip", { width: image.scaled.width, height: image.scaled.height }) : null,
                  isAnimated ? t("composer.imageAnimatedTip") : vision === false ? t("composer.imageDegradedTip", { model }) : null,
                ].filter(Boolean);
                const overLimit = !degradedToLink && (image.bytes ?? 0) > IMAGE_MAX_BYTES;
                return (
                  <span
                    className={`attachment shot-tile${degradedToLink || overLimit ? " warn" : ""}${isSelected ? " selected" : ""}`}
                    key={index}
                    title={tipParts.join("\n")}
                  >
                    <button type="button" className="shot" title={tipParts.join("\n")} onClick={() => setViewing(index)}>
                      <img src={image.thumb || imageSource(image)} alt={image.name || `要附的第 ${index + 1} 张图`} />
                      {isAnimated ? (
                        <span className="shot-badge gif mono">{t("composer.imageAnimatedBadge")}</span>
                      ) : degradedToLink ? (
                        <span className="shot-badge warn">{t("composer.imageLinkBadge")}</span>
                      ) : null}
                    </button>
                    <button
                      type="button"
                      className="shot-remove"
                      aria-label={`去掉第 ${index + 1} 张图`}
                      onClick={() => {
                        setSelectedAttachment(null);
                        setImages(images.filter((_, at) => at !== index));
                      }}
                    >
                      <Icon name="x-lg" size={11} />
                    </button>
                  </span>
                );
              })}
              {files.map((file) => {
                const isSelected = selectedAttachment?.kind === "file" && selectedAttachment.path === file.path;
                return file.pasted ? (
                  <span className={`attachment file pasted kind-${file.pasted.kind}${isSelected ? " selected" : ""}`} key={file.path}>
                    <button
                      type="button"
                      className="file-chip-preview"
                      title={`点击预览 ${file.name}（${file.pasted.label}，${file.pasted.lines} 行）`}
                      onClick={() => setViewingPaste(file.path)}
                    >
                      {pasteIcon(file.pasted.kind)}
                      <span className="file-chip-name">{file.name}</span>
                      <span className="file-chip-size">
                        {fileSize(file.bytes)} ·{" "}
                        {file.pasted.kind === "svg" || file.pasted.kind === "html" || file.pasted.kind === "markdown"
                          ? file.pasted.label
                          : `${file.pasted.lines} 行`}
                      </span>
                    </button>
                    <button
                      type="button"
                      className="file-chip-remove"
                      aria-label={`去掉 ${file.name}`}
                      onClick={() => {
                        setSelectedAttachment(null);
                        if (viewingPaste === file.path) setViewingPaste(null);
                        setFiles(files.filter((had) => had.path !== file.path));
                        void api.removePastedFile(file.path);
                      }}
                    >
                      <Icon name="x-lg" size={11} />
                    </button>
                  </span>
                ) : (
                  <span
                    className={`attachment file${file.is_dir ? " folder" : ""}${isSelected ? " selected" : ""}`}
                    key={file.path}
                    title={`${file.path}\n${
                      file.is_dir
                        ? "文件夹路径会随这句话发给分身，由分身自行读取处理"
                        : file.inline
                          ? file.document
                            ? "取出的文字与文件路径会随这句话一起发给分身，分身也可自行调用工具读取原文件"
                            : "它的内容会随这句话一起发给分身"
                          : "文件路径会随这句话发给分身，由分身自行调用工具读取或处理"
                    }`}
                  >
                    {file.is_dir ? FOLDER_ICON : FILE_ICON}
                    <span className="file-chip-name">{file.name}</span>
                    <span className="file-chip-size">
                      {file.is_dir ? (
                        "文件夹"
                      ) : (
                        <>
                          {fileSize(file.bytes)}
                          {file.document ? `，${documentLabel(file.document, file.parts)}` : ""}
                        </>
                      )}
                    </span>
                    <button
                      type="button"
                      aria-label={`去掉 ${file.name}`}
                      onClick={() => {
                        setSelectedAttachment(null);
                        setFiles(files.filter((had) => had.path !== file.path));
                      }}
                    >
                      <Icon name="x-lg" size={11} />
                    </button>
                  </span>
                );
              })}
              {refused && (
                <span className="refused" role="alert">
                  {refused}
                </span>
              )}
            </div>
          )}
          {/* The "/" menu: what the typed name may be, or, a command named, the values it takes. */}
          {menu.length > 0 && (
            <div className="slash-menu" id={slashMenuId} role="listbox" aria-label={t("composer.slashAria")} ref={menuList}>
              {menu[0].kind === "choice" && <div className="mode-menu-head">{`/${menu[0].command.name}：${menu[0].command.hint}`}</div>}
              <div className="slash-list">
                {menu.map((offer, at) => {
                  const hintText = offer.kind === "choice" ? offer.choice.hint : (offer.command.unavailable ?? offer.command.hint);
                  return (
                    <div
                      key={offer.kind === "choice" ? offer.choice.value : offer.command.name}
                      id={`${uid}-slash-${at}`}
                      role="option"
                      aria-selected={at === Math.min(chosen, menu.length - 1)}
                      aria-disabled={!!offer.command.unavailable}
                      className="slash-option"
                      title={hintText}
                      onMouseEnter={() => setChosen(at)}
                      onMouseDown={(event) => {
                        event.preventDefault();
                        accept(offer);
                      }}
                    >
                      {offer.kind === "choice" ? (
                        <>
                          <div className="slash-option-head">
                            <span className="slash-name">{offer.choice.label}</span>
                            <span className="slash-arg mono">{offer.choice.value}</span>
                          </div>
                          {offer.choice.hint && <span className="slash-hint">{offer.choice.hint}</span>}
                        </>
                      ) : (
                        <>
                          <div className="slash-option-head">
                            <span className="slash-name mono">/{offer.command.name}</span>
                            <span className="slash-label">{offer.command.label}</span>
                            {offer.command.arg && <span className="slash-arg">{offer.command.arg}</span>}
                          </div>
                          {hintText && <span className="slash-hint">{hintText}</span>}
                        </>
                      )}
                    </div>
                  );
                })}
              </div>
              <p className="slash-foot">{t("composer.slashFoot")}</p>
            </div>
          )}
          {/* The "@" menu: fuzzy-search workspace files to mention and attach. */}
          {atActive && menu.length === 0 && (
            <div className="slash-menu at-menu" id={atMenuId} role="listbox" aria-label={t("composer.atAria")} ref={atMenuList}>
              <div className="mode-menu-head">
                {atMention?.query ? t("composer.atHeadQuery", { query: atMention.query }) : t("composer.atHeadDefault")}
              </div>
              <div className="slash-list">
                {atItems.length === 0 ? (
                  <div className="slash-hint" style={{ padding: "8px 12px" }}>
                    {t("composer.atEmpty")}
                  </div>
                ) : (
                  atItems.map((file, at) => (
                    <div
                      key={file.path}
                      id={`${uid}-at-${at}`}
                      role="option"
                      aria-selected={at === Math.min(atChosen, atItems.length - 1)}
                      className="slash-option"
                      title={file.path}
                      onMouseEnter={() => setAtChosen(at)}
                      onMouseDown={(event) => {
                        event.preventDefault();
                        acceptAt(file);
                      }}
                    >
                      <div className="slash-option-head">
                        <span className="slash-name mono">{file.name}</span>
                        {file.dir && <span className="slash-arg mono">{file.dir}</span>}
                      </div>
                    </div>
                  ))
                )}
              </div>
              <p className="slash-foot">{t("composer.atFoot")}</p>
            </div>
          )}
          {inlineRaw !== null && menu.length === 0 && !atActive && (
            <p className="slash-foot" style={{ borderTop: "none", borderBottom: "1px solid var(--line)" }}>
              {t("composer.inlineFoot")}
            </p>
          )}
          {(() => {
            const ghostText =
              !aside &&
              status === "idle" &&
              cancelledNextStep &&
              dismissedGhostKey !== cancelledNextStep.key &&
              text.length === 0
                ? t(CANCELLED_PROMPT_KEYS[cancelledNextStep.kind])
                : null;
            return (
              <>
                <label htmlFor={inputId} className="sr-only">
                  {t("composer.inputLabel")}
                </label>
                <div className="composer-input-wrap">
                  {ghostText && (
                    <div className="composer-ghost" aria-hidden="true">
                      <span className="composer-ghost-text">{ghostText}</span>
                      <kbd className="composer-ghost-kbd">Tab</kbd>
                    </div>
                  )}
                  <textarea
                    id={inputId}
                    ref={input}
                    rows={2}
                    value={text}
                    placeholder={ghostText ? "" : (placeholder ?? (busy ? t("composer.placeholderBusy") : t("composer.placeholderIdle")))}
                    aria-description={ghostText ? t("composer.ghostHint", { text: ghostText }) : undefined}
                    aria-controls={menu.length > 0 ? slashMenuId : atActive ? atMenuId : undefined}
                    aria-activedescendant={
                      menu.length > 0
                        ? `${uid}-slash-${Math.min(chosen, menu.length - 1)}`
                        : atActive && atItems.length > 0
                          ? `${uid}-at-${Math.min(atChosen, atItems.length - 1)}`
                          : undefined
                    }
                    onChange={(event) => {
                      setText(event.target.value);
                      setCaret(event.target.selectionStart ?? event.target.value.length);
                      setAtDismissed(null);
                      if (selectedAttachment) setSelectedAttachment(null);
                    }}
                    onClick={(event) => setCaret(event.currentTarget.selectionStart ?? text.length)}
                    onCompositionStart={() => {
                      if (imeReset.current !== null) {
                        window.clearTimeout(imeReset.current);
                        imeReset.current = null;
                      }
                      imeComposing.current = true;
                    }}
                    onCompositionEnd={() => {
                      imeComposing.current = true;
                      if (imeReset.current !== null) window.clearTimeout(imeReset.current);
                      imeReset.current = window.setTimeout(() => {
                        imeComposing.current = false;
                        imeReset.current = null;
                      }, 0);
                    }}
                    onKeyUp={(event) => {
                      if (event.key === "Enter") {
                        imeComposing.current = false;
                        if (imeReset.current !== null) {
                          window.clearTimeout(imeReset.current);
                          imeReset.current = null;
                        }
                      }
                      setCaret(event.currentTarget.selectionStart ?? text.length);
                    }}
                    // The button's menu belongs to the box while the box has the keyboard: pressed elsewhere, it is put away.
                    onBlur={() => {
                      setBrowsing(false);
                      if (atKey) setAtDismissed(atKey);
                    }}
                    onPaste={(event) => {
                      // A pasted screenshot is attached (unless spreadsheet/multi-line plain text accompanies it);
                      // oversized text or SVG/HTML snippets collapse into clickable chips.
                      const pastedImages = pastedClipboardImages(event.clipboardData);
                      if (pastedImages.length > 0) {
                        event.preventDefault();
                        void attach(pastedImages);
                        return;
                      }
                      const pastedText = event.clipboardData.getData("text/plain");
                      if (pastedText && shouldCollapsePaste(pastedText)) {
                        event.preventDefault();
                        attachPastedText(pastedText);
                      }
                    }}
                    onKeyDown={(event) => {
                      const composing = imeComposing.current || event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229;
                      // Two-step Backspace in an empty composer: first highlights the last attachment, second removes it.
                      if (
                        event.key === "Backspace" &&
                        !composing &&
                        !event.metaKey &&
                        !event.ctrlKey &&
                        !event.altKey &&
                        text.length === 0 &&
                        menu.length === 0 &&
                        !atActive &&
                        (files.length > 0 || images.length > 0 || quotes.length > 0)
                      ) {
                        event.preventDefault();
                        const target =
                          files.length > 0
                            ? ({ kind: "file", path: files[files.length - 1].path } as const)
                            : images.length > 0
                              ? ({ kind: "image", index: images.length - 1 } as const)
                              : ({ kind: "quote", id: quotes[quotes.length - 1].id } as const);
                        const matches =
                          selectedAttachment &&
                          selectedAttachment.kind === target.kind &&
                          ((target.kind === "file" && selectedAttachment.kind === "file" && selectedAttachment.path === target.path) ||
                            (target.kind === "image" && selectedAttachment.kind === "image" && selectedAttachment.index === target.index) ||
                            (target.kind === "quote" && selectedAttachment.kind === "quote" && selectedAttachment.id === target.id));
                        if (!matches) {
                          setSelectedAttachment(target);
                        } else {
                          setSelectedAttachment(null);
                          if (target.kind === "file") {
                            const removed = files.find((f) => f.path === target.path);
                            if (viewingPaste === target.path) setViewingPaste(null);
                            setFiles((cur) => cur.filter((f) => f.path !== target.path));
                            if (removed?.pasted) void api.removePastedFile(target.path);
                          } else if (target.kind === "image") {
                            setImages((cur) => cur.filter((_, at) => at !== target.index));
                          } else {
                            setQuotes((cur) => cur.filter((q) => q.id !== target.id));
                          }
                        }
                        return;
                      }
                      if (selectedAttachment && event.key !== "Backspace") {
                        setSelectedAttachment(null);
                        if (event.key === "Escape") {
                          event.preventDefault();
                          return;
                        }
                      }
                      // While the "/" menu is up, the arrows go through it, Tab completes, Enter takes, Escape puts it away.
                      if (menu.length > 0 && !composing) {
                        if (event.key === "ArrowDown" || event.key === "ArrowUp") {
                          event.preventDefault();
                          setChosen((at) => (at + (event.key === "ArrowDown" ? 1 : menu.length - 1)) % menu.length);
                          return;
                        }
                        if (event.key === "Tab" && !event.shiftKey) {
                          event.preventDefault();
                          setBrowsing(false);
                          setText(completion(menu[Math.min(chosen, menu.length - 1)]));
                          return;
                        }
                        if (event.key === "Enter" && !event.shiftKey) {
                          event.preventDefault();
                          accept(menu[Math.min(chosen, menu.length - 1)]);
                          return;
                        }
                        if (event.key === "Escape") {
                          event.preventDefault();
                          setBrowsing(false);
                          setDismissed(text);
                          return;
                        }
                      }
                      // While the "@" file menu is up, arrows navigate, Tab / Enter accepts, Escape dismisses.
                      if (atActive && menu.length === 0 && !composing) {
                        if (atItems.length > 0 && (event.key === "ArrowDown" || event.key === "ArrowUp")) {
                          event.preventDefault();
                          setAtChosen((at) => (at + (event.key === "ArrowDown" ? 1 : atItems.length - 1)) % atItems.length);
                          return;
                        }
                        if (atItems.length > 0 && ((event.key === "Tab" && !event.shiftKey) || (event.key === "Enter" && !event.shiftKey))) {
                          event.preventDefault();
                          acceptAt(atItems[Math.min(atChosen, atItems.length - 1)]);
                          return;
                        }
                        if (event.key === "Escape") {
                          event.preventDefault();
                          if (atKey) setAtDismissed(atKey);
                          return;
                        }
                      }
                      // Inline ghost suggestion after stopping the agent: Tab accepts into the textarea, Escape dismisses.
                      if (ghostText && menu.length === 0 && !atActive && !composing) {
                        if (event.key === "Tab" && !event.shiftKey) {
                          event.preventDefault();
                          setText(ghostText);
                          setCaret(ghostText.length);
                          requestAnimationFrame(() => {
                            input.current?.setSelectionRange(ghostText.length, ghostText.length);
                          });
                          return;
                        }
                        if (event.key === "Escape" && cancelledNextStep) {
                          event.preventDefault();
                          setDismissedGhostKey(cancelledNextStep.key);
                          return;
                        }
                      }
                      // Enter sends; Shift+Enter breaks the line. Enter that confirms an input-method candidate does neither.
                      if (event.key === "Enter" && !event.shiftKey && !composing) {
                        event.preventDefault();
                        if (inlineRaw !== null) {
                          runInline(inlineRaw);
                          return;
                        }
                        submit();
                      }
                      // Shift+Tab cycles the 禁制 instead of moving focus back.
                      if (!aside && event.key === "Tab" && event.shiftKey) {
                        event.preventDefault();
                        onMode(nextMode(mode));
                      }
                    }}
                  />
                </div>
              </>
            );
          })()}
          <div className="composer-row">
            {/* First, where the hand goes to add something to the message; then how the 分身 stands. */}
            {!aside && (
              <button
                type="button"
                className="select-button attach"
                title="附文件或图给分身：文本文件和 PDF、Word、Excel、PPT 取出文字一起发，太大的由分身自己分段读；附上的文件，分身读它不用请示。也可以把文件拖进窗口，或把截图粘贴进输入框"
                onClick={() => api.pickFiles().then(take, (error) => setRefused(t("composer.attachFailed", { detail: String(error) })))}
              >
                <Icon name="paperclip" size={15} />
                <span className="sr-only">附件</span>
              </button>
            )}
            {/* The "/" commands, for a hand on the pointer: the same menu typing "/" brings up, with every command in it. */}
            {!aside && (
              <div className="mode-picker">
                <button
                  type="button"
                  className="select-button"
                  aria-haspopup="listbox"
                  aria-expanded={menu.length > 0}
                  aria-controls={menu.length > 0 ? slashMenuId : undefined}
                  title="命令：也可以在输入框行首打 / 唤出"
                  onMouseDown={(event) => event.preventDefault()}
                  onClick={() => {
                    input.current?.focus();
                    if (menu.length > 0) {
                      setBrowsing(false);
                      setDismissed(text);
                    } else {
                      setDismissed(null);
                      setChosen(0);
                      setBrowsing(true);
                    }
                  }}
                >
                  <Icon name="slash" size={15} />
                  <span className="label sr-only">{t("composer.slashAria")}</span>
                </button>
              </div>
            )}
            {!aside && sessionKey && workspace && (
              <button
                type="button"
                className="select-button"
                title="引用洞府文件：也可以在输入框里打 @ 唤出"
                onMouseDown={(event) => event.preventDefault()}
                onClick={() => {
                  const el = input.current;
                  const pos = el?.selectionStart ?? text.length;
                  const before = text.slice(0, pos);
                  const needSpace = before.length > 0 && !/[\s([{"'（【，。、；：！？]$/.test(before);
                  const insert = needSpace ? " @" : "@";
                  const nextText = `${before}${insert}${text.slice(pos)}`;
                  const nextCaret = pos + insert.length;
                  setText(nextText);
                  setCaret(nextCaret);
                  setAtDismissed(null);
                  setBrowsing(false);
                  requestAnimationFrame(() => {
                    if (el) {
                      el.focus();
                      el.setSelectionRange(nextCaret, nextCaret);
                    }
                  });
                }}
              >
                <Icon name="at-sign" size={15} />
                <span className="label sr-only">引用文件</span>
              </button>
            )}
            {!aside && (
              <Popup
                name={t("composer.stashTitle")}
                title={t("composer.stashTitle")}
                label={
                  <span className={`composer-stash-trigger ${stash.items.length > 0 ? "has-items" : ""}`}>
                    <Icon name="bookmark" size={14} />
                    {stash.items.length > 0 && <span className="stash-count-pill mono">{stash.items.length}</span>}
                    <span className="label sr-only">
                      {stash.items.length > 0 ? t("composer.stashCount", { count: stash.items.length }) : t("composer.stashSave")}
                    </span>
                  </span>
                }
              >
                {(close) => (
                  <div className="stash-menu">
                    {text.trim() && (
                      <button
                        type="button"
                        role="menuitem"
                        className="stash-save-btn"
                        onClick={() => {
                          stash.save(text);
                          setText("");
                          close();
                        }}
                      >
                        <Icon name="bookmark" size={13} />
                        <span>{t("composer.stashSave")}</span>
                      </button>
                    )}
                    {stash.items.length === 0 ? (
                      <p className="menu-note">{t("composer.stashEmpty")}</p>
                    ) : (
                      <div className="stash-list">
                        {stash.items.map((item) => (
                          <div key={item.id} className="stash-row">
                            <button
                              type="button"
                              role="menuitem"
                              className="stash-restore"
                              title={item.text}
                              onClick={() => {
                                setText((prev) => (prev.trim() ? `${prev.trimEnd()}\n${item.text}` : item.text));
                                stash.remove(item.id);
                                close();
                                requestAnimationFrame(() => input.current?.focus());
                              }}
                            >
                              {item.text}
                            </button>
                            <button
                              type="button"
                              className="icon-button tiny"
                              aria-label={t("composer.stashDelete")}
                              title={t("composer.stashDelete")}
                              onClick={(e) => {
                                e.stopPropagation();
                                stash.remove(item.id);
                              }}
                            >
                              <Icon name="x-lg" size={11} />
                            </button>
                          </div>
                        ))}
                      </div>
                    )}
                  </div>
                )}
              </Popup>
            )}
            <Popup
              name={t("picker.model")}
              summon={modelSummon}
              disabled={busy}
              title={
                busy
                  ? t("composer.modelBusyTitle", {
                      provider: providerName,
                      model: model === "auto" ? `auto (${t("picker.experimental")})` : model,
                    })
                  : t("composer.modelPickTitle", {
                      provider: providerName,
                      model: model === "auto" ? `auto (${t("picker.experimental")})` : model,
                    })
              }
              label={
                <>
                  <Icon name="journal-text" size={15} />
                  <span className="label sr-only">{t("picker.model")}</span>
                  <span className="value">{model === "auto" ? `auto (${t("picker.experimental")})` : model}</span>
                  {activeCooldownMs > 0 && (
                    <span className="model-cooldown-pill" title={activeModelStat?.cooldown_reason ?? "冷却中"}>
                      冷却 {formatCooldown(activeCooldownMs)}
                    </span>
                  )}
                </>
              }
            >
              {(close) => (
                <ModelList
                  providers={providers}
                  listed={listed}
                  keyed={keyed}
                  providerId={providerId}
                  model={model}
                  listModels={listModels}
                  modelUsage={modelUsage}
                  nowMs={nowMs}
                  onAutoFallback={(fallbackProvider, fallbackModel) => {
                    if (!busy && (fallbackProvider !== providerId || fallbackModel !== model)) onModel(fallbackProvider, fallbackModel);
                  }}
                  onPick={(pickedProvider, picked) => {
                    if (pickedProvider !== providerId || picked !== model) onModel(pickedProvider, picked);
                    close();
                  }}
                />
              )}
            </Popup>
            <Popup
              name={t("picker.effort")}
              title={`${t("picker.effort")}：${effortName(effort, locale)}`}
              label={
                <>
                  <Icon name="bar-chart-fill" size={15} />
                  <span className="label sr-only">{t("picker.effort")}</span>
                  <span className="value">{effortName(effort, locale)}</span>
                </>
              }
            >
              {(close) => (
                <>
                  <div className="mode-menu-head">
                    <span>{t("picker.effort")}</span>
                    <span>{effortSet ? t("composer.effortSessionNote") : t("composer.effortDefaultNote")}</span>
                  </div>
                  {efforts.map((level) => (
                    <button
                      type="button"
                      role="menuitemradio"
                      aria-checked={level === effort}
                      key={level}
                      className="mode-option plain"
                      onClick={() => {
                        if (level !== effort || !effortSet) onEffort(level);
                        close();
                      }}
                    >
                      <span className="mode-text">
                        <span className="name">{effortName(level, locale)}</span>
                        <span className="hint">{effortHint(level, locale)}</span>
                      </span>
                      {level === effort ? CHECK : <span />}
                    </button>
                  ))}
                  <p className="menu-note">
                    {t("composer.effortMenuNote")}
                    {effortNote(provider, locale)}
                  </p>
                </>
              )}
            </Popup>
            {!aside && <ModePicker mode={mode} onMode={onMode} trustable={trustable} cli={cli} />}
            {!aside && (
              <Popup
                name={t("picker.stones")}
                summon={usageSummon}
              title={
                cli
                  ? t("composer.stonesCliTitle", { used: shortCount(usage.context) })
                  : t("composer.stonesTitle", { used: shortCount(usage.context), limit: shortCount(contextLimit) })
              }
              label={
                <>
                  <ContextRing part={contextLimit > 0 ? usage.context / contextLimit : 0} contextTokens={usage.context} cli={!!cli} />
                  <span className="label sr-only">
                    {t("picker.stones")} {shortCount(usage.context)}
                    {!cli ? ` / ${shortCount(contextLimit)}` : ""}
                  </span>
                </>
              }
            >
              {(close) => (
                <>
                  <div className="mode-menu-head">
                    <span className="stones-head-title">
                      <span>{t("picker.stones")}</span>
                      <span className="stones-head-ratio mono">
                        {shortCount(usage.context)}
                        {!cli ? ` / ${shortCount(contextLimit)}` : ""}
                      </span>
                    </span>
                    {(() => {
                      const cachePct = usage.spent.input > 0 ? Math.min(100, Math.round((usage.spent.cached / usage.spent.input) * 100)) : 0;
                      const estCost = props.costUsd ?? estimateTokensUsd(providerId, model, usage.spent);
                      const inputTip =
                        usage.spent.cached > 0
                          ? `累计输入 ${shortCount(usage.spent.input)}（缓存 ${shortCount(usage.spent.cached)} · ${cachePct}%）`
                          : `累计输入 ${shortCount(usage.spent.input)}`;
                      return (
                        <span className="stones-pills">
                          <span
                            className="stones-pill stones-pill-input mono"
                            style={{ "--cache-pct": `${cachePct}%` } as CSSProperties}
                            data-tip={inputTip}
                            aria-label={inputTip}
                          >
                            {shortCount(usage.spent.input)}
                          </span>
                          <span className="stones-pill mono" data-tip={`累计输出 ${shortCount(usage.spent.output)}`} aria-label={`累计输出 ${shortCount(usage.spent.output)}`}>
                            {shortCount(usage.spent.output)}
                          </span>
                          {estCost !== null && estCost > 0 && (
                            <span
                              className="stones-pill mono"
                              data-tip={`按公开 API 单价与缓存命中估算本会话账单 ≈ ${formatUsd(estCost)}`}
                              aria-label={`估算账单 ${formatUsd(estCost)}`}
                            >
                              ≈ {formatUsd(estCost)}
                            </span>
                          )}
                        </span>
                      );
                    })()}
                  </div>
                  {(() => {
                    const b = usage.breakdown;
                    const rows = [
                      { key: "prompt", label: t("composer.breakdownPrompt"), value: b.prompt, cls: "seg-prompt" },
                      { key: "input", label: t("composer.breakdownInput"), value: b.input, cls: "seg-input" },
                      { key: "output", label: t("composer.breakdownOutput"), value: b.output, cls: "seg-output" },
                      { key: "skill", label: t("composer.breakdownSkill"), value: b.skill, cls: "seg-skill" },
                      { key: "mcp", label: t("composer.breakdownMcp"), value: b.mcp, cls: "seg-mcp" },
                      { key: "tools", label: t("composer.breakdownTools"), value: b.tools, cls: "seg-tools" },
                    ];
                    const used = rows.reduce((s, r) => s + r.value, 0);
                    if (used === 0) return null;
                    const denom = cli ? used : Math.max(used, contextLimit);
                    const free = Math.max(0, denom - used);
                    return (
                      <div className="token-chart" aria-label="前情用量分段柱状图">
                        <div className="token-stack" role="img" aria-label={cli ? `前情占用 ${shortCount(used)}` : `前情占用 ${shortCount(used)} / ${shortCount(denom)}`}>
                          {rows
                            .filter((r) => r.value > 0)
                            .map((r) => {
                              const pct = Math.round((r.value / used) * 100);
                              return (
                                <span
                                  key={r.key}
                                  className={`token-stack-seg ${r.cls}`}
                                  style={{ flexGrow: r.value }}
                                  title={`${r.label}：${shortCount(r.value)}（占已用 ${pct}%）`}
                                />
                              );
                            })}
                          {free > 0 && <span className="token-stack-seg seg-free" style={{ flexGrow: free }} title={`剩余空间：${shortCount(free)}`} />}
                        </div>
                        <div className="token-legend">
                          {rows.map((r) => {
                            const pct = Math.round((r.value / used) * 100);
                            return (
                              <div className={`token-legend-item ${r.value === 0 ? "zero" : ""}`} key={r.key} title={`${r.label}：${shortCount(r.value)}（${pct}%）`}>
                                <span className={`token-dot ${r.cls}`} aria-hidden="true" />
                                <span className="token-legend-name">{r.label}</span>
                                <span className="token-legend-val mono">
                                  {shortCount(r.value)}
                                  <span className="token-bar-pct">{pct}%</span>
                                </span>
                              </div>
                            );
                          })}
                        </div>
                      </div>
                    );
                  })()}
                  {activeModelStat && (
                    <>
                      <div className="mode-menu-head">
                        <span>{model}</span>
                        <span>{activeCooldownMs > 0 ? `冷却 ${formatCooldown(activeCooldownMs)}` : "可用"}</span>
                      </div>
                      <p className="menu-note">
                        今日 {activeModelStat.today_requests} 次（共 {shortCount(todayTokens(activeModelStat))}：入 {shortCount(activeModelStat.today_input_tokens)} / 出{" "}
                        {shortCount(activeModelStat.today_output_tokens)}），累计 {activeModelStat.requests} 次（{shortCount(allTokens(activeModelStat))}）。
                        {activeCooldownMs > 0 && (
                          <>
                            {" "}
                            <span className="model-cooldown-inline">
                              {activeModelStat.cooldown_reason ?? "冷却中"}，剩余 {formatCooldown(activeCooldownMs)}
                            </span>
                            {" · "}
                            <button type="button" className="link-inline" onClick={() => clearCooldown(providerId, model)}>
                              清除冷却
                            </button>
                          </>
                        )}
                      </p>
                    </>
                  )}
                  {quotaSource && (
                    <>
                      <div className="mode-menu-head">
                        <span>{activeQuotaGroup?.name ?? (isMagpieProvider ? "Magpie 订阅额度" : "Antigravity 订阅额度")}</span>
                        <button
                          type="button"
                          className={`quota-refresh-btn ${agyQuota.loading ? "spinning" : ""}`}
                          disabled={agyQuota.loading}
                          title={agyQuota.loading ? "查询中…" : "刷新订阅额度"}
                          aria-label={agyQuota.loading ? "查询中…" : "刷新订阅额度"}
                          onClick={() => agyQuota.refresh(true)}
                        >
                          <Icon name="arrow-clockwise" size={13} />
                        </button>
                      </div>
                      {activeQuotaGroup ? (
                        <div className="quota-bars">
                          {[...activeQuotaGroup.buckets]
                            .sort((a, b) => {
                              const rank = (w: string) => (w === "5h" ? 0 : w === "weekly" ? 1 : 2);
                              return rank(a.window) - rank(b.window);
                            })
                            .map((b) => {
                              const resetIn = formatResetIn(b.reset_time, agyQuota.nowMs);
                              const pct = Math.max(0, Math.min(100, b.remaining_percent));
                              const label = b.window === "5h" ? "5h" : b.window === "weekly" ? "7d" : quotaWindowLabel(b.window, b.name);
                              const tone = pct <= 10 ? "critical" : pct <= 30 ? "low" : "ok";
                              return (
                                <div className="quota-bar-item" key={b.id || b.window}>
                                  <div className="quota-bar-head">
                                    <span className="quota-bar-label">
                                      <strong className="mono">{label}</strong>
                                      {resetIn && <span className="quota-bar-reset">{resetIn}后刷新</span>}
                                    </span>
                                    <span className="quota-bar-pct mono">{pct}%</span>
                                  </div>
                                  <div className="quota-bar-track" role="progressbar" aria-valuenow={pct} aria-valuemin={0} aria-valuemax={100} aria-label={`${label} 剩余额度 ${pct}%`}>
                                    <span className={`quota-bar-fill ${tone}`} style={{ width: `${pct}%` }} />
                                  </div>
                                </div>
                              );
                            })}
                        </div>
                      ) : (
                        <p className="menu-note">{agyQuota.error ?? (agyQuota.loading ? "正在查询订阅额度…" : "暂无额度数据")}</p>
                      )}
                    </>
                  )}
                  {!cli && (
                    <>
                      {(() => {
                        const effective = Math.min(contextSetting, contextCeiling);
                        const selectValue = contextAuto ? "auto" : String(effective);
                        const hasCustom = !contextAuto && !limits.includes(effective);
                        const limitTip = `自动：按心法自己的窗口用到八成（这门是 ${shortCount(contextCeiling)}）；${shortCount(contextCeiling)} 为这门心法装得下的最多。每次请求都要把整段前情发给心法，上限越高，长对话越费灵石。对所有分身生效；别的数可以到设置里填。`;
                        return (
                          <>
                            <div className="mode-menu-head">
                              <span className="limit-head-label">
                                {t("settings.contextLimitLabel")}
                                <span className="limit-help" tabIndex={0} role="note" aria-label={limitTip} data-tip={limitTip}>
                                  <Icon name="info-circle" size={12} />
                                </span>
                              </span>
                              <span>{t("composer.limitReachedHint")}</span>
                            </div>
                            <div className="limit-select-row">
                              <select
                                className="limit-select"
                                aria-label={t("settings.contextLimitLabel")}
                                value={selectValue}
                                onChange={(e) => {
                                  const v = e.target.value;
                                  if (v === "auto") {
                                    if (!contextAuto) onLimit("auto");
                                  } else {
                                    const num = Number(v);
                                    if (contextAuto || num !== effective) onLimit(num);
                                  }
                                }}
                              >
                                <option value="auto">{t("settings.contextAuto")}</option>
                                {limits.map((limit) => (
                                  <option key={limit} value={String(limit)}>
                                    {shortCount(limit)}
                                  </option>
                                ))}
                                {hasCustom && <option value={String(effective)}>{shortCount(effective)}</option>}
                              </select>
                            </div>
                          </>
                        );
                      })()}
                      {(() => {
                        const compactTip = busy
                          ? t("slash.compact.busy")
                          : usage.context === 0
                            ? t("slash.compact.empty")
                            : t("slash.compact.hint");
                        return (
                          <div className="compact-action-row">
                            <button
                              type="button"
                              role="menuitem"
                              className="compact-action-btn"
                              disabled={busy || usage.context === 0}
                              data-tip={compactTip}
                              aria-label={`${t("composer.compactBtn")}：${compactTip}`}
                              onClick={() => {
                                onCompact();
                                close();
                              }}
                            >
                              <span className="seal small" aria-hidden="true">
                                {t("composer.compactSeal")}
                              </span>
                              <span>{t("composer.compactBtn")}</span>
                            </button>
                          </div>
                        );
                      })()}
                    </>
                  )}
                </>
              )}
              </Popup>
            )}
            <span className="spacer" />
            {(!busy || !empty) && (
              <button
                type="button"
                key={busy ? "word" : "order"}
                ref={sender}
                className={`token-button ${locale === "zh-CN" ? "" : "modern"} ${busy ? "word" : ""}`}
                disabled={empty}
                title={busy ? t("composer.sendWord") : t("composer.sendOrder")}
                onClick={submit}
              >
                {locale === "zh-CN" ? (
                  <svg className={`token ${busy ? "word" : ""}`} aria-hidden="true" width="26" height="32" viewBox="0 0 32 40">
                    <path className="plate" d="M7 1.5h18l5.5 5.5v21L16 38.5 1.5 28V7Z" />
                    <path className="rim" d="M8.2 4.5h15.6l3.7 3.7v18.3L16 34.8 4.5 26.5V8.2Z" />
                    <circle className="hole" cx="16" cy="8.6" r="1.7" />
                    <text x="16" y="26" textAnchor="middle">
                      {busy ? t("composer.tokenWord") : t("composer.tokenOrder")}
                    </text>
                  </svg>
                ) : (
                  <Icon name="arrow-up" size={16} />
                )}
                <span className="sr-only">{busy ? t("composer.sendWord") : t("composer.sendOrder")}</span>
              </button>
            )}
            {busy && (
              <button
                type="button"
                className={`token-button stop ${locale === "zh-CN" ? "" : "modern"}`}
                title={t("composer.stopAgent")}
                onClick={onStop}
              >
                {locale === "zh-CN" ? (
                  <svg className="token halt" aria-hidden="true" width="26" height="32" viewBox="0 0 32 40">
                    <path className="plate" d="M7 1.5h18l5.5 5.5v21L16 38.5 1.5 28V7Z" />
                    <path className="rim" d="M8.2 4.5h15.6l3.7 3.7v18.3L16 34.8 4.5 26.5V8.2Z" />
                    <circle className="hole" cx="16" cy="8.6" r="1.7" />
                    <text x="16" y="26" textAnchor="middle">
                      {t("composer.tokenStop")}
                    </text>
                  </svg>
                ) : (
                  <Icon name="stop-fill" size={12} />
                )}
                <span className="sr-only">{t("composer.stopAgent")}</span>
              </button>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}
