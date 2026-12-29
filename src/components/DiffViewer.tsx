import "../styles/workbench.css";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useI18n } from "../i18n";
import { api } from "../lib/api";
import {
  createReviewCommentId,
  type DiffReviewComment,
  formatReviewCommentsQuote,
  loadDiffReviewComments,
  saveDiffReviewComments,
} from "../lib/diffReview";
import { parseBackendError } from "../lib/errorCode";
import { escapeHtml, highlightLines } from "../lib/highlight";
import { sameDiffView } from "../lib/refresh";
import type { DiffStage, GitDiffView, GitStatus } from "../lib/types";
import type { QuotePayload, StructuredQuote } from "./Composer";
import { Icon } from "./Icon";

export const DIFF_INITIAL_LINES = 800;
export const DIFF_CHUNK_SIZE = 400;
export const DIFF_LOAD_STEP = 1000;

export interface DiffViewerProps {
  sessionId: string;
  path: string;
  stage: DiffStage;
  commit?: string;
  repo?: string | null;
  refreshTick?: number;
  onOpenSource: (relPath: string, line?: number) => void;
  onQuoteToMain: (quote: QuotePayload) => void;
  onQuoteToAside?: (quote: QuotePayload) => void;
  onGitChanged?: (status: GitStatus) => void;
}

interface RenderedDiffLine {
  kind: "+" | "-" | " ";
  old_line?: number | null;
  new_line?: number | null;
  text: string;
  html: string;
  /** Zero-based index within the hunk's lines array. */
  lineIndex: number;
}

interface PendingComposer {
  hunkIndex: number;
  lineIndex: number;
  lineNo: number;
  side: "old" | "new";
  hunkHeader: string;
  snippet: string;
  editingId?: string;
}

interface SplitDiffPair {
  left: RenderedDiffLine | null;
  right: RenderedDiffLine | null;
}

function pairSplitRows(lines: RenderedDiffLine[]): SplitDiffPair[] {
  const out: SplitDiffPair[] = [];
  let i = 0;
  while (i < lines.length) {
    if (lines[i].kind === " ") {
      out.push({ left: lines[i], right: lines[i] });
      i += 1;
      continue;
    }
    const dels: RenderedDiffLine[] = [];
    const adds: RenderedDiffLine[] = [];
    while (i < lines.length && lines[i].kind === "-") {
      dels.push(lines[i++]);
    }
    while (i < lines.length && lines[i].kind === "+") {
      adds.push(lines[i++]);
    }
    const span = Math.max(dels.length, adds.length);
    for (let k = 0; k < span; k++) {
      out.push({ left: dels[k] ?? null, right: adds[k] ?? null });
    }
  }
  return out;
}

const DIFF_LAYOUT_KEY = "odg.diff.layout";

function chunkArray<T>(items: T[], size: number): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < items.length; i += size) {
    out.push(items.slice(i, i + size));
  }
  return out;
}

export function DiffViewer({
  sessionId,
  path,
  stage,
  commit,
  repo,
  refreshTick = 0,
  onOpenSource,
  onQuoteToMain,
  onQuoteToAside,
  onGitChanged,
}: DiffViewerProps) {
  const { locale, t } = useI18n();
  const [diff, setDiff] = useState<GitDiffView | null>(null);
  const [loading, setLoading] = useState<boolean>(true);
  const [error, setError] = useState<string | null>(null);
  const [opError, setOpError] = useState<string | null>(null);
  const [busyHunk, setBusyHunk] = useState<number | null>(null);
  const [confirmDiscardHunk, setConfirmDiscardHunk] = useState<number | null>(null);
  const [selectedLines, setSelectedLines] = useState<Record<number, number[]>>({});
  const [localRefresh, setLocalRefresh] = useState<number>(0);
  const [visibleLineLimit, setVisibleLineLimit] = useState<number>(DIFF_INITIAL_LINES);

  // Inline diff review comment pool (persisted per session + repo).
  const [comments, setComments] = useState<DiffReviewComment[]>(() => loadDiffReviewComments(sessionId, repo));
  const [composer, setComposer] = useState<PendingComposer | null>(null);
  const [draftBody, setDraftBody] = useState<string>("");
  const [reviewDrawerOpen, setReviewDrawerOpen] = useState<boolean>(false);
  const [layout, setLayout] = useState<"unified" | "split">(() => {
    try {
      return localStorage.getItem(DIFF_LAYOUT_KEY) === "split" ? "split" : "unified";
    } catch {
      return "unified";
    }
  });
  const chooseLayout = (next: "unified" | "split") => {
    setLayout(next);
    try {
      localStorage.setItem(DIFF_LAYOUT_KEY, next);
    } catch {
      // ignore storage errors
    }
  };

  useEffect(() => {
    setComments(loadDiffReviewComments(sessionId, repo));
    setComposer(null);
    setDraftBody("");
  }, [sessionId, repo]);

  useEffect(() => {
    setVisibleLineLimit(DIFF_INITIAL_LINES);
    setSelectedLines({});
    setConfirmDiscardHunk(null);
    setOpError(null);
    setComposer(null);
  }, [sessionId, path, stage, commit, repo]);

  const updateComments = useCallback(
    (updater: (prev: DiffReviewComment[]) => DiffReviewComment[]) => {
      setComments((prev) => {
        const next = updater(prev);
        saveDiffReviewComments(sessionId, repo, next);
        return next;
      });
    },
    [sessionId, repo],
  );

  const repoArg = repo || undefined;
  const repoRelPath = repoArg && path.startsWith(`${repoArg}/`) ? path.slice(repoArg.length + 1) : path;

  /** The diff on screen, the one wanted now, and the order they were asked in, as in the code viewer. */
  const shownKey = useRef<string | null>(null);
  const wanted = useRef("");
  const asked = useRef(0);
  const landed = useRef(0);
  useEffect(() => {
    const key = `${sessionId}\u0000${repoArg ?? ""}\u0000${path}\u0000${stage}\u0000${commit ?? ""}`;
    wanted.current = key;
    const quiet = shownKey.current === key;
    // A commit's diff never changes: shown once, it is not asked for again.
    if (quiet && stage === "commit") return;
    if (!quiet) {
      setLoading(true);
      setError(null);
    }
    const seq = ++asked.current;
    const current = () => wanted.current === key && seq > landed.current;
    api.gitDiff(sessionId, repoRelPath, stage, commit, repoArg).then(
      (data) => {
        if (!current()) return;
        landed.current = seq;
        shownKey.current = key;
        setError(null);
        // Unchanged, the diff object stays: nothing is highlighted again and the page does not move.
        setDiff((shown) => (shown && sameDiffView(shown, data) ? shown : data));
        setLoading(false);
      },
      (err) => {
        if (!current()) return;
        landed.current = seq;
        setError(String(err));
        setLoading(false);
      },
    );
  }, [sessionId, path, repoRelPath, stage, commit, repoArg, refreshTick, localRefresh]);

  const totalLines = useMemo(
    () => (diff ? diff.hunks.reduce((sum, hunk) => sum + hunk.lines.length, 0) : 0),
    [diff],
  );

  // Highlight only visible lines up to `visibleLineLimit` and partition into 400-line `content-visibility: auto` chunks.
  const visibleHunks = useMemo(() => {
    if (!diff) return [];
    let remaining = visibleLineLimit;
    const out: { hunkIndex: number; header: string; chunks: RenderedDiffLine[][] }[] = [];
    for (let hIdx = 0; hIdx < diff.hunks.length; hIdx++) {
      const hunk = diff.hunks[hIdx];
      if (remaining <= 0) break;
      const slice = hunk.lines.slice(0, remaining);
      remaining -= slice.length;
      const joined = slice.map((l) => l.text).join("\n");
      const htmls = diff.language ? highlightLines(joined, diff.language) : slice.map((l) => escapeHtml(l.text));
      const renderedLines: RenderedDiffLine[] = slice.map((line, i) => ({
        ...line,
        html: htmls[i] ?? escapeHtml(line.text),
        lineIndex: i,
      }));
      out.push({
        hunkIndex: hIdx,
        header: hunk.header,
        chunks: chunkArray(renderedLines, DIFF_CHUNK_SIZE),
      });
    }
    return out;
  }, [diff, visibleLineLimit]);

  const toggleLineSelected = (hunkIndex: number, lineIndex: number) => {
    setSelectedLines((prev) => {
      const cur = prev[hunkIndex] ?? [];
      const exists = cur.includes(lineIndex);
      const next = exists ? cur.filter((idx) => idx !== lineIndex) : [...cur, lineIndex].sort((a, b) => a - b);
      if (next.length === 0) {
        const copy = { ...prev };
        delete copy[hunkIndex];
        return copy;
      }
      return { ...prev, [hunkIndex]: next };
    });
  };

  const runHunkOp = async (op: "stage" | "unstage" | "discard", hunkIndex: number, header: string) => {
    if (!diff || busyHunk !== null) return;
    setBusyHunk(hunkIndex);
    setOpError(null);
    setConfirmDiscardHunk(null);
    const chosen = selectedLines[hunkIndex];
    const selection = {
      path: repoRelPath,
      hunk_index: hunkIndex,
      line_indices: chosen && chosen.length > 0 ? chosen : null,
      expected_header: header,
    };
    try {
      const nextStatus =
        op === "stage"
          ? await api.gitStageHunk(sessionId, selection, repoArg)
          : op === "unstage"
            ? await api.gitUnstageHunk(sessionId, selection, repoArg)
            : await api.gitDiscardHunk(sessionId, selection, repoArg);
      setSelectedLines((prev) => {
        const copy = { ...prev };
        delete copy[hunkIndex];
        return copy;
      });
      setLocalRefresh((n) => n + 1);
      onGitChanged?.(nextStatus);
    } catch (err) {
      const parsed = parseBackendError(err);
      if (parsed.code === "ERR_GIT_PATCH_STALE") {
        setOpError(t("diff.errPatchStale"));
        setLocalRefresh((n) => n + 1);
      } else if (parsed.code === "ERR_GIT_BINARY_HUNK_UNSUPPORTED") {
        setOpError(t("diff.errBinaryHunk"));
      } else {
        setOpError(parsed.message);
      }
    } finally {
      setBusyHunk(null);
    }
  };

  const openCommentComposer = (hunkIndex: number, hunkHeader: string, line: RenderedDiffLine) => {
    const hunk = diff?.hunks[hunkIndex];
    const start = Math.max(0, line.lineIndex - 2);
    const end = Math.min((hunk?.lines.length ?? line.lineIndex + 1), line.lineIndex + 3);
    const snippet = hunk
      ? [hunkHeader, ...hunk.lines.slice(start, end).map((l) => `${l.kind}${l.text}`)].join("\n")
      : `${line.kind}${line.text}`;
    const side: "old" | "new" = line.new_line != null ? "new" : "old";
    const lineNo = line.new_line ?? line.old_line ?? 1;
    setComposer({ hunkIndex, lineIndex: line.lineIndex, lineNo, side, hunkHeader, snippet });
    setDraftBody("");
  };

  const saveComment = () => {
    if (!composer || !draftBody.trim()) return;
    if (composer.editingId) {
      const editingId = composer.editingId;
      updateComments((prev) => prev.map((c) => (c.id === editingId ? { ...c, body: draftBody.trim() } : c)));
    } else {
      const created: DiffReviewComment = {
        id: createReviewCommentId(),
        path,
        stage,
        commit,
        startLine: composer.lineNo,
        endLine: composer.lineNo,
        side: composer.side,
        hunkHeader: composer.hunkHeader,
        snippet: composer.snippet,
        body: draftBody.trim(),
        createdAt: Date.now(),
      };
      updateComments((prev) => [...prev, created]);
    }
    setComposer(null);
    setDraftBody("");
  };

  const sendReviewComments = (target: "main" | "aside") => {
    const quote = formatReviewCommentsQuote(comments, locale);
    if (!quote) return;
    if (target === "aside" && onQuoteToAside) onQuoteToAside(quote);
    else onQuoteToMain(quote);
    setReviewDrawerOpen(false);
  };

  const stageLabel =
    stage === "staged"
      ? t("quote.diffStaged")
      : stage === "commit"
        ? t("quote.diffCommit", { commit: commit?.slice(0, 7) ?? "" })
        : t("quote.diffUnstaged");
  const segments = path.split("/");
  const firstLine = diff?.hunks[0]?.new_start || 1;
  const canHunkOperate = !diff?.binary && (stage === "unstaged" || stage === "staged");

  const fileComments = useMemo(
    () => comments.filter((c) => c.path === path && c.stage === stage && (c.commit ?? "") === (commit ?? "")),
    [comments, path, stage, commit],
  );

  const formatDiffQuote = (): StructuredQuote | null => {
    if (!diff || diff.hunks.length === 0) return null;
    const body = diff.hunks
      .map((h) => `${h.header}\n${h.lines.map((l) => `${l.kind}${l.text}`).join("\n")}`)
      .join("\n")
      .slice(0, 6000);
    return {
      kind: "diff",
      path: diff.path,
      stage,
      commit,
      added: diff.added,
      removed: diff.removed,
      content: body,
    };
  };

  const shownCount = Math.min(visibleLineLimit, totalLines);

  return (
    <div className="code-viewer diff-viewer">
      <div className="viewer-bar">
        <div className="viewer-crumbs" title={path}>
          {segments.map((part, idx) => (
            <span key={idx} className="crumb">
              {idx > 0 && <span className="crumb-sep">›</span>}
              <span className={idx === segments.length - 1 ? "crumb-leaf" : "crumb-dir"}>{part}</span>
            </span>
          ))}
          <span className="wb-tab-tag">{stageLabel}</span>
        </div>
        <div className="viewer-acts">
          {diff && !diff.binary && (
            <span className="viewer-meta mono">
              <span className="diff-stat-add">+{diff.added}</span>{" "}
              <span className="diff-stat-del">−{diff.removed}</span>
            </span>
          )}
          {diff && diff.hunks.length > 0 && (
            <div className="diff-layout-seg" role="group" aria-label={t("diff.layoutSplit")}>
              <button
                type="button"
                className={layout === "unified" ? "on" : ""}
                aria-pressed={layout === "unified"}
                onClick={() => chooseLayout("unified")}
              >
                {t("diff.layoutUnified")}
              </button>
              <button
                type="button"
                className={layout === "split" ? "on" : ""}
                aria-pressed={layout === "split"}
                onClick={() => chooseLayout("split")}
              >
                {t("diff.layoutSplit")}
              </button>
            </div>
          )}
          {diff && diff.hunks.length > 0 && (
            <>
              <button
                type="button"
                className="icon-button small"
                title="引入到对话：将此改动引用到主分身输入框"
                aria-label="引入到对话"
                onClick={() => {
                  const quote = formatDiffQuote();
                  if (quote) onQuoteToMain(quote);
                }}
              >
                <Icon name="quote" size={15} />
              </button>
              {onQuoteToAside && (
                <button
                  type="button"
                  className="icon-button small"
                  title="引入到旁聊对话：将此改动引用到侧边栏旁聊输入框"
                  aria-label="引入到旁聊对话"
                  onClick={() => {
                    const quote = formatDiffQuote();
                    if (quote) onQuoteToAside(quote);
                  }}
                >
                  <Icon name="chat-left-quote" size={14} />
                </button>
              )}
            </>
          )}
          <button
            type="button"
            className="icon-button small"
            title="打开当前文件源码"
            aria-label="打开源文件"
            onClick={() => onOpenSource(path, firstLine)}
          >
            <Icon name="code-slash" size={15} />
          </button>
        </div>
      </div>

      {comments.length > 0 && (
        <div className="diff-review-bar">
          <button
            type="button"
            className="diff-review-toggle"
            aria-expanded={reviewDrawerOpen}
            aria-label={t("diff.reviewToggleList")}
            onClick={() => setReviewDrawerOpen((open) => !open)}
          >
            <Icon name="chat-left-text" size={13} />
            <span>{t("diff.reviewSummary", { count: comments.length })}</span>
          </button>
          <div className="diff-review-actions">
            <button type="button" className="button small primary" onClick={() => sendReviewComments("main")}>
              {t("diff.reviewSendMain")}
            </button>
            {onQuoteToAside && (
              <button type="button" className="button small outline" onClick={() => sendReviewComments("aside")}>
                {t("diff.reviewSendAside")}
              </button>
            )}
            <button
              type="button"
              className="button small outline"
              onClick={() => {
                updateComments(() => []);
                setReviewDrawerOpen(false);
              }}
            >
              {t("diff.reviewClear")}
            </button>
          </div>
          {reviewDrawerOpen && (
            <ul className="diff-review-list">
              {comments.map((item) => (
                <li key={item.id} className="diff-review-item">
                  <div className="diff-review-item-head">
                    <span className="mono">
                      {item.path}:L{item.startLine}
                    </span>
                    <button
                      type="button"
                      className="button tiny outline"
                      onClick={() => updateComments((prev) => prev.filter((c) => c.id !== item.id))}
                    >
                      {t("diff.commentDelete")}
                    </button>
                  </div>
                  <p className="diff-review-item-body">{item.body}</p>
                </li>
              ))}
            </ul>
          )}
        </div>
      )}

      {opError && (
        <div className="diff-op-error" role="alert">
          <span>{opError}</span>
          <button type="button" className="icon-button tiny" aria-label="关闭" onClick={() => setOpError(null)}>
            <Icon name="x-lg" size={11} />
          </button>
        </div>
      )}

      <div className="viewer-body">
        {loading ? (
          <div className="viewer-placeholder muted">正在计算差异…</div>
        ) : error ? (
          <div className="viewer-placeholder failed">{error}</div>
        ) : !diff ? null : diff.binary ? (
          <div className="viewer-placeholder muted">二进制文件发生变动，无法按文本行展示差异。</div>
        ) : visibleHunks.length === 0 ? (
          <div className="viewer-placeholder muted">这一处当前没有文本差异。</div>
        ) : (
          <div className="rich-diff-list">
            {visibleHunks.map((hunk) => {
              const selCount = selectedLines[hunk.hunkIndex]?.length ?? 0;
              const isBusy = busyHunk === hunk.hunkIndex;
              return (
                <div key={hunk.hunkIndex} className="rich-hunk">
                  <div className="rich-hunk-header mono">
                    <span className="rich-hunk-title">{hunk.header}</span>
                    {canHunkOperate && (
                      <div className="rich-hunk-actions">
                        {stage === "unstaged" ? (
                          <>
                            <button
                              type="button"
                              className="button tiny outline"
                              disabled={isBusy}
                              onClick={() => void runHunkOp("stage", hunk.hunkIndex, hunk.header)}
                            >
                              {selCount > 0 ? t("diff.stageLines", { count: selCount }) : t("diff.stageHunk")}
                            </button>
                            {confirmDiscardHunk === hunk.hunkIndex ? (
                              <span className="rich-hunk-confirm">
                                <button
                                  type="button"
                                  className="button tiny danger"
                                  disabled={isBusy}
                                  onClick={() => void runHunkOp("discard", hunk.hunkIndex, hunk.header)}
                                >
                                  {t("diff.discardHunk")}
                                </button>
                                <button
                                  type="button"
                                  className="button tiny outline"
                                  onClick={() => setConfirmDiscardHunk(null)}
                                >
                                  {t("diff.commentCancel")}
                                </button>
                              </span>
                            ) : (
                              <button
                                type="button"
                                className="button tiny outline"
                                disabled={isBusy}
                                title={t("diff.discardConfirm")}
                                onClick={() => setConfirmDiscardHunk(hunk.hunkIndex)}
                              >
                                {selCount > 0 ? t("diff.discardLines", { count: selCount }) : t("diff.discardHunk")}
                              </button>
                            )}
                          </>
                        ) : (
                          <button
                            type="button"
                            className="button tiny outline"
                            disabled={isBusy}
                            onClick={() => void runHunkOp("unstage", hunk.hunkIndex, hunk.header)}
                          >
                            {selCount > 0 ? t("diff.unstageLines", { count: selCount }) : t("diff.unstageHunk")}
                          </button>
                        )}
                      </div>
                    )}
                  </div>
                  <div className="rich-hunk-lines">
                    {layout === "split" ? (
                      <div className="split-diff-table">
                        {pairSplitRows(hunk.chunks.flat()).map((pair, pIdx) => (
                          <div key={pIdx} className="split-diff-row">
                            <div
                              className={`split-diff-cell left ${pair.left ? (pair.left.kind === "-" ? "removed" : "context") : "empty"}`}
                            >
                              <span className="diff-no old" data-line={pair.left?.old_line ?? ""} aria-hidden="true" />
                              <span
                                className="diff-sign"
                                data-sign={pair.left?.kind === "-" ? "−" : pair.left?.kind ?? ""}
                                aria-hidden="true"
                              />
                              <div
                                className="line-code"
                                dangerouslySetInnerHTML={{ __html: pair.left ? pair.left.html || "<br>" : "&nbsp;" }}
                              />
                            </div>
                            <div
                              className={`split-diff-cell right ${pair.right ? (pair.right.kind === "+" ? "added" : "context") : "empty"}`}
                            >
                              <button
                                type="button"
                                className="diff-no new"
                                data-line={pair.right?.new_line ?? ""}
                                aria-label={pair.right?.new_line ? `跳到源文件第 ${pair.right.new_line} 行` : undefined}
                                disabled={!pair.right?.new_line}
                                title={pair.right?.new_line ? `跳到源文件第 ${pair.right.new_line} 行` : undefined}
                                onClick={() => pair.right?.new_line && onOpenSource(path, pair.right.new_line)}
                              />
                              <span
                                className="diff-sign"
                                data-sign={pair.right?.kind ?? ""}
                                aria-hidden="true"
                              />
                              <div
                                className="line-code"
                                dangerouslySetInnerHTML={{ __html: pair.right ? pair.right.html || "<br>" : "&nbsp;" }}
                              />
                            </div>
                          </div>
                        ))}
                      </div>
                    ) : (
                      hunk.chunks.map((chunk, cIdx) => (
                      <div key={cIdx} className="rich-hunk-chunk">
                        {chunk.map((line) => {
                          const isChanged = line.kind === "+" || line.kind === "-";
                          const isSelected = Boolean(selectedLines[hunk.hunkIndex]?.includes(line.lineIndex));
                          const lineNo = line.new_line ?? line.old_line ?? 1;
                          const side: "old" | "new" = line.new_line != null ? "new" : "old";
                          const anchored = fileComments.filter(
                            (c) => c.hunkHeader === hunk.header && c.startLine === lineNo && c.side === side,
                          );
                          const isComposingHere =
                            composer &&
                            composer.hunkIndex === hunk.hunkIndex &&
                            composer.lineIndex === line.lineIndex &&
                            !composer.editingId;
                          return (
                            <div key={line.lineIndex} className="rich-diff-row-wrap">
                              <div
                                className={[
                                  "rich-diff-row",
                                  line.kind === "+" ? "added" : line.kind === "-" ? "removed" : "context",
                                  isSelected && "selected",
                                ]
                                  .filter(Boolean)
                                  .join(" ")}
                              >
                                <span className="diff-no old" data-line={line.old_line ?? ""} aria-hidden="true" />
                                <button
                                  type="button"
                                  className="diff-no new"
                                  data-line={line.new_line ?? ""}
                                  aria-label={line.new_line ? `跳到源文件第 ${line.new_line} 行` : undefined}
                                  disabled={!line.new_line}
                                  title={line.new_line ? `跳到源文件第 ${line.new_line} 行` : undefined}
                                  onClick={() => line.new_line && onOpenSource(path, line.new_line)}
                                />
                                {canHunkOperate && isChanged ? (
                                  <button
                                    type="button"
                                    className={`diff-sign diff-sign-btn ${isSelected ? "selected" : ""}`}
                                    aria-pressed={isSelected}
                                    aria-label={t("diff.selectLineAria", { line: lineNo })}
                                    data-sign={line.kind === "-" ? "−" : line.kind}
                                    onClick={() => toggleLineSelected(hunk.hunkIndex, line.lineIndex)}
                                  />
                                ) : (
                                  <span
                                    className="diff-sign"
                                    data-sign={line.kind === "-" ? "−" : line.kind}
                                    aria-hidden="true"
                                  />
                                )}
                                <div
                                  className="line-code"
                                  dangerouslySetInnerHTML={{ __html: line.html || "<br>" }}
                                />
                                <button
                                  type="button"
                                  className="diff-comment-trigger"
                                  title={t("diff.addComment")}
                                  aria-label={t("diff.addCommentAria", { line: lineNo })}
                                  onClick={() => openCommentComposer(hunk.hunkIndex, hunk.header, line)}
                                >
                                  +
                                </button>
                              </div>

                              {anchored.map((comment) =>
                                composer?.editingId === comment.id ? (
                                  <div key={comment.id} className="diff-inline-composer">
                                    <textarea
                                      rows={2}
                                      value={draftBody}
                                      placeholder={t("diff.commentPlaceholder")}
                                      onChange={(e) => setDraftBody(e.target.value)}
                                      onKeyDown={(e) => {
                                        if (e.key === "Escape") {
                                          e.preventDefault();
                                          setComposer(null);
                                        } else if (e.key === "Enter" && (e.ctrlKey || e.metaKey)) {
                                          e.preventDefault();
                                          saveComment();
                                        }
                                      }}
                                    />
                                    <div className="diff-inline-composer-acts">
                                      <button
                                        type="button"
                                        className="button tiny primary"
                                        disabled={!draftBody.trim()}
                                        onClick={saveComment}
                                      >
                                        {t("diff.commentSave")}
                                      </button>
                                      <button
                                        type="button"
                                        className="button tiny outline"
                                        onClick={() => setComposer(null)}
                                      >
                                        {t("diff.commentCancel")}
                                      </button>
                                    </div>
                                  </div>
                                ) : (
                                  <div key={comment.id} className="diff-inline-comment">
                                    <p className="diff-inline-comment-body">{comment.body}</p>
                                    <div className="diff-inline-comment-acts">
                                      <button
                                        type="button"
                                        className="button tiny outline"
                                        onClick={() => {
                                          setComposer({
                                            hunkIndex: hunk.hunkIndex,
                                            lineIndex: line.lineIndex,
                                            lineNo,
                                            side,
                                            hunkHeader: hunk.header,
                                            snippet: comment.snippet,
                                            editingId: comment.id,
                                          });
                                          setDraftBody(comment.body);
                                        }}
                                      >
                                        {t("diff.commentEdit")}
                                      </button>
                                      <button
                                        type="button"
                                        className="button tiny outline"
                                        onClick={() =>
                                          updateComments((prev) => prev.filter((c) => c.id !== comment.id))
                                        }
                                      >
                                        {t("diff.commentDelete")}
                                      </button>
                                    </div>
                                  </div>
                                ),
                              )}

                              {isComposingHere && (
                                <div className="diff-inline-composer">
                                  <textarea
                                    rows={2}
                                    value={draftBody}
                                    placeholder={t("diff.commentPlaceholder")}
                                    onChange={(e) => setDraftBody(e.target.value)}
                                    onKeyDown={(e) => {
                                      if (e.key === "Escape") {
                                        e.preventDefault();
                                        setComposer(null);
                                      } else if (e.key === "Enter" && (e.ctrlKey || e.metaKey)) {
                                        e.preventDefault();
                                        saveComment();
                                      }
                                    }}
                                  />
                                  <div className="diff-inline-composer-acts">
                                    <button
                                      type="button"
                                      className="button tiny primary"
                                      disabled={!draftBody.trim()}
                                      onClick={saveComment}
                                    >
                                      {t("diff.commentSave")}
                                    </button>
                                    <button
                                      type="button"
                                      className="button tiny outline"
                                      onClick={() => setComposer(null)}
                                    >
                                      {t("diff.commentCancel")}
                                    </button>
                                  </div>
                                </div>
                              )}
                            </div>
                          );
                        })}
                      </div>
                    )))}
                  </div>
                </div>
              );
            })}
            {totalLines > visibleLineLimit && (
              <div className="diff-more-bar">
                <button
                  type="button"
                  className="button outline small"
                  onClick={() => setVisibleLineLimit((cur) => Math.min(totalLines, cur + DIFF_LOAD_STEP))}
                >
                  {t("workbench.loadMoreLines", { shown: shownCount, total: totalLines })}
                </button>
              </div>
            )}
          </div>
        )}
      </div>
    </div>
  );
}
