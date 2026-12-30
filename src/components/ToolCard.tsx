import { type CSSProperties, createContext, useContext, useEffect, useMemo, useRef, useState } from "react";
import { type MessageKey, t as trGlobal, useI18n } from "../i18n";
import { type Item, type ToolItem, editsFiles, fileSize, mcpTool, shortCount, todosOf } from "../lib/fold";
import type { Decision, DiffHunk, Image, Mode, SessionItem } from "../lib/types";
import { Icon } from "./Icon";
import { Light } from "./Light";
import { CommandOutput } from "./CommandOutput";
import { Diff, ModelText } from "./Markdown";
import { useSecondsLeft } from "./Questions";
import { Viewer, copyImageToClipboard, imageSource } from "./Viewer";

/**
 * Whether what is put on the page now is put there as it happens, not read back from the log: an act that
 * arrives while the page is watched is stamped onto it; a page of old acts is simply shown.
 */
export const Live = createContext<{ current: boolean }>({ current: false });

/** What the cards may do with the files of the session: open one (or a historical snapshot), show it in its folder, and fetch a picture. */
export interface Files {
  open: (path: string, reveal: boolean, snapshot?: string, version?: number) => Promise<string>;
  picture: (path: string, snapshot?: string) => Promise<Image>;
  /** 1-based version number for `(path, snapshot)` when the file has more than one version in this session. */
  versionOf?: (path: string, snapshot?: string) => number | undefined;
  /** Open a source file in the workbench tab, optionally jumping to a 1-based line number. */
  openSource?: (path: string, line?: number) => void;
  attachFileToMain?: (path: string) => void;
  attachFileToAside?: (path: string) => void;
  attachImageToMain?: (image: Image) => void;
  attachImageToAside?: (image: Image) => void;
}

export const FilesContext = createContext<Files | null>(null);

/** Kinds of file shown as a picture under the act that wrote them. */
const PICTURE_KINDS = /\.(png|jpe?g|gif|webp|svg|bmp|ico)$/i;

export function isPicturePath(path: string): boolean {
  return PICTURE_KINDS.test(path);
}

/**
 * Under an act that wrote or delivered a file: the way to open it with the system's program for it and to its folder,
 * and for a picture, the picture itself (from the step's snapshot when available), which opens at full size when pressed.
 */
export function Written({
  path,
  name,
  snapshot,
  version,
  compact = false,
}: {
  path: string;
  name: string;
  snapshot?: string;
  version?: number;
  compact?: boolean;
}) {
  const files = useContext(FilesContext);
  const resolvedVersion = version ?? files?.versionOf?.(path, snapshot);
  const picture = PICTURE_KINDS.test(path);
  const [image, setImage] = useState<Image | null>(null);
  const [note, setNote] = useState<{ text: string; failed: boolean } | null>(null);
  const [viewing, setViewing] = useState(false);
  useEffect(() => {
    if (!files || !picture) return;
    let current = true;
    files.picture(path, snapshot).then(
      (got) => current && setImage(got),
      (error) => current && setNote({ text: String(error), failed: true }),
    );
    return () => {
      current = false;
    };
  }, [files, path, picture, snapshot]);
  const [copied, setCopied] = useState<"path" | "image" | null>(null);
  useEffect(() => {
    if (!copied) return;
    const timer = window.setTimeout(() => setCopied(null), 1500);
    return () => window.clearTimeout(timer);
  }, [copied]);
  if (!files) return null;
  const open = (reveal: boolean) => {
    setNote(null);
    files.open(path, reveal, reveal ? undefined : snapshot, reveal ? undefined : resolvedVersion).then(
      (done) => done === "revealed" && !reveal && setNote({ text: "这是可执行文件，不从这里直接运行，已在文件夹中显示。", failed: false }),
      (error) => setNote({ text: String(error), failed: true }),
    );
  };
  return (
    <div className={compact ? "written compact" : "written"}>
      {image && (
        <button
          type="button"
          className="shot written-shot"
          title={resolvedVersion ? `点开看大图（v${resolvedVersion} 快照）` : snapshot ? "点开看大图（这一步当时的版本）" : "点开看大图（显示的是文件眼下的样子）"}
          onClick={() => setViewing(true)}
        >
          <img src={imageSource(image)} alt={`分身写的 ${name}`} />
        </button>
      )}
      <div className="written-acts">
        <button
          type="button"
          className="written-icon"
          aria-label={resolvedVersion ? `打开 v${resolvedVersion}` : "打开"}
          title={`${path}\n${resolvedVersion ? `用系统默认的程序打开 v${resolvedVersion} 快照` : snapshot ? "用系统默认的程序打开这一步的版本" : "用系统默认的程序打开"}`}
          onClick={() => open(false)}
        >
          <Icon name="box-arrow-up-right" size={14} />
          {resolvedVersion && <span className="written-ver">v{resolvedVersion}</span>}
        </button>
        <button type="button" className="written-icon" aria-label="在文件夹中显示" title="在文件夹中显示" onClick={() => open(true)}>
          <Icon name="folder2-open" size={14} />
        </button>
        <button
          type="button"
          className={`written-icon ${copied ? "done" : ""}`}
          aria-label={image ? "复制图片" : "复制文件路径"}
          title={copied ? "已复制" : image ? "复制图片" : "复制文件路径"}
          onClick={() => {
            if (image) {
              void copyImageToClipboard(image).then((ok) => ok && setCopied("image"));
            } else {
              navigator.clipboard?.writeText(path).then(() => setCopied("path"), () => undefined);
            }
          }}
        >
          <Icon name={copied ? "check-lg" : "copy"} size={14} />
        </button>
        {(image ? files.attachImageToMain : files.attachFileToMain) && (
          <button
            type="button"
            className="written-icon"
            aria-label="引用到对话"
            title="引用到对话"
            onClick={() => (image ? files.attachImageToMain?.(image) : files.attachFileToMain?.(path))}
          >
            <Icon name="quote" size={14} />
          </button>
        )}
        {(image ? files.attachImageToAside : files.attachFileToAside) && (
          <button
            type="button"
            className="written-icon"
            aria-label="引用到旁聊"
            title="引用到旁聊"
            onClick={() => (image ? files.attachImageToAside?.(image) : files.attachFileToAside?.(path))}
          >
            <Icon name="chat-left-quote" size={14} />
          </button>
        )}
        {note && (
          <span className={`file-note ${note.failed ? "failed" : ""}`} role="status">
            {note.text}
          </span>
        )}
      </div>
      {viewing && image && (
        <Viewer
          images={[image]}
          at={0}
          whose="分身写的"
          onClose={() => setViewing(false)}
          onAttachMain={files.attachImageToMain}
          onAttachAside={files.attachImageToAside}
        />
      )}
    </div>
  );
}

/** Inline image chips for images returned directly by a tool (e.g. Playwright / Chrome DevTools MCP screenshots). */
function ResultPictures({ images }: { images: Image[] }) {
  const files = useContext(FilesContext);
  const [viewing, setViewing] = useState<number | null>(null);
  const [copiedAt, setCopiedAt] = useState<number | null>(null);
  useEffect(() => {
    if (copiedAt === null) return;
    const timer = window.setTimeout(() => setCopiedAt(null), 1500);
    return () => window.clearTimeout(timer);
  }, [copiedAt]);
  return (
    <div className="written">
      <div className="shots">
        {images.map((img, index) => {
          const ext = img.media_type.replace(/^image\//, "").toUpperCase() || "IMG";
          return (
            <span key={index} className="file-chip openable shot-chip">
              <button type="button" className="file-chip-open" title="点开看大图（支持缩放）" onClick={() => setViewing(index)}>
                <img className="shot-chip-thumb" src={imageSource(img)} alt={`工具返回的图片 ${index + 1}`} />
                <span className="file-chip-name">图片 {index + 1}</span>
                <span className="file-chip-size">{ext}</span>
              </button>
              <button
                type="button"
                className="file-chip-reveal"
                title={copiedAt === index ? "已复制" : "复制图片"}
                aria-label={`复制图片 ${index + 1}`}
                onClick={() => void copyImageToClipboard(img).then((ok) => ok && setCopiedAt(index))}
              >
                <Icon name={copiedAt === index ? "check-lg" : "copy"} size={13} />
              </button>
              {files?.attachImageToMain && (
                <button
                  type="button"
                  className="file-chip-reveal"
                  title="引用到对话"
                  aria-label={`引用图片 ${index + 1} 到对话`}
                  onClick={() => files.attachImageToMain?.(img)}
                >
                  <Icon name="quote" size={13} />
                </button>
              )}
              {files?.attachImageToAside && (
                <button
                  type="button"
                  className="file-chip-reveal"
                  title="引用到旁聊"
                  aria-label={`引用图片 ${index + 1} 到旁聊`}
                  onClick={() => files.attachImageToAside?.(img)}
                >
                  <Icon name="chat-left-quote" size={13} />
                </button>
              )}
            </span>
          );
        })}
      </div>
      {viewing !== null && (
        <Viewer
          images={images}
          at={viewing}
          whose="工具返回的"
          onClose={() => setViewing(null)}
          onAttachMain={files?.attachImageToMain}
          onAttachAside={files?.attachImageToAside}
        />
      )}
    </div>
  );
}

/** The things that came onto the page together last, counted, so that each can follow the one before it. */
const arrivals = { at: 0, count: 0 };

/**
 * Whether the thing that calls this came onto the page as it happened: decided once, when it comes. What it
 * gives is the class that says so and the thing's place among those that came with it, which sets how long
 * it waits its turn: several acts sent in one breath are stamped one after another, not all at once.
 */
export function useFresh(): { className: string; style: CSSProperties | undefined } {
  const live = useContext(Live);
  const [nth] = useState(() => {
    if (!live.current) return null;
    const now = performance.now();
    if (now - arrivals.at > 60) arrivals.count = 0;
    arrivals.at = now;
    return Math.min(arrivals.count++, 12);
  });
  return nth === null ? { className: "", style: undefined } : { className: "fresh", style: { "--nth": nth } as CSSProperties };
}

/** How much an act weighs on the page, which its seal shows. */
export type Weight = "live" | "failed" | "wrote" | "act" | "quiet";

/** Acts that only look: they change nothing and reach nowhere outside the machine. */
const LOOKS = new Set(["read_file", "search", "find_files", "batch_inspect", "code_nav", "list_mcp_resources", "read_mcp_resource", "load_skill", "update_todos", "update_steps", "update_focus", "command_output"]);

/** Shorten verbose external CLI scratch/brain directory prefixes for readable one-line headers. */
function compactCliPaths(value: string): string {
  return value
    .replace(/(?:\/Users\/[^/\s]+|~|[A-Za-z]:\\Users\\[^\\\s]+)[/\\]\.gemini[/\\]antigravity[^/\\\s]*[/\\]brain[/\\][0-9a-f-]+[/\\]scratch[/\\]/gi, "[暂存]/")
    .replace(/(?:\/Users\/[^/\s]+|~|[A-Za-z]:\\Users\\[^\\\s]+)[/\\]\.gemini[/\\]antigravity[^/\\\s]*[/\\]brain[/\\][0-9a-f-]+[/\\]/gi, "[脑海]/");
}

/** Whether nothing came of an act because it was not let to, or was taken back. */
export const voided = (tool: ToolItem) => tool.approval?.decision === "deny" || !!tool.result?.meta?.refused || !!tool.undone;

export function weigh(tool: ToolItem): Weight {
  const { result } = tool;
  // Turned down by 本尊, held back by 先谋后动, or taken back since: nothing came of it, and nothing went wrong.
  if (voided(tool)) return "quiet";
  if (!result) return "live";
  if (result.isError) return "failed";
  if (editsFiles(tool.name)) return "wrote";
  return LOOKS.has(tool.name) ? "quiet" : "act";
}

/** The single character stamped on an act: read, search, edit, create, run. */
export function sealOf(tool: ToolItem): string {
  switch (tool.name) {
    case "read_file":
      return "读";
    case "search":
      return "搜";
    case "find_files":
      return "寻";
    case "batch_inspect":
      return "览";
    case "edit_file":
    case "write_file":
      return tool.result?.meta?.created ? "建" : "改";
    case "delete_file":
      return "删";
    case "move_file":
      return "移";
    case "run_command":
      return "行";
    case "command_output":
      return "观";
    case "command_input":
      return "输";
    case "list_mcp_resources":
    case "read_mcp_resource":
      return "器";
    case "present_plan":
      return "呈";
    case "stop_command":
      return "止";
    case "update_todos":
    case "update_steps":
      return "谋";
    case "team_message":
      return "信";
    case "team_board":
      return "板";
    case "team_manage":
      return "阵";
    case "await_subagents":
      return "汇";
    case "stop_subagent":
      return "止";
    case "delegate":
    case "invoke_subagent":
    case "Task":
      return "遣";
    case "manage_task":
      return "观";
    case "ask_question":
      return "问";
    case "load_skill":
      return "技";
    case "install_skill":
      return "习";
    case "install_plugin":
      return "宝";
    case "add_mcp_server":
      return "纳";
    case "document_runtime":
      return "备";
    case "deliver_files":
      return "交";
    case "generate_image":
      return "画";
    case "fetch_url":
      return "网";
    case "web_search":
      return "询";
    case "ask_user":
      return "问";
    case "code_nav":
      return "察";
    case "language_server":
      return "备";
    default:
      // A tool of an MCP server: an instrument borrowed from outside.
      return mcpTool(tool.name) ? "器" : "术";
  }
}

/** Whether a call is a plan the 分身 presented, or is presenting: shown as the plan, not as a line. */
export const presented = (item: Item) => item.kind === "tool" && item.name === "present_plan" && !item.result?.isError && typeof item.input.plan === "string";

/** The plan the 分身 presented in 先谋后动: its title, and the plan as Markdown, to be read and copied. */
export function PlanCard({ tool }: { tool: ToolItem }) {
  const title = typeof tool.input.title === "string" && tool.input.title.trim() ? tool.input.title.trim() : null;
  return (
    <div className="plan-card">
      <div className="plan-head">
        <span className="plan-seal" aria-hidden="true">
          呈
        </span>
        <span>分身呈上的计划</span>
        {title && <strong className="plan-title">{title}</strong>}
      </div>
      <ModelText text={tool.input.plan as string} />
    </div>
  );
}

/** What each operation of `code_nav` is called in the conversation. */
const CODE_NAV: Record<string, string> = {
  definition: "查定义",
  references: "查引用",
  implementations: "查实现",
  hover: "看类型",
  symbols: "看大纲",
  find_symbol: "找符号",
  diagnostics: "查错",
};

/** What a finished or running tool call says in its one-line header. */
function describe(tool: ToolItem): { verb: string; target: string; outcome: string } {
  const text = (name: string) => (typeof tool.input[name] === "string" ? (tool.input[name] as string) : "");
  const { result } = tool;
  const meta = result?.meta;
  const declined = tool.approval?.decision === "deny";
  const refusedLabel = meta?.refusal === "read_only" ? "只读子分身，未执行" : meta?.refusal === "subagent" ? "子分身不可用" : "先谋后动，没有改";
  const waiting = declined
    ? tool.approval?.timedOut
      ? trGlobal("tool.statusTimedOut")
      : trGlobal("tool.statusDenied")
    : meta?.refused
      ? refusedLabel
      : tool.undone
        ? trGlobal("tool.statusUndone")
        : result
          ? ""
          : trGlobal("tool.statusRunning");
  switch (tool.name) {
    case "read_file": {
      // A picture is looked at, not read: its kind and size instead of a count of lines.
      const kind = meta?.picture?.replace("image/", "").toUpperCase();
      const looked = kind && [kind, meta?.width && meta?.height ? `${meta.width}×${meta.height}` : ""].filter(Boolean).join("，");
      const countText =
        typeof meta?.lines === "number"
          ? `${meta.lines} 行`
          : typeof meta?.shown === "number"
            ? `${meta.shown} 行`
            : "已读";
      return { verb: kind ? "看图" : "读取", target: compactCliPaths(text("path")), outcome: waiting || (result!.isError ? "没读到" : looked || countText) };
    }
    case "search":
      return {
        verb: "搜索",
        target: text("pattern"),
        outcome:
          waiting ||
          (result!.isError
            ? "搜索失败"
            : meta?.files_only
              ? `${typeof meta.files === "number" ? meta.files : 0} 个文件${meta.truncated ? "以上" : ""}`
              : `${meta?.matches ?? 0} 处${meta?.truncated ? "以上" : ""}`),
      };
    case "find_files":
      return {
        verb: text("glob") ? "查找" : "列出",
        target: compactCliPaths(text("glob") || text("path")) || "洞府",
        outcome: waiting || (result!.isError ? "没找成" : `${meta?.entries ?? 0} 项${meta?.truncated ? "以上" : ""}`),
      };
    case "batch_inspect": {
      const qs = Array.isArray(tool.input.queries) ? (tool.input.queries as Record<string, unknown>[]) : [];
      const preview = qs
        .slice(0, 3)
        .map((q) => compactCliPaths(String(q.path || q.pattern || q.glob || q.kind || "")))
        .filter(Boolean)
        .join("、");
      const count = meta?.queries ?? qs.length;
      const errPart = meta?.errors ? `（${meta.errors} 项未得）` : "";
      return {
        verb: "批阅",
        target: preview ? `${preview}${qs.length > 3 ? ` 等 ${qs.length} 项` : ""}` : `${count} 项检索`,
        outcome: waiting || (result!.isError ? "批阅失败" : `${count} 项${errPart}${meta?.truncated ? " · 已截断" : ""}`),
      };
    }
    case "edit_file":
    case "write_file": {
      const added = meta?.added ?? 0;
      const removed = meta?.removed ?? 0;
      const hasCounts = added > 0 || removed > 0 || !!meta?.after;
      const doneLabel = hasCounts ? `加 ${added} 行，删 ${removed} 行` : tool.name === "write_file" || meta?.created ? "已写入" : "已修改";
      return {
        verb: meta?.created ? "新建" : tool.name === "write_file" ? "重写" : "修改",
        target: compactCliPaths(text("path")),
        outcome: waiting || (result!.isError ? "没改成" : doneLabel),
      };
    }
    case "delete_file":
      return {
        verb: "删除",
        target: compactCliPaths(text("path")),
        outcome: waiting || (result!.isError ? "没删成" : meta?.removed !== undefined ? `删去 ${meta.removed} 行` : fileSize(meta?.bytes ?? 0)),
      };
    case "move_file":
      return { verb: "挪动", target: `${compactCliPaths(text("path"))} → ${compactCliPaths(text("to"))}`, outcome: waiting || (result!.isError ? "没挪成" : "已挪") };
    case "run_command": {
      const hasCode = meta?.exit_code !== undefined && meta?.exit_code !== null;
      const ended =
        meta?.stopped === "timed out"
          ? "超时停止"
          : meta?.stopped
            ? "已停止"
            : hasCode
              ? meta!.exit_code === 0
                ? "成功"
                : `退出码 ${meta!.exit_code}`
              : result?.isError
                ? "执行失败"
                : "成功";
      // Said only where it holds: the command could write nowhere but the workspace and the temporary directories.
      const where = meta?.sandboxed ? "结界内，" : "";
      const cwd = meta?.cwd ?? text("cwd").trim();
      const cmdText = compactCliPaths(text("command"));
      const target = cwd && cwd !== "." ? `[${compactCliPaths(cwd)}] ${cmdText}` : cmdText;
      if (meta?.background) return { verb: "后台运行", target, outcome: waiting || `${where}已起，编号 ${meta.job}` };
      return { verb: "运行", target, outcome: waiting || (meta || result ? where + ended : "没有运行") };
    }
    case "list_mcp_resources":
      return { verb: "看法器资源", target: text("server"), outcome: waiting || (result!.isError ? "没看到" : `${meta?.results ?? 0} 项`) };
    case "read_mcp_resource":
      return { verb: "读法器资源", target: `${text("server")} · ${text("uri")}`, outcome: waiting || (result!.isError ? "没读到" : "已读") };
    case "present_plan":
      return { verb: "呈上计划", target: text("title"), outcome: waiting || (result!.isError ? "没呈上" : "已呈上") };
    case "command_input": {
      // What was typed, into which job; then how the job stands after it.
      const sent = text("text") ? `← ${text("text")}` : "";
      const closed = tool.input.close === true ? "（结束输入）" : "";
      const state = meta?.running ? "还在跑" : meta?.stopped ? "已停止" : meta?.exit_code === 0 ? "已结束，成功" : `已结束，退出码 ${meta?.exit_code ?? "未知"}`;
      return { verb: "输入后台命令", target: `${text("job")}  ${sent}${closed}`, outcome: waiting || (result!.isError ? "没输进去" : state) };
    }
    case "command_output":
    case "stop_command": {
      // A background command, by its id and command line: still running, stopped, or ended by itself.
      const state = meta?.running ? "还在跑" : meta?.stopped ? "已停止" : meta?.exit_code === 0 ? "已结束，成功" : `已结束，退出码 ${meta?.exit_code ?? "未知"}`;
      return {
        verb: tool.name === "stop_command" ? "停止后台命令" : "看后台输出",
        target: meta?.command ? `${text("job")}  ${meta.command}` : text("job"),
        outcome: waiting || (meta?.command ? state : "没有这个后台命令"),
      };
    }
    case "web_search": {
      // Who searched, when it was not Zhipu: the provider the 分身 works with.
      const prefix = meta?.engine ? `${meta.engine} 代搜，` : "";
      const summary =
        typeof meta?.results === "number"
          ? `${prefix}${meta.results} 条`
          : result?.content?.trim()
            ? `${prefix}已得摘要`
            : `${prefix}已查`;
      return { verb: "问天机阁", target: text("query"), outcome: waiting || (result!.isError ? "没问到" : summary) };
    }
    case "fetch_url":
      return { verb: "抓取网页", target: text("url"), outcome: waiting || (result!.isError ? "没取到" : `${shortCount(meta?.characters ?? 0)} 字`) };
    case "load_skill":
      return { verb: "研读秘籍", target: text("name"), outcome: waiting || (result!.isError ? "没有这部秘籍" : "已读") };
    case "save_memory":
      return {
        verb: "刻入识海",
        target: text("content"),
        outcome: waiting || (result!.isError ? "没记下" : tool.input.scope === "global" ? "已存全局" : "已存洞府"),
      };
    case "delete_memory":
      return {
        verb: "抹去识海",
        target: text("query"),
        outcome: waiting || (result!.isError ? "没删成" : `已删 ${meta?.removed ?? 0} 条`),
      };
    case "install_skill":
      return {
        verb: "习得秘籍",
        target: text("path") ? `${text("source")}  ${text("path")}` : text("source"),
        outcome: waiting || (result!.isError ? "没装成" : `「${meta?.skill ?? ""}」装给${meta?.scope === "user" ? "所有分身" : "这处洞府"}`),
      };
    case "install_plugin":
      return {
        verb: "收入灵宝",
        target: text("path") ? `${text("source")}  ${text("path")}` : text("source"),
        outcome:
          waiting ||
          (result!.isError
            ? "没装成"
            : `「${meta?.display_name ?? meta?.plugin ?? ""}」装给${meta?.scope === "project" ? "这处洞府" : "所有分身"}`),
      };
    case "document_runtime":
      return {
        verb: tool.input.install === true ? "备置文房" : "查看文房",
        target: "做文档、画图用的 Python",
        outcome: waiting || (result!.isError ? "没备成" : meta?.state === "ready" ? (meta.libreoffice ? "已就绪，有 LibreOffice" : "已就绪") : "还没安装"),
      };
    case "deliver_files": {
      const handed = Array.isArray(meta?.files) ? meta.files : [];
      const named = (Array.isArray(tool.input.paths) ? (tool.input.paths as unknown[]) : []).filter((path): path is string => typeof path === "string");
      return {
        verb: "交付文件",
        target: (handed.length ? handed : named).map((path) => path.replace(/^.*[\\/]/, "")).join("、"),
        outcome: waiting || (result!.isError ? "没交成" : `${handed.length} 个`),
      };
    }
    case "generate_image":
      return {
        verb: "作画",
        target: meta?.path ?? text("path"),
        outcome: waiting || (result!.isError ? "没画成" : [meta?.painter, meta?.size].filter(Boolean).join("，")),
      };
    case "add_mcp_server":
      return {
        verb: "收纳法器",
        target: text("name"),
        outcome:
          waiting ||
          (meta?.state === "ready" ? `已连上，${meta.tools?.length ?? 0} 个工具` : meta?.state === "failed" ? "加进清单了，没连上" : meta?.state === "connecting" ? "加进清单了，正在连接" : "没加成"),
      };
    case "team_message":
      return { verb: text("to") ? "传信给" : "查收同伴来信", target: text("to"), outcome: waiting || (result!.isError ? "未送达" : text("to") ? "已投递" : "已查收") };
    case "team_board": {
      const action = text("action");
      const verb =
        action === "post"
          ? trGlobal("team.boardPost")
          : action === "search"
            ? trGlobal("team.boardSearch")
            : action === "edit"
              ? trGlobal("team.boardEdit")
              : action === "delete"
                ? trGlobal("team.boardDelete")
                : trGlobal("team.boardSearch");
      const target =
        action === "post"
          ? text("title") || text("kind")
          : action === "search"
            ? text("query") || text("kind")
            : typeof tool.input.id === "number"
              ? `#${tool.input.id}`
              : "";
      const outcome =
        waiting ||
        (result!.isError
          ? "失败"
          : action === "post" && typeof meta?.id === "number"
            ? `#${meta.id}`
            : action === "search" && typeof meta?.count === "number"
              ? `${meta.count} 条`
              : "已更新");
      return { verb, target, outcome };
    }
    case "team_manage": {
      const action = text("action");
      const verb =
        action === "recruit"
          ? trGlobal("team.manageRecruit")
          : action === "wait"
            ? trGlobal("team.manageWait")
            : action === "wake"
              ? trGlobal("team.manageWake")
              : action === "retire"
                ? trGlobal("team.manageRetire")
                : trGlobal("team.manageRoster");
      const target =
        action === "recruit"
          ? text("name")
          : action === "wake"
            ? text("target")
            : action === "wait"
              ? text("reason")
              : "";
      const outcome =
        waiting ||
        (result!.isError
          ? "未成"
          : action === "recruit"
            ? meta?.branch
              ? `${meta.branch}`
              : "已入队"
            : action === "wait"
              ? meta?.woke_by === "wake" || meta?.woke_by === "message"
                ? "已唤醒"
                : meta?.woke_by === "all_peers_retired"
                  ? "同伴已散"
                  : "已醒"
              : action === "retire"
                ? "已退役"
                : action === "roster" && typeof meta?.count === "number"
                  ? `${meta.count} 员`
                  : "完成");
      return { verb, target, outcome };
    }
    case "await_subagents": {
      const sessions = Array.isArray(tool.input.sessions) ? (tool.input.sessions as unknown[]).filter((s): s is string => typeof s === "string") : [];
      const agents = Array.isArray(meta?.agents) ? meta.agents : [];
      const done = agents.filter((a) => a.reason === "completed").length;
      const target = sessions.length > 0 ? `${sessions.length} 个指定子分身` : "全部后台子分身";
      const outcome =
        waiting ||
        (result!.isError
          ? "未汇合"
          : meta?.timed_out
            ? `${done} / ${agents.length} 已回报（超时）`
            : agents.length > 0
              ? `${done} / ${agents.length} 已回报`
              : "无可等子分身");
      return { verb: "汇合子分身", target, outcome };
    }
    case "stop_subagent":
      return {
        verb: "停止子分身",
        target: text("session"),
        outcome: waiting || (result!.isError ? "未停止" : "已中止"),
      };
    case "ask_user":
      return { verb: "请教本尊", target: "", outcome: waiting || (result!.isError ? "没问成" : "已答") };
    case "language_server": {
      const state = meta?.state === "missing" ? "没装" : meta?.state === "downloaded" ? (tool.input.install === true ? "已下载" : "用下载的") : "已装";
      return { verb: tool.input.install === true ? "下载语言服务" : "看语言服务", target: meta?.server ?? text("language"), outcome: waiting || (result!.isError ? "没成" : state) };
    }
    case "code_nav": {
      const operation = text("operation");
      const verb = CODE_NAV[operation] ?? "察看代码";
      const line = typeof tool.input.line === "number" ? `:${tool.input.line}` : "";
      const what = text("symbol") || text("query");
      const counted = operation === "diagnostics" ? `${meta?.errors ?? 0} 错，共 ${meta?.results ?? 0} 条` : operation === "hover" ? "已得" : `${meta?.results ?? 0} 处`;
      return { verb, target: [`${text("path")}${line}`, what].filter(Boolean).join("  "), outcome: waiting || (result!.isError ? "没查成" : counted) };
    }
    case "update_todos":
    case "update_steps": {
      const list = todosOf(tool) ?? [];
      const current = list.find((todo) => todo.status === "in_progress")?.text ?? "";
      return { verb: "记计划", target: current, outcome: waiting || (result!.isError ? "没记成" : `${list.filter((todo) => todo.status === "done").length} / ${list.length} 已办`) };
    }
    default: {
      const borrowed = mcpTool(tool.name);
      if (borrowed) return { verb: `法器 ${borrowed.server}`, target: borrowed.tool, outcome: waiting || (result!.isError ? "失败" : "完成") };
      const cliTarget = text("focus") || text("Role") || text("description") || text("TaskId") || text("path") || text("command");
      const cliVerb =
        tool.name === "update_focus"
          ? "心神聚焦"
          : tool.name === "invoke_subagent" || tool.name === "Task"
            ? "派出子分身"
            : tool.name === "manage_task"
              ? "察看后台任务"
              : tool.name === "ask_question"
                ? "请教本尊"
                : tool.name;
      return { verb: cliVerb, target: cliTarget, outcome: waiting || (result!.isError ? "失败" : "完成") };
    }
  }
}

/** Where the 子分身 of the session on screen are looked up, and how one is opened or landed. */
export interface Family {
  sessions: SessionItem[];
  onOpen: (id: string) => void;
  onOpenSplit?: (id: string) => void;
  onLand?: (id: string) => void;
  onLandBatch?: (ids: string[]) => Promise<void> | void;
}

function formatElapsedMs(ms?: number): string {
  if (typeof ms !== "number" || ms <= 0) return "";
  if (ms < 1000) return "<1s";
  const secs = Math.round(ms / 1000);
  if (secs < 60) return `${secs}s`;
  const mins = Math.floor(secs / 60);
  const rem = secs % 60;
  return rem ? `${mins}m${rem}s` : `${mins}m`;
}

/**
 * A `delegate` call: the 子分身 it set off, each with how it stands and a way
 * in. One that waits for 本尊 is marked in cinnabar, since its request is on
 * its own page, not this one.
 */
export function DelegateCard({ tool, family }: { tool: ToolItem; family: Family }) {
  const { t } = useI18n();
  const fresh = useFresh();
  const tasks = Array.isArray(tool.input.tasks) ? (tool.input.tasks as Record<string, unknown>[]) : [];
  const text = (value: unknown) => (typeof value === "string" ? value : "");
  const ended = tool.result?.meta?.agents ?? [];
  const isBackground = tool.input.background === true || tool.result?.meta?.background === true;
  const isSelfManaging = tool.input.self_managing === true || tool.result?.meta?.self_managing === true;
  // A task gets its 子分身 as each one starts; until then, and if it never does, the task stands alone.
  const initialAgents = tasks.map((task, at) => {
    const record = ended[at];
    const started = record ? (record.session ? record : undefined) : tool.agents?.find((a) => a.name === text(task.name)) ?? (!task.name ? tool.agents?.[at] : undefined);
    const live = started && family.sessions.find((session) => session.id === started.session);
    const reason = ended[at]?.reason;
    const persona = started?.agent || ended[at]?.agent || text(task.agent);
    const state =
      live?.status === "waiting_approval"
        ? "await"
        : live?.status === "running" || (started && !tool.result && !live) || (reason === "running" && live?.status !== "idle")
          ? "busy"
          : reason === "completed" || (reason === "running" && live?.status === "idle")
            ? "done"
            : reason || !started
              ? tool.result
                ? "failed"
                : "pending"
              : "done";
    const branch = record?.branch ?? live?.worktree?.branch ?? (task.worktree === true ? "独立工作树" : "");
    const hasOwnWorktree = !!live?.worktree && (record?.branch !== undefined || task.worktree === true);
    const summary = record?.summary || live?.last_summary || "";
    return {
      name: started?.name ?? (text(task.name) || `子分身 ${at + 1}`),
      persona,
      route: [record?.provider ?? live?.provider ?? text(task.provider), record?.model ?? live?.model ?? text(task.model)].filter(Boolean).join(" / "),
      branch,
      hasOwnWorktree,
      lead: task.allow_delegate === true,
      resumed: record?.resumed === true || !!text(task.resume_session),
      recruitedBy: record?.recruited_by || "",
      task: record?.error ?? text(task.task),
      summary,
      changedFiles: record?.changed_files ?? 0,
      elapsed: formatElapsedMs(record?.elapsed_ms),
      readOnly: task.read_only === true || live?.read_only === true,
      session: started?.session ?? undefined,
      idle: live ? live.status === "idle" : state === "done",
      state,
    };
  });
  const seenSessions = new Set(initialAgents.map((a) => a.session).filter((s): s is string => !!s));
  const seenNames = new Set(initialAgents.map((a) => a.name));
  // Dynamically recruited peers (SMAT) appear either in `ended` past `tasks.length` or live in `tool.agents`.
  const recruitedFromEnded = ended.slice(tasks.length).map((record) => {
    const live = record.session ? family.sessions.find((s) => s.id === record.session) : undefined;
    const state =
      live?.status === "waiting_approval"
        ? "await"
        : live?.status === "running"
          ? "busy"
          : record.reason === "completed" || (record.reason === "running" && live?.status === "idle")
            ? "done"
            : "failed";
    const branch = record.branch ?? live?.worktree?.branch ?? "";
    return {
      name: record.name,
      persona: record.agent || "",
      route: [record.provider ?? live?.provider, record.model ?? live?.model].filter(Boolean).join(" / "),
      branch,
      hasOwnWorktree: !!live?.worktree && !!record.branch,
      lead: false,
      resumed: record.resumed === true,
      recruitedBy: record.recruited_by || "",
      task: record.error ?? "",
      summary: record.summary || live?.last_summary || "",
      changedFiles: record.changed_files ?? 0,
      elapsed: formatElapsedMs(record.elapsed_ms),
      readOnly: live?.read_only === true,
      session: record.session ?? undefined,
      idle: live ? live.status === "idle" : state === "done",
      state,
    };
  });
  for (const r of recruitedFromEnded) {
    if (r.session) seenSessions.add(r.session);
    seenNames.add(r.name);
  }
  const recruitedLive = (tool.agents ?? [])
    .filter((a) => !seenSessions.has(a.session) && !seenNames.has(a.name))
    .map((started) => {
      const live = family.sessions.find((s) => s.id === started.session);
      const state =
        live?.status === "waiting_approval"
          ? "await"
          : live?.status === "idle"
            ? "done"
            : "busy";
      return {
        name: started.name,
        persona: started.agent || "",
        route: [live?.provider, live?.model].filter(Boolean).join(" / "),
        branch: live?.worktree?.branch ?? "",
        hasOwnWorktree: !!live?.worktree,
        lead: false,
        resumed: false,
        recruitedBy: "",
        task: "",
        summary: live?.last_summary || "",
        changedFiles: 0,
        elapsed: "",
        readOnly: live?.read_only === true,
        session: started.session,
        idle: live ? live.status === "idle" : false,
        state,
      };
    });
  const agents = [...initialAgents, ...recruitedFromEnded, ...recruitedLive];
  const STATES: Record<string, string> = { await: "候旨", busy: "运功中", done: "已回报", failed: "没办成", pending: "待出发" };
  const count = (state: string) => agents.filter((agent) => agent.state === state).length;
  const isSettled = !!tool.result && count("busy") === 0 && count("await") === 0;
  const [chosenOpen, setChosenOpen] = useState<boolean | null>(null);
  const open = chosenOpen ?? (!isSettled || agents.length <= 3);
  const [batchLanding, setBatchLanding] = useState(false);

  const landableIds = agents
    .filter((a) => a.session && a.hasOwnWorktree && a.idle)
    .map((a) => a.session as string);

  const outcome =
    tool.approval?.decision === "deny"
      ? "本尊驳回了"
      : !tool.result
        ? count("await")
          ? `${count("await")} 个候旨`
          : "运功中"
        : isBackground && (count("busy") > 0 || count("await") > 0)
          ? count("await")
            ? `后台运行 · ${count("await")} 个候旨`
            : `后台运行中（${count("busy")} / ${agents.length}）`
          : `${count("done")} / ${agents.length} 已回报`;
  // A call the model got wrong sets nobody off; what was wrong is all there is to show.
  const failure = tool.result?.isError && ended.length === 0 ? tool.result.content : undefined;
  return (
    <div className={`did delegate ${weigh(tool)} ${fresh.className}`} style={fresh.style}>
      <button
        type="button"
        className="did-head"
        aria-expanded={agents.length > 0 ? open : undefined}
        disabled={agents.length === 0}
        onClick={() => setChosenOpen(!open)}
      >
        {/* While it is under way its edge is the light going round, as every act's is: the seal has no border of its own then. */}
        <span className="seal" aria-hidden="true">
          {weigh(tool) === "live" && <Light />}遣
        </span>
        <span className="verb">派出子分身</span>
        <span className="target">
          {agents.length} 个{isSelfManaging ? ` · ${t("team.selfManagingBadge")}` : "，各办一件"}
        </span>
        <span className="leader" aria-hidden="true" />
        <span className="outcome">{outcome}</span>
      </button>
      {failure && (
        <div className="did-body">
          <pre>{failure}</pre>
        </div>
      )}
      {agents.length > 0 && open && (
        <ul className="agents">
          {agents.map((agent, at) => {
            const detailLine = agent.state === "done" && agent.summary ? agent.summary : agent.task;
            return (
              <li key={agent.session ?? at} className="agent-row">
                <button
                  type="button"
                  className="agent-main"
                  disabled={!agent.session}
                  title={agent.session ? "去看这个子分身做了什么" : undefined}
                  onClick={() => agent.session && family.onOpen(agent.session)}
                >
                  <span className="agent-head">
                    <span className={`chip ${agent.state}`}>{STATES[agent.state]}</span>
                    <span className="agent-name" title={agent.name}>
                      {agent.name}
                    </span>
                    {agent.persona && <span className="chip kin">@{agent.persona}</span>}
                    {agent.route && <span className="chip kin">{agent.route}</span>}
                    {agent.branch && <span className="chip kin">{agent.branch}</span>}
                    {agent.lead && <span className="chip kin">可再委派</span>}
                    {agent.resumed && <span className="chip kin">续聊</span>}
                    {agent.recruitedBy && <span className="chip kin">{t("team.recruitedBy", { by: agent.recruitedBy })}</span>}
                    {agent.readOnly && <span className="chip kin">{t("subagent.readonlyBadge")}</span>}
                    {agent.changedFiles > 0 && (
                      <span className="chip kin">{t("subagent.changedFiles", { count: agent.changedFiles })}</span>
                    )}
                    {agent.elapsed && <span className="agent-elapsed mono">{agent.elapsed}</span>}
                  </span>
                  {detailLine && (
                    <span className={`agent-desc ${agent.state === "failed" ? "failed" : ""}`} title={detailLine}>
                      {detailLine}
                    </span>
                  )}
                </button>
                {agent.session && (family.onOpenSplit || (agent.hasOwnWorktree && agent.idle && family.onLand)) && (
                  <span className="agent-acts">
                    {family.onOpenSplit && (
                      <button
                        type="button"
                        className="agent-act"
                        title={t("subagent.openSplit")}
                        onClick={() => family.onOpenSplit?.(agent.session!)}
                      >
                        {t("subagent.openSplit")}
                      </button>
                    )}
                    {agent.hasOwnWorktree && agent.idle && family.onLand && (
                      <button
                        type="button"
                        className="agent-act primary"
                        title={t("subagent.landOne")}
                        onClick={() => family.onLand?.(agent.session!)}
                      >
                        {t("subagent.landOne")}
                      </button>
                    )}
                  </span>
                )}
              </li>
            );
          })}
        </ul>
      )}
      {open && landableIds.length >= 2 && family.onLandBatch && (
        <div className="delegate-land-bar">
          <button
            type="button"
            className="button tiny outline"
            disabled={batchLanding}
            onClick={() => {
              setBatchLanding(true);
              Promise.resolve(family.onLandBatch?.(landableIds)).finally(() => setBatchLanding(false));
            }}
          >
            <Icon name="git" size={12} />
            {batchLanding ? t("subagent.landing") : t("subagent.landAllBtn", { count: landableIds.length })}
          </button>
        </div>
      )}
    </div>
  );
}

const TOOL_CHUNK_SIZE = 400;
const TOOL_INITIAL_LINES = 800;
const TOOL_LOAD_STEP = 1000;

function ChunkedPre({ text }: { text: string }) {
  const { t } = useI18n();
  const lines = useMemo(() => text.split("\n"), [text]);
  const [limit, setLimit] = useState(TOOL_INITIAL_LINES);

  useEffect(() => {
    setLimit(TOOL_INITIAL_LINES);
  }, [text]);

  if (lines.length <= TOOL_CHUNK_SIZE) {
    return <pre>{text}</pre>;
  }

  const shownCount = Math.min(limit, lines.length);
  const chunks: string[] = [];
  for (let i = 0; i < shownCount; i += TOOL_CHUNK_SIZE) {
    chunks.push(lines.slice(i, Math.min(shownCount, i + TOOL_CHUNK_SIZE)).join("\n"));
  }

  return (
    <>
      {chunks.map((chunk, idx) => (
        <pre key={idx} className="tool-output-chunk">
          {chunk}
        </pre>
      ))}
      {lines.length > limit && (
        <div className="tool-more-bar">
          <button
            type="button"
            className="button outline small"
            onClick={() => setLimit((cur) => Math.min(lines.length, cur + TOOL_LOAD_STEP))}
          >
            {t("workbench.loadMoreLines", { shown: shownCount, total: lines.length })}
          </button>
        </div>
      )}
    </>
  );
}

function ChunkedToolDiffs({ hunks, filePath }: { hunks: DiffHunk[]; filePath?: string }) {
  const { t } = useI18n();
  const totalLines = useMemo(() => hunks.reduce((sum, h) => sum + h.lines.length, 0), [hunks]);
  const [limit, setLimit] = useState(TOOL_INITIAL_LINES);

  if (totalLines <= TOOL_INITIAL_LINES) {
    return (
      <>
        {hunks.map((hunk, at) => (
          <Diff key={at} hunk={hunk} filePath={filePath} />
        ))}
      </>
    );
  }

  const slicedHunks: DiffHunk[] = [];
  let remaining = limit;
  for (const hunk of hunks) {
    if (remaining <= 0) break;
    if (hunk.lines.length <= remaining) {
      slicedHunks.push(hunk);
      remaining -= hunk.lines.length;
    } else {
      slicedHunks.push({ ...hunk, lines: hunk.lines.slice(0, remaining) });
      remaining = 0;
    }
  }

  const shownCount = Math.min(limit, totalLines);
  return (
    <>
      {slicedHunks.map((hunk, at) => (
        <Diff key={at} hunk={hunk} filePath={filePath} />
      ))}
      {totalLines > limit && (
        <div className="tool-more-bar">
          <button
            type="button"
            className="button outline small"
            onClick={() => setLimit((cur) => Math.min(totalLines, cur + TOOL_LOAD_STEP))}
          >
            {t("workbench.loadMoreLines", { shown: shownCount, total: totalLines })}
          </button>
        </div>
      )}
    </>
  );
}

/** One act, on one line: its seal, what was done to what, and how it came out. What it printed or changed opens under it. */
export function ToolCard({ tool }: { tool: ToolItem }) {
  const files = useContext(FilesContext);
  const fresh = useFresh();
  // Its place among those that came with it sets how long it waits to be shown. Having been shown under way,
  // it has waited: its seal comes down the moment it is done.
  const [begun] = useState(() => weigh(tool) === "live");
  const style = begun && weigh(tool) !== "live" && fresh.style ? ({ "--nth": 0 } as CSSProperties) : fresh.style;
  const { verb, target, outcome } = describe(tool);
  const { result } = tool;
  const hunks = result && !result.isError ? (result.meta?.hunks?.length ? result.meta.hunks : result.meta?.hunk ? [result.meta.hunk] : []) : [];
  const isCommandTool =
    tool.name === "run_command" || tool.name === "command_output" || tool.name === "command_input" || tool.name === "stop_command";
  const output = isCommandTool ? result?.meta?.output : undefined;
  const cmdText = isCommandTool
    ? compactCliPaths(
        typeof tool.input.command === "string" && tool.input.command.trim()
          ? tool.input.command
          : (result?.meta?.command ?? ""),
      )
    : undefined;
  const cmdCwd = isCommandTool
    ? compactCliPaths(result?.meta?.cwd ?? (typeof tool.input.cwd === "string" ? tool.input.cwd : ""))
    : undefined;
  // A failed call shows what went wrong; a finished command keeps its output one click away.
  // What an MCP tool returned is its whole result, so it is kept one click away like a command's output.
  const returned = (result?.meta?.mcp || ["web_search", "code_nav", "list_mcp_resources", "read_mcp_resource"].includes(tool.name)) && !result?.isError ? result?.content : undefined;
  const failure = result?.isError && !result.meta?.command && tool.approval?.decision !== "deny" && !result.meta?.refused ? result.content : undefined;
  const isCommandBody = hunks.length === 0 && !!output;
  const diffPath = typeof tool.input.path === "string" ? tool.input.path : result?.meta?.path ?? result?.meta?.file;
  const body =
    hunks.length > 0 ? (
      <ChunkedToolDiffs hunks={hunks} filePath={diffPath} />
    ) : output ? (
      <CommandOutput output={output} command={cmdText} cwd={cmdCwd} onOpenPath={files?.openSource} />
    ) : returned ? (
      <ChunkedPre text={returned} />
    ) : failure ? (
      <ChunkedPre text={failure} />
    ) : null;
  // The file an edit wrote, by where it is: what can be opened from under the act.
  // A picture it looked at is shown the same way, from where it lies.
  const written =
    (editsFiles(tool.name) || tool.name === "generate_image" || (tool.name === "read_file" && !!result?.meta?.picture)) && result && !result.isError && result.meta?.file
      ? result.meta.file
      : null;
  // What was handed over, made some other way: each opened from under the act as a written file is.
  const handed = tool.name === "deliver_files" && result && !result.isError && Array.isArray(result.meta?.files) ? result.meta.files : [];
  // Failures open automatically so errors are immediately visible; file edits/diffs stay collapsed by default until clicked.
  const [chosen, setOpen] = useState<boolean | null>(null);
  const open = chosen ?? (!!failure || (!!output && !!result?.isError));
  return (
    <div className={`did ${weigh(tool)} ${voided(tool) ? "void" : ""} ${fresh.className}`} style={style}>
      <button type="button" className="did-head" aria-expanded={body ? open : undefined} disabled={!body} onClick={() => setOpen(!open)}>
        <span className="seal" aria-hidden="true">
          {weigh(tool) === "live" && <Light />}
          {sealOf(tool)}
        </span>
        <span className="verb">{verb}</span>
        <span className="target" title={target}>
          {target}
        </span>
        <span className="leader" aria-hidden="true" />
        <span className="outcome">{outcome}</span>
      </button>
      {/* Not 本尊's doing: the 护法 let it run, and says why. */}
      {tool.review?.allowed && (
        <div className="did-note" title={tool.review.model}>
          {trGlobal("tool.guardianAllowed")}
          {tool.review.reason ? `：${tool.review.reason}` : ""}
        </div>
      )}
      {body && open && <div className={`did-body${isCommandBody ? " did-body-cmd" : ""}`}>{body}</div>}
      {written && !voided(tool) && <Written path={written} name={written.replace(/^.*[\\/]/, "")} snapshot={result?.meta?.snapshot} />}
      {!written && handed.length === 0 && !voided(tool) && result && !result.isError && result.images && result.images.length > 0 && <ResultPictures images={result.images} />}
      {handed.map((path) => (
        <Written key={path} path={path} name={path.replace(/^.*[\\/]/, "")} snapshot={result?.meta?.snapshots?.[path]} />
      ))}
    </div>
  );
}

const ASK: Record<string, { title: string; note: string; always: string }> = {
  command: { title: "分身要运行一条命令，请本尊定夺", note: "命令会在洞府（这个文件夹）内执行。", always: "之后同类命令都准" },
  outside_command: {
    title: "分身要在洞府之外或 .git 目录中运行命令，请本尊定夺",
    note: "这条命令的工作目录不在当前洞府内（或在 .git 目录中），所以每次都要请示。",
    always: "",
  },
  delegate_provider: {
    title: "子分身要使用指定供应商，请本尊定夺",
    note: "任务、同伴消息和读取到的项目内容可能发给下列供应商，并产生费用。请核对模型和任务。",
    always: "",
  },
  unsandboxed: {
    title: "分身要出结界运行一条命令，请本尊定夺",
    note: "设置里布着结界（沙箱），命令本来只能往洞府和临时目录里写。分身说这一条得往别处写，所以要出结界跑：准了，它就能改这台机器上本尊能改的任何文件。出结界每次都要请示。",
    always: "",
  },
  search: {
    title: "分身要向天机阁打探（联网搜索），请本尊定夺",
    note: "要打探的话会发给智谱的搜索服务，用的是 GLM（智谱）的密钥。",
    always: "之后打探都准",
  },
  web: {
    title: "分身要上网取一个网页，请本尊定夺",
    note: "这个请求会发到洞府之外，网址里带的内容对方都看得到。准了之后，同一个网站的其他网页不再请示。",
    always: "之后这个网站都准",
  },
  mcp: {
    title: "分身要动用一件身外法器（MCP 工具），请本尊定夺",
    note: "这件法器来自你在「法器」里接入的 MCP 服务，它具体做什么由那个服务决定，当前禁制下动用前会先请示（放手施为与全权托付下已接入的法器会自动放行）。",
    always: "之后这件法器都准",
  },
  image: {
    title: "分身要请画师作一幅画（生成图片），请本尊定夺",
    note: "下面是要画的内容和存放的位置。会请设置「神通 → 丹青」里选的画师作画，画好存进洞府，在对话里直接能看。",
    always: "之后作画都准",
  },
  install_skill: {
    title: "分身要装一部秘籍，请本尊定夺",
    note: "秘籍是一份做事说明，装上以后分身遇到对得上的事会照着做；里面也可能带着脚本。下面是从哪里装、装到哪里：.odg/skills 只对这处洞府生效，~/.odg/skills 对所有分身生效。从网上的仓库装时会先下载下来。无论哪种禁制，每次都要请示。",
    always: "",
  },
  install_plugin: {
    title: "分身要装一件灵宝（插件包），请本尊定夺",
    note: "灵宝可一并包含 MCP 法器、秘籍、洞府规矩与专属子分身。准了之后会装入对应目录并连接其中的法器。下面列出了来源、目标位置及内含组件，无论哪种禁制，每次都要请示。",
    always: "",
  },
  install_runtime: {
    title: "分身要下载文档运行环境，请本尊定夺",
    note: "做 Word、Excel、PPT、PDF 和画图要用到一套 Python 和几个库。准了之后，会从 Python 官方构建的发布处和 PyPI 下载下面这些，逐个按事先定好的校验码核对，装到 ~/.odg/runtime，不动你电脑上已有的 Python。只下载这一次，以后所有分身都能用；在设置的「神通」里可以查看或移除。无论哪种禁制，每次都要请示。",
    always: "",
  },
  add_mcp_server: {
    title: "分身要添一件身外法器（MCP 服务），请本尊定夺",
    note: "准了之后它就写进「法器」的清单并马上连接：本机的会在这台电脑上启动下面的程序，远程的会连到下面的地址，此后每个分身都能用它的工具（放手施为下会自动放行，其余禁制下动用前仍要请示）。下面是要写进清单的全部内容，密钥也在其中，看清了再准。无论哪种禁制，每次都要请示。",
    always: "",
  },
  edit: { title: "分身要改一个文件，请本尊定夺", note: "眼下的禁制是步步请示，每次改文件都先请示。整文件写入时，下面是它要写进去的全部内容。", always: "之后改文件都准" },
  outside_write: { title: "分身要改洞府之外的文件，请本尊定夺", note: "这个路径不在当前文件夹里。", always: "之后这类修改都准" },
  outside_read: { title: "分身要读洞府之外的内容，请本尊定夺", note: "这个路径不在当前文件夹里。", always: "之后这类读取都准" },
  install_lsp: {
    title: "分身要下载语言服务，请本尊定夺",
    note: "代码导航要用这门语言的语言服务，这台电脑上没装。准了之后，从它的官方发布处下载下面这一份，按事先定好的校验码核对后放进 ~/.odg/lsp，不动系统里的东西。只下载这一次，以后所有分身都能用；在设置的「神通」里可以查看或移除。无论哪种禁制，每次都要请示。",
    always: "",
  },
  mcp_resource: {
    title: "分身要读身外法器里的资源，请本尊定夺",
    note: "资源是法器（MCP 服务）拿出来给人读的东西，比如文档、记录、表结构。读的时候要把资源的地址发给那个服务，它可能在别的机器上。",
    always: "之后读这个法器的资源都准",
  },
  input: {
    title: "分身要给正在运行的命令输入，请本尊定夺",
    note: "这条命令在后台运行，分身要往它的输入里写下面这段文字，就像在终端里打字后按回车。打进去的东西会让它照着做：给 python、shell 这类程序输入，等于让它执行代码。",
    always: "之后给这条命令的输入都准",
  },
  lsp: {
    title: "分身要启动语言服务来察看代码，请本尊定夺",
    note: "TypeScript 的语言服务会加载项目 node_modules 里的 TypeScript 来分析代码，这算是运行项目里的代码。准了之后，查定义、查引用这类不改文件的操作就能用。别的语言的服务都设成不运行项目代码，不用请示。",
    always: "之后都准",
  },
  git_write: {
    title: "分身要改 .git 里的文件，请本尊定夺",
    note: "这里放着 Git 的钩子和配置，改动后你自己运行 git 时可能执行其中的代码，所以每次都要请示。",
    always: "",
  },
};

/** What the session-wide button says. A command grant names the prefix it covers, e.g. `command:cargo test`. */
function alwaysLabel(grant: string, fallback: string): string {
  // A command of several is granted command by command, one per line.
  const commands = grant.split("\n").filter((part) => part.startsWith("command:")).map((part) => `「${part.slice("command:".length)}」`);
  return commands.length ? `之后以${commands.join("、")}开头的命令都准` : fallback;
}

/** The change an edit asks to make, drawn like a diff: what goes out, then what comes in. */
function proposed(tool: ToolItem): DiffHunk | null {
  const text = (name: string) => (typeof tool.input[name] === "string" ? (tool.input[name] as string) : "");
  const lines = (value: string, kind: "-" | "+") => (value ? value.replace(/\n$/, "").split("\n").map((line) => ({ kind, text: line })) : []);
  // One edit in the call's own fields, several in `edits`, or a whole file's new contents.
  const edits = Array.isArray(tool.input.edits) ? (tool.input.edits as Record<string, unknown>[]) : [tool.input];
  const of = (edit: Record<string, unknown>, name: string) => (typeof edit[name] === "string" ? (edit[name] as string) : "");
  const changed = tool.name === "write_file" ? lines(text("content"), "+") : edits.flatMap((edit) => [...lines(of(edit, "old_string"), "-"), ...lines(of(edit, "new_string"), "+")]);
  return changed.length ? { old_start: 0, new_start: 0, lines: changed } : null;
}

export interface SignSheetProps {
  tool: ToolItem;
  mode: Mode;
  /** The page shows the past: the request is shown as it stood, with nothing to press. */
  frozen: boolean;
  onDecide: (toolUseId: string, decision: Decision) => void;
}

const ASK_TITLE_KEYS: Record<string, MessageKey> = {
  command: "sign.askTitleCommand",
  outside_command: "sign.askTitleOutsideCommand",
  delegate_provider: "sign.askTitleDelegateProvider",
  unsandboxed: "sign.askTitleUnsandboxed",
  search: "sign.askTitleSearch",
  web: "sign.askTitleWeb",
  mcp: "sign.askTitleMcp",
  image: "sign.askTitleImage",
  install_skill: "sign.askTitleInstallSkill",
  install_plugin: "sign.askTitleInstallPlugin",
  install_runtime: "sign.askTitleInstallRuntime",
  add_mcp_server: "sign.askTitleAddMcp",
  edit: "sign.askTitleEdit",
  outside_write: "sign.askTitleOutsideWrite",
  outside_read: "sign.askTitleOutsideRead",
  install_lsp: "sign.askTitleInstallLsp",
  mcp_resource: "sign.askTitleMcpResource",
  input: "sign.askTitleInput",
  lsp: "sign.askTitleLsp",
  git_write: "sign.askTitleGitWrite",
};

export function SignSheet({ tool, mode, frozen, onDecide }: SignSheetProps) {
  const { t } = useI18n();
  const approval = tool.approval!;
  const seconds = useSecondsLeft(approval.expiresAt, frozen);
  /** Whether the explanation behind the mark after the title is open. */
  const [explained, setExplained] = useState(false);
  const sheetRef = useRef<HTMLDivElement>(null);
  const isMac = typeof navigator !== "undefined" && /Mac|iPhone|iPad/.test(navigator.platform || navigator.userAgent);
  useEffect(() => {
    if (frozen) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.isComposing) return;
      const el = sheetRef.current;
      if (!el || el.offsetParent === null) return;
      if (document.querySelector("dialog[open], .slash-menu, [role='menu'], .confirm-bubble, .combo-list")) return;
      // Only the first visible SignSheet handles global approval shortcuts.
      const firstVisible = [...document.querySelectorAll<HTMLElement>(".sign-sheet:not(.ask-sheet):not(.frozen)")].find((node) => node.offsetParent !== null);
      if (firstVisible && firstVisible !== el) return;
      const target = event.target as HTMLElement | null;
      if (target?.closest(".xterm, .aside-pane")) return;
      const inField = target instanceof HTMLInputElement || target instanceof HTMLTextAreaElement || target?.isContentEditable;
      const hasTyped =
        (target instanceof HTMLInputElement || target instanceof HTMLTextAreaElement) && target.value.trim().length > 0;
      const mod = event.metaKey || event.ctrlKey;
      if (mod && !event.altKey && event.key === "Enter" && !hasTyped) {
        event.preventDefault();
        if (event.shiftKey && approval.grant) onDecide(tool.id, "allow_session");
        else if (!event.shiftKey) onDecide(tool.id, "allow_once");
        return;
      }
      if (mod && !event.altKey && !event.shiftKey && event.key === "Backspace" && !inField) {
        event.preventDefault();
        onDecide(tool.id, "deny");
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [frozen, approval.grant, onDecide, tool.id]);
  const asked = ASK[approval.reason] ?? ASK.command;
  const localizedTitle = t(ASK_TITLE_KEYS[approval.reason] ?? "sign.askTitleCommand");
  // Deleting and moving are asked about as edits are, under their own word.
  const doing = tool.name === "delete_file" ? "删除" : tool.name === "move_file" ? "挪动" : null;
  const ask = doing ? { ...asked, title: localizedTitle.replace("要改", `要${doing}`).replace("修改", doing) } : { ...asked, title: localizedTitle };
  const oneByOne = approval.reason === "command" && !approval.grant;
  const change = approval.reason === "edit" || approval.reason === "outside_write" ? proposed(tool) : null;
  const editFilePath = typeof tool.input.path === "string" ? tool.input.path : undefined;
  const addedCount = change ? change.lines.filter((l) => l.kind === "+").length : 0;
  const removedCount = change ? change.lines.filter((l) => l.kind === "-").length : 0;
  const why =
    ask.note +
    (approval.reason === "command" && mode === "auto" ? "放手施为只自行放行只读、构建、测试类且不碰洞府之外的命令，这条不在其列。" : "") +
    (oneByOne ? "这条命令带有管道、分号、引号、变量之类的写法，或者会执行任意代码，只能逐条批准。" : "");
  return (
    <div ref={sheetRef} className={`sign-sheet ${frozen ? "frozen" : ""}`}>
      <div className="sign-head">
        <h2>{ask.title}</h2>
        {/* Why this asks and what allowing it means: a tip behind a mark, shown on hover or focus; a click keeps it open. */}
        <button type="button" className="sign-why" aria-expanded={explained} aria-label="这条请示的说明" onClick={() => setExplained(!explained)}>
          <span aria-hidden="true">!</span>
          <span className="tip" role="tooltip">
            {why}
          </span>
        </button>
        {/* In the corner, counting down: with nobody answering in time, the request declines itself. */}
        {seconds !== null && (
          <span className={`sign-countdown ${seconds <= 10 ? "urgent" : ""}`} role="timer">
            {t("sign.countdown", { seconds })}
          </span>
        )}
      </div>
      <div className="sign-detail">
        {approval.detail.trim()
          ? approval.detail
          : Object.keys(tool.input).length > 0
            ? JSON.stringify(tool.input, null, 2)
            : "（未提供命令或参数内容）"}
      </div>
      {/* Why it comes to 本尊 at all: the 护法 would not let it pass, or could not be asked. */}
      {tool.review && !tool.review.allowed && (
        <p className="sign-review">
          {tool.review.failed
            ? t("tool.guardianFailed", { reason: tool.review.reason ?? "" })
            : `${t("tool.guardianDenied")}${tool.review.reason ? `：${tool.review.reason}` : ""}`}
        </p>
      )}
      {change && (
        <div className="sign-diff-wrap">
          {editFilePath && (
            <div className="sign-diff-head mono">
              <span className="sign-diff-path" title={editFilePath}>
                {editFilePath}
              </span>
              <span className="sign-diff-stats">
                {addedCount > 0 && <span className="stat-add">+{addedCount}</span>}
                {removedCount > 0 && <span className="stat-del">−{removedCount}</span>}
              </span>
            </div>
          )}
          <Diff hunk={change} filePath={editFilePath} />
        </div>
      )}
      {frozen && <p className="muted">{t("sign.frozenNote")}</p>}
      <div className="actions" hidden={frozen}>
        <button type="button" className="button solid" onClick={() => onDecide(tool.id, "allow_once")}>
          {t("sign.approveOnce")}
          <kbd className="sign-btn-kbd" aria-hidden="true">
            {isMac ? "⌘↵" : "Ctrl+↵"}
          </kbd>
        </button>
        {approval.grant && (
          <button type="button" className="button outline red" onClick={() => onDecide(tool.id, "allow_session")}>
            {alwaysLabel(approval.grant, ask.always)}
          </button>
        )}
        {(approval.grant === "search" || ["command:", "mcp:", "mcp-resource:", "web:", "lsp:"].some((kind) => approval.grant?.startsWith(kind))) && (
          <button type="button" className="button outline red" title={t("sign.alwaysWorkspaceTitle")} onClick={() => onDecide(tool.id, "allow_always")}>
            {t("sign.approveAlwaysWorkspace")}
          </button>
        )}
        <button type="button" className="button text" onClick={() => onDecide(tool.id, "deny")}>
          {t("sign.deny")}
          <kbd className="sign-btn-kbd subtle" aria-hidden="true">
            {isMac ? "⌘⌫" : "Ctrl+⌫"}
          </kbd>
        </button>
      </div>
    </div>
  );
}
