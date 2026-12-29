import "../styles/pages.css";
import "../styles/studio.css";
import { useCallback, useEffect, useMemo, useState } from "react";
import { useI18n } from "../i18n";
import { api } from "../lib/api";
import { type ToolItem, fold } from "../lib/fold";
import { remoteBadgeLabel } from "../lib/remote";
import { buildSessionTree } from "../lib/sessionTree";
import type { Decision, Envelope, Reply, SessionBoardCard, SessionItem, Status } from "../lib/types";
import { ago } from "../lib/when";
import { Icon } from "./Icon";
import { ModelText } from "./Markdown";
import { QuestionSheet } from "./Questions";
import { SignSheet, ToolCard } from "./ToolCard";

type FilterKind = "all" | "waiting" | "running" | "worktree";

export interface OverviewPageProps {
  sessions: SessionItem[];
  onOpenSession: (id: string) => void;
  onLandSession?: (id: string) => void;
  onNote: (note: string) => void;
  onError: (err: unknown) => void;
}

function statusPriority(status: Status): number {
  if (status === "waiting_approval") return 0;
  if (status === "running") return 1;
  return 2;
}

function folderName(workspace: string): string {
  const clean = workspace.replace(/[\\/]+$/, "");
  return clean.split(/[\\/]/).pop() || clean;
}

/**
 * Full-width global Overview & inline approvals inbox (inspired by Kettu v0.2 Overview/Inbox).
 * Lets the user monitor all waiting, running, and recent sessions across workspaces/hosts and
 * approve or answer questions in place without switching away from the overview flow.
 */
export function OverviewPage({ sessions, onOpenSession, onLandSession, onNote, onError }: OverviewPageProps) {
  const { locale, t } = useI18n();
  const [boardCards, setBoardCards] = useState<SessionBoardCard[] | null>(null);
  const [filter, setFilter] = useState<FilterKind>("all");
  const [query, setQuery] = useState("");
  const [refreshing, setRefreshing] = useState(false);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [detailEvents, setDetailEvents] = useState<Envelope[] | null>(null);
  const [detailLoading, setDetailLoading] = useState(false);

  const loadBoard = useCallback(() => {
    setRefreshing(true);
    api
      .listSessionBoard()
      .then((next) => setBoardCards(next))
      .catch(onError)
      .finally(() => setRefreshing(false));
  }, [onError]);

  useEffect(() => {
    loadBoard();
  }, [loadBoard, sessions.length]);

  const merged = useMemo<SessionBoardCard[]>(() => {
    const byId = new Map((boardCards ?? []).map((c) => [c.id, c]));
    return sessions
      .filter((s) => !s.aside && !s.archived)
      .map((s) => {
        const extra = byId.get(s.id);
        return extra ? { ...extra, ...s } : s;
      })
      .sort((a, b) => {
        const p = statusPriority(a.status) - statusPriority(b.status);
        if (p !== 0) return p;
        return b.updated_at.localeCompare(a.updated_at);
      });
  }, [boardCards, sessions]);

  const tree = useMemo(() => buildSessionTree(merged), [merged]);

  const counts = useMemo(
    () => ({
      all: merged.length,
      waiting: merged.filter((c) => c.status === "waiting_approval").length,
      running: merged.filter((c) => c.status === "running").length,
      worktree: merged.filter((c) => Boolean(c.worktree)).length,
    }),
    [merged],
  );

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    return merged.filter((card) => {
      if (filter === "waiting" && card.status !== "waiting_approval") return false;
      if (filter === "running" && card.status !== "running") return false;
      if (filter === "worktree" && !card.worktree) return false;
      if (!q) return true;
      const hay = [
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
      return hay.includes(q);
    });
  }, [merged, filter, query]);

  // Keep a sensible selection automatically: prioritize waiting approvals, then first visible item.
  useEffect(() => {
    if (selectedId && merged.some((c) => c.id === selectedId)) return;
    const firstWaiting = merged.find((c) => c.status === "waiting_approval");
    setSelectedId(firstWaiting?.id ?? filtered[0]?.id ?? null);
  }, [selectedId, merged, filtered]);

  const selected = useMemo(() => merged.find((c) => c.id === selectedId) ?? null, [merged, selectedId]);

  // Hydrate & live-stream the selected session without switching the main active session.
  useEffect(() => {
    if (!selectedId) {
      setDetailEvents(null);
      return;
    }
    let disposed = false;
    let ready = false;
    const pending: Envelope[] = [];
    setDetailLoading(true);
    setDetailEvents(null);
    const stop = api.onSessionEvent((e) => {
      if (disposed || e.session_id !== selectedId || e.kind !== "log") return;
      if (!ready) pending.push(e.envelope);
      else {
        setDetailEvents((prev) =>
          prev && e.envelope.seq > (prev[prev.length - 1]?.seq ?? -1) ? [...prev, e.envelope] : prev,
        );
      }
    });
    stop
      .then(() => (disposed ? null : api.peekSession(selectedId)))
      .then((view) => {
        if (disposed || !view) return;
        const last = view.events[view.events.length - 1]?.seq ?? -1;
        setDetailEvents([...view.events, ...pending.filter((ev) => ev.seq > last)]);
        ready = true;
      })
      .catch((err) => {
        if (!disposed) onError(err);
      })
      .finally(() => {
        if (!disposed) setDetailLoading(false);
      });
    return () => {
      disposed = true;
      void stop.then(
        (unlisten) => unlisten(),
        () => undefined,
      );
    };
  }, [selectedId, onError]);

  const detailRows = useMemo(() => (detailEvents ? fold(detailEvents) : []), [detailEvents]);
  const pendingApprovals = useMemo<ToolItem[]>(() => {
    const list: ToolItem[] = [];
    for (const row of detailRows) {
      for (const item of row.items) {
        if (item.kind === "tool" && item.approval && !item.approval.decision && !item.result) {
          list.push(item);
        }
      }
    }
    return list;
  }, [detailRows]);

  const pendingQuestions = useMemo<ToolItem[]>(() => {
    const list: ToolItem[] = [];
    for (const row of detailRows) {
      for (const item of row.items) {
        if (item.kind === "tool" && item.question && !item.question.answered && !item.result) {
          list.push(item);
        }
      }
    }
    return list;
  }, [detailRows]);

  const advanceToNextWaiting = useCallback(
    (justHandledId: string, remainingInCurrent: number) => {
      if (remainingInCurrent > 0) return;
      const nextWaiting = merged.find((c) => c.id !== justHandledId && c.status === "waiting_approval");
      if (nextWaiting) {
        setSelectedId(nextWaiting.id);
        onNote(t("overview.inlineResolved"));
      } else {
        onNote(t("overview.allClear"));
      }
      loadBoard();
    },
    [merged, loadBoard, onNote, t],
  );

  const handleDecide = useCallback(
    (toolUseId: string, decision: Decision) => {
      if (!selectedId) return;
      const remaining = pendingApprovals.length + pendingQuestions.length - 1;
      void api.resolveApproval(selectedId, toolUseId, decision).then(
        () => advanceToNextWaiting(selectedId, remaining),
        onError,
      );
    },
    [selectedId, pendingApprovals.length, pendingQuestions.length, advanceToNextWaiting, onError],
  );

  const handleAnswer = useCallback(
    (toolUseId: string, answers: Reply[] | null) => {
      if (!selectedId) return;
      const remaining = pendingApprovals.length + pendingQuestions.length - 1;
      void api.answerQuestions(selectedId, toolUseId, answers).then(
        () => advanceToNextWaiting(selectedId, remaining),
        onError,
      );
    },
    [selectedId, pendingApprovals.length, pendingQuestions.length, advanceToNextWaiting, onError],
  );

  const statusText = (status: Status) =>
    status === "waiting_approval"
      ? t("studio.statusWaiting")
      : status === "running"
        ? t("studio.statusRunning")
        : t("studio.statusIdle");

  const now = useMemo(() => new Date(), [merged.length, refreshing]);

  const renderCard = (card: SessionBoardCard) => {
    const isSelected = card.id === selectedId;
    const subStats = tree.statsOf(card.id);
    const parent = card.parent ? merged.find((s) => s.id === card.parent) : null;
    return (
      <button
        key={card.id}
        type="button"
        className={[
          "overview-item",
          card.status === "waiting_approval" && "waiting",
          card.status === "running" && "running",
          isSelected && "selected",
        ]
          .filter(Boolean)
          .join(" ")}
        onClick={() => setSelectedId(card.id)}
      >
        <div className="overview-item-head">
          <span className="overview-item-title">{card.title || card.model}</span>
          <span className={`board-status-pill ${card.status}`}>{statusText(card.status)}</span>
        </div>
        <div className="overview-item-meta mono">
          <span>{folderName(card.worktree?.origin ?? card.workspace)}</span>
          {(card.worktree?.branch || card.branch) && <span>· {card.worktree?.branch ?? card.branch}</span>}
          {card.remote && <span>· {remoteBadgeLabel(card.remote)}</span>}
          {parent && <span>· 子分身</span>}
          {subStats.visible > 0 && <span>· {t("subagent.countChip", { count: subStats.visible })}</span>}
          <span className="overview-item-time">{ago(card.updated_at, now, locale)}</span>
        </div>
        {card.pending_approval ? (
          <p className="overview-item-pending">{t("board.pendingApproval", { detail: card.pending_approval })}</p>
        ) : card.last_step || card.last_summary ? (
          <p className="overview-item-preview">{card.last_step ?? card.last_summary}</p>
        ) : null}
      </button>
    );
  };

  const waitingGroup = filtered.filter((c) => c.status === "waiting_approval");
  const runningGroup = filtered.filter((c) => c.status === "running");
  const recentGroup = filtered.filter((c) => c.status === "idle");
  const showGrouped = filter === "all" && !query.trim();

  const recentTurns = detailRows.slice(-2);

  return (
    <div className="overview-page">
      <header className="overview-header">
        <div className="overview-header-copy">
          <h1>{t("overview.title")}</h1>
          <p className="muted">{t("overview.subtitle")}</p>
        </div>
        <div className="overview-header-acts">
          <button type="button" className="button outline small" disabled={refreshing} onClick={loadBoard}>
            <Icon name="arrow-clockwise" size={13} />
            {t("board.refresh")}
          </button>
        </div>
      </header>

      <div className="overview-controls">
        <div className="board-filters" role="tablist" aria-label={t("overview.title")}>
          {(
            [
              ["all", t("board.filterAll", { count: counts.all })],
              ["waiting", t("board.filterWaiting", { count: counts.waiting })],
              ["running", t("board.filterRunning", { count: counts.running })],
              ["worktree", t("board.filterWorktree", { count: counts.worktree })],
            ] as [FilterKind, string][]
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
        <input
          type="search"
          className="input overview-search"
          value={query}
          placeholder={t("board.searchPlaceholder")}
          aria-label={t("board.searchPlaceholder")}
          onChange={(e) => setQuery(e.target.value)}
        />
      </div>

      <div className="overview-split">
        <aside className="overview-list-pane" aria-label={t("overview.title")}>
          {filtered.length === 0 ? (
            <p className="board-empty">{t("board.empty")}</p>
          ) : showGrouped ? (
            <>
              {waitingGroup.length > 0 && (
                <section className="overview-section">
                  <h2 className="overview-section-title await">
                    {t("overview.groupWaiting")} ({waitingGroup.length})
                  </h2>
                  <div className="overview-list">{waitingGroup.map(renderCard)}</div>
                </section>
              )}
              {runningGroup.length > 0 && (
                <section className="overview-section">
                  <h2 className="overview-section-title busy">
                    {t("overview.groupRunning")} ({runningGroup.length})
                  </h2>
                  <div className="overview-list">{runningGroup.map(renderCard)}</div>
                </section>
              )}
              {recentGroup.length > 0 && (
                <section className="overview-section">
                  <h2 className="overview-section-title">
                    {t("overview.groupRecent")} ({recentGroup.length})
                  </h2>
                  <div className="overview-list">{recentGroup.map(renderCard)}</div>
                </section>
              )}
            </>
          ) : (
            <div className="overview-list">{filtered.map(renderCard)}</div>
          )}
        </aside>

        <section className="overview-detail-pane">
          {!selected ? (
            <div className="overview-empty-detail">
              <p className="muted">{t("overview.selectHint")}</p>
            </div>
          ) : (
            <>
              <div className="overview-detail-head">
                <div className="overview-detail-info">
                  <div className="overview-detail-title-row">
                    <h2>{selected.title || selected.model}</h2>
                    <span className={`board-status-pill ${selected.status}`}>{statusText(selected.status)}</span>
                    {selected.remote && (
                      <span className="header-remote-pill">
                        <Icon name="plug" size={11} />
                        <span className="header-remote-pill-text">{remoteBadgeLabel(selected.remote)}</span>
                      </span>
                    )}
                  </div>
                  <div className="overview-detail-meta mono">
                    <span>{selected.worktree?.origin ?? selected.workspace}</span>
                    {(selected.worktree?.branch || selected.branch) && (
                      <span>· {selected.worktree?.branch ?? selected.branch}</span>
                    )}
                    <span>· {selected.model}</span>
                  </div>
                </div>
                <div className="overview-detail-acts">
                  {selected.status === "running" && (
                    <button
                      type="button"
                      className="button outline small"
                      onClick={() => void api.cancelTurn(selected.id).catch(onError)}
                    >
                      <Icon name="stop-fill" size={12} />
                      {t("overview.stopTurn")}
                    </button>
                  )}
                  {selected.worktree && selected.status === "idle" && onLandSession && (
                    <button
                      type="button"
                      className="button outline small"
                      onClick={() => onLandSession(selected.id)}
                    >
                      <Icon name="git" size={13} />
                      {t("board.land")}
                    </button>
                  )}
                  <button
                    type="button"
                    className="button primary small"
                    onClick={() => onOpenSession(selected.id)}
                  >
                    <Icon name="box-arrow-up-right" size={13} />
                    {t("overview.openFull")}
                  </button>
                </div>
              </div>

              <div className="overview-detail-body">
                {detailLoading && !detailEvents ? (
                  <p className="muted">{t("overview.loadingDetail")}</p>
                ) : (
                  <>
                    {pendingApprovals.map((tool) => (
                      <SignSheet
                        key={tool.id}
                        tool={tool}
                        mode={selected.mode}
                        frozen={false}
                        onDecide={handleDecide}
                      />
                    ))}
                    {pendingQuestions.map((tool) => (
                      <QuestionSheet
                        key={tool.id}
                        tool={tool}
                        frozen={false}
                        onAnswer={handleAnswer}
                      />
                    ))}
                    {recentTurns.length > 0 && (
                      <div className="overview-recent-turns">
                        <h3 className="overview-recent-heading">{t("overview.recentActivity")}</h3>
                        {recentTurns.map((row) => (
                          <div key={row.turn} className="overview-turn-card">
                            {row.prompt.text && <div className="overview-turn-prompt">{row.prompt.text}</div>}
                            <div className="overview-turn-items">
                              {row.items.slice(-6).map((item, idx) => {
                                if (item.kind === "text") {
                                  return <ModelText key={`t-${idx}`} text={item.text} />;
                                }
                                if (item.kind === "tool" && !item.question && !(item.approval && !item.approval.decision && !item.result)) {
                                  return <ToolCard key={item.id} tool={item} />;
                                }
                                return null;
                              })}
                            </div>
                          </div>
                        ))}
                      </div>
                    )}
                  </>
                )}
              </div>
            </>
          )}
        </section>
      </div>
    </div>
  );
}
