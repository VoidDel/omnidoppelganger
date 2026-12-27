import { Suspense, useEffect, useMemo, useState } from "react";
import { useI18n } from "../i18n";
import { api } from "../lib/api";
import { fold } from "../lib/fold";
import { canAddExtraPane, type ExtraStudioPane, loadExtraPanes, saveExtraPanes } from "../lib/studioLayout";
import type { Envelope, JobSnapshot, SessionItem, Status } from "../lib/types";
import type { QuotePayload } from "./Composer";
import { lazyWithRetry } from "./Guard";
import { SessionBoard } from "./SessionBoard";
import { Transcript } from "./Transcript";
import "../styles/studio.css";

const Terminal = lazyWithRetry(() => import("./TerminalPane"));
export type StudioMode = "split" | "preview" | "runtime" | "board";
const drafts = new Map<string, string>();

export function readLayout(key: string) {
  try {
    return localStorage.getItem(key) ?? "";
  } catch {
    return "";
  }
}
export function saveLayout(key: string, value: string) {
  try {
    localStorage.setItem(key, value);
  } catch {
    /* Private browsing */
  }
}

export function previewUrl(raw: string) {
  try {
    const url = new URL(raw.trim());
    if (url.protocol !== "http:" || !["127.0.0.1", "localhost"].includes(url.hostname) || url.username || url.password)
      return null;
    return url.href;
  } catch {
    return null;
  }
}

function Preview({ workspace }: { workspace: string }) {
  const { t } = useI18n();
  const key = "odg.preview." + workspace;
  const [address, setAddress] = useState(() => readLayout(key) || "http://localhost:5173/");
  const [page, setPage] = useState<{ url: string; revision: number }>();
  const [invalid, setInvalid] = useState(false);
  return (
    <>
      <form
        className="studio-line"
        onSubmit={(event) => {
          event.preventDefault();
          const url = previewUrl(address);
          setInvalid(!url);
          if (!url) return;
          saveLayout(key, new URL(url).origin + "/");
          setPage((prev) => ({ url, revision: (prev?.revision ?? 0) + 1 }));
        }}
      >
        <input aria-label={t("studio.previewUrlLabel")} value={address} onChange={(e) => setAddress(e.target.value)} />
        <button className="button small primary">
          {page?.url === address ? t("studio.previewRefresh") : t("studio.previewOpen")}
        </button>
      </form>
      {invalid && <p role="alert">{t("studio.previewInvalid")}</p>}
      {!page ? (
        <p>{t("studio.previewHint")}</p>
      ) : (
        <>
          <iframe
            title={t("studio.previewFrameTitle")}
            key={page.revision}
            src={page.url}
            sandbox="allow-scripts allow-forms"
            referrerPolicy="no-referrer"
          />
          <div className="studio-line">
            <button className="button small outline" onClick={() => void api.openExternal(page.url)}>
              {t("studio.previewOpenBrowser")}
            </button>
            <button className="button small outline" onClick={() => setPage(undefined)}>
              {t("studio.previewClose")}
            </button>
          </div>
        </>
      )}
    </>
  );
}

interface Props {
  active: SessionItem;
  sessions: SessionItem[];
  requestedMode?: { id: number; mode: StudioMode } | null;
  onOpen: (id: string) => void;
  onLand?: (id: string) => void;
  onError: (error: unknown) => void;
  onQuote: (input: QuotePayload) => void;
}

function Peer({
  peer,
  sessions,
  onOpen,
  onError,
}: Pick<Props, "sessions" | "onOpen" | "onError"> & { peer: SessionItem }) {
  const { t } = useI18n();
  const id = peer.id;
  const [events, setEvents] = useState<Envelope[] | null>(null);
  const [draft, setDraft] = useState(() => drafts.get(id) ?? "");
  const [sending, setSending] = useState(false);
  const [error, setError] = useState("");
  const rows = useMemo(() => fold(events ?? []), [events]);
  useEffect(() => {
    let disposed = false;
    let ready = false;
    const pending: Envelope[] = [];
    const stop = api.onSessionEvent((e) => {
      if (disposed || e.session_id !== id || e.kind !== "log") return;
      if (!ready) pending.push(e.envelope);
      else setEvents((old) => (old && e.envelope.seq > (old[old.length - 1]?.seq ?? -1) ? [...old, e.envelope] : old));
    });
    stop
      .then(() => (disposed ? null : api.peekSession(id)))
      .then((view) => {
        if (disposed || !view) return;
        const last = view.events[view.events.length - 1]?.seq ?? -1;
        setEvents([...view.events, ...pending.filter((event) => event.seq > last)]);
        ready = true;
      })
      .catch((err) => {
        if (!disposed) setError(String(err));
      });
    return () => {
      disposed = true;
      void stop.then(
        (unlisten) => unlisten(),
        () => undefined,
      );
    };
  }, [id]);

  const statusText = (status: Status) =>
    status === "waiting_approval"
      ? t("studio.statusWaiting")
      : status === "running"
        ? t("studio.statusRunning")
        : t("studio.statusIdle");

  return (
    <>
      <div className="studio-line">
        <span>
          {statusText(peer.status)} · {peer.model}
        </span>
        <button className="button small outline" onClick={() => onOpen(id)}>
          {t("studio.peerToMain")}
        </button>
      </div>
      {error ? (
        <p role="alert">{error}</p>
      ) : events ? (
        <>
          <Transcript
            sessionId={id}
            rows={rows}
            queued={[]}
            status={peer.status}
            mode={peer.mode}
            origin={peer.parent ? "agent" : peer.schedule ? "schedule" : "user"}
            sessions={sessions}
            copied={0}
            frozen={false}
            onOpen={onOpen}
            onDecide={(tool, decision) => void api.resolveApproval(id, tool, decision).catch(onError)}
            onAnswer={(tool, replies) => void api.answerQuestions(id, tool, replies).catch(onError)}
            onUndo={(turn) => void api.undoTurn(id, turn).catch(onError)}
          />
          {!peer.parent && (
            <form
              className="studio-line"
              onSubmit={async (e) => {
                e.preventDefault();
                if (!draft.trim() || sending || peer.status !== "idle") return;
                setSending(true);
                try {
                  await api.sendMessage(id, draft.trim());
                  drafts.delete(id);
                  setDraft("");
                } catch (err) {
                  onError(err);
                } finally {
                  setSending(false);
                }
              }}
            >
              <textarea
                aria-label={t("studio.peerMessageLabel")}
                placeholder={t("studio.peerMessagePlaceholder")}
                rows={2}
                value={draft}
                disabled={sending}
                onChange={(e) => {
                  setDraft(e.target.value);
                  drafts.set(id, e.target.value);
                }}
              />
              {peer.status === "idle" ? (
                <button className="button small primary" disabled={sending || !draft.trim()}>
                  {t("studio.peerSend")}
                </button>
              ) : (
                <button type="button" className="button small outline" onClick={() => void api.cancelTurn(id).catch(onError)}>
                  {t("studio.peerStop")}
                </button>
              )}
            </form>
          )}
        </>
      ) : (
        <p>{t("studio.peerLoading")}</p>
      )}
    </>
  );
}

function Runtime({ active, onError, onQuote }: Pick<Props, "active" | "onError" | "onQuote">) {
  const { t } = useI18n();
  const [jobs, setJobs] = useState<JobSnapshot[]>([]);
  const [terminal, setTerminal] = useState(false);
  useEffect(() => {
    let disposed = false;
    let timer: ReturnType<typeof setTimeout>;
    async function update() {
      try {
        const next = await api.listJobs(active.id);
        if (disposed) return;
        setJobs(next.filter((job) => job.running));
        timer = setTimeout(update, 3000);
      } catch (e) {
        if (!disposed) onError(e);
      }
    }
    void update();
    return () => {
      disposed = true;
      clearTimeout(timer);
    };
  }, [active.id, onError]);
  return (
    <>
      <p className="mono">{active.workspace}</p>
      <span>{t("studio.jobsCount", { count: jobs.length })}</span>
      {jobs.map((job) => (
        <div className="studio-line" key={job.id}>
          <code>{job.command}</code>
          <button
            className="button small outline"
            onClick={() =>
              void api
                .stopJob(active.id, job.id)
                .then(() => setJobs((prev) => prev.filter((j) => j.id !== job.id)), onError)
            }
          >
            {t("studio.peerStop")}
          </button>
        </div>
      ))}
      {terminal ? (
        <div className="side-terminal-host">
          <Suspense fallback={t("studio.openingTerminal")}>
            <Terminal sessionId={active.id} onSendToChat={onQuote} onError={onError} />
          </Suspense>
        </div>
      ) : (
        <button className="button small outline" onClick={() => setTerminal(true)}>
          {t("studio.openTerminal")}
        </button>
      )}
    </>
  );
}

export function Studio({ active, sessions, requestedMode, onOpen, onLand, onError, onQuote }: Props) {
  const { t } = useI18n();
  const key = "odg.studio." + active.workspace;
  const [mode, setMode] = useState<StudioMode>(() => {
    const saved = readLayout(key);
    return saved === "preview" || saved === "runtime" || saved === "board" ? saved : "split";
  });
  const [peerId, setPeerId] = useState(() => readLayout(key + ".peer"));
  const [targetId, setTargetId] = useState(() => readLayout(key + ".target"));
  const [extraPanes, setExtraPanes] = useState<ExtraStudioPane[]>(() => loadExtraPanes(active.workspace));

  useEffect(() => {
    setExtraPanes(loadExtraPanes(active.workspace));
  }, [active.workspace]);

  const updateExtraPanes = (updater: (prev: ExtraStudioPane[]) => ExtraStudioPane[]) => {
    setExtraPanes((prev) => {
      const next = updater(prev);
      saveExtraPanes(active.workspace, next);
      return next;
    });
  };

  useEffect(() => {
    if (!requestedMode) return;
    setMode(requestedMode.mode);
    saveLayout(key, requestedMode.mode);
  }, [requestedMode, key]);

  const modes: Record<StudioMode, string> = {
    split: t("studio.tabSplit"),
    preview: t("studio.tabPreview"),
    runtime: t("studio.tabRuntime"),
    board: t("studio.tabBoard"),
  };

  const statusText = (status: Status) =>
    status === "waiting_approval"
      ? t("studio.statusWaiting")
      : status === "running"
        ? t("studio.statusRunning")
        : t("studio.statusIdle");

  const peers = sessions.filter((s) => s.id !== active.id && !s.aside);
  const root = (s: SessionItem) => s.worktree?.origin ?? s.workspace;
  const related = new Set([active.workspace, root(active)]);
  for (let level = 0; level < 3; level++) {
    for (const s of sessions)
      if (related.has(root(s)) || related.has(s.workspace)) {
        related.add(root(s));
        related.add(s.workspace);
      }
  }
  const runtime = mode === "preview" || mode === "runtime";
  const options = runtime ? [active, ...peers.filter((s) => related.has(s.workspace))] : peers;
  const target = options.find((s) => s.id === (runtime ? targetId : peerId)) ?? (runtime ? active : undefined);

  return (
    <section className="studio">
      <div className="studio-tabs">
        {(Object.keys(modes) as StudioMode[]).map((m) => (
          <button
            key={m}
            aria-pressed={m === mode}
            onClick={() => {
              setMode(m);
              saveLayout(key, m);
            }}
          >
            {modes[m]}
          </button>
        ))}
        {canAddExtraPane(extraPanes) && (
          <button
            type="button"
            className="studio-add-pane"
            title={t("studio.addPane")}
            aria-label={t("studio.addPane")}
            onClick={() =>
              updateExtraPanes((prev) => [
                ...prev,
                { id: `pane-${Date.now().toString(36)}`, mode: "split", targetId: peers[0]?.id ?? active.id },
              ])
            }
          >
            +
          </button>
        )}
      </div>
      {mode === "board" ? (
        <SessionBoard
          activeId={active.id}
          sessions={sessions}
          onOpen={onOpen}
          onOpenSplit={(id) => {
            setPeerId(id);
            saveLayout(key + ".peer", id);
            setMode("split");
            saveLayout(key, "split");
          }}
          onLand={onLand}
          onError={onError}
        />
      ) : (
        <>
          <select
            aria-label={runtime ? t("studio.selectRuntime") : t("studio.selectPeer")}
            value={target?.id ?? ""}
            onChange={(e) => {
              const id = e.target.value;
              if (runtime) setTargetId(id);
              else setPeerId(id);
              saveLayout(key + (runtime ? ".target" : ".peer"), id);
            }}
          >
            {!runtime && <option value="">{t("studio.selectPeerPlaceholder")}</option>}
            {options.map((s) => (
              <option key={s.id} value={s.id}>
                {s.worktree?.branch ?? s.workspace.split(/[\\/]/).pop()} · {s.title || s.model} · {statusText(s.status)}
              </option>
            ))}
          </select>
          {!target ? (
            <p>{peers.length ? t("studio.emptyWithPeers") : t("studio.emptyNoPeers")}</p>
          ) : mode === "split" ? (
            <Peer key={target.id} peer={target} sessions={sessions} onOpen={onOpen} onError={onError} />
          ) : mode === "preview" ? (
            <Preview key={target.workspace} workspace={target.workspace} />
          ) : (
            <Runtime key={target.id} active={target} onQuote={onQuote} onError={onError} />
          )}
        </>
      )}
      {extraPanes.length > 0 && (
        <div className="studio-extra-grid">
          {extraPanes.map((pane) => {
            const paneRuntime = pane.mode === "preview" || pane.mode === "runtime";
            const paneOpts = paneRuntime ? [active, ...peers.filter((s) => related.has(s.workspace))] : peers;
            const paneTarget = paneOpts.find((s) => s.id === pane.targetId) ?? (paneRuntime ? active : undefined);
            return (
              <div key={pane.id} className="studio-extra-slot">
                <div className="studio-line">
                  <select
                    aria-label={paneRuntime ? t("studio.selectRuntime") : t("studio.selectPeer")}
                    value={pane.mode}
                    onChange={(e) => {
                      const nextMode = e.target.value as StudioMode;
                      updateExtraPanes((prev) => prev.map((p) => (p.id === pane.id ? { ...p, mode: nextMode } : p)));
                    }}
                  >
                    {(Object.keys(modes) as StudioMode[]).map((m) => (
                      <option key={m} value={m}>
                        {modes[m]}
                      </option>
                    ))}
                  </select>
                  <button
                    type="button"
                    className="button tiny outline"
                    aria-label={t("studio.removePane")}
                    onClick={() => updateExtraPanes((prev) => prev.filter((p) => p.id !== pane.id))}
                  >
                    ×
                  </button>
                </div>
                {pane.mode === "board" ? (
                  <SessionBoard
                    activeId={active.id}
                    sessions={sessions}
                    onOpen={onOpen}
                    onOpenSplit={(id) =>
                      updateExtraPanes((prev) =>
                        prev.map((p) => (p.id === pane.id ? { ...p, mode: "split", targetId: id } : p)),
                      )
                    }
                    onLand={onLand}
                    onError={onError}
                  />
                ) : (
                  <>
                    <select
                      aria-label={paneRuntime ? t("studio.selectRuntime") : t("studio.selectPeer")}
                      value={paneTarget?.id ?? ""}
                      onChange={(e) => {
                        const nextId = e.target.value;
                        updateExtraPanes((prev) =>
                          prev.map((p) => (p.id === pane.id ? { ...p, targetId: nextId } : p)),
                        );
                      }}
                    >
                      {!paneRuntime && <option value="">{t("studio.selectPeerPlaceholder")}</option>}
                      {paneOpts.map((s) => (
                        <option key={s.id} value={s.id}>
                          {s.worktree?.branch ?? s.workspace.split(/[\\/]/).pop()} · {s.title || s.model} · {statusText(s.status)}
                        </option>
                      ))}
                    </select>
                    {paneTarget && pane.mode === "split" && (
                      <Peer key={paneTarget.id} peer={paneTarget} sessions={sessions} onOpen={onOpen} onError={onError} />
                    )}
                    {paneTarget && pane.mode === "preview" && (
                      <Preview key={paneTarget.workspace} workspace={paneTarget.workspace} />
                    )}
                    {paneTarget && pane.mode === "runtime" && (
                      <Runtime key={paneTarget.id} active={paneTarget} onQuote={onQuote} onError={onError} />
                    )}
                  </>
                )}
              </div>
            );
          })}
        </div>
      )}
    </section>
  );
}
