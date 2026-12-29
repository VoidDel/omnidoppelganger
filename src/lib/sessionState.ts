import type { Envelope, Image, QueuedMessage, RemoteTarget, Schedule, SessionItem, SessionView, SettingsView, Status, UiEvent } from "./types";

export interface OpeningMeta {
  title?: string;
  workspace: string;
  branch?: string | null;
  remote?: RemoteTarget | null;
}

export interface BufferedEnvelope {
  sessionId: string;
  envelope: Envelope;
}

export interface State {
  sessions: SessionItem[];
  activeId: string | null;
  /** Monotonically increasing navigation generation to discard stale async session responses. */
  navSeq: number;
  /** The session being opened: its log events are kept until its snapshot arrives. */
  openingId: string | null;
  /** Optional metadata for an in-flight create/open before a session id exists (e.g. creating a remote session). */
  openingMeta?: OpeningMeta | null;
  buffer: BufferedEnvelope[];
  /** The last status the session being opened reported while it was being opened: newer than the view that comes back. */
  bufferedStatus: { sessionId: string; status: Status } | null;
  /** Latest status observed from the ordered `session-event` stream per session, surviving out-of-order `getSessionItem` IPCs. */
  liveStatuses?: Record<string, Status>;
  events: Envelope[];
  status: Status;
  /** Messages sent during a turn that the agent has not picked up yet. */
  queued: QueuedMessage[];
  page: "chat" | "overview" | "capabilities" | "settings" | "schedules" | "mcp" | "skills" | "plugins";
  settings: SettingsView | null;
  /** The 功课, read when the app starts and again whenever one comes due. */
  schedules: Schedule[];
  error: string | null;
  /** Something that went well and is worth a line: shown until dismissed. */
  note: string | null;
}

export type Action =
  | { type: "sessions"; sessions: SessionItem[] }
  | { type: "opening"; id: string | null; navSeq: number; meta?: OpeningMeta | null }
  | { type: "open_failed"; navSeq: number }
  | { type: "opened"; view: SessionView; navSeq: number }
  | { type: "session"; item: SessionItem }
  | { type: "deleted"; id: string; navSeq?: number }
  | { type: "home"; navSeq: number }
  | { type: "event"; event: UiEvent }
  | { type: "queued"; id: string; text: string; images?: Image[]; files?: string[] }
  | { type: "unqueue"; id: string; index: number }
  | { type: "page"; page: State["page"] }
  | { type: "settings"; settings: SettingsView }
  | { type: "schedules"; schedules: Schedule[] }
  | { type: "error"; error: string | null }
  | { type: "note"; note: string | null };

export const initial: State = {
  sessions: [],
  activeId: null,
  navSeq: 0,
  openingId: null,
  openingMeta: null,
  bufferedStatus: null,
  liveStatuses: {},
  buffer: [],
  events: [],
  status: "idle",
  queued: [],
  page: "chat",
  settings: null,
  schedules: [],
  error: null,
  note: null,
};

/** Collect `id` and all transitive child sessions whose `parent` chain leads back to `id`. */
export function removedSessionIds(sessions: SessionItem[], id: string): Set<string> {
  const removed = new Set<string>([id]);
  let grew = true;
  while (grew) {
    grew = false;
    for (const session of sessions) {
      if (!removed.has(session.id) && session.parent && removed.has(session.parent)) {
        removed.add(session.id);
        grew = true;
      }
    }
  }
  return removed;
}

/** Find the queued steering message matching an arriving `user/message` event. */
export function findQueuedIndex(
  queued: QueuedMessage[],
  data: { text: string; images?: Image[]; files?: unknown[] },
): number {
  const imageCount = data.images?.length ?? 0;
  const fileCount = data.files?.length ?? 0;
  const exact = queued.findIndex(
    (item) => item.text === data.text && item.images.length === imageCount && item.files.length === fileCount,
  );
  if (exact >= 0) return exact;
  return queued.findIndex((item) => item.text === data.text);
}

/** Add a log event unless the snapshot already holds it. */
export function appendLog(state: State, envelope: Envelope): State {
  const last = state.events[state.events.length - 1]?.seq ?? 0;
  if (envelope.seq <= last) return state;
  let { queued } = state;
  // A queued message joins as steering, or opens the next turn when it arrived as the last one ended.
  if (envelope.type === "user/message") {
    const at = findQueuedIndex(queued, envelope.data);
    if (at >= 0) queued = queued.filter((_, index) => index !== at);
  }
  return { ...state, events: [...state.events, envelope], queued };
}

export function reduce(state: State, action: Action): State {
  switch (action.type) {
    case "sessions":
      return {
        ...state,
        sessions: action.sessions.map((session) => {
          const latest = state.liveStatuses?.[session.id];
          return latest ? { ...session, status: latest } : session;
        }),
      };
    case "opening": {
      if (action.navSeq < state.navSeq) return state;
      return {
        ...state,
        navSeq: action.navSeq,
        openingId: action.id,
        openingMeta: action.meta ?? null,
        page: action.id || action.meta ? "chat" : state.page,
        buffer: action.id ? state.buffer.filter((b) => b.sessionId === action.id) : [],
        bufferedStatus: action.id && state.bufferedStatus?.sessionId === action.id ? state.bufferedStatus : null,
      };
    }
    case "open_failed": {
      if (action.navSeq < state.navSeq) return state;
      return {
        ...state,
        navSeq: action.navSeq,
        openingId: null,
        openingMeta: null,
        buffer: [],
        bufferedStatus: null,
      };
    }
    case "opened": {
      const { events, abandoned_brief: _, ...view } = action.view;
      // A status reported while the view was on its way is at least as new as the view: a turn that ended
      // just after the view was taken would otherwise be shown as running for good.
      const liveStatus =
        state.bufferedStatus?.sessionId === view.id ? state.bufferedStatus.status : state.liveStatuses?.[view.id];
      const item: SessionItem = liveStatus ? { ...view, status: liveStatus } : view;
      const sessions = state.sessions.some((session) => session.id === item.id)
        ? state.sessions.map((session) => (session.id === item.id ? item : session))
        : [item, ...state.sessions];
      if (action.navSeq < state.navSeq) {
        const staleSessions = state.sessions.some((session) => session.id === view.id)
          ? state.sessions.map((session) => (session.id === view.id ? { ...view, status: session.status } : session))
          : [view, ...state.sessions];
        return { ...state, sessions: staleSessions };
      }
      const bufferedForView = state.buffer.filter((b) => b.sessionId === item.id);
      const opened: State = {
        ...state,
        navSeq: action.navSeq,
        activeId: item.id,
        openingId: null,
        openingMeta: null,
        buffer: [],
        bufferedStatus: null,
        events,
        status: item.status,
        queued: [],
        page: "chat",
        sessions,
      };
      return bufferedForView.reduce((acc, b) => appendLog(acc, b.envelope), opened);
    }
    case "home":
      if (action.navSeq < state.navSeq) return state;
      return {
        ...state,
        navSeq: action.navSeq,
        activeId: null,
        openingId: null,
        openingMeta: null,
        buffer: [],
        bufferedStatus: null,
        events: [],
        queued: [],
        status: "idle",
        page: "chat",
      };
    case "deleted": {
      const removed = removedSessionIds(state.sessions, action.id);
      const sessions = state.sessions.filter((session) => !removed.has(session.id));
      const activeRemoved = !!state.activeId && removed.has(state.activeId);
      const openingRemoved = !!state.openingId && removed.has(state.openingId);
      const buffer = state.buffer.filter((b) => !removed.has(b.sessionId));
      const bufferedStatus =
        state.bufferedStatus && !removed.has(state.bufferedStatus.sessionId) ? state.bufferedStatus : null;
      const liveStatuses = state.liveStatuses
        ? Object.fromEntries(Object.entries(state.liveStatuses).filter(([id]) => !removed.has(id)))
        : undefined;
      const navSeq = action.navSeq !== undefined && action.navSeq > state.navSeq ? action.navSeq : state.navSeq;
      return activeRemoved
        ? {
            ...state,
            navSeq,
            sessions,
            activeId: null,
            openingId: openingRemoved ? null : state.openingId,
            buffer,
            bufferedStatus,
            liveStatuses,
            events: [],
            queued: [],
            status: "idle",
          }
        : {
            ...state,
            navSeq,
            sessions,
            openingId: openingRemoved ? null : state.openingId,
            buffer,
            bufferedStatus,
            liveStatuses,
          };
    }
    case "session": {
      if (action.item.aside !== null) return state;
      const latest = state.liveStatuses?.[action.item.id];
      const exists = state.sessions.some((session) => session.id === action.item.id);
      const sessions = exists
        ? state.sessions.map((session) =>
            session.id === action.item.id ? { ...action.item, status: latest ?? session.status } : session,
          )
        : [{ ...action.item, status: latest ?? action.item.status }, ...state.sessions];
      return { ...state, sessions };
    }
    case "event": {
      const { event } = action;
      if (event.kind === "stream") return state;
      const active = event.session_id === state.activeId;
      if (event.kind === "log") {
        const nextBuffer =
          event.session_id === state.openingId
            ? [...state.buffer, { sessionId: event.session_id, envelope: event.envelope }]
            : state.buffer;
        let nextSessions = state.sessions;
        if (event.envelope.type === "session/renamed" && event.envelope.data.title.trim()) {
          const nextTitle = event.envelope.data.title;
          nextSessions = state.sessions.map((session) =>
            session.id === event.session_id ? { ...session, title: nextTitle } : session,
          );
        }
        const nextState =
          nextBuffer === state.buffer && nextSessions === state.sessions
            ? state
            : { ...state, buffer: nextBuffer, sessions: nextSessions };
        return active ? appendLog(nextState, event.envelope) : nextState;
      }
      const liveStatuses = { ...state.liveStatuses, [event.session_id]: event.status };
      const sessions = state.sessions.map((session) =>
        session.id === event.session_id ? { ...session, status: event.status } : session,
      );
      const bufferedStatus =
        event.session_id === state.openingId
          ? { sessionId: event.session_id, status: event.status }
          : state.bufferedStatus;
      if (!active) return { ...state, sessions, bufferedStatus, liveStatuses };
      const idle = event.status === "idle";
      return {
        ...state,
        sessions,
        bufferedStatus,
        liveStatuses,
        status: event.status,
        queued: idle ? [] : state.queued,
      };
    }
    case "queued":
      return action.id === state.activeId
        ? {
            ...state,
            queued: [...state.queued, { text: action.text, images: action.images ?? [], files: action.files ?? [] }],
          }
        : state;
    case "unqueue":
      return action.id === state.activeId
        ? { ...state, queued: state.queued.filter((_, index) => index !== action.index) }
        : state;
    case "page":
      return { ...state, page: action.page };
    case "settings":
      return { ...state, settings: action.settings };
    case "schedules":
      return { ...state, schedules: action.schedules };
    case "error":
      return { ...state, error: action.error };
    case "note":
      return { ...state, note: action.note };
  }
}
