import { useCallback, useEffect, useMemo, useState } from "react";
import { useI18n } from "../i18n";
import { api } from "../lib/api";
import { buildSessionTree } from "../lib/sessionTree";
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
  const [showSubagents, setShowSubagents] = useState(false);
  const [expandedParents, setExpandedParents] = useState<Record<string, boolean>>({});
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

  const tree = useMemo(() => buildSessionTree(mergedCards), [mergedCards]);
  const cardById = useMemo(() => new Map(mergedCards.map((c) => [c.id, c])), [mergedCards]);
  const subagentCount = useMemo(
    () => mergedCards.filter((c) => (tree.depthOf.get(c.id) ?? 0) > 0).length,
    [mergedCards, tree],
  );

  const counts = useMemo(
    () => ({
      all: showSubagents
        ? mergedCards.length
        : mergedCards.filter((c) => (tree.depthOf.get(c.id) ?? 0) === 0).length,
      waiting: mergedCards.filter((c) => c.status === "waiting_approval").length,
      running: mergedCards.filter((c) => c.status === "running").length,
      worktree: mergedCards.filter((c) => Boolean(c.worktree)).length,
    }),
    [mergedCards, showSubagents, tree],
  );

  const visible = useMemo(() => {
    const q = query.trim().toLowerCase();
    return mergedCards.filter((card) => {
      if (filter === "waiting" && card.status !== "waiting_approval") return false;
      if (filter === "running" && card.status !== "running") return false;
      if (filter === "worktree" && !card.worktree) return false;
      // On the default "all" view without a search query, group subagents under their parent card
      // unless the user explicitly toggles flat subagent display.
      if (filter === "all" && !q && !showSubagents && (tree.depthOf.get(card.id) ?? 0) > 0) {
        return false;
      }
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
        card.last_summary ?? "",
      ]
        .join(" ")
        .toLowerCase();
      return haystack.includes(q);
    });
  }, [mergedCards, filter, query, showSubagents, tree]);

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
        {subagentCount > 0 && filter === "all" && !query.trim() && (
          <button
            type="button"
            className={`board-filter-chip ${showSubagents ? "active" : ""}`}
            aria-pressed={showSubagents}
            onClick={() => setShowSubagents((prev) => !prev)}
          >
            {t("board.showSubagents", { count: subagentCount })}
          </button>
        )}
      </div>

      {visible.length === 0 ? (
        <p className="board-empty">{t("board.empty")}</p>
      ) : (
        <div className="board-list">
          {visible.map((card) => {
            const isCurrent = card.id === activeId;
            const childNodes =
              filter === "all" && !showSubagents && !query.trim()
                ? tree.descendantsOf(card.id, { includeArchived: false, activeId })
                : [];
            const childCards = childNodes
              .map((n) => cardById.get(n.session.id))
              .filter((c): c is SessionBoardCard => !!c);
            const hasActiveChild = childCards.some((c) => c.status !== "idle");
            const isChildrenExpanded = expandedParents[card.id] ?? hasActiveChild;
            const shownChildren = isChildrenExpanded ? childCards : childCards.slice(0, 2);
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
                {!card.pending_approval && (card.last_step || card.last_summary) && (
                  <p className="board-card-step">{card.last_step ?? card.last_summary}</p>
                )}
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
                  {childCards.length > 0 && (
                    <button
                      type="button"
                      className="button tiny text board-sub-toggle"
                      aria-expanded={isChildrenExpanded}
                      onClick={() => setExpandedParents((prev) => ({ ...prev, [card.id]: !isChildrenExpanded }))}
                    >
                      {t("board.subagentSummary", { count: childCards.length })}
                    </button>
                  )}
                </div>
                {shownChildren.length > 0 && (
                  <ul className="board-subagents">
                    {shownChildren.map((sub) => (
                      <li key={sub.id} className={`board-sub-row ${sub.status}`}>
                        <span className={`board-status-pill ${sub.status}`}>{statusText(sub.status)}</span>
                        <button
                          type="button"
                          className="board-sub-name"
                          title={sub.last_summary || sub.title || sub.model}
                          onClick={() => onOpenSplit(sub.id)}
                        >
                          {sub.title || sub.model}
                        </button>
                        {sub.worktree && onLand && sub.status === "idle" && (
                          <button type="button" className="button tiny outline" onClick={() => onLand(sub.id)}>
                            {t("board.land")}
                          </button>
                        )}
                      </li>
                    ))}
                  </ul>
                )}
              </article>
            );
          })}
        </div>
      )}
    </div>
  );
}
