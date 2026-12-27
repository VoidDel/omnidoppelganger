import { useCallback, useEffect, useMemo, useState } from "react";
import { useI18n } from "../i18n";
import { api } from "../lib/api";
import type { SessionBoardCard, SessionItem, Status } from "../lib/types";
import { Icon } from "./Icon";

type BoardFilter = "all" | "waiting" | "running" | "worktree";

export interface SessionBoardProps {
  activeId: string;
  sessions: SessionItem[];
  onOpen: (id: string) => void;
  onOpenSplit: (id: string) => void;
  onLand?: (id: string) => void;
  onError: (err: unknown) => void;
}

function statusPriority(status: Status): number {
  if (status === "waiting_approval") return 0;
  if (status === "running") return 1;
  return 2;
}

function folderLabel(workspace: string): string {
  const clean = workspace.replace(/[\\/]+$/, "");
  return clean.split(/[\\/]/).pop() || clean;
}

export function SessionBoard({ activeId, sessions, onOpen, onOpenSplit, onLand, onError }: SessionBoardProps) {
  const { t } = useI18n();
  const [cards, setCards] = useState<SessionBoardCard[] | null>(null);
  const [filter, setFilter] = useState<BoardFilter>("all");
  const [query, setQuery] = useState("");
  const [refreshing, setRefreshing] = useState(false);

  const loadBoard = useCallback(() => {
    setRefreshing(true);
    api
      .listSessionBoard()
      .then((next) => setCards(next))
      .catch(onError)
      .finally(() => setRefreshing(false));
  }, [onError]);

  useEffect(() => {
    loadBoard();
  }, [loadBoard, sessions.length]);

  const mergedCards = useMemo<SessionBoardCard[]>(() => {
    const byId = new Map((cards ?? []).map((c) => [c.id, c]));
    const base: SessionBoardCard[] = sessions
      .filter((s) => !s.aside)
      .map((s) => {
        const enriched = byId.get(s.id);
        return enriched ? { ...enriched, ...s } : s;
      });
    return base.sort((a, b) => {
      const p = statusPriority(a.status) - statusPriority(b.status);
      if (p !== 0) return p;
      return b.updated_at.localeCompare(a.updated_at);
    });
  }, [cards, sessions]);

  const counts = useMemo(
    () => ({
      all: mergedCards.length,
      waiting: mergedCards.filter((c) => c.status === "waiting_approval").length,
      running: mergedCards.filter((c) => c.status === "running").length,
      worktree: mergedCards.filter((c) => Boolean(c.worktree)).length,
    }),
    [mergedCards],
  );

  const visible = useMemo(() => {
    const q = query.trim().toLowerCase();
    return mergedCards.filter((card) => {
      if (filter === "waiting" && card.status !== "waiting_approval") return false;
      if (filter === "running" && card.status !== "running") return false;
      if (filter === "worktree" && !card.worktree) return false;
      if (!q) return true;
      const haystack = [
        card.title,
        card.workspace,
        card.model,
        card.provider,
        card.branch ?? "",
        card.worktree?.branch ?? "",
        card.last_step ?? "",
        card.pending_approval ?? "",
      ]
        .join(" ")
        .toLowerCase();
      return haystack.includes(q);
    });
  }, [mergedCards, filter, query]);

  const statusText = (status: Status) =>
    status === "waiting_approval"
      ? t("studio.statusWaiting")
      : status === "running"
        ? t("studio.statusRunning")
        : t("studio.statusIdle");

  return (
    <div className="session-board">
      <div className="board-toolbar">
        <strong className="board-heading">{t("board.title")}</strong>
        <button type="button" className="button tiny outline" disabled={refreshing} onClick={loadBoard}>
          <Icon name="arrow-clockwise" size={12} /> {t("board.refresh")}
        </button>
      </div>

      <input
        type="search"
        className="board-search"
        value={query}
        placeholder={t("board.searchPlaceholder")}
        aria-label={t("board.searchPlaceholder")}
        onChange={(e) => setQuery(e.target.value)}
      />

      <div className="board-filters" role="tablist" aria-label={t("board.title")}>
        {(
          [
            ["all", t("board.filterAll", { count: counts.all })],
            ["waiting", t("board.filterWaiting", { count: counts.waiting })],
            ["running", t("board.filterRunning", { count: counts.running })],
            ["worktree", t("board.filterWorktree", { count: counts.worktree })],
          ] as [BoardFilter, string][]
        ).map(([key, label]) => (
          <button
            key={key}
            type="button"
            role="tab"
            aria-selected={filter === key}
            className={`board-filter-chip ${filter === key ? "active" : ""} ${key === "waiting" && counts.waiting > 0 ? "alert" : ""}`}
            onClick={() => setFilter(key)}
          >
            {label}
          </button>
        ))}
      </div>

      {visible.length === 0 ? (
        <p className="board-empty">{t("board.empty")}</p>
      ) : (
        <div className="board-list">
          {visible.map((card) => {
            const isCurrent = card.id === activeId;
            return (
              <article
                key={card.id}
                className={[
                  "board-card",
                  card.status === "waiting_approval" && "waiting",
                  card.status === "running" && "running",
                  isCurrent && "current",
                ]
                  .filter(Boolean)
                  .join(" ")}
              >
                <div className="board-card-head">
                  <span className="board-card-title" title={card.title || card.model}>
                    {card.title || card.model}
                  </span>
                  <span className={`board-status-pill ${card.status}`}>{statusText(card.status)}</span>
                </div>
                <div className="board-card-meta mono">
                  <span>{folderLabel(card.workspace)}</span>
                  {(card.worktree?.branch || card.branch) && <span>· {card.worktree?.branch ?? card.branch}</span>}
                  <span>· {card.model}</span>
                  {isCurrent && <span className="board-active-tag">{t("board.activeBadge")}</span>}
                  {card.worktree_dirty != null && card.worktree_dirty > 0 && (
                    <span className="board-dirty-tag">{t("board.dirtyFiles", { count: card.worktree_dirty })}</span>
                  )}
                </div>
                {card.pending_approval && (
                  <p className="board-card-pending">{t("board.pendingApproval", { detail: card.pending_approval })}</p>
                )}
                {!card.pending_approval && card.last_step && <p className="board-card-step">{card.last_step}</p>}
                <div className="board-card-acts">
                  {!isCurrent && (
                    <>
                      <button type="button" className="button tiny primary" onClick={() => onOpen(card.id)}>
                        {t("board.openMain")}
                      </button>
                      <button type="button" className="button tiny outline" onClick={() => onOpenSplit(card.id)}>
                        {t("board.openSplit")}
                      </button>
                    </>
                  )}
                  {card.worktree && onLand && (
                    <button type="button" className="button tiny outline" onClick={() => onLand(card.id)}>
                      {t("board.land")}
                    </button>
                  )}
                </div>
              </article>
            );
          })}
        </div>
      )}
    </div>
  );
}
