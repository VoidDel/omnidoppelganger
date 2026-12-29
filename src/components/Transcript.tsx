import { type ReactNode, memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { t, useI18n } from "../i18n";
import { inFlight, land } from "../lib/flight";
import { type Item, type Row, type StreamBlock, type ToolItem, documentLabel, fileSize, shortCount, undoableTurns } from "../lib/fold";
import { useMenuFocus } from "../lib/menuFocus";
import { EMPTY_STREAM, useSessionStream } from "../lib/streamStore";
import type { Decision, Image, Mode, QueuedMessage, Reply, SessionItem, Status } from "../lib/types";
import type { ComposerQuoteInput } from "./Composer";
import { ConfirmBubble } from "./ConfirmBubble";
import { Icon } from "./Icon";
import { Light } from "./Light";
import { Diff, MarkdownContent, ModelText, StreamingMarkdown } from "./Markdown";
import { QuestionSheet } from "./Questions";
import {
  DelegateCard,
  type Family,
  type Files,
  FilesContext,
  Live,
  PlanCard,
  SignSheet,
  ToolCard,
  Written,
  isPicturePath,
  presented,
  sealOf,
  useFresh,
  voided,
  weigh,
} from "./ToolCard";
import { Viewer, copyImageToClipboard, imageSource } from "./Viewer";

export { Diff };

type ResizeCallback = () => void;
const resizeRegistry = new Map<Element, Set<ResizeCallback>>();
let sharedResizeObserver: ResizeObserver | null = null;

function renderedText(element: HTMLElement): string | null {
  // biome-ignore lint/performance/useDomNodeTextContent: Copy visible paragraphs with their rendered line breaks on user request.
  return (element.innerText || element.textContent || "").trim() || null;
}

function observeSharedResize(el: Element, cb: ResizeCallback): () => void {
  if (typeof ResizeObserver === "undefined") return () => undefined;
  if (!sharedResizeObserver) {
    sharedResizeObserver = new ResizeObserver((entries) => {
      for (const entry of entries) {
        const listeners = resizeRegistry.get(entry.target);
        if (listeners) {
          for (const fn of listeners) fn();
        }
      }
    });
  }
  let set = resizeRegistry.get(el);
  if (!set) {
    set = new Set();
    resizeRegistry.set(el, set);
    sharedResizeObserver.observe(el);
  }
  set.add(cb);
  return () => {
    const cur = resizeRegistry.get(el);
    if (!cur) return;
    cur.delete(cb);
    if (cur.size === 0) {
      resizeRegistry.delete(el);
      sharedResizeObserver?.unobserve(el);
    }
  };
}

const time = (ts: string) => new Date(ts).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });

function notice(reason: string, error: string | null): string {
  switch (reason) {
    case "cancelled":
      return t("transcript.noticeCancelled");
    case "steered":
      return t("transcript.noticeSteered");
    case "refusal":
      return t("transcript.noticeRefusal");
    case "max_tokens":
      return t("transcript.noticeMaxTokens");
    case "step_limit":
      return t("transcript.noticeStepLimit");
    case "interrupted":
      return t("transcript.noticeInterrupted");
    default:
      return error === "no API key is configured"
        ? t("transcript.noticeNoKey")
        : t("transcript.noticeError", { error: error ?? "unknown" });
  }
}

interface ItemViewProps {
  item: Item;
  mode: Mode;
  family: Family;
  frozen: boolean;
  onDecide: (toolUseId: string, decision: Decision) => void;
  onAnswer: (toolUseId: string, answers: Reply[] | null) => void;
  onForward?: (text: string) => void;
}

function ThinkingDisclosure({ summary, text }: { summary: ReactNode; text: string }) {
  const [open, setOpen] = useState(false);
  return (
    <details className="thinking" onToggle={(event) => setOpen(event.currentTarget.open)}>
      <summary>{summary}</summary>
      {open && (
        <div className="thinking-body prose">
          <MarkdownContent text={text} />
        </div>
      )}
    </details>
  );
}

function ItemView({ item, mode, family, frozen, onDecide, onAnswer, onForward }: ItemViewProps) {
  const { t: tr } = useI18n();
  switch (item.kind) {
    case "text":
      return <ModelText text={item.text} onForward={onForward} />;
    case "thinking":
      return <ThinkingDisclosure summary={tr("transcript.thinkingSummary")} text={item.text} />;
    case "tool":
      if (item.question) return <QuestionSheet tool={item} frozen={frozen} onAnswer={onAnswer} />;
      if (presented(item)) return <PlanCard tool={item} />;
      if (item.approval && !item.approval.decision && !item.result) {
        return <SignSheet tool={item} mode={mode} frozen={frozen} onDecide={onDecide} />;
      }
      return item.name === "delegate" ? <DelegateCard tool={item} family={family} /> : <ToolCard tool={item} />;
    case "fallback":
      return (
        <div className="notice">
          {item.from} → {item.to}
        </div>
      );
    case "compacted":
      return (
        <ThinkingDisclosure
          summary={
            <>
              {tr("transcript.compactedSummary", { tokens: shortCount(item.tokensBefore) })}
              {item.focus ? `（${item.focus}）` : ""}
              {item.keptFromTurn ? `（#${item.keptFromTurn}+）` : ""}
            </>
          }
          text={item.summary}
        />
      );
    case "instructions":
      return item.content ? (
        <ThinkingDisclosure summary={tr("transcript.instructionsSummary", { path: item.path })} text={item.content} />
      ) : (
        <div className="notice">{item.path}</div>
      );
    case "restored":
      return (
        <div className="notice">
          本尊撤回了第 {item.turn} 轮起的改动。
          {item.restored.length > 0 && `已恢复原样：${item.restored.join("、")}。`}
          {item.skipped.length > 0 && `没有动：${item.skipped.join("、")}，分身改过之后它们又有变动，恢复会盖掉那些变动。`}
        </div>
      );
    case "artifact_restored":
      return (
        <div className="notice">
          本尊将 {item.path} 恢复到了 v{item.version}
          {item.previous ? "（恢复前已为原文件留存备份版本）" : ""}。
        </div>
      );
    case "notice":
      return <div className="notice">{notice(item.reason, item.error)}</div>;
    case "made":
      return <Made files={item.files} snapshots={item.snapshots} />;
  }
}

const MADE_COLLAPSE_THRESHOLD = 3;
const MADE_PAGE_SIZE = 12;

function Made({ files, snapshots }: { files: string[]; snapshots?: Record<string, string> }) {
  const collapsible = files.length > 1;
  const [open, setOpen] = useState(() => files.length <= MADE_COLLAPSE_THRESHOLD);
  const [showAll, setShowAll] = useState(false);

  const visibleFiles = showAll || files.length <= MADE_PAGE_SIZE ? files : files.slice(0, MADE_PAGE_SIZE);
  const remaining = files.length - visibleFiles.length;
  const previewNames = useMemo(() => {
    const names = files.slice(0, 3).map((p) => p.replace(/^.*[\\/]/, ""));
    return files.length > 3 ? `${names.join("、")} 等` : names.join("、");
  }, [files]);

  const { plainFiles, imageFiles } = useMemo(() => {
    const plain: string[] = [];
    const images: string[] = [];
    for (const path of visibleFiles) {
      if (isPicturePath(path)) images.push(path);
      else plain.push(path);
    }
    return { plainFiles: plain, imageFiles: images };
  }, [visibleFiles]);

  const { t: tr } = useI18n();
  const useGallery = imageFiles.length > 1;

  return (
    <div className={`made${open ? " open" : " collapsed"}`}>
      {collapsible ? (
        <button type="button" className="made-toggle" aria-expanded={open} onClick={() => setOpen((v) => !v)}>
          <Icon name="chevron-right" size={13} className={open ? "made-caret open" : "made-caret"} />
          <span className="made-summary">
            {tr("transcript.madeFiles", { count: files.length })}
          </span>
          {!open && (
            <span className="made-preview mono" title={previewNames}>
              {previewNames}
            </span>
          )}
          <span className="made-toggle-word">{open ? "收起" : "展开"}</span>
        </button>
      ) : (
        <p className="made-head">{tr("transcript.madeFiles", { count: files.length })}</p>
      )}
      {open && (
        <div className={`made-body${files.length > MADE_COLLAPSE_THRESHOLD ? " scrollable" : ""}`}>
          {plainFiles.length > 0 && (
            <div className="made-rows">
              {plainFiles.map((path) => {
                const name = path.replace(/^.*[\\/]/, "");
                return (
                  <div className="made-row" key={path}>
                    <span className="made-name mono" title={path}>
                      {name}
                    </span>
                    <Written path={path} name={name} snapshot={snapshots?.[path]} compact />
                  </div>
                );
              })}
            </div>
          )}
          {imageFiles.length > 0 &&
            (useGallery ? (
              <div className="made-gallery">
                {imageFiles.map((path) => {
                  const name = path.replace(/^.*[\\/]/, "");
                  return (
                    <div className="made-tile" key={path}>
                      <span className="made-name mono" title={path}>
                        {name}
                      </span>
                      <Written path={path} name={name} snapshot={snapshots?.[path]} compact />
                    </div>
                  );
                })}
              </div>
            ) : (
              imageFiles.map((path) => {
                const name = path.replace(/^.*[\\/]/, "");
                return (
                  <div className="made-file" key={path}>
                    <span className="made-name mono" title={path}>
                      {name}
                    </span>
                    <Written path={path} name={name} snapshot={snapshots?.[path]} />
                  </div>
                );
              })
            ))}
          {remaining > 0 && (
            <div className="made-more">
              <button type="button" className="button text small" onClick={() => setShowAll(true)}>
                显示其余 {remaining} 个文件
              </button>
            </div>
          )}
        </div>
      )}
    </div>
  );
}

function ThinkingLine({ text, open = true }: { text: string; open?: boolean }) {
  const line = useRef<HTMLSpanElement>(null);
  const words = useRef<HTMLSpanElement>(null);
  const [full, setFull] = useState(false);
  const tail = text.slice(-400).replace(/\s+/g, " ").trim();

  const measure = useCallback(() => {
    if (line.current && words.current) {
      const next = words.current.offsetWidth > line.current.clientWidth;
      setFull((prev) => (prev === next ? prev : next));
    }
  }, []);

  useLayoutEffect(() => {
    if (!open) return;
    measure();
  }, [text, open, measure]);

  useEffect(() => {
    const el = line.current;
    if (!open || !el) return;
    return observeSharedResize(el, measure);
  }, [open, measure]);

  return (
    <div className="thinking thinking-live" title={text.slice(-2000)}>
      <span className="label" data-lit="推演中：">
        推演中：
      </span>
      <span ref={line} className={`tail ${full ? "full" : ""}`}>
        <span ref={words}>{tail}</span>
      </span>
    </div>
  );
}

function Streaming({
  sessionId,
  blocks: givenBlocks,
  frozen,
}: {
  sessionId?: string;
  blocks?: StreamBlock[];
  frozen: boolean;
}) {
  const storeBlocks = useSessionStream(sessionId ?? null, !frozen && givenBlocks === undefined);
  const blocks = frozen ? EMPTY_STREAM : (givenBlocks ?? storeBlocks);

  return (
    <>
      {blocks.map((block) =>
        block.kind === "text" ? (
          <StreamingMarkdown key={block.index} text={block.text} />
        ) : block.kind === "thinking" ? (
          <ThinkingLine key={block.index} text={block.text} />
        ) : (
          <div key={block.index} className="did live fresh">
            <div className="did-head">
              <span className="seal" aria-hidden="true">
                <Light />起
              </span>
              <span className="verb">起手</span>
              <span className="target">{block.name}</span>
              <span className="leader" aria-hidden="true" />
              <span className="outcome">蓄势中</span>
            </div>
          </div>
        ),
      )}
    </>
  );
}

const FOLD = 4;

type Part = { kind: "item"; item: Item; key: string } | { kind: "act"; tool: ToolItem } | { kind: "fold"; tools: ToolItem[] };

const isLine = (item: Item): boolean =>
  item.kind === "tool" &&
  item.name !== "delegate" &&
  !item.question &&
  !presented(item) &&
  !(item.approval && !item.approval.decision && !item.result);

const looked = (tool: ToolItem) => weigh(tool) === "quiet" && !voided(tool);

function parts(items: Item[]): Part[] {
  const out: Part[] = [];
  for (let at = 0; at < items.length; ) {
    const item = items[at];
    if (!isLine(item)) {
      out.push({ kind: "item", item, key: item.kind === "tool" ? item.id : `item-${at}` });
      at++;
      continue;
    }
    let end = at;
    while (end < items.length && isLine(items[end]) && looked(items[end] as ToolItem)) end++;
    if (end - at >= FOLD) {
      out.push({ kind: "fold", tools: items.slice(at, end) as ToolItem[] });
      at = end;
    } else {
      const stop = Math.max(end, at + 1);
      for (const tool of items.slice(at, stop) as ToolItem[]) out.push({ kind: "act", tool });
      at = stop;
    }
  }
  return out;
}

function Folded({ tools }: { tools: ToolItem[] }) {
  const fresh = useFresh();
  const [open, setOpen] = useState(false);
  const counts = new Map<string, number>();
  for (const tool of tools) counts.set(sealOf(tool), (counts.get(sealOf(tool)) ?? 0) + 1);
  return (
    <>
      <div className={`did quiet folded ${fresh.className}`} style={fresh.style}>
        <button type="button" className="did-head" aria-expanded={open} onClick={() => setOpen(!open)}>
          <span className="seal" aria-hidden="true">
            览
          </span>
          <span className="verb">查阅</span>
          <span className="target">{[...counts].map(([seal, count]) => `${seal} ${count}`).join("，")}</span>
          <span className="leader" aria-hidden="true" />
          <span className="outcome">{tools.length} 处</span>
        </button>
      </div>
      {open && (
        <div className="folded-acts">
          {tools.map((tool) => (
            <ToolCard key={tool.id} tool={tool} />
          ))}
        </div>
      )}
    </>
  );
}

export interface Props {
  sessionId?: string;
  rows: Row[];
  stream?: StreamBlock[];
  queued: QueuedMessage[];
  status: Status;
  mode: Mode;
  origin: "user" | "agent" | "schedule";
  sessions: SessionItem[];
  copied: number;
  frozen: boolean;
  onOpen: (id: string) => void;
  onOpenSplit?: (id: string) => void;
  onLandSubagent?: (id: string) => void;
  onLandSubagentBatch?: (ids: string[]) => Promise<void> | void;
  onDecide: (toolUseId: string, decision: Decision) => void;
  onAnswer: (toolUseId: string, answers: Reply[] | null) => void;
  onUndo: (turn: number) => void;
  onFork?: (turn: number, text: string) => void;
  onOpenFile?: (path: string, reveal: boolean, snapshot?: string, version?: number) => Promise<string>;
  onOpenSource?: (path: string, line?: number) => void;
  onPicture?: (path: string, snapshot?: string) => Promise<Image>;
  versionOf?: (path: string, snapshot?: string) => number | undefined;
  onForward?: (text: string) => void;
  onDeliverNow?: () => void;
  onRecallQueued?: (index: number, message: QueuedMessage) => void;
  onCancelQueued?: (index: number) => void;
  onQuoteToMain?: (quote: ComposerQuoteInput) => void;
  onQuoteToAside?: (quote: ComposerQuoteInput) => void;
  onAttachToMain?: (path: string) => void;
  onAttachToAside?: (path: string) => void;
  onAttachImageToMain?: (image: Image) => void;
  onAttachImageToAside?: (image: Image) => void;
}

function formatSelectionQuote(raw: string): ComposerQuoteInput {
  const trimmed = raw.trim();
  const lines = trimmed.split(/\r?\n/);
  const content = lines.map((line) => `> ${line}`).join("\n");
  const meta = lines.length > 1 ? `${lines.length} 行 · ${trimmed.length} 字` : `${trimmed.length} 字`;
  return { label: "引用对话", meta, content };
}

function UndoButton({ turn, onUndo }: { turn: number; onUndo: (turn: number) => void }) {
  const [asking, setAsking] = useState(false);
  return (
    <span className="bubble-anchor">
      <button
        type="button"
        className="icon-button danger"
        aria-expanded={asking}
        title={t("transcript.undoTitle")}
        onClick={() => setAsking(!asking)}
      >
        <Icon name="arrow-counterclockwise" size={14} />
        <span className="sr-only">撤回这一轮起的改动</span>
      </button>
      {asking && (
        <ConfirmBubble
          label="撤回这一轮起的改动"
          confirm="确认撤回"
          onConfirm={() => (setAsking(false), onUndo(turn))}
          onCancel={() => setAsking(false)}
        >
          <p>分身从这一轮起改的文件都会恢复原样，它新建的会删掉。</p>
        </ConfirmBubble>
      )}
    </span>
  );
}

function SaidText({ text }: { text: string }) {
  const body = useRef<HTMLDivElement>(null);
  const [open, setOpen] = useState(false);
  const [more, setMore] = useState(false);

  const measure = useCallback(() => {
    if (!open && body.current) {
      const next = body.current.scrollHeight > body.current.clientHeight + 1;
      setMore((prev) => (prev === next ? prev : next));
    }
  }, [open]);

  useLayoutEffect(() => {
    if (!open && body.current) {
      const next = body.current.scrollHeight > body.current.clientHeight + 1;
      setMore((prev) => (prev === next ? prev : next));
    }
  }, [text, open]);

  useEffect(() => {
    const el = body.current;
    if (open || !el) return;
    return observeSharedResize(el, measure);
  }, [open, measure]);

  return (
    <div className="said-body">
      <div ref={body} className={`said-text ${open ? "open" : "held"}`}>
        {text}
      </div>
      {(more || open) && (
        <button type="button" className="said-more" aria-expanded={open} onClick={() => setOpen(!open)}>
          {open ? "收起" : "展开"}
        </button>
      )}
    </div>
  );
}

function Queued({
  message,
  onDeliverNow,
  onRecall,
  onCancel,
  onViewImage,
}: {
  message: QueuedMessage;
  onDeliverNow?: () => void;
  onRecall?: () => void;
  onCancel?: () => void;
  onViewImage: (images: Image[], at: number) => void;
}) {
  const [sent, setSent] = useState(false);
  const [acting, setActing] = useState(false);
  const { text, images, files } = message;
  const hasAttachments = images.length > 0 || files.length > 0;
  const hasActions = !!(onDeliverNow || onRecall || onCancel);
  const disabled = sent || acting;
  return (
    <div className="said-queued">
      <div className="original queued">
        <span className="seal" aria-hidden="true">
          音
        </span>
        <div className="original-content">
          {(text || !hasAttachments) && <div className="said-text">{text || "（附件）"}</div>}
          {images.length > 0 && (
            <div className="shots">
              {images.map((image, at) => {
                const ext = image.media_type.replace(/^image\//, "").toUpperCase() || "IMG";
                return (
                  <span key={at} className="file-chip openable shot-chip">
                    <button
                      type="button"
                      className="file-chip-open"
                      title="点开看大图（支持缩放）"
                      onClick={() => onViewImage(images, at)}
                    >
                      <img className="shot-chip-thumb" src={imageSource(image)} alt={`本尊附的第 ${at + 1} 张图`} />
                      <span className="file-chip-name">图片 {at + 1}</span>
                      <span className="file-chip-size">{ext}</span>
                    </button>
                  </span>
                );
              })}
            </div>
          )}
        </div>
        {hasActions && (
          <div className="queued-actions">
            {onDeliverNow && (
              <button
                type="button"
                className="icon-button queued-now"
                disabled={disabled}
                title={sent ? "正在立即传音…" : "立即传音：打断当前这一步，马上把这句话交给分身"}
                onClick={() => {
                  setSent(true);
                  onDeliverNow();
                }}
              >
                <Icon name="send" size={14} />
                <span className="sr-only">立即传音</span>
              </button>
            )}
            {onRecall && (
              <button
                type="button"
                className="icon-button queued-action"
                disabled={disabled}
                title="撤回修改：撤回这条在途传音并放回输入框修改"
                onClick={() => {
                  setActing(true);
                  onRecall();
                }}
              >
                <Icon name="arrow-counterclockwise" size={14} />
                <span className="sr-only">撤回修改</span>
              </button>
            )}
            {onCancel && (
              <button
                type="button"
                className="icon-button queued-action queued-cancel"
                disabled={disabled}
                title="取消传音：撤回并放弃这条在途传音"
                onClick={() => {
                  setActing(true);
                  onCancel();
                }}
              >
                <Icon name="x-lg" size={14} />
                <span className="sr-only">取消传音</span>
              </button>
            )}
          </div>
        )}
      </div>
      {files.length > 0 && (
        <div className="said-files">
          {files.map((path) => {
            const name = path.replace(/^.*[\\/]/, "") || path;
            return (
              <span key={path} className="file-chip" title={path}>
                <Icon name="file-earmark-text" size={14} />
                <span className="file-chip-name">{name}</span>
              </span>
            );
          })}
        </div>
      )}
      <div className="said-foot">
        <span className="said-meta">{sent ? "正在打断当前步骤，立即传音…" : "传音在途，分身做完这一步就会听到"}</span>
      </div>
    </div>
  );
}

const VEIN_LEN = 140;

/**
 * Light running down the turn's rail while the 分身 works, and sweeping back up in gold when it finishes.
 * Driven in explicit pixels via Web Animations API + ResizeObserver instead of CSS percentage `translateY(±50%)`,
 * because WebKit CoreAnimation caches the initial pixel value of percentage transforms on accelerated layers and
 * leaves the light stranded mid-rail as `.turn-did` grows during streaming.
 */
function Vein({ closing }: { closing: boolean }) {
  const trackRef = useRef<HTMLSpanElement>(null);
  const pulseRef = useRef<HTMLSpanElement>(null);
  const lastYRef = useRef<number | null>(null);

  useLayoutEffect(() => {
    const track = trackRef.current;
    const pulse = pulseRef.current;
    if (!track || !pulse || typeof pulse.animate !== "function") return;
    if (typeof window !== "undefined" && window.matchMedia?.("(prefers-reduced-motion: reduce)").matches) return;

    let anim: Animation | null = null;
    let span = 0;
    let duration = 2200;

    const startAnim = (keyframes: Keyframe[], options: KeyframeAnimationOptions): Animation => {
      const next = pulse.animate(keyframes, options);
      next.finished?.catch?.(() => undefined);
      return next;
    };

    const readCurrentY = (): number | null => {
      if (!anim || span <= 0 || duration <= 0 || typeof anim.currentTime !== "number") return null;
      const progress = (((anim.currentTime % duration) + duration) % duration) / duration;
      return -VEIN_LEN + progress * (span + VEIN_LEN);
    };

    if (closing) {
      span = Math.max(track.clientHeight, 24);
      const prevY = lastYRef.current;
      const startY = prevY !== null && prevY > 24 ? Math.min(prevY, span) : span;
      anim = startAnim(
        [
          { transform: `translate3d(0, ${Math.round(startY)}px, 0)` },
          { transform: `translate3d(0, ${-VEIN_LEN}px, 0)` },
        ],
        {
          duration: 900,
          easing: "cubic-bezier(0.2, 0.8, 0.2, 1)",
          fill: "forwards",
        },
      );
      return () => {
        lastYRef.current = null;
        anim?.cancel();
      };
    }

    const sync = () => {
      const nextSpan = Math.max(track.clientHeight, 24);
      if (anim && Math.abs(nextSpan - span) < 1) return;
      const prevY = readCurrentY() ?? lastYRef.current;
      anim?.cancel();

      span = nextSpan;
      const total = span + VEIN_LEN;
      duration = Math.min(3600, Math.max(1500, Math.round((total / 220) * 1000)));
      anim = startAnim(
        [
          { transform: `translate3d(0, ${-VEIN_LEN}px, 0)` },
          { transform: `translate3d(0, ${span}px, 0)` },
        ],
        {
          duration,
          iterations: Infinity,
          easing: "linear",
        },
      );
      if (prevY !== null && prevY > -VEIN_LEN && prevY < span) {
        anim.currentTime = ((prevY + VEIN_LEN) / total) * duration;
      }
      lastYRef.current = null;
    };

    sync();
    const unobserve = observeSharedResize(track, sync);
    return () => {
      lastYRef.current = readCurrentY();
      unobserve();
      anim?.cancel();
    };
  }, [closing]);

  return (
    <span ref={trackRef} className="vein" aria-hidden="true">
      <span ref={pulseRef} className="vein-pulse" />
    </span>
  );
}

const SEAM = <div className="seam">以上是分叉时带过来的前情，以下是这个分叉自己的</div>;
const EMPTY_FAMILY: Family = { sessions: [], onOpen: () => undefined };

interface TurnRowProps {
  row: Row;
  last: boolean;
  closing: boolean;
  task: "agent" | "schedule" | null;
  ownFirst: boolean;
  copied: number;
  canUndo: boolean;
  canFork: boolean;
  frozen: boolean;
  status: Status;
  mode: Mode;
  family: Family;
  sessionId?: string;
  stream?: StreamBlock[];
  hasOpenFile: boolean;
  fileNote: { path: string; text: string; failed: boolean } | null;
  onUndo: (turn: number) => void;
  onFork?: (turn: number, text: string) => void;
  onDecide: (toolUseId: string, decision: Decision) => void;
  onAnswer: (toolUseId: string, answers: Reply[] | null) => void;
  onForward?: (text: string) => void;
  onViewImage: (images: Image[], at: number) => void;
  onOpenAttached: (path: string, reveal: boolean) => void;
  onAttachToMain?: (path: string) => void;
  onAttachToAside?: (path: string) => void;
  onAttachImageToMain?: (image: Image) => void;
  onAttachImageToAside?: (image: Image) => void;
}

const TurnRow = memo(function TurnRow({
  row,
  last,
  closing,
  task,
  ownFirst,
  copied,
  canUndo,
  canFork,
  frozen,
  status,
  mode,
  family,
  sessionId,
  stream,
  hasOpenFile,
  fileNote,
  onUndo,
  onFork,
  onDecide,
  onAnswer,
  onForward,
  onViewImage,
  onOpenAttached,
  onAttachToMain,
  onAttachToAside,
  onAttachImageToMain,
  onAttachImageToAside,
}: TurnRowProps) {
  const { t: tr } = useI18n();
  const who = task === "agent" ? tr("transcript.whoAgent") : task === "schedule" ? tr("transcript.whoSchedule") : row.prompt.steering ? tr("transcript.whoSteered") : null;
  const [copiedKey, setCopiedKey] = useState<string | null>(null);
  useEffect(() => {
    if (!copiedKey) return;
    const timer = window.setTimeout(() => setCopiedKey(null), 1500);
    return () => window.clearTimeout(timer);
  }, [copiedKey]);
  return (
    <section className={`turn ${last ? "latest" : ""} ${last && closing ? "closing" : ""}`} data-turn-key={row.key}>
      {ownFirst && SEAM}
      <div className="turn-said">
        <div className="said-top">
          {canUndo && <UndoButton turn={row.turn} onUndo={onUndo} />}
          {canFork && (
            <button
              type="button"
              className="icon-button"
              title={tr("transcript.forkHereTitle")}
              onClick={() => onFork?.(row.turn, row.prompt.text)}
            >
              <Icon name="signpost-split" size={14} />
              <span className="sr-only">{tr("transcript.forkHereLabel")}</span>
            </button>
          )}
          <span className="said-when">
            {who && `${who}，`}
            {time(row.prompt.ts)}
          </span>
        </div>
        <div className="original" title={`${who ?? tr("transcript.whoUser")}，${time(row.prompt.ts)}`}>
          <span className="seal" aria-hidden="true">
            {task === "agent"
              ? tr("transcript.sealAgent")
              : task === "schedule"
                ? tr("transcript.sealSchedule")
                : row.prompt.steering
                  ? tr("transcript.sealSteer")
                  : tr("transcript.sealOrder")}
          </span>
          <div className="original-content">
            {row.prompt.text && <SaidText text={row.prompt.text} />}
            {row.prompt.images.length > 0 && (
              <div className="shots">
                {row.prompt.images.map((image, at) => {
                  const ext = image.media_type.replace(/^image\//, "").toUpperCase() || "IMG";
                  const key = `img-${at}`;
                  return (
                    <span key={at} className="file-chip openable shot-chip">
                      <button
                        type="button"
                        className="file-chip-open"
                        title="点开看大图（支持缩放）"
                        onClick={() => onViewImage(row.prompt.images, at)}
                      >
                        <img className="shot-chip-thumb" src={imageSource(image)} alt={`本尊附的第 ${at + 1} 张图`} />
                        <span className="file-chip-name">图片 {at + 1}</span>
                        <span className="file-chip-size">{ext}</span>
                      </button>
                      <button
                        type="button"
                        className="file-chip-reveal"
                        title={copiedKey === key ? "已复制" : "复制图片"}
                        aria-label={`复制第 ${at + 1} 张图`}
                        onClick={() => void copyImageToClipboard(image).then((ok) => ok && setCopiedKey(key))}
                      >
                        <Icon name={copiedKey === key ? "check-lg" : "copy"} size={13} />
                      </button>
                      {onAttachImageToMain && (
                        <button
                          type="button"
                          className="file-chip-reveal"
                          title="引用到对话"
                          aria-label={`引用第 ${at + 1} 张图到对话`}
                          onClick={() => onAttachImageToMain(image)}
                        >
                          <Icon name="quote" size={13} />
                        </button>
                      )}
                      {onAttachImageToAside && (
                        <button
                          type="button"
                          className="file-chip-reveal"
                          title="引用到旁聊"
                          aria-label={`引用第 ${at + 1} 张图到旁聊`}
                          onClick={() => onAttachImageToAside(image)}
                        >
                          <Icon name="chat-left-quote" size={13} />
                        </button>
                      )}
                    </span>
                  );
                })}
              </div>
            )}
          </div>
        </div>
        {row.prompt.files.length > 0 && (
          <div className="said-files">
            {row.prompt.files.map((file) => {
              const how = file.is_dir
                ? "文件夹路径随这句话给了分身，由分身自行读取处理"
                : file.inline
                  ? file.document
                    ? "取出的文字与文件路径随这句话一起给了分身，分身也可调用工具处理原文件"
                    : "它的内容随这句话一起给了分身"
                  : "文件路径随这句话给了分身，由分身自行调用工具读取处理";
              const key = `file-${file.path}`;
              return (
                <span key={file.path} className="file-chip openable">
                  <button
                    type="button"
                    className="file-chip-open"
                    disabled={!hasOpenFile}
                    title={`${file.path}\n${how}\n点开：用系统默认的程序打开`}
                    onClick={() => onOpenAttached(file.path, false)}
                  >
                    {file.is_dir ? <Icon name="folder2" size={14} /> : <Icon name="file-earmark-text" size={14} />}
                    <span className="file-chip-name">{file.path.replace(/^.*[\\/]/, "")}</span>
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
                  </button>
                  <button
                    type="button"
                    className="file-chip-reveal"
                    disabled={!hasOpenFile}
                    title="在文件夹中显示"
                    onClick={() => onOpenAttached(file.path, true)}
                  >
                    <Icon name="folder2-open" size={14} />
                    <span className="sr-only">在文件夹中显示 {file.path.replace(/^.*[\\/]/, "")}</span>
                  </button>
                  <button
                    type="button"
                    className="file-chip-reveal"
                    title={copiedKey === key ? "已复制" : "复制文件路径"}
                    aria-label={`复制路径 ${file.path.replace(/^.*[\\/]/, "")}`}
                    onClick={() => navigator.clipboard?.writeText(file.path).then(() => setCopiedKey(key), () => undefined)}
                  >
                    <Icon name={copiedKey === key ? "check-lg" : "copy"} size={13} />
                  </button>
                  {onAttachToMain && (
                    <button
                      type="button"
                      className="file-chip-reveal"
                      title="引用到对话"
                      aria-label={`引用 ${file.path.replace(/^.*[\\/]/, "")} 到对话`}
                      onClick={() => onAttachToMain(file.path)}
                    >
                      <Icon name="quote" size={13} />
                    </button>
                  )}
                  {onAttachToAside && (
                    <button
                      type="button"
                      className="file-chip-reveal"
                      title="引用到旁聊"
                      aria-label={`引用 ${file.path.replace(/^.*[\\/]/, "")} 到旁聊`}
                      onClick={() => onAttachToAside(file.path)}
                    >
                      <Icon name="chat-left-quote" size={13} />
                    </button>
                  )}
                </span>
              );
            })}
          </div>
        )}
        {fileNote && row.prompt.files.some((file) => file.path === fileNote.path) && (
          <p className={`file-note ${fileNote.failed ? "failed" : ""}`} role="status">
            {fileNote.text}
          </p>
        )}
      </div>
      <div className={`turn-did ${last && status === "running" ? "live" : ""}`}>
        {parts(row.items).map((part) =>
          part.kind === "act" ? (
            <ToolCard key={part.tool.id} tool={part.tool} />
          ) : part.kind === "fold" ? (
            <Folded key={`fold-${part.tools[0].id}`} tools={part.tools} />
          ) : (
            <ItemView
              key={part.key}
              item={part.item}
              mode={mode}
              family={family}
              frozen={frozen}
              onDecide={onDecide}
              onAnswer={onAnswer}
              onForward={frozen ? undefined : onForward}
            />
          ),
        )}
        {last && <Streaming sessionId={sessionId} blocks={stream} frozen={frozen} />}
        {last && copied > 0 && row.turn <= copied && SEAM}
        {last && (status === "running" || (closing && row.items.length > 0)) && <Vein closing={closing} />}
        {last && status === "running" && <span className="vein-tip" aria-hidden="true" />}
      </div>
    </section>
  );
});

export function Transcript({
  sessionId,
  rows,
  stream,
  queued,
  status,
  mode,
  origin,
  sessions,
  copied,
  frozen,
  onOpen,
  onOpenSplit,
  onLandSubagent,
  onLandSubagentBatch,
  onDecide,
  onAnswer,
  onUndo,
  onFork,
  onOpenFile,
  onOpenSource,
  onPicture,
  versionOf,
  onForward,
  onDeliverNow,
  onRecallQueued,
  onCancelQueued,
  onQuoteToMain,
  onQuoteToAside,
  onAttachToMain,
  onAttachToAside,
  onAttachImageToMain,
  onAttachImageToAside,
}: Props) {
  const family = useMemo<Family>(
    () => ({
      sessions,
      onOpen,
      onOpenSplit,
      onLand: onLandSubagent,
      onLandBatch: onLandSubagentBatch,
    }),
    [sessions, onOpen, onOpenSplit, onLandSubagent, onLandSubagentBatch],
  );
  const undoable = useMemo(() => undoableTurns(rows, copied), [rows, copied]);

  const live = useRef(false);
  const seen = useRef<number | null>(null);
  const count = rows.reduce((sum, row) => sum + row.items.length, 0);
  live.current = seen.current !== null && (status !== "idle" || frozen) && count - seen.current <= 12;
  useLayoutEffect(() => {
    seen.current = count;
  }, [count]);

  const [fileNote, setFileNote] = useState<{ path: string; text: string; failed: boolean } | null>(null);
  const noteTimer = useRef<ReturnType<typeof setTimeout>>(undefined);
  useEffect(() => () => clearTimeout(noteTimer.current), []);

  const onOpenFileRef = useRef(onOpenFile);
  onOpenFileRef.current = onOpenFile;
  const openFile = useCallback((path: string, reveal: boolean) => {
    const fn = onOpenFileRef.current;
    if (!fn) return;
    clearTimeout(noteTimer.current);
    setFileNote(null);
    fn(path, reveal)
      .then(
        (done) => {
          if (done === "revealed" && !reveal) {
            setFileNote({ path, text: "这是可执行文件，不从这里直接运行，已在文件夹中显示。", failed: false });
          }
        },
        (error) => setFileNote({ path, text: String(error), failed: true }),
      )
      .finally(() => {
        noteTimer.current = setTimeout(() => setFileNote(null), 5000);
      });
  }, []);

  const [viewing, setViewing] = useState<{ images: Image[]; at: number } | null>(null);
  const viewImage = useCallback((images: Image[], at: number) => setViewing({ images, at }), []);
  const [closing, setClosing] = useState(false);
  const was = useRef(status);
  const closes = useRef<ReturnType<typeof setTimeout>>(undefined);
  useEffect(() => {
    const finished = was.current === "running" && status === "idle";
    was.current = status;
    if (finished) {
      setClosing(true);
      clearTimeout(closes.current);
      closes.current = setTimeout(() => setClosing(false), 2200);
    } else if (status === "running") {
      clearTimeout(closes.current);
      setClosing(false);
    }
  }, [status]);
  useEffect(() => () => clearTimeout(closes.current), []);

  const scroller = useRef<HTMLDivElement>(null);
  const pinned = useRef(true);
  const lastScrollTop = useRef(0);
  const said = useRef(rows.length + queued.length);
  const totalCount = rows.length + queued.length;
  useLayoutEffect(() => {
    const element = scroller.current;
    if (!element) return;
    const arriving = totalCount > said.current && inFlight();
    said.current = totalCount;
    if (arriving) pinned.current = true;
    if (pinned.current) {
      element.scrollTop = element.scrollHeight;
      lastScrollTop.current = element.scrollTop;
    }
    if (arriving) {
      const messages = element.querySelectorAll<HTMLElement>(".turn-said .original");
      land(messages[messages.length - 1] ?? null);
    }
  }, [totalCount, count, stream]);

  const files = useMemo<Files | null>(
    () =>
      onOpenFile && onPicture
        ? {
            open: onOpenFile,
            picture: onPicture,
            versionOf,
            openSource: onOpenSource,
            attachFileToMain: frozen ? undefined : onAttachToMain,
            attachFileToAside: frozen ? undefined : onAttachToAside,
            attachImageToMain: frozen ? undefined : onAttachImageToMain,
            attachImageToAside: frozen ? undefined : onAttachImageToAside,
          }
        : null,
    [onOpenFile, onPicture, versionOf, onOpenSource, frozen, onAttachToMain, onAttachToAside, onAttachImageToMain, onAttachImageToAside],
  );

  const canQuote = !frozen && (!!onQuoteToMain || !!onQuoteToAside);
  const [selectionQuote, setSelectionQuote] = useState<{ text: string; top: number; left: number; below: boolean } | null>(null);
  const quoteBarRef = useRef<HTMLDivElement>(null);

  const syncSelectionQuote = () => {
    if (!canQuote) {
      setSelectionQuote(null);
      return;
    }
    const root = scroller.current;
    const sel = window.getSelection();
    if (!root || !sel || sel.isCollapsed || sel.rangeCount === 0) {
      setSelectionQuote(null);
      return;
    }
    const text = sel.toString().trim();
    if (!text) {
      setSelectionQuote(null);
      return;
    }
    const range = sel.getRangeAt(0);
    if (!root.contains(range.commonAncestorContainer)) {
      setSelectionQuote(null);
      return;
    }
    const rect = range.getBoundingClientRect();
    if (rect.width === 0 && rect.height === 0) {
      setSelectionQuote(null);
      return;
    }
    const below = rect.top < 76;
    const top = below ? rect.bottom + 8 : rect.top - 8;
    const left = Math.min(Math.max(rect.left + rect.width / 2, 128), window.innerWidth - 128);
    setSelectionQuote({ text, top, left, below });
  };

  useEffect(() => {
    if (!selectionQuote) return;
    const onSelectionChange = () => {
      const sel = window.getSelection();
      if (!sel || sel.isCollapsed || !sel.toString().trim()) {
        setSelectionQuote(null);
      }
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") setSelectionQuote(null);
    };
    const onPointerDown = (event: PointerEvent) => {
      if (quoteBarRef.current?.contains(event.target as Node)) return;
      setSelectionQuote(null);
    };
    document.addEventListener("selectionchange", onSelectionChange);
    window.addEventListener("keydown", onKeyDown);
    window.addEventListener("pointerdown", onPointerDown);
    return () => {
      document.removeEventListener("selectionchange", onSelectionChange);
      window.removeEventListener("keydown", onKeyDown);
      window.removeEventListener("pointerdown", onPointerDown);
    };
  }, [selectionQuote]);

  const [contextMenu, setContextMenu] = useState<{
    x: number;
    y: number;
    selectionText: string;
    codeBlockText: string | null;
    linkHref: string | null;
    blockText: string | null;
    blockLabel: string;
    canScrollTop: boolean;
    canScrollBottom: boolean;
  } | null>(null);
  const contextMenuRef = useRef<HTMLDivElement>(null);
  useMenuFocus(!!contextMenu, contextMenuRef, () => setContextMenu(null));

  useEffect(() => {
    if (!contextMenu) return;
    const onPointerDown = (event: PointerEvent) => {
      if (contextMenuRef.current?.contains(event.target as Node)) return;
      setContextMenu(null);
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") setContextMenu(null);
    };
    const onBlur = () => setContextMenu(null);
    window.addEventListener("pointerdown", onPointerDown);
    window.addEventListener("keydown", onKeyDown);
    window.addEventListener("blur", onBlur);
    return () => {
      window.removeEventListener("pointerdown", onPointerDown);
      window.removeEventListener("keydown", onKeyDown);
      window.removeEventListener("blur", onBlur);
    };
  }, [contextMenu]);

  const openTranscriptContextMenu = (event: React.MouseEvent<HTMLDivElement>) => {
    event.preventDefault();
    event.stopPropagation();
    setSelectionQuote(null);

    const root = scroller.current;
    const sel = window.getSelection();
    let selectionText = "";
    if (root && sel && !sel.isCollapsed && sel.rangeCount > 0) {
      const range = sel.getRangeAt(0);
      if (root.contains(range.commonAncestorContainer)) {
        selectionText = sel.toString();
      }
    }

    const targetEl = event.target instanceof HTMLElement ? event.target : null;
    const preEl = targetEl?.closest("pre");
    const codeBlockText = preEl ? (preEl.querySelector("code")?.textContent ?? preEl.textContent ?? "").trim() || null : null;
    const linkEl = targetEl?.closest<HTMLAnchorElement>("a[href]");
    const linkHref = linkEl?.href || null;

    const proseEl = targetEl?.closest<HTMLElement>(".prose");
    const originalEl = targetEl?.closest<HTMLElement>(".original .said-text");
    let blockText: string | null = null;
    let blockLabel = "复制整段内容";
    if (proseEl) {
      blockText = renderedText(proseEl);
      blockLabel = "复制整段回复";
    } else if (originalEl) {
      blockText = renderedText(originalEl);
      blockLabel = "复制这条消息";
    }

    const canScrollTop = !!root && root.scrollTop > 24;
    const canScrollBottom = !!root && root.scrollHeight - root.scrollTop - root.clientHeight > 24;

    const hasAnyAction =
      Boolean(selectionText.trim()) ||
      Boolean(codeBlockText) ||
      Boolean(linkHref) ||
      Boolean(blockText) ||
      canScrollTop ||
      canScrollBottom;
    if (!hasAnyAction) {
      setContextMenu(null);
      return;
    }

    const menuWidth = 188;
    const menuHeight = 240;
    const x = Math.min(event.clientX, Math.max(8, window.innerWidth - menuWidth - 8));
    const y = Math.min(event.clientY, Math.max(8, window.innerHeight - menuHeight - 8));
    setContextMenu({
      x,
      y,
      selectionText,
      codeBlockText,
      linkHref,
      blockText,
      blockLabel,
      canScrollTop,
      canScrollBottom,
    });
  };

  const sendSelectionQuote = (target: "main" | "aside") => {
    if (!selectionQuote) return;
    const formatted = formatSelectionQuote(selectionQuote.text);
    window.getSelection()?.removeAllRanges();
    setSelectionQuote(null);
    if (target === "main") onQuoteToMain?.(formatted);
    else onQuoteToAside?.(formatted);
  };

  const showTurnRail = rows.length >= 2;
  const [activeTurnKey, setActiveTurnKey] = useState<string | null>(() => rows[rows.length - 1]?.key ?? null);
  const [hoveredTurn, setHoveredTurn] = useState<{
    index: number;
    label: string;
    when: string;
    top: number;
    left: number;
  } | null>(null);

  const syncActiveTurn = useCallback(() => {
    const el = scroller.current;
    if (!el || rows.length < 2) return;
    const sections = el.querySelectorAll<HTMLElement>("section.turn[data-turn-key]");
    if (sections.length === 0) return;
    const threshold = el.scrollTop + 96;
    let current = sections[0].dataset.turnKey ?? null;
    for (const sec of sections) {
      if (sec.offsetTop <= threshold) {
        current = sec.dataset.turnKey ?? current;
      } else {
        break;
      }
    }
    setActiveTurnKey((prev) => (prev === current ? prev : current));
  }, [rows.length]);

  useEffect(() => {
    if (rows.length < 2) {
      setActiveTurnKey(rows[0]?.key ?? null);
      setHoveredTurn(null);
      return;
    }
    if (pinned.current) {
      setActiveTurnKey(rows[rows.length - 1]?.key ?? null);
    } else {
      syncActiveTurn();
    }
  }, [rows, syncActiveTurn]);

  const jumpToTurn = useCallback((key: string, isLast: boolean) => {
    const el = scroller.current;
    if (!el) return;
    const sections = el.querySelectorAll<HTMLElement>("section.turn[data-turn-key]");
    let target: HTMLElement | null = null;
    for (const node of sections) {
      if (node.dataset.turnKey === key) {
        target = node;
        break;
      }
    }
    if (!target) return;
    pinned.current = isLast;
    setActiveTurnKey(key);
    setHoveredTurn(null);
    el.scrollTo({ top: target.offsetTop, behavior: "smooth" });
  }, []);

  const turnPreview = (row: Row, index: number) => {
    const text = row.prompt.text.replace(/\s+/g, " ").trim();
    if (text) return text.length > 72 ? `${text.slice(0, 72)}…` : text;
    if (row.prompt.images.length > 0) return `附 ${row.prompt.images.length} 张图片`;
    if (row.prompt.files.length > 0) return `附 ${row.prompt.files.length} 个文件`;
    return `第 ${index + 1} 轮`;
  };

  return (
    <FilesContext.Provider value={files}>
      <Live.Provider value={live}>
        <div className="transcript-shell">
          {showTurnRail && (
            <nav
              className={`turn-rail ${rows.length > 16 ? "dense" : ""}`}
              aria-label="会话轮次导航"
              onMouseLeave={() => setHoveredTurn(null)}
            >
              {rows.map((row, index) => {
                const active = (activeTurnKey ?? rows[rows.length - 1]?.key) === row.key;
                const label = turnPreview(row, index);
                const when = time(row.prompt.ts);
                return (
                  <button
                    key={row.key}
                    type="button"
                    className={`turn-rail-dot ${active ? "active" : ""}`}
                    aria-label={`跳到第 ${index + 1} 轮：${label}`}
                    aria-current={active ? "location" : undefined}
                    onMouseEnter={(event) => {
                      const rect = event.currentTarget.getBoundingClientRect();
                      setHoveredTurn({
                        index: index + 1,
                        label,
                        when,
                        top: rect.top + rect.height / 2,
                        left: rect.right + 10,
                      });
                    }}
                    onFocus={(event) => {
                      const rect = event.currentTarget.getBoundingClientRect();
                      setHoveredTurn({
                        index: index + 1,
                        label,
                        when,
                        top: rect.top + rect.height / 2,
                        left: rect.right + 10,
                      });
                    }}
                    onBlur={() => setHoveredTurn(null)}
                    onClick={() => jumpToTurn(row.key, index === rows.length - 1)}
                  >
                    <span className="turn-rail-pip" aria-hidden="true" />
                  </button>
                );
              })}
            </nav>
          )}
          {hoveredTurn && (
            <div
              className="turn-rail-tip"
              role="tooltip"
              style={{ top: `${hoveredTurn.top}px`, left: `${hoveredTurn.left}px` }}
            >
              <div className="turn-rail-tip-head">
                <span className="turn-rail-tip-idx">#{hoveredTurn.index}</span>
                <span className="turn-rail-tip-when">{hoveredTurn.when}</span>
              </div>
              <div className="turn-rail-tip-text">{hoveredTurn.label}</div>
            </div>
          )}
          <div
            className={`transcript ${showTurnRail ? "has-turn-rail" : ""}`}
            ref={scroller}
            onContextMenu={openTranscriptContextMenu}
            onMouseUp={(event) => {
              if (event.button !== 0) return;
              const target = event.target as Node | null;
              if (target && (contextMenuRef.current?.contains(target) || quoteBarRef.current?.contains(target))) return;
              requestAnimationFrame(syncSelectionQuote);
            }}
            onKeyUp={() => requestAnimationFrame(syncSelectionQuote)}
            onScroll={(event) => {
              const element = event.currentTarget;
              const scrollingUp = element.scrollTop < lastScrollTop.current;
              lastScrollTop.current = element.scrollTop;
              pinned.current = !scrollingUp && element.scrollHeight - element.scrollTop - element.clientHeight < 80;
              if (showTurnRail) syncActiveTurn();
              if (selectionQuote) setSelectionQuote(null);
              if (contextMenu) setContextMenu(null);
            }}
          >
          {rows.map((row, index) => {
            const last = index === rows.length - 1;
            const task = index === 0 && origin !== "user" ? origin : null;
            const ownFirst = copied > 0 && row.turn > copied && (index === 0 || rows[index - 1].turn <= copied);
            const canUndo = !frozen && status === "idle" && !row.prompt.steering && undoable.has(row.turn);
            const canFork = !!onFork && !row.prompt.steering && row.turn > 0;
            const matchingNote = fileNote && row.prompt.files.some((f) => f.path === fileNote.path) ? fileNote : null;
            const hasDelegate = row.items.some((item) => item.kind === "tool" && item.name === "delegate");
            return (
              <TurnRow
                key={row.key}
                row={row}
                last={last}
                closing={last && closing}
                task={task}
                ownFirst={ownFirst}
                copied={copied}
                canUndo={canUndo}
                canFork={canFork}
                frozen={frozen}
                status={last ? status : "idle"}
                mode={mode}
                family={hasDelegate ? family : EMPTY_FAMILY}
                sessionId={last ? sessionId : undefined}
                stream={last ? stream : undefined}
                hasOpenFile={!!onOpenFile}
                fileNote={matchingNote}
                onUndo={onUndo}
                onFork={onFork}
                onDecide={onDecide}
                onAnswer={onAnswer}
                onForward={onForward}
                onViewImage={viewImage}
                onOpenAttached={openFile}
                onAttachToMain={frozen ? undefined : onAttachToMain}
                onAttachToAside={frozen ? undefined : onAttachToAside}
                onAttachImageToMain={frozen ? undefined : onAttachImageToMain}
                onAttachImageToAside={frozen ? undefined : onAttachImageToAside}
              />
            );
          })}
          {queued.length > 0 && (
            <section className="turn turn-queued">
              <div className="turn-said">
                {queued.map((message, at) => (
                  <Queued
                    key={at}
                    message={message}
                    onDeliverNow={frozen ? undefined : onDeliverNow}
                    onRecall={frozen || !onRecallQueued ? undefined : () => onRecallQueued(at, message)}
                    onCancel={frozen || !onCancelQueued ? undefined : () => onCancelQueued(at)}
                    onViewImage={(images, imgAt) => setViewing({ images, at: imgAt })}
                  />
                ))}
              </div>
            </section>
          )}
          {viewing && (
            <Viewer
              images={viewing.images}
              at={viewing.at}
              whose="本尊附的"
              onClose={() => setViewing(null)}
              onAttachMain={frozen ? undefined : onAttachImageToMain}
              onAttachAside={frozen ? undefined : onAttachImageToAside}
            />
          )}
          {selectionQuote && (
            <div
              ref={quoteBarRef}
              className={`selection-quote-bar ${selectionQuote.below ? "below" : "above"}`}
              style={{ top: `${selectionQuote.top}px`, left: `${selectionQuote.left}px` }}
              role="toolbar"
              aria-label="引用选中内容"
              onMouseDown={(event) => event.preventDefault()}
            >
              {onQuoteToMain && (
                <button
                  type="button"
                  className="selection-quote-btn"
                  title={t("transcript.quoteToMain")}
                  onClick={() => sendSelectionQuote("main")}
                >
                  <Icon name="quote" size={13} />
                  <span>{t("transcript.quoteToMain")}</span>
                </button>
              )}
              {onQuoteToMain && onQuoteToAside && <span className="selection-quote-sep" aria-hidden="true" />}
              {onQuoteToAside && (
                <button
                  type="button"
                  className="selection-quote-btn"
                  title={t("transcript.quoteToAside")}
                  onClick={() => sendSelectionQuote("aside")}
                >
                  <Icon name="chat-left-quote" size={13} />
                  <span>{t("transcript.quoteToAside")}</span>
                </button>
              )}
            </div>
          )}
          {contextMenu &&
            (() => {
              const trimmedSel = contextMenu.selectionText.trim();
              const hasSelection = trimmedSel.length > 0;
              const showBlockCopy = Boolean(contextMenu.blockText) && contextMenu.blockText !== trimmedSel;
              const hasMiddleSection = Boolean(contextMenu.codeBlockText) || Boolean(contextMenu.linkHref) || showBlockCopy;
              const hasScrollSection = contextMenu.canScrollTop || contextMenu.canScrollBottom;
              return (
                <div
                  ref={contextMenuRef}
                  className="tree-context-menu"
                  role="menu"
                  style={{ left: `${contextMenu.x}px`, top: `${contextMenu.y}px` }}
                  onMouseDown={(event) => event.preventDefault()}
                  onContextMenu={(event) => event.preventDefault()}
                >
                  {hasSelection && (
                    <>
                      <button
                        type="button"
                        role="menuitem"
                        className="tree-context-item"
                        onClick={() => {
                          const text = contextMenu.selectionText;
                          setContextMenu(null);
                          navigator.clipboard.writeText(text).catch(() => undefined);
                        }}
                      >
                        复制
                      </button>
                      {!frozen && onQuoteToMain && (
                        <button
                          type="button"
                          role="menuitem"
                          className="tree-context-item"
                          onClick={() => {
                            const quote = formatSelectionQuote(trimmedSel);
                            window.getSelection()?.removeAllRanges();
                            setContextMenu(null);
                            onQuoteToMain(quote);
                          }}
                        >
                          引用到对话
                        </button>
                      )}
                      {!frozen && onQuoteToAside && (
                        <button
                          type="button"
                          role="menuitem"
                          className="tree-context-item"
                          onClick={() => {
                            const quote = formatSelectionQuote(trimmedSel);
                            window.getSelection()?.removeAllRanges();
                            setContextMenu(null);
                            onQuoteToAside(quote);
                          }}
                        >
                          {t("transcript.quoteToAside")}
                        </button>
                      )}
                      {!frozen && onForward && (
                        <button
                          type="button"
                          role="menuitem"
                          className="tree-context-item"
                          onClick={() => {
                            window.getSelection()?.removeAllRanges();
                            setContextMenu(null);
                            onForward(trimmedSel);
                          }}
                        >
                          {t("transcript.forwardToMain")}
                        </button>
                      )}
                      {(hasMiddleSection || hasScrollSection) && <div className="tree-context-sep" role="separator" />}
                    </>
                  )}
                  {contextMenu.codeBlockText && (
                    <button
                      type="button"
                      role="menuitem"
                      className="tree-context-item"
                      onClick={() => {
                        const code = contextMenu.codeBlockText!;
                        setContextMenu(null);
                        navigator.clipboard.writeText(code).catch(() => undefined);
                      }}
                    >
                      复制代码块
                    </button>
                  )}
                  {contextMenu.linkHref && (
                    <button
                      type="button"
                      role="menuitem"
                      className="tree-context-item"
                      onClick={() => {
                        const href = contextMenu.linkHref!;
                        setContextMenu(null);
                        navigator.clipboard.writeText(href).catch(() => undefined);
                      }}
                    >
                      复制链接
                    </button>
                  )}
                  {showBlockCopy && (
                    <button
                      type="button"
                      role="menuitem"
                      className="tree-context-item"
                      onClick={() => {
                        const text = contextMenu.blockText!;
                        setContextMenu(null);
                        navigator.clipboard.writeText(text).catch(() => undefined);
                      }}
                    >
                      {contextMenu.blockLabel}
                    </button>
                  )}
                  {hasMiddleSection && hasScrollSection && <div className="tree-context-sep" role="separator" />}
                  {contextMenu.canScrollTop && (
                    <button
                      type="button"
                      role="menuitem"
                      className="tree-context-item"
                      onClick={() => {
                        setContextMenu(null);
                        setSelectionQuote(null);
                        pinned.current = false;
                        const el = scroller.current;
                        if (el) {
                          lastScrollTop.current = el.scrollTop;
                          el.scrollTo({ top: 0, behavior: "smooth" });
                        }
                      }}
                    >
                      回到顶部
                    </button>
                  )}
                  {contextMenu.canScrollBottom && (
                    <button
                      type="button"
                      role="menuitem"
                      className="tree-context-item"
                      onClick={() => {
                        setContextMenu(null);
                        pinned.current = true;
                        const el = scroller.current;
                        if (el) el.scrollTo({ top: el.scrollHeight, behavior: "smooth" });
                      }}
                    >
                      回到底部
                    </button>
                  )}
                </div>
              );
            })()}
          </div>
        </div>
      </Live.Provider>
    </FilesContext.Provider>
  );
}
