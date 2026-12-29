import "../styles/workbench.css";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { useI18n } from "../i18n";
import { api } from "../lib/api";
import { layoutGitGraph, type GraphRow } from "../lib/gitGraph";
import { useMenuFocus } from "../lib/menuFocus";
import type { DiffStage, GitBranch, GitCommitItem, GitFile, GitStatus, SessionItem } from "../lib/types";
import { Icon } from "./Icon";

const GRAPH_COL_STEP = 13;
const GRAPH_PAD_X = 7;
const GRAPH_ROW_H = 40;
const GRAPH_MID_Y = 20;

function graphColX(col: number): number {
  return GRAPH_PAD_X + col * GRAPH_COL_STEP;
}

function CommitGraphSvg({ row, width }: { row: GraphRow; width: number }) {
  const cx = graphColX(row.col);
  return (
    <svg
      className="git-graph-svg"
      width={width}
      height={GRAPH_ROW_H}
      viewBox={`0 0 ${width} ${GRAPH_ROW_H}`}
      aria-hidden="true"
    >
      {row.passCols.map((p) => {
        const x = graphColX(p.col);
        return <line key={`p-${p.col}`} x1={x} y1={0} x2={x} y2={GRAPH_ROW_H} stroke={p.color} strokeWidth={1.75} />;
      })}
      {row.inEdges.map((e, idx) => {
        const x1 = graphColX(e.fromCol);
        const x2 = graphColX(e.toCol);
        if (x1 === x2) {
          return <line key={`in-${idx}`} x1={x1} y1={0} x2={x2} y2={GRAPH_MID_Y} stroke={e.color} strokeWidth={1.75} />;
        }
        return (
          <path
            key={`in-${idx}`}
            d={`M ${x1} 0 C ${x1} ${GRAPH_MID_Y * 0.65}, ${x2} ${GRAPH_MID_Y * 0.35}, ${x2} ${GRAPH_MID_Y}`}
            fill="none"
            stroke={e.color}
            strokeWidth={1.75}
            strokeLinecap="round"
          />
        );
      })}
      {row.outEdges.map((e, idx) => {
        const x1 = graphColX(e.fromCol);
        const x2 = graphColX(e.toCol);
        if (x1 === x2) {
          return (
            <line key={`out-${idx}`} x1={x1} y1={GRAPH_MID_Y} x2={x2} y2={GRAPH_ROW_H} stroke={e.color} strokeWidth={1.75} />
          );
        }
        const dy = GRAPH_ROW_H - GRAPH_MID_Y;
        return (
          <path
            key={`out-${idx}`}
            d={`M ${x1} ${GRAPH_MID_Y} C ${x1} ${GRAPH_MID_Y + dy * 0.65}, ${x2} ${GRAPH_MID_Y + dy * 0.35}, ${x2} ${GRAPH_ROW_H}`}
            fill="none"
            stroke={e.color}
            strokeWidth={1.75}
            strokeLinecap="round"
          />
        );
      })}
      {row.isHead ? (
        <>
          <circle cx={cx} cy={GRAPH_MID_Y} r={4.8} fill="var(--sheet)" stroke={row.color} strokeWidth={1.75} />
          <circle cx={cx} cy={GRAPH_MID_Y} r={2.2} fill={row.color} />
        </>
      ) : row.isMerge ? (
        <circle cx={cx} cy={GRAPH_MID_Y} r={3.6} fill="var(--sheet)" stroke={row.color} strokeWidth={1.75} />
      ) : (
        <circle cx={cx} cy={GRAPH_MID_Y} r={3.2} fill={row.color} stroke="var(--sheet)" strokeWidth={1} />
      )}
    </svg>
  );
}

export interface GitPanelProps {
  sessionId: string;
  workspace?: string;
  isWorktree: boolean;
  status: GitStatus | null;
  onSelectRepo?: (repo: string) => void;
  refreshTick?: number;
  working: boolean;
  /** With the status an action handed back, or without one to have it read again. */
  onStatusChanged: (next?: GitStatus) => void;
  /** Files on disk changed by an action here (discarding): what shows them is read again. */
  onFilesChanged?: () => void;
  onBranchSwitched: (item: SessionItem) => void;
  onOpenDiff: (path: string, stage: DiffStage, pin: boolean, commit?: string) => void;
  onOpenFile: (path: string, pin: boolean) => void;
  onAskReview: () => void;
  onNote: (note: string) => void;
  onError: (error: string) => void;
}

function splitPath(relPath: string): { name: string; dir: string } {
  const cut = relPath.lastIndexOf("/");
  return cut >= 0 ? { name: relPath.slice(cut + 1), dir: relPath.slice(0, cut) } : { name: relPath, dir: "" };
}

function shortDate(unixSecs: number): string {
  if (!unixSecs) return "";
  const d = new Date(unixSecs * 1000);
  return d.toLocaleDateString([], { month: "2-digit", day: "2-digit" });
}

function joinWorkspacePath(workspace: string, relPath: string): string {
  const sep = workspace.includes("\\") ? "\\" : "/";
  const base = workspace.replace(/[\\/]+$/, "");
  const sub = relPath.replace(/\//g, sep);
  return sub ? `${base}${sep}${sub}` : base;
}

export function GitPanel({
  sessionId,
  workspace,
  isWorktree,
  status,
  onSelectRepo,
  refreshTick = 0,
  working,
  onStatusChanged,
  onFilesChanged,
  onBranchSwitched,
  onOpenDiff,
  onOpenFile,
  onAskReview,
  onNote,
  onError,
}: GitPanelProps) {
  const { t } = useI18n();
  const [commitMsg, setCommitMsg] = useState("");
  const [commitMode, setCommitMode] = useState<"commit" | "commit_push" | "commit_pr">("commit");
  const [commitMenuOpen, setCommitMenuOpen] = useState(false);
  const [busy, setBusy] = useState<string | null>(null);

  // Repo switcher dropdown & adaptive compact header
  const [repoMenuOpen, setRepoMenuOpen] = useState(false);
  const [compactHead, setCompactHead] = useState(false);
  const repoWrapRef = useRef<HTMLDivElement>(null);
  const repoMenuRef = useRef<HTMLDivElement>(null);
  const headRef = useRef<HTMLDivElement>(null);
  const repoBtnRef = useRef<HTMLButtonElement>(null);
  const repoFullWRef = useRef(0);
  const syncToolsRef = useRef<HTMLDivElement>(null);
  useMenuFocus(repoMenuOpen, repoMenuRef, () => setRepoMenuOpen(false));

  useEffect(() => {
    if (!repoMenuOpen) return;
    const onPointerDown = (event: PointerEvent) => {
      if (repoWrapRef.current?.contains(event.target as Node)) return;
      setRepoMenuOpen(false);
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") setRepoMenuOpen(false);
    };
    window.addEventListener("pointerdown", onPointerDown);
    window.addEventListener("keydown", onKeyDown);
    return () => {
      window.removeEventListener("pointerdown", onPointerDown);
      window.removeEventListener("keydown", onKeyDown);
    };
  }, [repoMenuOpen]);

  // Branch popover / drawer
  const [branchMenuOpen, setBranchMenuOpen] = useState(false);
  const [branches, setBranches] = useState<GitBranch[]>([]);
  const [newBranchName, setNewBranchName] = useState("");
  const [creatingBranch, setCreatingBranch] = useState(false);

  // Pull Request inline drawer
  const [prOpen, setPrOpen] = useState(false);
  const [prTitle, setPrTitle] = useState("");
  const [prBody, setPrBody] = useState("");
  const [prBase, setPrBase] = useState("main");
  const [prDraft, setPrDraft] = useState(false);
  const [prHasGh, setPrHasGh] = useState(true);

  // Discard confirmation target (`"*"` = all unstaged, else single relative path)
  const [discardTarget, setDiscardTarget] = useState<string | null>(null);
  const [contextMenu, setContextMenu] = useState<{
    x: number;
    y: number;
    target:
      | { kind: "file"; file: GitFile; group: "staged" | "unstaged" | "untracked" | "conflict" }
      | { kind: "commit"; commit: GitCommitItem }
      | { kind: "commitFile"; path: string; commit: GitCommitItem };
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

  const openContextMenu = (
    event: React.MouseEvent,
    target:
      | { kind: "file"; file: GitFile; group: "staged" | "unstaged" | "untracked" | "conflict" }
      | { kind: "commit"; commit: GitCommitItem }
      | { kind: "commitFile"; path: string; commit: GitCommitItem },
  ) => {
    event.preventDefault();
    event.stopPropagation();
    const menuWidth = 196;
    const menuHeight = target.kind === "commit" ? 180 : 280;
    const x = Math.min(event.clientX, Math.max(8, window.innerWidth - menuWidth - 8));
    const y = Math.min(event.clientY, Math.max(8, window.innerHeight - menuHeight - 8));
    setContextMenu({ x, y, target });
  };

  const copyText = (value: string, label: string) => {
    navigator.clipboard.writeText(value).then(
      () => onNote(t("git.copiedNote", { label })),
      (err) => onError(t("git.copyFailed", { detail: String(err) })),
    );
  };

  // Section folding
  const [folded, setFolded] = useState<Record<string, boolean>>({ history: false });
  const toggleSection = (key: string) => setFolded((prev) => ({ ...prev, [key]: !prev[key] }));

  // Recent commit log & expanded commit files
  const [commits, setCommits] = useState<GitCommitItem[]>([]);
  const [allBranches, setAllBranches] = useState(true);
  const [openCommit, setOpenCommit] = useState<string | null>(null);
  const [commitFiles, setCommitFiles] = useState<Record<string, GitFile[]>>({});

  const activeRepo = status?.active_repo ?? undefined;
  const wsPath = (rel: string) => (activeRepo ? `${activeRepo}/${rel}` : rel);

  useEffect(() => {
    setRepoMenuOpen(false);
    setBranchMenuOpen(false);
    setPrOpen(false);
    setDiscardTarget(null);
    setOpenCommit(null);
    setCommitFiles({});
  }, [activeRepo]);

  const loadLog = useCallback(() => {
    if (!status?.is_repo) return;
    // The same history keeps the list as it is, with what is expanded in it.
    api.gitLog(sessionId, 40, activeRepo, allBranches).then(
      (next) =>
        setCommits((shown) =>
          shown.length === next.length &&
          shown.every(
            (c, at) =>
              c.hash === next[at].hash &&
              c.refs === next[at].refs &&
              (c.parents?.length ?? 0) === (next[at].parents?.length ?? 0),
          )
            ? shown
            : next,
        ),
      () => undefined,
    );
  }, [sessionId, status?.is_repo, activeRepo, allBranches]);

  const graph = useMemo(() => layoutGitGraph(commits), [commits]);
  const graphWidth = Math.max(1, graph.maxCols) * GRAPH_COL_STEP + 4;

  // At once for another repository or branch; after a change on disk, once the burst of changes is over.
  const logKey = useRef<string | null>(null);
  useEffect(() => {
    const key = `${sessionId}\u0000${activeRepo ?? ""}\u0000${status?.branch ?? ""}\u0000${allBranches ? "1" : "0"}`;
    const fresh = logKey.current !== key;
    logKey.current = key;
    const timer = setTimeout(loadLog, fresh ? 0 : 600);
    return () => clearTimeout(timer);
  }, [loadLog, refreshTick, sessionId, activeRepo, status?.branch, allBranches]);

  /** After discarding, the files themselves changed too: the tree and what is open are read again. */
  const afterDiscard = (next: GitStatus) => {
    onStatusChanged(next);
    onFilesChanged?.();
  };

  const openBranches = () => {
    const next = !branchMenuOpen;
    setBranchMenuOpen(next);
    if (next) {
      setRepoMenuOpen(false);
      setPrOpen(false);
    }
    setCreatingBranch(false);
    setNewBranchName("");
    if (next) {
      api.gitBranches(sessionId, activeRepo).then(setBranches, (err) => onError(String(err)));
    }
  };

  const switchBranch = async (name: string, create = false) => {
    if (!name.trim() || busy) return;
    setBusy("checkout");
    try {
      const updated = await api.gitCheckout(sessionId, name.trim(), create, activeRepo);
      setBranchMenuOpen(false);
      setCreatingBranch(false);
      setNewBranchName("");
      onBranchSwitched(updated);
      onStatusChanged();
      loadLog();
    } catch (err) {
      onError(String(err));
    } finally {
      setBusy(null);
    }
  };

  const runSync = async (action: "fetch" | "pull" | "push") => {
    if (busy) return;
    setBusy(action);
    try {
      const msg = await api.gitSync(sessionId, action, activeRepo);
      onStatusChanged();
      loadLog();
      const label =
        action === "fetch" ? t("git.fetchedNote") : action === "pull" ? t("git.pulledNote") : t("git.pushedNote");
      onNote(msg ? `${label}: ${msg.split("\n")[0]}` : label);
    } catch (err) {
      onError(String(err));
    } finally {
      setBusy(null);
    }
  };

  const openPr = () => {
    const next = !prOpen;
    setPrOpen(next);
    if (next) {
      setRepoMenuOpen(false);
      setBranchMenuOpen(false);
      api.gitPrDefaults(sessionId, activeRepo).then(
        (d) => {
          setPrTitle(d.title);
          setPrBody(d.body);
          setPrBase(d.base);
          setPrHasGh(d.has_gh);
        },
        (err) => {
          setPrOpen(false);
          onError(String(err));
        },
      );
    }
  };

  const submitPr = async () => {
    const title = prTitle.trim();
    if (!title || busy) return;
    setBusy("pr");
    try {
      const res = await api.gitCreatePr(sessionId, title, prBody, prBase.trim() || null, prDraft, activeRepo);
      setPrOpen(false);
      onStatusChanged();
      loadLog();
      onNote(res.url ? t("git.prCreatedUrl", { url: res.url }) : t("git.prCreatedBranch", { branch: res.branch }));
      if (res.url && /^https?:\/\//i.test(res.url)) {
        void api.openExternal(res.url).catch(() => undefined);
      }
    } catch (err) {
      onError(String(err));
    } finally {
      setBusy(null);
    }
  };

  const doCommit = async (stageAll: boolean, mode: "commit" | "commit_push" | "commit_pr" = commitMode) => {
    const msg = commitMsg.trim();
    if (!msg || busy) return;
    setCommitMenuOpen(false);
    setBusy("commit");
    try {
      const res = await api.gitCommit(sessionId, msg, stageAll, activeRepo);
      setCommitMsg("");
      onStatusChanged();
      loadLog();
      if (mode === "commit_push") {
        const pushOut = await api.gitSync(sessionId, "push", activeRepo);
        onStatusChanged();
        onNote(
          `${t("git.committedNote", { hash: res.hash, branch: res.branch ? ` (${res.branch})` : "" })} · ${pushOut || t("git.pushedNote")}`,
        );
      } else {
        onNote(t("git.committedNote", { hash: res.hash, branch: res.branch ? ` (${res.branch})` : "" }));
        if (mode === "commit_pr") {
          openPr();
        }
      }
    } catch (err) {
      onError(String(err));
    } finally {
      setBusy(null);
    }
  };

  const hasDirtyFiles =
    !!status && status.conflicts.length + status.staged.length + status.unstaged.length + status.untracked.length > 0;
  const hasRepos = (status?.repos.length ?? 0) > 0;
  const activeRepoName =
    status && status.repos.length > 0
      ? (status.repos.find((r) => r.path === (activeRepo ?? status.repos[0]?.path)) ?? status.repos[0])?.name ?? ""
      : "";

  // Reset cached natural width when the displayed repo name changes.
  useEffect(() => {
    repoFullWRef.current = 0;
  }, [activeRepoName, hasRepos]);

  // Collapse repo & branch buttons to icon-only as soon as the branch button would squeeze down to icon-only.
  useEffect(() => {
    const head = headRef.current;
    if (!head) return;
    const measure = () => {
      const headW = head.clientWidth;
      if (headW <= 0) return;
      const syncW = syncToolsRef.current?.offsetWidth ?? 0;
      if (hasRepos) {
        if (!compactHead && repoBtnRef.current) {
          repoFullWRef.current = repoBtnRef.current.offsetWidth;
        }
        if (repoFullWRef.current <= 0) {
          repoFullWRef.current = Math.ceil(activeRepoName.length * 7.5) + 34;
        }
      } else {
        repoFullWRef.current = 0;
      }
      const branchMinW = 72;
      const gaps = hasRepos ? 12 : 6;
      const neededW = repoFullWRef.current + branchMinW + syncW + gaps;
      setCompactHead((prev) => (prev ? headW < neededW + 8 : headW < neededW));
    };
    measure();
    if (typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(measure);
    ro.observe(head);
    if (syncToolsRef.current) ro.observe(syncToolsRef.current);
    return () => ro.disconnect();
  }, [compactHead, hasRepos, activeRepoName, hasDirtyFiles, status?.ahead, status?.behind, status?.is_repo]);

  if (!status) {
    return <p className="muted explorer-empty">{t("git.loadingStatus")}</p>;
  }

  if (!status.is_repo) {
    return (
      <div className="git-empty">
        <p className="muted">{t("git.notRepo")}</p>
        <p className="muted">{t("git.notRepoHint")}</p>
      </div>
    );
  }

  const totalDirty = status.conflicts.length + status.staged.length + status.unstaged.length + status.untracked.length;
  const canCommitStaged = status.conflicts.length === 0 && (status.staged.length > 0 || Boolean(status.merge_head));
  const canCommitAll = !canCommitStaged && status.unstaged.length + status.untracked.length > 0 && status.conflicts.length === 0;
  const isRootWorktreeRepo = isWorktree && (!status.active_repo || status.active_repo === "");

  const toggleCommit = (hash: string) => {
    if (openCommit === hash) {
      setOpenCommit(null);
      return;
    }
    setOpenCommit(hash);
    if (!commitFiles[hash]) {
      api.gitCommitFiles(sessionId, hash, activeRepo).then(
        (list) => setCommitFiles((prev) => ({ ...prev, [hash]: list })),
        (err) => onError(String(err)),
      );
    }
  };

  const renderFileRow = (file: GitFile, group: "conflict" | "staged" | "unstaged" | "untracked") => {
    const { name, dir } = splitPath(file.path);
    const unrep = Boolean(file.unrepresentable_path);
    const unrepHint = t("git.unrepPathHint");
    const tone =
      file.status === "U"
        ? "conflict"
        : file.status === "A" || file.status === "?"
          ? "added"
          : file.status === "D"
            ? "deleted"
            : "modified";
    const diffStage: DiffStage = group === "staged" ? "staged" : "unstaged";

    return (
      <div key={`${group}:${file.path}`} className="git-item-wrap">
        <div
          className="tree-row git-file-row"
          onContextMenu={(e) => openContextMenu(e, { kind: "file", file, group })}
        >
          <button
            type="button"
            className="tree-main"
            disabled={unrep}
            title={unrep ? `${file.path} (${unrepHint})` : `${file.path}${file.orig_path ? ` ← ${file.orig_path}` : ""}`}
            onClick={() => !unrep && onOpenDiff(wsPath(file.path), diffStage, false)}
            onDoubleClick={() => !unrep && onOpenDiff(wsPath(file.path), diffStage, true)}
          >
            <span className={`tree-git ${tone}`}>{file.status === "?" ? "U" : file.status}</span>
            <span className="tree-label">{name}</span>
            {unrep && <span className="chip" title={unrepHint}>{t("git.unrepPathChip")}</span>}
            {dir && <span className="tree-sub">{dir}</span>}
          </button>
          <span className="tree-acts">
            {file.status !== "D" && !unrep && (
              <button
                type="button"
                className="icon-button tiny"
                title={t("git.openSource")}
                aria-label={t("git.openSource")}
                onClick={(e) => {
                  e.stopPropagation();
                  onOpenFile(wsPath(file.path), false);
                }}
              >
                ↗
              </button>
            )}
            {group === "staged" ? (
              <button
                type="button"
                className="icon-button tiny"
                title={unrep ? unrepHint : t("git.unstage")}
                aria-label={t("git.unstage")}
                disabled={!!busy || unrep}
                onClick={(e) => {
                  e.stopPropagation();
                  api.gitUnstage(sessionId, [file.path], activeRepo).then(onStatusChanged, (err) => onError(String(err)));
                }}
              >
                −
              </button>
            ) : (
              <>
                <button
                  type="button"
                  className="icon-button tiny"
                  title={unrep ? unrepHint : t("git.stage")}
                  aria-label={t("git.stage")}
                  disabled={!!busy || unrep}
                  onClick={(e) => {
                    e.stopPropagation();
                    api.gitStage(sessionId, [file.path], activeRepo).then(onStatusChanged, (err) => onError(String(err)));
                  }}
                >
                  +
                </button>
                {group !== "conflict" && (
                  <button
                    type="button"
                    className="icon-button tiny danger"
                    title={unrep ? unrepHint : group === "untracked" ? t("git.deleteUntracked") : t("git.discardChanges")}
                    aria-label={group === "untracked" ? t("git.deleteUntracked") : t("git.discardChanges")}
                    disabled={!!busy || unrep}
                    onClick={(e) => {
                      e.stopPropagation();
                      setDiscardTarget(discardTarget === file.path ? null : file.path);
                    }}
                  >
                    ↺
                  </button>
                )}
              </>
            )}
          </span>
        </div>
        {discardTarget === file.path && (
          <div className="tree-confirm" role="alertdialog">
            <span>
              {group === "untracked"
                ? t("git.confirmDeleteUntracked", { name })
                : t("git.confirmDiscardFile", { name })}
            </span>
            <span className="tree-confirm-acts">
              <button type="button" className="button text small" onClick={() => setDiscardTarget(null)}>
                {t("git.cancel")}
              </button>
              <button
                type="button"
                className="button danger small"
                onClick={() => {
                  const target = file.path;
                  setDiscardTarget(null);
                  api.gitDiscard(sessionId, [target], activeRepo).then(afterDiscard, (err) => onError(String(err)));
                }}
              >
                {t("git.confirmDiscardBtn")}
              </button>
            </span>
          </div>
        )}
      </div>
    );
  };

  return (
    <div className="git-panel">
      {/* Repo Switcher, Branch & Remote Sync Header */}
      <div ref={headRef} className={`git-head${compactHead ? " compact" : ""}`}>
        {status.repos.length > 0 &&
          (() => {
            const activePath = activeRepo ?? status.repos[0]?.path ?? "";
            const currentRepo = status.repos.find((r) => r.path === activePath) ?? status.repos[0];
            return (
              <div className="git-repo-wrap" ref={repoWrapRef}>
                <button
                  ref={repoBtnRef}
                  type="button"
                  className={`git-repo-btn mono${repoMenuOpen ? " open" : ""}`}
                  aria-label={currentRepo ? t("git.selectSubrepoNamed", { name: currentRepo.name }) : t("git.selectSubrepo")}
                  aria-haspopup="menu"
                  aria-expanded={repoMenuOpen}
                  title={currentRepo ? t("git.currentSubrepoTitle", { name: currentRepo.name }) : t("git.selectSubrepo")}
                  onClick={() => {
                    const next = !repoMenuOpen;
                    setRepoMenuOpen(next);
                    if (next) {
                      setBranchMenuOpen(false);
                      setPrOpen(false);
                    }
                  }}
                >
                  <Icon name="folder2" size={13} className="git-repo-icon" />
                  <span className="git-repo-name">{currentRepo?.name}</span>
                </button>
                {repoMenuOpen && (
                  <div className="git-repo-menu" ref={repoMenuRef} role="menu" aria-label={t("git.selectSubrepo")}>
                    {status.repos.map((r) => {
                      const selected = r.path === activePath;
                      return (
                        <button
                          key={r.path}
                          type="button"
                          role="menuitem"
                          aria-current={selected ? "true" : undefined}
                          className={`git-repo-item mono${selected ? " current" : ""}`}
                          onClick={() => {
                            setRepoMenuOpen(false);
                            if (!selected) onSelectRepo?.(r.path);
                          }}
                        >
                          <span className="git-repo-item-name">{r.name}</span>
                        </button>
                      );
                    })}
                  </div>
                )}
              </div>
            );
          })()}
        <button
          type="button"
          className="git-branch-btn"
          disabled={isRootWorktreeRepo}
          title={
            isRootWorktreeRepo
              ? t("git.worktreeLockedTitle", { branch: status.branch ?? t("git.noCommits") })
              : t("git.branchSwitchTitle", {
                  branch: status.branch ?? t("git.noCommits"),
                  detached: status.detached ? t("git.detachedTag") : "",
                })
          }
          onClick={openBranches}
        >
          <Icon name="diagram-2" size={13} />
          <span className="git-branch-name mono">
            {status.branch ?? t("git.noCommits")}
            {status.detached ? t("git.detachedTag") : ""}
          </span>
        </button>
        <div ref={syncToolsRef} className="git-sync-tools">
          {totalDirty > 0 && (
            <button
              type="button"
              className={`git-sync-btn danger ${discardTarget === "**" ? "active" : ""}`}
              disabled={!!busy}
              title={t("git.discardAllTitle")}
              aria-label={t("git.discardAllAria")}
              onClick={() => setDiscardTarget(discardTarget === "**" ? null : "**")}
            >
              <Icon name="arrow-counterclockwise" size={14} />
            </button>
          )}
          <button
            type="button"
            className="git-sync-btn"
            disabled={!!busy}
            title={t("git.fetchTitle")}
            aria-label={t("git.fetchAria")}
            onClick={() => void runSync("fetch")}
          >
            <Icon name="arrow-clockwise" size={14} />
          </button>
          <button
            type="button"
            className="git-sync-btn"
            disabled={!!busy}
            title={status.behind ? t("git.pullBehindTitle", { count: status.behind }) : t("git.pullTitle")}
            onClick={() => void runSync("pull")}
          >
            ↓{status.behind > 0 ? status.behind : ""}
          </button>
          <button
            type="button"
            className="git-sync-btn"
            disabled={!!busy}
            title={status.ahead ? t("git.pushAheadTitle", { count: status.ahead }) : t("git.pushTitle")}
            onClick={() => void runSync("push")}
          >
            ↑{status.ahead > 0 ? status.ahead : ""}
          </button>
          <button
            type="button"
            className={`git-sync-btn ${prOpen ? "active" : ""}`}
            disabled={!!busy || !status.branch || status.detached}
            title={t("git.prCreateTitle")}
            onClick={openPr}
          >
            PR
          </button>
        </div>
      </div>

      <ReviewDiff key={JSON.stringify([sessionId, activeRepo])} sessionId={sessionId} repo={activeRepo} />
      {prOpen && (
        <div className="git-branches-box">
          <div className="git-pr-head">
            <span className="muted git-pr-meta">
              <span className="mono">{status.branch}</span> → <span className="mono">{prBase || "main"}</span>
            </span>
            <label className="git-pr-draft">
              <input type="checkbox" checked={prDraft} onChange={(e) => setPrDraft(e.target.checked)} />
              {t("git.prDraft")}
            </label>
          </div>
          {!prHasGh && <p className="git-pr-warn">{t("git.prMissingGh")}</p>}
          <input
            className="input tree-input git-pr-input"
            placeholder={t("git.prTitlePlaceholder")}
            value={prTitle}
            onChange={(e) => setPrTitle(e.target.value)}
          />
          <textarea
            className="input git-pr-body"
            rows={4}
            placeholder={t("git.prBodyPlaceholder")}
            value={prBody}
            onChange={(e) => setPrBody(e.target.value)}
          />
          <div className="git-pr-foot">
            <input
              className="input tree-input mono git-pr-base"
              placeholder={t("git.prBasePlaceholder")}
              title={t("git.prBaseTitle")}
              value={prBase}
              onChange={(e) => setPrBase(e.target.value)}
            />
            <button type="button" className="button text small" onClick={() => setPrOpen(false)}>
              {t("git.cancel")}
            </button>
            <button
              type="button"
              className="button primary small git-pr-submit"
              disabled={!!busy || !prTitle.trim() || !prHasGh}
              onClick={() => void submitPr()}
            >
              {busy === "pr" ? t("git.prCreating") : t("git.prSubmit")}
            </button>
          </div>
        </div>
      )}

      {branchMenuOpen && !isRootWorktreeRepo && (
        <div className="git-branches-box">
          {creatingBranch ? (
            <div className="tree-inline-edit">
              <input
                className="input tree-input"
                autoFocus
                placeholder={t("git.newBranchPlaceholder")}
                value={newBranchName}
                onChange={(e) => setNewBranchName(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Enter" && !e.nativeEvent.isComposing) void switchBranch(newBranchName, true);
                  if (e.key === "Escape") setCreatingBranch(false);
                }}
              />
              <button type="button" className="button primary small" onClick={() => void switchBranch(newBranchName, true)}>
                {t("git.create")}
              </button>
            </div>
          ) : (
            <button type="button" className="git-new-branch" onClick={() => setCreatingBranch(true)}>
              {t("git.newBranchAction")}
            </button>
          )}
          <div className="git-branch-list">
            {branches.map((b) => (
              <button
                key={`${b.remote ? "r" : "l"}:${b.name}`}
                type="button"
                disabled={b.current || b.locked_elsewhere || !!busy}
                className={`git-branch-item ${b.current ? "current" : ""}`}
                title={b.locked_elsewhere ? t("git.branchLockedElsewhere") : b.name}
                onClick={() => void switchBranch(b.name, false)}
              >
                <span className="mono">{b.name}</span>
                {b.current && <span className="chip done">{t("git.chipCurrent")}</span>}
                {b.remote && <span className="chip">{t("git.chipRemote")}</span>}
                {b.locked_elsewhere && <span className="chip">{t("git.chipLocked")}</span>}
              </button>
            ))}
          </div>
        </div>
      )}

      {/* Scrollable Change Groups, Commit Box & History */}
      <div className="explorer-scroll git-scroll">
        {discardTarget === "**" && totalDirty > 0 && (
          <div className="tree-confirm" role="alertdialog">
            <span>{t("git.confirmResetAll", { count: totalDirty })}</span>
            <span className="tree-confirm-acts">
              <button type="button" className="button text small" onClick={() => setDiscardTarget(null)}>
                {t("git.cancel")}
              </button>
              <button
                type="button"
                className="button danger small"
                onClick={() => {
                  setDiscardTarget(null);
                  setBusy("discard");
                  api
                    .gitDiscardAll(sessionId, activeRepo)
                    .then(afterDiscard, (err) => onError(String(err)))
                    .finally(() => setBusy(null));
                }}
              >
                {t("git.resetAllBtn")}
              </button>
            </span>
          </div>
        )}
        {totalDirty === 0 && <p className="muted explorer-empty">{t("git.cleanWorkspace")}</p>}

        {status.conflicts.length > 0 && (
          <div className="git-group">
            <div className="git-group-head">
              <button type="button" className="git-group-title" onClick={() => toggleSection("conflicts")}>
                <span>{t("git.groupConflicts", { count: status.conflicts.length })}</span>
              </button>
            </div>
            {!folded.conflicts && status.conflicts.map((f) => renderFileRow(f, "conflict"))}
          </div>
        )}

        {status.staged.length > 0 && (
          <div className="git-group">
            <div className="git-group-head">
              <button type="button" className="git-group-title" onClick={() => toggleSection("staged")}>
                <span>{t("git.groupStaged", { count: status.staged.length })}</span>
              </button>
              <button
                type="button"
                className="icon-button tiny"
                title={t("git.unstageAllTitle")}
                aria-label={t("git.unstageAllTitle")}
                onClick={() => api.gitUnstage(sessionId, [], activeRepo).then(onStatusChanged, (err) => onError(String(err)))}
              >
                −
              </button>
            </div>
            {!folded.staged && status.staged.map((f) => renderFileRow(f, "staged"))}
          </div>
        )}

        {status.unstaged.length > 0 && (
          <div className="git-group">
            <div className="git-group-head">
              <button type="button" className="git-group-title" onClick={() => toggleSection("unstaged")}>
                <span>{t("git.groupChanges", { count: status.unstaged.length })}</span>
              </button>
              <span className="git-group-acts">
                <button
                  type="button"
                  className="icon-button tiny"
                  title={t("git.stageAllTitle")}
                  aria-label={t("git.stageAllTitle")}
                  onClick={() =>
                    api
                      .gitStage(
                        sessionId,
                        status.unstaged.map((f) => f.path),
                        activeRepo,
                      )
                      .then(onStatusChanged, (err) => onError(String(err)))
                  }
                >
                  +
                </button>
                <button
                  type="button"
                  className="icon-button tiny danger"
                  title={t("git.discardAllTrackedTitle")}
                  aria-label={t("git.discardAllTrackedTitle")}
                  onClick={() => setDiscardTarget(discardTarget === "*" ? null : "*")}
                >
                  ↺
                </button>
              </span>
            </div>
            {discardTarget === "*" && (
              <div className="tree-confirm" role="alertdialog">
                <span>{t("git.confirmDiscardTracked", { count: status.unstaged.length })}</span>
                <span className="tree-confirm-acts">
                  <button type="button" className="button text small" onClick={() => setDiscardTarget(null)}>
                    {t("git.cancel")}
                  </button>
                  <button
                    type="button"
                    className="button danger small"
                    onClick={() => {
                      const paths = status.unstaged.map((f) => f.path);
                      setDiscardTarget(null);
                      api.gitDiscard(sessionId, paths, activeRepo).then(afterDiscard, (err) => onError(String(err)));
                    }}
                  >
                    {t("git.discardAllBtn")}
                  </button>
                </span>
              </div>
            )}
            {!folded.unstaged && status.unstaged.map((f) => renderFileRow(f, "unstaged"))}
          </div>
        )}

        {status.untracked.length > 0 && (
          <div className="git-group">
            <div className="git-group-head">
              <button type="button" className="git-group-title" onClick={() => toggleSection("untracked")}>
                <span>
                  {t("git.groupUntracked", {
                    count: `${status.untracked.length}${status.untracked_truncated ? "+" : ""}`,
                  })}
                </span>
              </button>
              <span className="git-group-acts">
                <button
                  type="button"
                  className="icon-button tiny"
                  title={t("git.stageAllUntrackedTitle")}
                  aria-label={t("git.stageAllUntrackedTitle")}
                  onClick={() =>
                    api
                      .gitStage(
                        sessionId,
                        status.untracked.map((f) => f.path),
                        activeRepo,
                      )
                      .then(onStatusChanged, (err) => onError(String(err)))
                  }
                >
                  +
                </button>
                <button
                  type="button"
                  className="icon-button tiny danger"
                  title={t("git.deleteAllUntrackedTitle")}
                  aria-label={t("git.deleteAllUntrackedTitle")}
                  onClick={() => setDiscardTarget(discardTarget === "*untracked" ? null : "*untracked")}
                >
                  ↺
                </button>
              </span>
            </div>
            {discardTarget === "*untracked" && (
              <div className="tree-confirm" role="alertdialog">
                <span>{t("git.confirmDeleteAllUntracked", { count: status.untracked.length })}</span>
                <span className="tree-confirm-acts">
                  <button type="button" className="button text small" onClick={() => setDiscardTarget(null)}>
                    {t("git.cancel")}
                  </button>
                  <button
                    type="button"
                    className="button danger small"
                    onClick={() => {
                      const paths = status.untracked.map((f) => f.path);
                      setDiscardTarget(null);
                      api.gitDiscard(sessionId, paths, activeRepo).then(afterDiscard, (err) => onError(String(err)));
                    }}
                  >
                    {t("git.deleteAllBtn")}
                  </button>
                </span>
              </div>
            )}
            {!folded.untracked && status.untracked.map((f) => renderFileRow(f, "untracked"))}
          </div>
        )}

        {(totalDirty > 0 || status.merge_head) && (
          <div className="git-commit-box">
            <textarea
              className="input git-commit-input"
              rows={1}
              placeholder={t("git.commitPlaceholder")}
              value={commitMsg}
              onChange={(e) => setCommitMsg(e.target.value)}
              onKeyDown={(e) => {
                if ((e.metaKey || e.ctrlKey) && e.key === "Enter" && commitMsg.trim()) {
                  e.preventDefault();
                  if (canCommitStaged) void doCommit(false);
                  else if (canCommitAll) void doCommit(true);
                }
              }}
            />
            <div className="git-commit-acts">
              <div className="git-commit-split">
                <button
                  type="button"
                  className="button primary small git-commit-submit"
                  disabled={!commitMsg.trim() || (!canCommitStaged && !canCommitAll) || !!busy}
                  onClick={() => void doCommit(!canCommitStaged && canCommitAll, commitMode)}
                >
                  {busy === "commit"
                    ? t("git.committing")
                    : commitMode === "commit_push"
                      ? t("git.commitAndPush")
                      : commitMode === "commit_pr"
                        ? t("git.commitAndPr")
                        : canCommitStaged
                          ? status.staged.length > 0
                            ? t("git.commitStaged", { count: status.staged.length })
                            : t("git.commitMerge")
                          : canCommitAll
                            ? t("git.stageAndCommitAll", { count: status.unstaged.length + status.untracked.length })
                            : t("git.commit")}
                </button>
                <button
                  type="button"
                  className="button primary small git-commit-caret"
                  disabled={!!busy}
                  aria-haspopup="menu"
                  aria-expanded={commitMenuOpen}
                  aria-label={t("git.commitModeAria")}
                  title={t("git.commitModeAria")}
                  onClick={() => setCommitMenuOpen((v) => !v)}
                >
                  <Icon name="chevron-down" size={12} />
                </button>
                {commitMenuOpen && (
                  <div className="git-commit-menu" role="menu" aria-label={t("git.commitModeAria")}>
                    {(
                      [
                        ["commit", t("git.commit")],
                        ["commit_push", t("git.commitAndPush")],
                        ["commit_pr", t("git.commitAndPr")],
                      ] as const
                    ).map(([mode, label]) => (
                      <button
                        key={mode}
                        type="button"
                        role="menuitemradio"
                        aria-checked={commitMode === mode}
                        className={`git-commit-menu-item ${commitMode === mode ? "active" : ""}`}
                        onClick={() => {
                          setCommitMode(mode);
                          setCommitMenuOpen(false);
                        }}
                      >
                        <span>{label}</span>
                        {commitMode === mode && <Icon name="check-lg" size={12} />}
                      </button>
                    ))}
                  </div>
                )}
              </div>
              {totalDirty > 0 && (
                <button
                  type="button"
                  className="button outline small"
                  disabled={working}
                  title={working ? t("git.askReviewBusy") : t("git.askReviewTitle")}
                  onClick={onAskReview}
                >
                  {t("git.askReviewBtn")}
                </button>
              )}
            </div>
          </div>
        )}

        {commits.length > 0 && (
          <div className={`git-group git-history ${folded.history ? "folded" : ""}`}>
            <div className="git-group-head">
              <button type="button" className="git-group-title" onClick={() => toggleSection("history")}>
                <span>{t("git.commitGraph", { count: commits.length })}</span>
              </button>
              <button
                type="button"
                className={`git-history-scope ${allBranches ? "active" : ""}`}
                title={allBranches ? t("git.scopeAllTitle") : t("git.scopeCurrentTitle")}
                onClick={() => setAllBranches((v) => !v)}
              >
                {allBranches ? t("git.scopeAll") : t("git.scopeCurrent")}
              </button>
            </div>
            {!folded.history &&
              graph.rows.map((row) => {
                const c = row.commit;
                const expanded = openCommit === c.hash;
                const touched = commitFiles[c.hash] ?? [];
                const visibleRefs = row.refs.slice(0, 2);
                const extraRefs = row.refs.length - visibleRefs.length;
                return (
                  <div key={c.hash} className="git-commit-row">
                    <button
                      type="button"
                      className={`git-commit-head ${expanded ? "open" : ""}`}
                      title={`${c.subject}\n${c.author} · ${c.short_hash}${c.refs ? `\n${c.refs}` : ""}`}
                      onClick={() => toggleCommit(c.hash)}
                      onContextMenu={(e) => openContextMenu(e, { kind: "commit", commit: c })}
                    >
                      <CommitGraphSvg row={row} width={graphWidth} />
                      <span className="git-commit-info">
                        <span className="git-commit-top">
                          <span className="git-commit-subject">{c.subject}</span>
                          {visibleRefs.length > 0 && (
                            <span className="git-ref-chips">
                              {visibleRefs.map((ref) => (
                                <span
                                  key={`${ref.kind}:${ref.label}`}
                                  className={`git-ref-chip ${ref.kind}`}
                                  title={ref.label}
                                >
                                  {ref.label}
                                </span>
                              ))}
                              {extraRefs > 0 && <span className="git-ref-chip more">+{extraRefs}</span>}
                            </span>
                          )}
                        </span>
                        <span className="git-commit-meta mono">
                          {c.short_hash} · {c.author} · {shortDate(c.timestamp)}
                        </span>
                      </span>
                    </button>
                    {expanded && (
                      <div className="git-commit-files-wrap">
                        <svg className="git-graph-cont" width={graphWidth} height="1" aria-hidden="true">
                          {row.afterCols.map((p) => {
                            const x = graphColX(p.col);
                            return (
                              <line
                                key={`c-${p.col}`}
                                x1={x}
                                y1="0"
                                x2={x}
                                y2="100%"
                                stroke={p.color}
                                strokeWidth={1.75}
                              />
                            );
                          })}
                        </svg>
                        <div className="git-commit-files">
                          {touched.length === 0 ? (
                            <span className="muted git-commit-loading">{t("git.loadingCommitFiles")}</span>
                          ) : (
                            touched.map((f) => {
                              const { name, dir } = splitPath(f.path);
                              return (
                                <button
                                  key={f.path}
                                  type="button"
                                  className="tree-main git-commit-file"
                                  title={f.path}
                                  onClick={() => onOpenDiff(wsPath(f.path), "commit", false, c.short_hash)}
                                  onDoubleClick={() => onOpenDiff(wsPath(f.path), "commit", true, c.short_hash)}
                                  onContextMenu={(e) => openContextMenu(e, { kind: "commitFile", path: f.path, commit: c })}
                                >
                                  <span
                                    className={`tree-git ${f.status === "A" ? "added" : f.status === "D" ? "deleted" : "modified"}`}
                                  >
                                    {f.status}
                                  </span>
                                  <span className="tree-label">{name}</span>
                                  {dir && <span className="tree-sub">{dir}</span>}
                                </button>
                              );
                            })
                          )}
                        </div>
                      </div>
                    )}
                  </div>
                );
              })}
          </div>
        )}
      </div>
      {contextMenu &&
        createPortal(
          <div
            ref={contextMenuRef}
            className="tree-context-menu"
            style={{ left: `${contextMenu.x}px`, top: `${contextMenu.y}px` }}
            role="menu"
            aria-label={t("git.menuAria")}
          >
          {(() => {
            const target = contextMenu.target;
            if (target.kind === "commit") {
              const c = target.commit;
              const isOpen = openCommit === c.hash;
              return (
                <>
                  <button
                    type="button"
                    role="menuitem"
                    className="tree-context-item"
                    onClick={() => {
                      setContextMenu(null);
                      toggleCommit(c.hash);
                    }}
                  >
                    {isOpen ? t("git.collapseFiles") : t("git.expandFiles")}
                  </button>
                  <div className="tree-context-sep" role="separator" />
                  <button
                    type="button"
                    role="menuitem"
                    className="tree-context-item"
                    onClick={() => {
                      setContextMenu(null);
                      copyText(c.short_hash, t("git.copyShortHashLabel"));
                    }}
                  >
                    {t("git.copyShortHash", { hash: c.short_hash })}
                  </button>
                  <button
                    type="button"
                    role="menuitem"
                    className="tree-context-item"
                    onClick={() => {
                      setContextMenu(null);
                      copyText(c.hash, t("git.copyFullHashLabel"));
                    }}
                  >
                    {t("git.copyFullHash")}
                  </button>
                  <button
                    type="button"
                    role="menuitem"
                    className="tree-context-item"
                    onClick={() => {
                      setContextMenu(null);
                      copyText(c.subject, t("git.copySubjectLabel"));
                    }}
                  >
                    {t("git.copySubject")}
                  </button>
                </>
              );
            }
            if (target.kind === "commitFile") {
              const rel = wsPath(target.path);
              return (
                <>
                  <button
                    type="button"
                    role="menuitem"
                    className="tree-context-item"
                    onClick={() => {
                      setContextMenu(null);
                      onOpenDiff(rel, "commit", true, target.commit.short_hash);
                    }}
                  >
                    {t("git.viewCommitDiff")}
                  </button>
                  <button
                    type="button"
                    role="menuitem"
                    className="tree-context-item"
                    onClick={() => {
                      setContextMenu(null);
                      onOpenFile(rel, true);
                    }}
                  >
                    {t("git.openCurrentSource")}
                  </button>
                  <div className="tree-context-sep" role="separator" />
                  <button
                    type="button"
                    role="menuitem"
                    className="tree-context-item"
                    onClick={() => {
                      setContextMenu(null);
                      copyText(rel, t("git.copyRelPathLabel"));
                    }}
                  >
                    {t("git.copyRelPath")}
                  </button>
                  {workspace && (
                    <button
                      type="button"
                      role="menuitem"
                      className="tree-context-item"
                      onClick={() => {
                        setContextMenu(null);
                        copyText(joinWorkspacePath(workspace, rel), t("git.copyAbsPathLabel"));
                      }}
                    >
                      {t("git.copyAbsPath")}
                    </button>
                  )}
                  <button
                    type="button"
                    role="menuitem"
                    className="tree-context-item"
                    onClick={() => {
                      setContextMenu(null);
                      api.openWorkspaceEntry(sessionId, rel, true).catch((err) => onError(String(err)));
                    }}
                  >
                    {t("git.revealInFolder")}
                  </button>
                </>
              );
            }
            const { file, group } = target;
            const rel = wsPath(file.path);
            const diffStage: DiffStage = group === "staged" ? "staged" : "unstaged";
            return (
              <>
                <button
                  type="button"
                  role="menuitem"
                  className="tree-context-item"
                  onClick={() => {
                    setContextMenu(null);
                    onOpenDiff(rel, diffStage, true);
                  }}
                >
                  {t("git.viewDiff")}
                </button>
                {file.status !== "D" && (
                  <button
                    type="button"
                    role="menuitem"
                    className="tree-context-item"
                    onClick={() => {
                      setContextMenu(null);
                      onOpenFile(rel, true);
                    }}
                  >
                    {t("git.openSource")}
                  </button>
                )}
                <div className="tree-context-sep" role="separator" />
                {group === "staged" ? (
                  <button
                    type="button"
                    role="menuitem"
                    className="tree-context-item"
                    disabled={!!busy || Boolean(file.unrepresentable_path)}
                    title={file.unrepresentable_path ? t("git.unrepPathHint") : undefined}
                    onClick={() => {
                      setContextMenu(null);
                      api.gitUnstage(sessionId, [file.path], activeRepo).then(onStatusChanged, (err) => onError(String(err)));
                    }}
                  >
                    {t("git.unstage")}
                  </button>
                ) : (
                  <button
                    type="button"
                    role="menuitem"
                    className="tree-context-item"
                    disabled={!!busy || Boolean(file.unrepresentable_path)}
                    title={file.unrepresentable_path ? t("git.unrepPathHint") : undefined}
                    onClick={() => {
                      setContextMenu(null);
                      api.gitStage(sessionId, [file.path], activeRepo).then(onStatusChanged, (err) => onError(String(err)));
                    }}
                  >
                    {t("git.stage")}
                  </button>
                )}
                {group !== "staged" && group !== "conflict" && (
                  <button
                    type="button"
                    role="menuitem"
                    className="tree-context-item danger"
                    disabled={!!busy || Boolean(file.unrepresentable_path)}
                    title={file.unrepresentable_path ? t("git.unrepPathHint") : undefined}
                    onClick={() => {
                      setContextMenu(null);
                      setDiscardTarget(file.path);
                    }}
                  >
                    {group === "untracked" ? t("git.deleteUntracked") : t("git.discardChanges")}
                  </button>
                )}
                <div className="tree-context-sep" role="separator" />
                <button
                  type="button"
                  role="menuitem"
                  className="tree-context-item"
                  onClick={() => {
                    setContextMenu(null);
                    copyText(rel, t("git.copyRelPathLabel"));
                  }}
                >
                  {t("git.copyRelPath")}
                </button>
                {workspace && (
                  <button
                    type="button"
                    role="menuitem"
                    className="tree-context-item"
                    onClick={() => {
                      setContextMenu(null);
                      copyText(joinWorkspacePath(workspace, rel), t("git.copyAbsPathLabel"));
                    }}
                  >
                    {t("git.copyAbsPath")}
                  </button>
                )}
                {file.status !== "D" && (
                  <button
                    type="button"
                    role="menuitem"
                    className="tree-context-item"
                    onClick={() => {
                      setContextMenu(null);
                      api.openWorkspaceEntry(sessionId, rel, true).catch((err) => onError(String(err)));
                    }}
                  >
                    {t("git.revealInFolder")}
                  </button>
                )}
              </>
            );
          })()}
          </div>,
          document.body,
        )}
    </div>
  );
}

function ReviewDiff({ sessionId, repo }: { sessionId: string; repo?: string }) {
  const { t } = useI18n();
  const [number, setNumber] = useState("");
  const [patch, setPatch] = useState<string>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [limit, setLimit] = useState(400);
  const lines = useMemo(() => patch?.split("\n") ?? [], [patch]);
  return <details className="pr-review">
    <summary>{t("git.prDiffSummary")}</summary>
    <form className="studio-line" onSubmit={async (event) => {
      event.preventDefault();
      if (busy || !/^[1-9]\d*$/.test(number)) return;
      setBusy(true);
      setError("");
      setPatch(undefined);
      setLimit(400);
      try { setPatch(await api.gitPrDiff(sessionId, Number(number), repo)); }
      catch (err) { setError(String(err)); }
      finally { setBusy(false); }
    }}>
      <input type="number" aria-label={t("git.prNumberPlaceholder")} placeholder={t("git.prNumberPlaceholder")} value={number} required min={1} max={4294967295}
        disabled={busy} onChange={(e) => { setNumber(e.target.value); setPatch(undefined); setError(""); }} />
      <button className="button small outline" disabled={busy || !number}>{busy ? t("git.prDiffLoading") : t("git.prDiffLoad")}</button>
    </form>
    {error && <p role="alert">{error}</p>}
    {patch === "" && <p>{t("git.prDiffEmpty")}</p>}
    {patch && <pre aria-label={t("git.prDiffAria")}>{lines.slice(0, limit).map((line, i) =>
      <span key={i} className={line.startsWith("+") ? "added" : line.startsWith("-") ? "removed" : ""}>{line}{"\n"}</span>)}</pre>}
    {lines.length > limit && <button className="button small outline" onClick={() => setLimit(limit + 400)}>{t("git.prDiffMore")}</button>}
  </details>;
}
