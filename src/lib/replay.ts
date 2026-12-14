import type { Envelope } from "./types";

export interface ReplayStopsCache {
  length: number;
  firstEvent: Envelope | undefined;
  lastEvent: Envelope | undefined;
  stops: number[];
}

function isReplayStop(event: Envelope, hasStops: boolean): boolean {
  switch (event.type) {
    case "user/message":
    case "assistant/message":
    case "tool/result":
    case "guardian/reviewed":
    case "approval/requested":
    case "approval/resolved":
    case "question/asked":
    case "question/answered":
    case "context/compacted":
    case "files/restored":
    case "files/made":
    case "artifact/restored":
      return true;
    case "instructions/loaded":
      // Shown under a message, so the one read before the first message has nowhere to appear.
      return hasStops;
    case "turn/end":
      // A turn that ended well adds nothing to the page; any other end is said.
      return event.data.reason !== "completed";
    default:
      return false;
  }
}

/**
 * Incrementally compute replay stop indices for append-only `events` in O(delta).
 */
export function replayStopsIncremental(prev: ReplayStopsCache | null, events: Envelope[]): ReplayStopsCache {
  if (
    prev &&
    events.length >= prev.length &&
    (prev.length === 0 || (events[0] === prev.firstEvent && events[prev.length - 1] === prev.lastEvent))
  ) {
    if (events.length === prev.length) return prev;
    let added: number[] | null = null;
    for (let i = prev.length; i < events.length; i++) {
      const hasStops = prev.stops.length > 0 || (added !== null && added.length > 0);
      if (isReplayStop(events[i], hasStops)) {
        if (!added) added = [];
        added.push(i);
      }
    }
    return {
      length: events.length,
      firstEvent: events[0],
      lastEvent: events[events.length - 1],
      stops: added ? prev.stops.concat(added) : prev.stops,
    };
  }

  const stops: number[] = [];
  for (let i = 0; i < events.length; i++) {
    if (isReplayStop(events[i], stops.length > 0)) {
      stops.push(i);
    }
  }
  return {
    length: events.length,
    firstEvent: events[0],
    lastEvent: events[events.length - 1],
    stops,
  };
}

/**
 * Where a replay stops: the index of each event that puts something new on
 * the page. Showing a session "as of stop n" is showing its log up to and
 * including that event.
 */
export function replayStops(events: Envelope[]): number[] {
  return replayStopsIncremental(null, events).stops;
}

/** The turn an event belongs to: that of the last `turn/start` at or before it; 0 before the first. */
export function turnAt(events: Envelope[], index: number): number {
  for (let at = Math.min(index, events.length - 1); at >= 0; at--) {
    const event = events[at];
    if (event.type === "turn/start") return event.data.turn;
  }
  return 0;
}

/** The stop a replay is at after a step of `by` from `at`, kept within the stops there are. */
export const stepped = (at: number, by: number, count: number) => Math.max(0, Math.min(count - 1, at + by));
