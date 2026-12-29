import "../styles/panel.css";
import { type CSSProperties, type ReactNode, useEffect, useRef, useState } from "react";
import { useI18n } from "../i18n";
import { type ChangedFile, type Product, type ProductVersion, type ToolItem, fileSize } from "../lib/fold";
import { useMenuFocus } from "../lib/menuFocus";
import type { RestoredArtifact, Todo } from "../lib/types";
import { Light } from "./Light";
import { Icon } from "./Icon";
import { Diff } from "./Markdown";

/** The seal on a step of the plan: nothing yet for one to come, 办 for the one in hand, 毕 for one done. */
const TODO_SEALS: Record<Todo["status"], string> = { pending: "", in_progress: "办", done: "毕" };

/** The panel's width while there is nothing in it: a strip that holds its tabs (`--side-rail-w`, one caption button wide). */
export const PANEL_STRIP = 46;

export type PanelTab = "studio" | "products" | "workspace_files" | "git" | "jobs" | "terminal" | "files" | "plan" | "chat";

interface TabDef {
  id: PanelTab;
  name: string;
  desc: string;
  title: string;
  icon: ReactNode;
}

const TAB_NAME_KEY: Record<PanelTab, Parameters<ReturnType<typeof useI18n>["t"]>[0]> = {
  studio: "panel.tabStudio",
  products: "panel.tabProducts",
  workspace_files: "panel.tabFiles",
  git: "panel.tabGit",
  jobs: "panel.tabJobs",
  terminal: "panel.tabTerminal",
  files: "panel.tabChanges",
  plan: "panel.tabPlan",
  chat: "panel.tabAside",
};

const TAB_DEFS: Record<PanelTab, TabDef> = {
  studio: {
    id: "studio",
    name: "分屏工作台",
    desc: "并排对话、服务预览和工作树终端",
    title: "分屏工作台 · 分身、预览与运行环境",
    icon: <Icon name="signpost-split" size={15} />,
  },
  products: {
    id: "products",
    name: "交付物",
    desc: "分身做出来的文档、图片等文件",
    title: "交付物：分身做出来的文档、图片等文件，交付的和这一轮留在洞府里的",
    icon: <Icon name="box-seam" size={15} />,
  },
  workspace_files: {
    id: "workspace_files",
    name: "文件",
    desc: "浏览与打开工作区文件树",
    title: "文件：浏览工作区目录树、查看代码或引用文件到对话",
    icon: <Icon name="folder2" size={15} />,
  },
  git: {
    id: "git",
    name: "Git",
    desc: "查看变更、Diff、暂存与提交",
    title: "Git：查看仓库未提交变更、对比 Diff、切换分支与提交",
    icon: <Icon name="git" size={15} />,
  },
  jobs: {
    id: "jobs",
    name: "分身任务",
    desc: "后台进程实时日志、停止与命令记录",
    title: "分身任务与后台：实时查看与管理后台进程，回看分身跑过的命令",
    icon: <Icon name="activity" size={15} />,
  },
  terminal: {
    id: "terminal",
    name: "用户终端",
    desc: "本机交互式终端 (Ctrl/Cmd+J)",
    title: "用户终端：打开本机交互式终端 (Ctrl/Cmd+J)",
    icon: <Icon name="terminal" size={15} />,
  },
  files: {
    id: "files",
    name: "改动",
    desc: "本会话累计修改过的文件",
    title: "改动：当前分身在本会话中累计修改过的文件（仓库未提交变更见「Git」）",
    icon: <Icon name="file-earmark-diff" size={15} />,
  },
  plan: {
    id: "plan",
    name: "计划",
    desc: "分身列的步骤与完成进度",
    title: "计划：分身列的步骤，做完一步勾一步",
    icon: <Icon name="list-check" size={15} />,
  },
  chat: {
    id: "chat",
    name: "旁聊",
    desc: "不打断主分身的侧栏只读对话",
    title: "旁聊：不打断主分身，在侧栏另开只读对话问进展、查代码",
    icon: <Icon name="chat-left-text" size={15} />,
  },
};

const ADDABLE_ORDER: PanelTab[] = ["studio", "workspace_files", "git", "jobs", "terminal", "files", "plan", "chat"];

const VERSION_HOW: Record<ProductVersion["how"], string> = {
  painted: "作画",
  delivered: "交付",
  written: "写入",
  found: "留下",
  backup: "恢复前备份",
};

const shortTime = (ts?: string) => (ts ? new Date(ts).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" }) : "");

/** A file the 分身 made for 本尊, with expandable version history when revised across steps or turns. */
function ProductRow({
  product,
  workspace,
  working,
  frozen,
  onOpenFile,
  onRestoreArtifact,
  onSaveArtifactCopy,
}: {
  product: Product;
  workspace?: string;
  working: boolean;
  frozen?: boolean;
  onOpenFile?: (path: string, reveal: boolean, snapshot?: string, version?: number) => Promise<string>;
  onRestoreArtifact?: (path: string, snapshot: string, version: number) => Promise<RestoredArtifact>;
  onSaveArtifactCopy?: (path: string, snapshot: string, version: number) => Promise<string>;
}) {
  const { t } = useI18n();
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState<{ text: string; failed: boolean } | null>(null);
  // Where it is, from the workspace when it is in it: the folders that tell one file from another, not the drive's.
  const root = workspace?.replace(/[\\/]+$/, "");
  const inside = !!root && product.path.length > root.length + 1 && product.path.slice(0, root.length).toLowerCase() === root.toLowerCase() && /[\\/]/.test(product.path[root.length]);
  const shown = inside ? product.path.slice(root!.length + 1) : product.path;
  const cut = Math.max(shown.lastIndexOf("/"), shown.lastIndexOf("\\")) + 1;
  const name = shown.slice(cut);
  const hasHistory = product.versions.length > 1 || product.versions.some((version) => !!version.snapshot);
  const expandable = product.versions.length > 1;
  const openIt = (reveal: boolean, snapshot?: string, version?: number) => {
    if (!onOpenFile) return;
    setNote(null);
    onOpenFile(product.path, reveal, snapshot, version).then(
      (done) => done === "revealed" && !reveal && setNote({ text: "这是可执行文件，不从这里直接运行，已在文件夹中显示。", failed: false }),
      (error) => setNote({ text: String(error), failed: true }),
    );
  };
  const saveCopy = (version: ProductVersion) => {
    if (!version.snapshot || !onSaveArtifactCopy || busy) return;
    setBusy(true);
    setNote(null);
    onSaveArtifactCopy(product.path, version.snapshot, version.version)
      .then(
        (saved) => setNote({ text: `已另存副本：${saved}`, failed: false }),
        (error) => setNote({ text: String(error), failed: true }),
      )
      .finally(() => setBusy(false));
  };
  const restoreIt = (version: ProductVersion) => {
    if (!version.snapshot || !onRestoreArtifact || busy || working || frozen) return;
    setBusy(true);
    setNote(null);
    onRestoreArtifact(product.path, version.snapshot, version.version)
      .then(
        (done) => setNote({ text: `已恢复到 v${done.version}${done.backed_up ? "（原文件改动已留存备份）" : ""}`, failed: false }),
        (error) => setNote({ text: String(error), failed: true }),
      )
      .finally(() => setBusy(false));
  };
  const latest = product.versions[product.versions.length - 1];
  const badge =
    product.how === "painted" ? (
      <span className="chip done" title="分身请画师画的">
        作画
      </span>
    ) : product.how === "delivered" ? (
      <span className="chip done" title="分身做好之后交付的">
        交付
      </span>
    ) : product.how === "written" ? (
      <span className="chip kin" title="分身写出的文档或图表">
        文档
      </span>
    ) : (
      <span className="chip kin" title={`第 ${product.turn} 轮结束时在洞府里找到的：分身用脚本或命令做出来，没有说交付`}>
        留下
      </span>
    );
  return (
    <div className={`file-row product-row ${open ? "open" : ""}`}>
      <div className="file-line">
        <button
          type="button"
          className="file-head"
          aria-expanded={expandable ? open : undefined}
          disabled={!expandable && !onOpenFile}
          title={expandable ? `${product.path}\n共 ${product.versions.length} 个版本，点开查看或恢复历史版本` : `${product.path}\n用系统默认的程序打开`}
          onClick={() => (expandable ? setOpen(!open) : openIt(false))}
        >
          <span className="file-where">
            <span className="file-name">{name}</span>
            {cut > 0 && <span className="file-dir">{shown.slice(0, cut - 1)}</span>}
          </span>
          {product.versions.length > 1 && (
            <span className="chip kin" title={`已留存 ${product.versions.length} 个版本`}>
              {product.versions.length} 版
            </span>
          )}
          {badge}
        </button>
        {onOpenFile && (
          <span className="file-acts">
            <button
              type="button"
              className="icon-button"
              title={t("panel.openLatestTitle")}
              aria-label={t("panel.openFileAria", { name })}
              onClick={() => openIt(false)}
            >
              <Icon name="box-arrow-up-right" size={14} />
            </button>
            <button
              type="button"
              className="icon-button"
              title={t("panel.revealTitle")}
              aria-label={t("panel.revealAria", { name })}
              onClick={() => openIt(true)}
            >
              <Icon name="folder2-open" size={14} />
            </button>
          </span>
        )}
      </div>
      {note && (
        <p className={`file-note ${note.failed ? "failed" : ""}`} role="status">
          {note.text}
          {note.failed && hasHistory && !expandable && latest?.snapshot && !frozen && !working && onRestoreArtifact && (
            <>
              {" "}
              <button type="button" className="button text small" disabled={busy} onClick={() => restoreIt(latest)}>
                从快照恢复
              </button>
            </>
          )}
        </p>
      )}
      {open && expandable && (
        <ul className="product-versions">
          {[...product.versions].reverse().map((version) => {
            const isCurrent = !!version.snapshot && version.snapshot === product.currentSnapshot;
            const when = shortTime(version.ts);
            return (
              <li key={version.version} className={`version-row ${isCurrent ? "current" : ""}`}>
                <span className="version-info">
                  <span className="version-tag mono">v{version.version}</span>
                  {isCurrent && <span className="chip done">当前</span>}
                  <span className="version-meta">
                    {version.turn > 0 ? `第 ${version.turn} 轮` : "手动"} · {VERSION_HOW[version.how]}
                    {version.bytes !== undefined ? ` · ${fileSize(version.bytes)}` : ""}
                    {when ? ` · ${when}` : ""}
                  </span>
                </span>
                {version.snapshot && (
                  <span className="version-acts">
                    {onOpenFile && (
                      <button type="button" className="button text small" title={`打开 v${version.version} 快照（不改动洞府文件）`} onClick={() => openIt(false, version.snapshot, version.version)}>
                        打开
                      </button>
                    )}
                    {!frozen && onSaveArtifactCopy && (
                      <button type="button" className="button text small" disabled={busy} title={`另存为同目录副本（如 v${version.version}）`} onClick={() => saveCopy(version)}>
                        存副本
                      </button>
                    )}
                    {!isCurrent && !frozen && !working && onRestoreArtifact && (
                      <button type="button" className="button text small" disabled={busy} title={`将洞府中的 ${name} 恢复到此版本`} onClick={() => restoreIt(version)}>
                        恢复
                      </button>
                    )}
                  </span>
                )}
              </li>
            );
          })}
        </ul>
      )}
    </div>
  );
}

/** A file the 分身 changed: where it is, how much it changed, and, opened, the changes themselves. */
function FileRow({
  file,
  onOpenFile,
  onInspectFile,
}: {
  file: ChangedFile;
  onOpenFile?: (path: string, reveal: boolean) => Promise<string>;
  onInspectFile?: (relPath: string) => void;
}) {
  const { t } = useI18n();
  const [open, setOpen] = useState(false);
  /** What came of opening it: why it could not be, or that a program was shown in its folder instead. */
  const [note, setNote] = useState<{ text: string; failed: boolean } | null>(null);
  const cut = Math.max(file.path.lastIndexOf("/"), file.path.lastIndexOf("\\")) + 1;
  const total = file.added + file.removed;
  const where = file.file;
  const openIt = (reveal: boolean) => {
    if (!where || !onOpenFile) return;
    setNote(null);
    onOpenFile(where, reveal).then(
      (done) => done === "revealed" && !reveal && setNote({ text: "这是可执行文件，不从这里直接运行，已在文件夹中显示。", failed: false }),
      (error) => setNote({ text: String(error), failed: true }),
    );
  };
  return (
    <div className={`file-row ${open ? "open" : ""}`}>
      <div className="file-line">
        <button type="button" className="file-head" aria-expanded={file.hunks.length ? open : undefined} disabled={!file.hunks.length} title={file.path} onClick={() => setOpen(!open)}>
          <span className="file-where">
            <span className="file-name">{file.path.slice(cut)}</span>
            {cut > 0 && <span className="file-dir">{file.path.slice(0, cut - 1)}</span>}
          </span>
          {file.created && !file.gone && <span className="chip kin">新</span>}
          {file.gone && <span className="chip">已删</span>}
          {file.movedFrom && !file.gone && (
            <span className="chip" title={`从 ${file.movedFrom} 挪来`}>
              挪来
            </span>
          )}
          {/* How much went in and how much came out, as a bar of fixed length, then in figures. */}
          <span className="file-bar" aria-hidden="true">
            <span className="in" style={{ flexGrow: total ? file.added : 0 }} />
            <span className="out" style={{ flexGrow: total ? file.removed : 0 }} />
          </span>
          <span className="file-count">
            <span className="in">+{file.added}</span> <span className="out">−{file.removed}</span>
          </span>
        </button>
        {/* At the line's end: inspect inside workbench, open with system's program, or reveal in folder. */}
        {(where || onInspectFile) && (
          <span className="file-acts">
            {!file.gone && onInspectFile && !/^(?:\/|[A-Za-z]:[\\/])/.test(file.path) && (
              <button
                type="button"
                className="icon-button"
                title={t("panel.inspectSourceTitle")}
                aria-label={t("panel.inspectSourceAria", { name: file.path.slice(cut) })}
                onClick={() => onInspectFile(file.path.replace(/\\/g, "/"))}
              >
                <Icon name="code-slash" size={14} />
              </button>
            )}
            {where && onOpenFile && (
              <>
                <button
                  type="button"
                  className="icon-button"
                  title={t("panel.openFileTitle")}
                  aria-label={t("panel.openFileAria", { name: file.path.slice(cut) })}
                  onClick={() => openIt(false)}
                >
                  <Icon name="box-arrow-up-right" size={14} />
                </button>
                <button
                  type="button"
                  className="icon-button"
                  title={t("panel.revealTitle")}
                  aria-label={t("panel.revealAria", { name: file.path.slice(cut) })}
                  onClick={() => openIt(true)}
                >
                  <Icon name="folder2-open" size={14} />
                </button>
              </>
            )}
          </span>
        )}
      </div>
      {note && (
        <p className={`file-note ${note.failed ? "failed" : ""}`} role="status">
          {note.text}
        </p>
      )}
      {open && (
        <div className="file-diff">
          {file.hunks.map((hunk, at) => (
            <Diff key={at} hunk={hunk} />
          ))}
        </div>
      )}
    </div>
  );
}

/** The side panel's width in pixels: as the user left it, within what leaves the center column room. */
export const PANEL_WIDTH = { initial: 380, least: 280 };
export const fitPanel = (width: number, sidebarWidth = 236) => {
  if (typeof window === "undefined") return Math.max(width, PANEL_WIDTH.least);
  const overlay = window.innerWidth <= 1100;
  const ceiling = overlay ? window.innerWidth - 64 : window.innerWidth - sidebarWidth - 320;
  return Math.round(Math.min(Math.max(width, PANEL_WIDTH.least), Math.max(PANEL_WIDTH.least, ceiling)));
};

export interface SidePanelProps {
  files: ChangedFile[];
  runs: ToolItem[];
  todos: Todo[];
  /** What the 分身 made for 本尊: handed over, or left in the workspace. */
  products: Product[];
  /** The folder the 分身 works in, which what it made is shown from. */
  workspace?: string;
  width: number;
  sidebarWidth?: number;
  onResize: (width: number) => void;
  /** Nothing in it to show, so it stands as a strip; a tab pressed there asks for it to open anyway. */
  narrow: boolean;
  onWiden: () => void;
  /** The 分身 is at work now: the step of the plan it has in hand is lit. */
  working: boolean;
  /** The page is in replay mode: mutating actions (restore/copy) are disabled. */
  frozen?: boolean;
  studioPane?: ReactNode;
  /** Optional workspace file tree pane (`workspace_files` tab). */
  workspaceFilesPane?: ReactNode;
  /** Optional Git repository panel (`git` tab). */
  gitPane?: ReactNode;
  /** Number of uncommitted Git changes for badge display on the `git` tab. */
  gitCount?: number;
  /** Independent read-only side conversation (旁聊) bound to the main session; `visible` tells it when the tab is open. */
  renderAside?: (visible: boolean) => ReactNode;
  /** Dedicated pane for live background jobs and historical agent commands (`jobs` tab). */
  jobsPane?: ReactNode;
  /** Optional interactive PTY user terminal pane to render inside the `terminal` tab. */
  terminalPane?: ReactNode;
  /** Programmatic request to focus a specific tab (e.g. quoting lines into side chat or shortcut to terminal). */
  summonTab?: { id: number; tab: PanelTab } | null;
  /** Open a workspace file inside the center code viewer. */
  onInspectFile?: (relPath: string) => void;
  /** Open a file the 分身 changed with the system's program for it (or a historical snapshot), or with `reveal` show it in its folder. */
  onOpenFile?: (path: string, reveal: boolean, snapshot?: string, version?: number) => Promise<string>;
  /** Restore a deliverable back to a historical snapshot. */
  onRestoreArtifact?: (path: string, snapshot: string, version: number) => Promise<RestoredArtifact>;
  /** Save a historical deliverable version as a sibling copy in the workspace. */
  onSaveArtifactCopy?: (path: string, snapshot: string, version: number) => Promise<string>;
  /** Optional close callback when rendered as a narrow-window overlay drawer. */
  onCloseDrawer?: () => void;
  /** Fold the open panel to its strip, or open the strip: the first button on the rail. */
  onTogglePanel?: () => void;
  /** Whether the right panel is expanded to an equal-width 50/50 split with the main stage. */
  expanded?: boolean;
  /** Toggle equal-width 50/50 split mode for the right panel. */
  onToggleExpand?: () => void;
  /** Fires when a tab becomes visible (either switched to while open, or revealed when unfolding from the strip). */
  onTabActivated?: (tab: PanelTab) => void;
}

export function SidePanel({
  files,
  runs,
  todos,
  products,
  workspace,
  width,
  sidebarWidth = 236,
  onResize,
  narrow,
  onWiden,
  working,
  frozen,
  studioPane,
  workspaceFilesPane,
  gitPane,
  gitCount = 0,
  renderAside,
  jobsPane,
  terminalPane,
  summonTab,
  onInspectFile,
  onOpenFile,
  onRestoreArtifact,
  onSaveArtifactCopy,
  onCloseDrawer,
  onTogglePanel,
  expanded = false,
  onToggleExpand,
  onTabActivated,
}: SidePanelProps) {
  const hasAside = !!renderAside;
  const hasWorkspaceFiles = !!workspaceFilesPane;
  const hasGit = !!gitPane;
  const hasStudio = !!studioPane;
  const layoutKey = workspace && hasWorkspaceFiles ? "odg.tabs." + workspace : "";
  const [saved] = useState(() => {
    try {
      const value = JSON.parse(localStorage.getItem(layoutKey) ?? "null");
      if (!layoutKey || !Array.isArray(value?.tabs)) return null;
      const tabs = [...new Set<PanelTab>(value.tabs.filter((id: PanelTab) => ADDABLE_ORDER.includes(id)))];
      return { tabs, selected: tabs.find((id) => id === value.selected) ?? "products" as PanelTab };
    } catch { return null; }
  });
  const [openTabs, setOpenTabs] = useState<PanelTab[]>(() => {
    const initial: PanelTab[] = ["products"];
    if (saved) return [...initial, ...saved.tabs];
    if (studioPane) initial.push("studio");
    if (hasWorkspaceFiles) initial.push("workspace_files");
    if (hasGit) initial.push("git");
    if (todos.length > 0) initial.push("plan");
    return initial;
  });
  const [tab, setTab] = useState<PanelTab>(saved?.selected ?? "products");
  useEffect(() => {
    if (!layoutKey || frozen) return;
    try { localStorage.setItem(layoutKey, JSON.stringify({ tabs: openTabs, selected: tab })); } catch { /* private mode */ }
  }, [layoutKey, frozen, openTabs, tab]);
  // Restore tab buttons without spawning a shell for a hidden tab.
  const [visited, setVisited] = useState<Set<PanelTab>>(() => new Set());
  useEffect(() => {
    if (narrow || visited.has(tab)) return;
    setVisited((prev) => new Set(prev).add(tab));
  }, [tab, narrow, visited]);
  const [addMenuOpen, setAddMenuOpen] = useState(false);
  const addBtnRef = useRef<HTMLButtonElement>(null);
  const addMenuRef = useRef<HTMLDivElement>(null);
  useMenuFocus(addMenuOpen, addMenuRef, () => setAddMenuOpen(false), addBtnRef);
  const prevTodosLen = useRef(todos.length);
  const prevHasWorkspace = useRef(hasWorkspaceFiles);

  // When switching from a plain chat session into a project session, auto-show 文件 & Git tabs;
  // when leaving a project session, drop unavailable workspace tabs cleanly.
  useEffect(() => {
    const wasProject = prevHasWorkspace.current;
    prevHasWorkspace.current = hasWorkspaceFiles;
    if (!wasProject && hasWorkspaceFiles) {
      setOpenTabs((prev) => {
        const next = [...prev];
        if (!next.includes("workspace_files")) next.push("workspace_files");
        if (hasGit && !next.includes("git")) next.push("git");
        return next;
      });
    } else if (!hasWorkspaceFiles || !hasGit) {
      setOpenTabs((prev) =>
        prev.filter((item) => (item !== "workspace_files" || hasWorkspaceFiles) && (item !== "git" || hasGit)),
      );
      if ((tab === "workspace_files" && !hasWorkspaceFiles) || (tab === "git" && !hasGit)) {
        setTab("products");
      }
    }
  }, [hasWorkspaceFiles, hasGit, tab]);

  // When the model creates a plan (todos transitions from empty to non-empty), auto-add the "plan" tab.
  useEffect(() => {
    const before = prevTodosLen.current;
    prevTodosLen.current = todos.length;
    if (before === 0 && todos.length > 0) {
      setOpenTabs((prev) => (prev.includes("plan") ? prev : [...prev, "plan"]));
      setTab((cur) => (cur === "products" && products.length === 0 ? "plan" : cur));
    }
  }, [todos.length, products.length]);

  const isTabAvailable = (id: PanelTab) =>
    (id !== "studio" || !!studioPane) && (id !== "chat" || hasAside) && (id !== "workspace_files" || hasWorkspaceFiles) && (id !== "git" || hasGit);

  const openAndSelect = (id: PanelTab) => {
    if (!isTabAvailable(id)) return;
    setOpenTabs((prev) => (prev.includes(id) ? prev : [...prev, id]));
    setTab(id);
    if (id === "studio" && width < 440) onResize(fitPanel(480, sidebarWidth));
    setAddMenuOpen(false);
    if (narrow) onWiden();
  };

  const closeTab = (id: PanelTab) => {
    if (id === "products") return;
    setVisited((prev) => new Set([...prev].filter((item) => item !== id)));
    setOpenTabs((prev) => {
      const next = prev.filter((item) => item !== id);
      if (tab === id) {
        const idx = prev.indexOf(id);
        setTab(next[Math.max(0, idx - 1)] ?? "products");
      }
      return next.length > 0 ? next : ["products"];
    });
  };

  useEffect(() => {
    if (!hasStudio && tab === "studio") setTab("products");
    if (!hasAside) {
      setOpenTabs((prev) => prev.filter((item) => item !== "chat"));
      if (tab === "chat") setTab("products");
    }
  }, [hasAside, tab, hasStudio]);

  useEffect(() => {
    if (!addMenuOpen) return;
    const onPointerDown = (event: PointerEvent) => {
      const target = event.target as Node;
      if (addMenuRef.current?.contains(target) || addBtnRef.current?.contains(target)) return;
      setAddMenuOpen(false);
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") setAddMenuOpen(false);
    };
    window.addEventListener("pointerdown", onPointerDown);
    window.addEventListener("keydown", onKeyDown);
    return () => {
      window.removeEventListener("pointerdown", onPointerDown);
      window.removeEventListener("keydown", onKeyDown);
    };
  }, [addMenuOpen]);

  const lastSummon = useRef<number | null>(null);
  useEffect(() => {
    if (!summonTab || lastSummon.current === summonTab.id) return;
    lastSummon.current = summonTab.id;
    if (
      (summonTab.tab === "chat" && !hasAside) ||
      (summonTab.tab === "workspace_files" && !hasWorkspaceFiles) ||
      (summonTab.tab === "git" && !hasGit)
    ) {
      return;
    }
    setOpenTabs((prev) => (prev.includes(summonTab.tab) ? prev : [...prev, summonTab.tab]));
    setTab(summonTab.tab);
    setAddMenuOpen(false);
    if (narrow) onWiden();
  }, [summonTab, hasAside, hasWorkspaceFiles, hasGit, narrow, onWiden]);

  const onTabActivatedRef = useRef(onTabActivated);
  onTabActivatedRef.current = onTabActivated;
  const lastVisibleTabRef = useRef<PanelTab | null>(null);
  useEffect(() => {
    if (narrow) {
      lastVisibleTabRef.current = null;
      return;
    }
    if (lastVisibleTabRef.current !== tab) {
      lastVisibleTabRef.current = tab;
      onTabActivatedRef.current?.(tab);
    }
  }, [narrow, tab]);

  const counts: Record<PanelTab, number> = {
    studio: 0,
    products: products.length,
    workspace_files: 0,
    git: gitCount,
    jobs: runs.length,
    terminal: 0,
    files: files.length,
    plan: todos.length,
    chat: 0,
  };
  // The steps done while the page was watched, for a moment: their ink is drawn through them as it happens.
  const [struck, setStruck] = useState<Set<string>>(new Set());
  const steps = useRef(new Map(todos.map((todo) => [todo.text, todo.status])));
  const strokes = useRef(new Set<ReturnType<typeof setTimeout>>());
  useEffect(() => {
    const now = todos.filter((todo) => todo.status === "done" && steps.current.has(todo.text) && steps.current.get(todo.text) !== "done").map((todo) => todo.text);
    steps.current = new Map(todos.map((todo) => [todo.text, todo.status]));
    if (now.length === 0) return;
    setStruck((was) => new Set([...was, ...now]));
    // Not taken back when the plan changes again: each stroke ends in its own time.
    const timer = setTimeout(() => {
      strokes.current.delete(timer);
      setStruck((was) => new Set([...was].filter((text) => !now.includes(text))));
    }, 1600);
    strokes.current.add(timer);
  }, [todos]);
  useEffect(() => () => strokes.current.forEach(clearTimeout), []);
  const [dragging, setDragging] = useState(false);
  // Read by the pointer's own events, which can come before the page has drawn again: the state above is for how the edge looks.
  const held = useRef(false);
  const hold = (down: boolean) => {
    held.current = down;
    setDragging(down);
  };
  const done = todos.filter((todo) => todo.status === "done").length;
  const visibleTabs = openTabs.filter(isTabAvailable).map((id) => TAB_DEFS[id]);
  const addableTabs = ADDABLE_ORDER.filter((id) => isTabAvailable(id) && !openTabs.includes(id)).map((id) => TAB_DEFS[id]);

  const badgeFor = (id: PanelTab): string | null => {
    if (id === "plan" && todos.length > 0) return `${done}/${todos.length}`;
    if (id === "products" && products.length > 0) return `${products.length}`;
    if (id === "git" && gitCount > 0) return `${gitCount}`;
    if (id === "files" && files.length > 0) return `${files.length}`;
    if (id === "jobs" && runs.length > 0) return `${runs.length}`;
    return null;
  };
  const { t } = useI18n();
  const activeDef = visibleTabs.find((each) => each.id === tab) ?? null;
  const activeBadge = activeDef ? badgeFor(activeDef.id) : null;
  const railToggle = onTogglePanel && (
    <>
      <button
        type="button"
        className="tab rail-tab panel-toggle"
        aria-pressed={!narrow}
        title={narrow ? t("panel.expandRailTitle") : t("panel.collapseRailTitle")}
        aria-label={narrow ? t("panel.expandRail") : t("panel.collapseRail")}
        onClick={onTogglePanel}
      >
        <Icon name={narrow ? "layout-sidebar-reverse" : "layout-sidebar-inset-reverse"} size={15} />
      </button>
      <span className="rail-sep" aria-hidden="true" />
    </>
  );

  const rail = (
    <nav className="panel-rail" aria-label="面板导航" data-tauri-drag-region>
      {railToggle}
      {visibleTabs.map((each) => {
        const count = counts[each.id];
        const badge = badgeFor(each.id);
        const activeTab = !narrow && tab === each.id;
        const tabLabel = t(TAB_NAME_KEY[each.id]);
        const tip = narrow
          ? each.id === "chat" || each.id === "terminal"
            ? tabLabel
            : `${tabLabel}${count > 0 ? ` (${count})` : ""}`
          : each.id === "products"
            ? tabLabel
            : `${tabLabel}\n中键点击可关闭此页面`;
        return (
          <button
            type="button"
            key={each.id}
            className={["tab", "rail-tab", narrow && "strip-tab", activeTab && "active"].filter(Boolean).join(" ")}
            aria-pressed={narrow ? undefined : activeTab}
            aria-label={narrow ? tabLabel : undefined}
            title={tip}
            onClick={() => {
              openAndSelect(each.id);
            }}
            onAuxClick={(event) => {
              if (!narrow && event.button === 1 && each.id !== "products") {
                event.preventDefault();
                closeTab(each.id);
              }
            }}
          >
            {each.icon}
            <span className="sr-only">{tabLabel}</span>
            {badge && (
              <>
                <span className="sr-only"> {badge}</span>
                {each.id === "plan" ? (
                  <span className="rail-progress" aria-hidden="true">
                    <span style={{ width: `${todos.length ? (done / todos.length) * 100 : 0}%` }} />
                  </span>
                ) : (
                  <span className="rail-badge" aria-hidden="true">
                    {count > 99 ? "99+" : count}
                  </span>
                )}
              </>
            )}
          </button>
        );
      })}
      {addableTabs.length > 0 && (
        <button
          ref={addBtnRef}
          type="button"
          className={["tab", "rail-tab", "panel-add-btn", narrow && "strip-tab panel-add-strip", addMenuOpen && "open"]
            .filter(Boolean)
            .join(" ")}
          title={narrow ? "添加更多面板（分身任务、用户终端、改动、计划等）" : "添加面板页面"}
          aria-label={narrow ? "添加面板" : "添加面板页面"}
          aria-expanded={narrow ? undefined : addMenuOpen}
          aria-haspopup={narrow ? undefined : "menu"}
          onClick={() => {
            if (narrow) {
              onWiden();
              setAddMenuOpen(true);
            } else {
              setAddMenuOpen((open) => !open);
            }
          }}
        >
          <Icon name="plus-lg" size={14} />
        </button>
      )}
    </nav>
  );

  return (
    <aside
      className={[
        "panel",
        "with-rail",
        narrow && "strip",
        expanded && !narrow && "expanded",
        !narrow && tab === "chat" && hasAside && "with-chat",
      ]
        .filter(Boolean)
        .join(" ")}
      style={{ "--panel-content-w": `${Math.max(0, width - PANEL_STRIP)}px` } as CSSProperties}
      aria-label="交付物与扩展面板"
    >
      {/* The edge to drag: the panel is as wide as the pointer is far from the window's right side. */}
      {!narrow && (
        <div
          className={`panel-edge ${dragging ? "dragging" : ""}`}
          role="separator"
          aria-orientation="vertical"
          aria-label={t("panel.resizeAria")}
          aria-valuemin={PANEL_WIDTH.least}
          aria-valuemax={fitPanel(9999, sidebarWidth)}
          aria-valuenow={width}
          tabIndex={0}
          onPointerDown={(event) => {
            event.currentTarget.setPointerCapture(event.pointerId);
            hold(true);
          }}
          onPointerMove={(event) => held.current && onResize(fitPanel(window.innerWidth - event.clientX, sidebarWidth))}
          onPointerUp={() => hold(false)}
          onPointerCancel={() => hold(false)}
          onDoubleClick={() => onResize(fitPanel(PANEL_WIDTH.initial, sidebarWidth))}
          onKeyDown={(event) => {
            // Left widens the panel, right narrows it: the edge moves the way the arrow points.
            if (event.key === "ArrowLeft") onResize(fitPanel(width + 24, sidebarWidth));
            if (event.key === "ArrowRight") onResize(fitPanel(width - 24, sidebarWidth));
          }}
        />
      )}
      <div className="panel-clip" inert={narrow || undefined} aria-hidden={narrow || undefined}>
      <div className="panel-main">
        <div className="panel-bar" data-tauri-drag-region>
          {activeDef && (
            <span className="panel-bar-title" data-tauri-drag-region>
              {activeDef.icon}
              <span className="panel-bar-name">{t(TAB_NAME_KEY[activeDef.id])}</span>
              {activeBadge && <span className="count">{activeBadge}</span>}
            </span>
          )}
          <span className="spacer" data-tauri-drag-region />
          {onToggleExpand && !narrow && (
            <button
              type="button"
              className="icon-button small"
              aria-pressed={expanded}
              title={expanded ? t("panel.restore") : t("panel.expand")}
              aria-label={expanded ? t("panel.restore") : t("panel.expand")}
              onClick={onToggleExpand}
            >
              <Icon name={expanded ? "minimize-2" : "maximize-2"} size={12} />
            </button>
          )}
          {activeDef && activeDef.id !== "products" && (
            <button
              type="button"
              className="icon-button small"
              title={`关闭「${activeDef.name}」页面（中键点右侧图标也可关闭）`}
              aria-label={`关闭 ${activeDef.name}`}
              onClick={() => closeTab(activeDef.id)}
            >
              <Icon name="x-lg" size={12} />
            </button>
          )}
          {onCloseDrawer && (
            <button type="button" className="icon-button small" title="收起右侧抽屉 (Esc)" aria-label="收起右侧抽屉" onClick={onCloseDrawer}>
              <Icon name="x-lg" size={13} />
            </button>
          )}
        </div>
      {addMenuOpen && addableTabs.length > 0 && (
        <div className="panel-add-menu" ref={addMenuRef} role="menu" aria-label="可添加的面板">
          {addableTabs.map((each) => {
            const badge = badgeFor(each.id);
            return (
              <button
                type="button"
                key={each.id}
                role="menuitem"
                className="panel-add-item"
                onClick={() => openAndSelect(each.id)}
              >
                <span className="panel-add-icon">{each.icon}</span>
                <span className="panel-add-text">
                  <span className="panel-add-name">
                    {t(TAB_NAME_KEY[each.id])}
                    {badge && <span className="panel-add-badge">{badge}</span>}
                  </span>
                  <span className="panel-add-desc">{each.desc}</span>
                </span>
              </button>
            );
          })}
        </div>
      )}
      {hasWorkspaceFiles && openTabs.includes("workspace_files") && (
        <div className="side-explorer-pane" style={{ display: tab === "workspace_files" ? "flex" : "none" }}>
          {workspaceFilesPane}
        </div>
      )}
      {hasGit && openTabs.includes("git") && (
        <div className="side-explorer-pane" style={{ display: tab === "git" ? "flex" : "none" }}>
          {gitPane}
        </div>
      )}
      {hasAside && openTabs.includes("chat") && (
        <div className="side-chat-pane" style={{ display: tab === "chat" ? "flex" : "none" }}>
          {renderAside(!narrow && tab === "chat")}
        </div>
      )}
      {studioPane && openTabs.includes("studio") && (visited.has("studio") || (tab === "studio" && !narrow)) && (
        <div className="studio-host" style={{ display: tab === "studio" ? "flex" : "none" }}>{studioPane}</div>
      )}
      {terminalPane && openTabs.includes("terminal") && (visited.has("terminal") || (tab === "terminal" && !narrow)) && (
        <div className="side-terminal-host" style={{ display: tab === "terminal" ? "flex" : "none" }}>
          {terminalPane}
        </div>
      )}
      {(tab === "studio" && studioPane) || (tab === "workspace_files" && hasWorkspaceFiles) ||
      (tab === "git" && hasGit) ||
      (tab === "chat" && hasAside) ||
      (tab === "terminal" && terminalPane) ? null : tab === "plan" ? (
        <div className="panel-body">
          {todos.length === 0 && <p className="muted">{t("panel.emptyPlan")}</p>}
          {todos.length > 0 && (
            <div className="plan-progress" aria-hidden="true">
              <span style={{ width: `${(done / todos.length) * 100}%` }} />
            </div>
          )}
          <ol className="todos">
            {todos.map((todo, index) => (
              <li key={index} className={["todo", todo.status, struck.has(todo.text) && "fresh"].filter(Boolean).join(" ")}>
                {/* The step in hand is lit only while the 分身 works: a plan left half done does not glow for good. */}
                <span className={`row-seal ${todo.status === "done" ? "done" : todo.status === "in_progress" ? (working ? "busy" : "hand") : ""}`} aria-hidden="true">
                  {todo.status === "in_progress" && working && <Light />}
                  {TODO_SEALS[todo.status]}
                </span>
                <span className="sr-only">{todo.status === "done" ? "已办：" : todo.status === "in_progress" ? "正在办：" : "待办："}</span>
                {/* The words in a line of their own inside the cell, so that a stroke through them is as long as they are. */}
                <span className="text">
                  <span className="words">{todo.text}</span>
                </span>
              </li>
            ))}
          </ol>
        </div>
      ) : tab === "products" ? (
        <div className="panel-body">
          {products.length === 0 && <p className="muted">{t("panel.emptyProducts")}</p>}
          <div className="file-list">
            {products.map((product) => (
              <ProductRow
                key={product.path}
                product={product}
                workspace={workspace}
                working={working}
                frozen={frozen}
                onOpenFile={onOpenFile}
                onRestoreArtifact={onRestoreArtifact}
                onSaveArtifactCopy={onSaveArtifactCopy}
              />
            ))}
          </div>
        </div>
      ) : tab === "files" ? (
        <div className="panel-body">
          {files.length > 0 && (
            <div className="panel-head">
              <span className="panel-meta">
                {files.length} 个，<span className="in">+{files.reduce((sum, file) => sum + file.added, 0)}</span> <span className="out">−{files.reduce((sum, file) => sum + file.removed, 0)}</span>
              </span>
            </div>
          )}
          {files.length === 0 ? (
            <p className="muted">{t("panel.emptyChanges")}</p>
          ) : (
            <p className="panel-sub muted">本会话累计编辑记录（Git 暂存与提交见「Git」标签页）</p>
          )}
          <div className="file-list">
            {files.map((file) => (
              <FileRow key={file.path} file={file} onOpenFile={onOpenFile} onInspectFile={onInspectFile} />
            ))}
          </div>
        </div>
      ) : tab === "jobs" && jobsPane ? (
        jobsPane
      ) : (
        <div className="panel-body">
          {tab === "terminal" ? (
            <p className="muted">当前模式不可打开交互式终端。</p>
          ) : (
            <>
              {runs.length === 0 && <p className="muted">{t("panel.emptyRuns")}</p>}
              {runs.map((run) => {
                const meta = run.result!.meta!;
                return (
                  <pre className="terminal" key={run.id}>
                    <span className="prompt">$</span> {meta.cwd ? `[${meta.cwd}] ` : ""}{meta.command}
                    {run.name === "run_command" && meta.background ? <span className="muted">{`\n[后台运行，编号 ${meta.job}]`}</span> : null}
                    {run.name !== "run_command" ? <span className="muted">{`  （${meta.job}${run.name === "stop_command" ? "，停止" : ""}）`}</span> : null}
                    {"\n"}
                    {meta.output}
                    {meta.stopped ? <span className="failed">{`\n[${meta.stopped === "timed out" ? "超时停止" : "已停止"}]`}</span> : null}
                    {!meta.stopped && !meta.background && !meta.running && meta.exit_code !== 0 ? <span className="failed">{`\n[退出码 ${meta.exit_code ?? "未知"}]`}</span> : null}
                  </pre>
                );
              })}
            </>
          )}
        </div>
      )}
      </div>
      </div>
      {/* The panel's own navigation stays on its right edge, open or folded: one icon per page, the active one lit. */}
      {rail}
    </aside>
  );
}
