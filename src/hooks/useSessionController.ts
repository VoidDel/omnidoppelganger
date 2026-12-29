import { useCallback, useEffect, useMemo, useReducer, useRef, useState } from "react";
import type { ComposerDraft, ComposerSeed } from "../components/Composer";
import { STEP_MS } from "../components/Replay";
import { formatMessage, getCurrentLocale } from "../i18n";
import { api } from "../lib/api";
import { localizeBackendError } from "../lib/errorCode";
import {
  type FoldCache,
  type SessionCostCache,
  type UsageCache,
  changedFiles,
  commandRuns,
  editsFiles,
  foldIncremental,
  products,
  sessionCostUsdIncremental,
  todos,
  usageIncremental,
} from "../lib/fold";
import { notifyBackground } from "../lib/notify";
import { type ReplayStopsCache, replayStopsIncremental } from "../lib/replay";
import { initial, reduce, removedSessionIds } from "../lib/sessionState";
import { streamStore } from "../lib/streamStore";
import type {
  Decision,
  Image,
  Mode,
  RemoteConnectionStatus,
  RemoteTarget,
  Reply,
  Schedule,
  SessionItem,
  SettingsView,
  SshAuthPrompt,
} from "../lib/types";

export function useSessionController() {
  const [state, dispatch] = useReducer(reduce, initial);
  const fail = useCallback(
    (error: unknown) => dispatch({ type: "error", error: localizeBackendError(error, getCurrentLocale()) }),
    [],
  );
  const refresh = useCallback(
    () => api.listSessions().then((sessions) => dispatch({ type: "sessions", sessions }), fail),
    [fail],
  );
  const [remoteConnections, setRemoteConnections] = useState<RemoteConnectionStatus[]>([]);
  const [sshPrompts, setSshPrompts] = useState<SshAuthPrompt[]>([]);
  const refreshRemoteConnections = useCallback(() => {
    api.listRemoteConnections().then(setRemoteConnections).catch(() => undefined);
  }, []);
  const dismissSshPrompt = useCallback((promptId: string) => {
    setSshPrompts((cur) => cur.filter((p) => p.id !== promptId));
  }, []);

  const stateRef = useRef(state);
  stateRef.current = state;
  const openRef = useRef<(id: string) => void>(() => undefined);
  const navSeqRef = useRef(0);
  const nextNavSeq = useCallback(() => ++navSeqRef.current, []);
  const lastStatusRef = useRef<Map<string, string>>(new Map());
  const draftsRef = useRef<Map<string, ComposerDraft>>(new Map());
  const asideIdsRef = useRef<Map<string, string>>(new Map());
  const [seed, setSeed] = useState<ComposerSeed | null>(null);
  const [asideSeed, setAsideSeed] = useState<ComposerSeed | null>(null);

  useEffect(() => {
    refresh();
    api.getSettings().then((settings) => dispatch({ type: "settings", settings }), fail);
    const stop = api.onSessionEvent((event) => {
      if (event.kind === "stream") {
        streamStore.push(event.session_id, event.delta);
        return;
      }
      if (event.kind === "log" && event.envelope.type === "assistant/message") {
        streamStore.clear(event.session_id);
      }
      dispatch({ type: "event", event });
      if (event.kind === "status") {
        if (event.status === "idle") streamStore.clear(event.session_id);
        const prev = lastStatusRef.current.get(event.session_id);
        lastStatusRef.current.set(event.session_id, event.status);
        const loc = getCurrentLocale();
        const title =
          stateRef.current.sessions.find((s) => s.id === event.session_id)?.title ||
          formatMessage(loc, "session.defaultName");
        if (event.status === "waiting_approval" && prev !== "waiting_approval") {
          notifyBackground(
            formatMessage(loc, "session.notifyApprovalTitle", { title }),
            formatMessage(loc, "session.notifyApprovalBody"),
            {
              sessionId: event.session_id,
              onActivate: () => openRef.current(event.session_id),
            },
          );
        } else if (event.status === "idle" && prev === "running") {
          notifyBackground(
            formatMessage(loc, "session.notifyDoneTitle", { title }),
            formatMessage(loc, "session.notifyDoneBody"),
            {
              sessionId: event.session_id,
              onActivate: () => openRef.current(event.session_id),
            },
          );
        }
        api.getSessionItem(event.session_id).then(
          (item) => dispatch({ type: "session", item }),
          () => refresh(),
        );
      }
    });
    const readSchedules = () => api.listSchedules().then((schedules) => dispatch({ type: "schedules", schedules }), fail);
    readSchedules();
    refreshRemoteConnections();
    const stopSchedules = api.onSchedulesChanged(() => {
      readSchedules();
      refresh();
    });
    const stopOpenSchedules = api.onOpenSchedules?.(() => {
      readSchedules();
      dispatch({ type: "page", page: "schedules" });
    });
    const stopRemoteStatus = api.onRemoteStatusChanged?.(() => {
      refreshRemoteConnections();
    });
    stopRemoteStatus?.catch(() => undefined);
    const stopSshPrompt = api.onSshAuthPrompt?.((prompt) => {
      setSshPrompts((cur) => (cur.some((p) => p.id === prompt.id) ? cur : [...cur, prompt]));
    });
    stopSshPrompt?.catch(() => undefined);
    return () => {
      stop.then((unlisten) => unlisten(), () => undefined);
      stopSchedules.then((unlisten) => unlisten(), () => undefined);
      stopOpenSchedules?.then((unlisten) => unlisten(), () => undefined);
      stopRemoteStatus?.then((unlisten) => unlisten(), () => undefined);
      stopSshPrompt?.then((unlisten) => unlisten(), () => undefined);
    };
  }, [refresh, refreshRemoteConnections, fail]);

  const [replay, setReplay] = useState<{ at: number; playing: boolean; speed: number } | null>(null);
  useEffect(() => setReplay(null), [state.activeId, state.page]);
  const replayStopsCacheRef = useRef<ReplayStopsCache | null>(null);
  const stops = useMemo(() => {
    const next = replayStopsIncremental(replayStopsCacheRef.current, state.events);
    replayStopsCacheRef.current = next;
    return next.stops;
  }, [state.events]);
  const playing = !!replay?.playing;
  const speed = replay?.speed ?? 1;
  useEffect(() => {
    if (!playing) return;
    const timer = setInterval(
      () =>
        setReplay((now) =>
          now && now.at < stops.length - 1 ? { ...now, at: now.at + 1 } : now && { ...now, playing: false },
        ),
      STEP_MS / speed,
    );
    return () => clearInterval(timer);
  }, [playing, speed, stops.length]);

  const shown = useMemo(
    () => (replay ? state.events.slice(0, (stops[replay.at] ?? -1) + 1) : state.events),
    [replay, state.events, stops],
  );

  const foldCacheRef = useRef<FoldCache | null>(null);
  const rows = useMemo(() => {
    const next = foldIncremental(foldCacheRef.current, shown);
    foldCacheRef.current = next;
    return next.rows;
  }, [shown]);

  const files = useMemo(() => changedFiles(rows), [rows]);
  const runs = useMemo(() => commandRuns(rows), [rows]);
  const made = useMemo(() => products(rows), [rows]);
  const madeRef = useRef(made);
  madeRef.current = made;
  const usageCacheRef = useRef<UsageCache | null>(null);
  const spent = useMemo(() => {
    const next = usageIncremental(usageCacheRef.current, state.events);
    usageCacheRef.current = next;
    return next.value;
  }, [state.events]);
  const plan = useMemo(() => todos(rows), [rows]);
  const active = state.sessions.find((session) => session.id === state.activeId);
  const activeId = state.activeId;
  const costCacheRef = useRef<SessionCostCache | null>(null);
  const provider = active?.provider;
  const model = active?.model;
  const costUsd = useMemo(() => {
    if (provider === undefined || model === undefined) return null;
    const next = sessionCostUsdIncremental(costCacheRef.current, state.events, provider, model);
    costCacheRef.current = next;
    return next.value;
  }, [state.events, provider, model]);

  const openFile = useCallback(
    (path: string, reveal: boolean, snapshot?: string, version?: number) =>
      activeId
        ? api.openAttachment(activeId, path, reveal, snapshot, version)
        : Promise.reject(formatMessage(getCurrentLocale(), "session.noActive")),
    [activeId],
  );
  const pictureOf = useCallback(
    (path: string, snapshot?: string) =>
      activeId ? api.picture(activeId, path, snapshot) : Promise.reject(formatMessage(getCurrentLocale(), "session.noActive")),
    [activeId],
  );
  const restoreArtifact = useCallback(
    (path: string, snapshot: string, version: number) =>
      activeId
        ? api.restoreArtifact(activeId, path, snapshot, version)
        : Promise.reject(formatMessage(getCurrentLocale(), "session.noActive")),
    [activeId],
  );
  const saveArtifactCopy = useCallback(
    (path: string, snapshot: string, version: number) =>
      activeId
        ? api.saveArtifactCopy(activeId, path, snapshot, version)
        : Promise.reject(formatMessage(getCurrentLocale(), "session.noActive")),
    [activeId],
  );
  const versionOf = useCallback((path: string, snapshot?: string) => {
    if (!snapshot) return undefined;
    const product = madeRef.current.find((entry) => entry.path === path);
    if (!product || product.versions.length <= 1) return undefined;
    return product.versions.find((entry) => entry.snapshot === snapshot)?.version;
  }, []);

  const dispatchDeleted = useCallback(
    (id: string) => {
      const cur = stateRef.current;
      const removed = removedSessionIds(cur.sessions, id);
      for (const rid of removed) {
        draftsRef.current.delete(rid);
        streamStore.clear(rid);
        const asideId = asideIdsRef.current.get(rid);
        if (asideId) {
          draftsRef.current.delete(asideId);
          streamStore.clear(asideId);
          asideIdsRef.current.delete(rid);
        }
      }
      const affectsNav =
        (cur.activeId !== null && removed.has(cur.activeId)) || (cur.openingId !== null && removed.has(cur.openingId));
      dispatch({ type: "deleted", id, navSeq: affectsNav ? nextNavSeq() : undefined });
    },
    [nextNavSeq],
  );

  const cleanScheduledSessions = useCallback(
    async (ids: string[]) => {
      let removed = 0;
      for (const id of ids) {
        try {
          await api.deleteSession(id);
          dispatchDeleted(id);
          removed++;
        } catch (error) {
          fail(error);
          break;
        }
      }
      if (removed > 0) {
        dispatch({ type: "note", note: formatMessage(getCurrentLocale(), "session.cleanedScheduled", { count: removed }) });
      }
    },
    [dispatchDeleted, fail],
  );

  const goHome = useCallback(() => dispatch({ type: "home", navSeq: nextNavSeq() }), [nextNavSeq]);
  const cancelOpening = useCallback(() => {
    dispatch({ type: "open_failed", navSeq: nextNavSeq() });
  }, [nextNavSeq]);
  const open = useCallback(
    (id: string) => {
      const navSeq = nextNavSeq();
      dispatch({ type: "opening", id, navSeq });
      api.openSession(id).then(
        (view) => dispatch({ type: "opened", view, navSeq }),
        (error) => {
          dispatch({ type: "open_failed", navSeq });
          fail(error);
        },
      );
    },
    [nextNavSeq, fail],
  );
  openRef.current = open;

  useEffect(() => {
    const stopActivated = api.onNotificationActivated?.((payload) => {
      if (payload.session_id) {
        open(payload.session_id);
      } else if (payload.page === "schedules") {
        api.listSchedules().then((schedules) => dispatch({ type: "schedules", schedules }), fail);
        dispatch({ type: "page", page: "schedules" });
      }
    });
    return () => {
      stopActivated?.then((unlisten) => unlisten());
    };
  }, [open, fail]);

  const forkFrom = useCallback(
    (turn?: number, text?: string) => {
      const id = stateRef.current.activeId;
      if (!id) return;
      const navSeq = nextNavSeq();
      dispatch({ type: "opening", id: null, navSeq });
      api.forkSession(id, turn).then((view) => {
        dispatch({ type: "opened", view, navSeq });
        if (navSeq !== navSeqRef.current) return;
        const loc = getCurrentLocale();
        const quote = view.abandoned_brief
          ? {
              label: formatMessage(loc, "session.forkBriefLabel"),
              meta: formatMessage(loc, "session.forkBriefMeta"),
              content: view.abandoned_brief,
            }
          : undefined;
        if (text !== undefined || quote) setSeed({ id: Date.now(), text, quote });
        const point =
          turn === undefined
            ? formatMessage(loc, "session.forkPointAll")
            : turn > 1
              ? formatMessage(loc, "session.forkPointBefore", { turn })
              : formatMessage(loc, "session.forkPointRestart");
        const extra = quote ? formatMessage(loc, "session.forkExtraBrief") : "";
        dispatch({
          type: "note",
          note: formatMessage(loc, "session.forkNote", { point, extra }),
        });
      }, fail);
    },
    [nextNavSeq, fail],
  );

  const forkSessionById = useCallback(
    (id: string) => {
      const navSeq = nextNavSeq();
      dispatch({ type: "opening", id: null, navSeq });
      api.forkSession(id).then((view) => {
        dispatch({ type: "opened", view, navSeq });
        if (navSeq === navSeqRef.current) {
          dispatch({
            type: "note",
            note: formatMessage(getCurrentLocale(), "session.forkByIdNote"),
          });
        }
      }, fail);
    },
    [nextNavSeq, fail],
  );

  const exportSession = useCallback(
    (id: string, title: string) => {
      api.exportSessionMarkdown(id, title).then((savedPath) => {
        if (savedPath) {
          dispatch({ type: "note", note: formatMessage(getCurrentLocale(), "session.exportedMarkdown", { path: savedPath }) });
        }
      }, fail);
    },
    [fail],
  );

  const chat = useCallback(() => {
    const navSeq = nextNavSeq();
    dispatch({ type: "opening", id: null, navSeq });
    api.startChat().then((view) => dispatch({ type: "opened", view, navSeq }), fail);
  }, [nextNavSeq, fail]);

  const chatting = useCallback(
    (session: SessionItem) => {
      if (session.remote) return false;
      const plain = (path: string) => path.replace(/[\\/]+$/, "").toLowerCase();
      return !!state.settings && plain(session.workspace) === plain(state.settings.chat_folder);
    },
    [state.settings],
  );

  const createIn = useCallback(
    (workspace: string, isolated?: boolean, remote?: RemoteTarget | null) => {
      const navSeq = nextNavSeq();
      dispatch({
        type: "opening",
        id: null,
        navSeq,
        meta: remote ? { workspace, remote } : null,
      });
      api.createSession(workspace, isolated, remote).then(
        (view) => dispatch({ type: "opened", view, navSeq }),
        (error) => {
          dispatch({ type: "open_failed", navSeq });
          fail(error);
        },
      );
    },
    [nextNavSeq, fail],
  );

  const create = useCallback(async () => {
    try {
      const workspace = await api.pickWorkspace();
      if (!workspace) return;
      const navSeq = nextNavSeq();
      dispatch({ type: "opening", id: null, navSeq });
      dispatch({ type: "opened", view: await api.createSession(workspace), navSeq });
    } catch (error) {
      fail(error);
    }
  }, [nextNavSeq, fail]);

  const send = useCallback(
    (text: string, images: Image[] = [], attached: string[] = []) => {
      const id = stateRef.current.activeId;
      if (!id) return;
      api.sendMessage(id, text, images, attached).then(
        (queued) => queued && dispatch({ type: "queued", id, text: text.trim(), images, files: attached }),
        fail,
      );
    },
    [fail],
  );

  const cancelQueued = useCallback(
    (index: number) => {
      const id = stateRef.current.activeId;
      if (!id) return;
      api.removeQueued(id, index).then(
        (removed) => removed && dispatch({ type: "unqueue", id, index }),
        fail,
      );
    },
    [fail],
  );

  const recallQueued = useCallback(
    (index: number, message: { text: string; images: Image[]; files: string[] }) => {
      const id = stateRef.current.activeId;
      if (!id) return;
      api.removeQueued(id, index).then((removed) => {
        if (!removed) return;
        dispatch({ type: "unqueue", id, index });
        setSeed({
          id: Date.now(),
          text: message.text,
          attachPaths: message.files.length > 0 ? message.files : undefined,
          attachImages: message.images.length > 0 ? message.images : undefined,
        });
      }, fail);
    },
    [fail],
  );

  const decide = useCallback(
    (toolUseId: string, decision: Decision) => {
      if (activeId) api.resolveApproval(activeId, toolUseId, decision).catch(fail);
    },
    [activeId, fail],
  );
  const answer = useCallback(
    (toolUseId: string, answers: Reply[] | null) => {
      if (activeId) api.answerQuestions(activeId, toolUseId, answers).catch(fail);
    },
    [activeId, fail],
  );

  const switchMode = useCallback(
    (mode: Mode) => (activeId ? api.setMode(activeId, mode).then((item) => dispatch({ type: "session", item })) : Promise.resolve()),
    [activeId],
  );
  const carryOut = useCallback(
    (mode: Mode) => {
      if (!activeId) return;
      switchMode(mode)
        .then(() => api.sendMessage(activeId, formatMessage(getCurrentLocale(), "prompt.carryOut")))
        .catch(fail);
    },
    [activeId, switchMode, fail],
  );

  const refreshSettings = useCallback(() => {
    api.getSettings().then((settings) => dispatch({ type: "settings", settings }), fail);
  }, [fail]);
  const saved = useCallback(
    (request: Promise<SettingsView>) => request.then((settings) => dispatch({ type: "settings", settings }), fail),
    [fail],
  );
  const scheduled = useCallback(
    (request: Promise<Schedule[]>) =>
      request.then(
        (schedules) => (dispatch({ type: "schedules", schedules }), null),
        (error) => String(error),
      ),
    [],
  );

  const lastRow = rows[rows.length - 1];
  const lastItems = lastRow?.items ?? [];
  const last = lastItems[lastItems.length - 1];
  const planReady =
    active?.mode === "plan" &&
    (last?.kind === "text" ||
      (last?.kind === "tool" && last.name === "present_plan" && !!last.result && !last.result.isError));
  const cancelledNextStep = useMemo(() => {
    if (!lastRow || last?.kind !== "notice" || last.reason !== "cancelled") return null;
    const tools = lastRow.items.filter((item) => item.kind === "tool");
    const edited = tools.some((tool) => editsFiles(tool.name));
    const lastTool = tools[tools.length - 1];
    const hasProgress = tools.length > 0 || lastRow.items.some((item) => item.kind === "text");
    const kind = edited
      ? ("after_edits" as const)
      : lastTool?.name === "run_command"
        ? ("after_command" as const)
        : active?.mode === "plan"
          ? ("plan_mode" as const)
          : hasProgress
            ? ("resume" as const)
            : ("redirect" as const);
    return { key: String(lastRow.turn), kind };
  }, [active?.mode, last, lastRow]);

  return {
    state,
    stateRef,
    dispatch,
    fail,
    refresh,
    refreshSettings,
    remoteConnections,
    refreshRemoteConnections,
    sshPrompts,
    dismissSshPrompt,
    saved,
    scheduled,
    draftsRef,
    asideIdsRef,
    seed,
    setSeed,
    asideSeed,
    setAsideSeed,
    replay,
    setReplay,
    stops,
    rows,
    files,
    runs,
    made,
    spent,
    plan,
    active,
    activeId,
    costUsd,
    planReady,
    cancelledNextStep,
    openFile,
    pictureOf,
    restoreArtifact,
    saveArtifactCopy,
    versionOf,
    dispatchDeleted,
    cleanScheduledSessions,
    goHome,
    cancelOpening,
    open,
    forkFrom,
    forkSessionById,
    exportSession,
    chat,
    chatting,
    createIn,
    create,
    send,
    cancelQueued,
    recallQueued,
    decide,
    answer,
    switchMode,
    carryOut,
  };
}
