import { formatMessage, getCurrentLocale, type Locale } from "../i18n";
import type { ComposerQuoteInput } from "../components/Composer";
import type { DiffStage } from "./types";

export interface DiffReviewComment {
  id: string;
  path: string;
  stage: DiffStage;
  commit?: string;
  startLine: number;
  endLine: number;
  side: "old" | "new";
  hunkHeader: string;
  snippet: string;
  body: string;
  createdAt: number;
}

const STORAGE_PREFIX = "odg.diffReview.";

function storageKey(sessionId: string, repo?: string | null): string {
  return `${STORAGE_PREFIX}${sessionId}::${repo ?? ""}`;
}

export function loadDiffReviewComments(sessionId: string, repo?: string | null): DiffReviewComment[] {
  try {
    const raw = localStorage.getItem(storageKey(sessionId, repo));
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter(
      (item): item is DiffReviewComment =>
        typeof item === "object" &&
        item !== null &&
        typeof item.id === "string" &&
        typeof item.path === "string" &&
        typeof item.body === "string",
    );
  } catch {
    return [];
  }
}

export function saveDiffReviewComments(sessionId: string, repo: string | null | undefined, comments: DiffReviewComment[]): void {
  try {
    const key = storageKey(sessionId, repo);
    if (comments.length === 0) {
      localStorage.removeItem(key);
    } else {
      localStorage.setItem(key, JSON.stringify(comments));
    }
  } catch {
    // Ignore private-mode storage quota errors.
  }
}

export function createReviewCommentId(): string {
  return `rc-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`;
}

export function formatReviewCommentsQuote(
  comments: DiffReviewComment[],
  locale: Locale = getCurrentLocale(),
): ComposerQuoteInput | null {
  if (comments.length === 0) return null;
  const header = formatMessage(locale, "diff.reviewPromptHeader", { count: comments.length });
  const items = comments.map((comment, idx) => {
    const stageText =
      comment.stage === "staged"
        ? formatMessage(locale, "quote.diffStaged")
        : comment.stage === "commit"
          ? formatMessage(locale, "quote.diffCommit", { commit: comment.commit?.slice(0, 7) ?? "" })
          : formatMessage(locale, "quote.diffUnstaged");
    const lines = comment.startLine === comment.endLine ? `${comment.startLine}` : `${comment.startLine}-${comment.endLine}`;
    const snippet = comment.snippet.split(/\r?\n/).slice(0, 20).join("\n").trim();
    return formatMessage(locale, "diff.reviewPromptItem", {
      index: idx + 1,
      path: comment.path,
      stage: stageText,
      lines,
      comment: comment.body.trim(),
      snippet,
    });
  });

  const files = new Set(comments.map((c) => c.path)).size;
  return {
    label: formatMessage(locale, "diff.reviewQuoteLabel", { count: comments.length }),
    meta: `${files} file${files === 1 ? "" : "s"}`,
    content: `${header}\n\n${items.join("\n\n")}`,
  };
}
