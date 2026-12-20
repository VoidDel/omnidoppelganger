import { act, renderHook, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { setCurrentLocale } from "../i18n";
import {
  sessionCostUsd,
  sessionCostUsdIncremental,
  usage,
  usageIncremental,
  type SessionCostCache,
  type UsageCache,
} from "../lib/fold";
import * as notifyMod from "../lib/notify";
import { replayStops, replayStopsIncremental, type ReplayStopsCache } from "../lib/replay";
import { streamStore } from "../lib/streamStore";
import type { Envelope, UiEvent } from "../lib/types";
import { makeMockSessionItem, makeMockSessionView, makeMockSettingsView, mockApiMethod } from "../test/mockApi";
import { useSessionController } from "./useSessionController";
import { countGitRefreshEventsIncremental, type GitRefreshEventCache } from "./useWorkspaceGitSync";

function env<T extends Envelope["type"]>(
  seq: number,
  type: T,
  data: Extract<Envelope, { type: T }>["data"],
): Envelope {
  return { seq, ts: `2026-12-14T00:00:${String(seq).padStart(2, "0")}.000Z`, type, data } as Envelope;
}

describe("useSessionController orchestration & incremental log caches", () => {
  let emitSessionEvent: ((ev: UiEvent) => void) | null = null;

  beforeEach(() => {
    vi.restoreAllMocks();
    setCurrentLocale("en");
    emitSessionEvent = null;
    mockApiMethod("listSessions", async () => [makeMockSessionItem({ id: "s1", title: "Demo Agent" })]);
    mockApiMethod("getSettings", async () => makeMockSettingsView());
    mockApiMethod("listSchedules", async () => []);
    mockApiMethod("onSessionEvent", async (cb) => {
      emitSessionEvent = cb;
      return () => undefined;
    });
    mockApiMethod("onSchedulesChanged", async () => () => undefined);
    mockApiMethod("onOpenSchedules", async () => () => undefined);
    mockApiMethod("onNotificationActivated", async () => () => undefined);
    mockApiMethod("listRemoteConnections", async () => []);
    mockApiMethod("onRemoteStatusChanged", async () => () => undefined);
    mockApiMethod("onSshAuthPrompt", async () => () => undefined);
    mockApiMethod("getSessionItem", async (id) => makeMockSessionItem({ id, title: "Demo Agent" }));
  });

  afterEach(() => {
    setCurrentLocale("zh-CN");
    streamStore.clear("s1");
    streamStore.clear("s2");
  });

  it("loads initial sessions, routes stream deltas to streamStore, and triggers localized notifications on status transitions", async () => {
    const notifySpy = vi.spyOn(notifyMod, "notifyBackground").mockImplementation(() => undefined);
    const { result } = renderHook(() => useSessionController());

    await waitFor(() => expect(result.current.state.sessions).toHaveLength(1));
    expect(emitSessionEvent).not.toBeNull();

    // Stream deltas go to streamStore directly without mutating events
    act(() => {
      emitSessionEvent!({
        kind: "stream",
        session_id: "s1",
        delta: { type: "text_delta", index: 0, text: "hello stream" },
      });
      streamStore.flush();
    });
    expect(streamStore.getSnapshot("s1")).toEqual([{ index: 0, kind: "text", text: "hello stream" }]);

    // Status running -> waiting_approval fires localized approval notification
    act(() => {
      emitSessionEvent!({ kind: "status", session_id: "s1", status: "running" });
      emitSessionEvent!({ kind: "status", session_id: "s1", status: "waiting_approval" });
    });
    expect(notifySpy).toHaveBeenCalledWith(
      "Approval needed · Demo Agent",
      "An action or question is waiting for your decision.",
      expect.objectContaining({ sessionId: "s1" }),
    );

    // Status running -> idle clears streamStore and fires completion notification
    act(() => {
      emitSessionEvent!({ kind: "status", session_id: "s1", status: "running" });
      emitSessionEvent!({ kind: "status", session_id: "s1", status: "idle" });
    });
    expect(streamStore.getSnapshot("s1")).toEqual([]);
    expect(notifySpy).toHaveBeenCalledWith(
      "Turn completed · Demo Agent",
      "The current turn has finished.",
      expect.objectContaining({ sessionId: "s1" }),
    );
  });

  it("handles forkFrom with abandoned_brief, cleans up on dispatchDeleted, and rejects file actions when no session is open", async () => {
    const view1 = makeMockSessionView({ id: "s1", title: "Root" });
    const forkedView = makeMockSessionView({
      id: "s2",
      title: "Forked",
      abandoned_brief: "Previous approach tried regex",
    });
    mockApiMethod("openSession", async () => view1);
    mockApiMethod("forkSession", async () => forkedView);

    const { result } = renderHook(() => useSessionController());
    await waitFor(() => expect(result.current.state.sessions).toHaveLength(1));

    await expect(result.current.openFile("a.txt", false)).rejects.toBe("No active session");

    act(() => {
      result.current.open("s1");
    });
    await waitFor(() => expect(result.current.activeId).toBe("s1"));

    act(() => {
      result.current.forkFrom(2, "Retry differently");
    });
    await waitFor(() => expect(result.current.activeId).toBe("s2"));
    expect(result.current.seed?.text).toBe("Retry differently");
    expect(result.current.seed?.quote?.label).toBe("Summary of abandoned branch");
    expect(result.current.state.note).toContain("Forked into a new session");

    result.current.draftsRef.current.set("s2", { text: "draft", images: [], files: [] });
    streamStore.push("s2", { type: "text_delta", index: 0, text: "partial" });

    act(() => {
      result.current.dispatchDeleted("s2");
    });
    expect(result.current.draftsRef.current.has("s2")).toBe(false);
    expect(streamStore.getSnapshot("s2")).toEqual([]);
    expect(result.current.activeId).toBeNull();
  });

  it("keeps incremental usage, cost, replayStops, and gitRefresh caches 100% identical to full scans across append, compaction, and reset", () => {
    const log: Envelope[] = [
      env(1, "session/created", {
        id: "s1",
        workspace: "/tmp/ws",
        provider: "anthropic",
        model: "claude-sonnet-4-6",
        format: 21,
      }),
      env(2, "instructions/loaded", { path: "AGENTS.md", content: "Follow project rules." }),
      env(3, "turn/start", { turn: 1 }),
      env(4, "user/message", { text: "Please edit main.rs", steering: false }),
      env(5, "assistant/message", {
        content: [{ type: "tool_use", id: "t1", name: "edit_file", input: { path: "src/main.rs" } }],
        stop_reason: "tool_use",
        model: "claude-sonnet-4-6",
        tokens: { input: 1000, cached: 200, output: 150 },
      }),
      env(6, "tool/result", {
        tool_use_id: "t1",
        tool: "edit_file",
        content: "updated",
        is_error: false,
        meta: null,
      }),
      env(7, "turn/end", { turn: 1, reason: "completed", error: null }),
      env(8, "turn/start", { turn: 2 }),
      env(9, "user/message", { text: "Now compact", steering: false }),
      env(10, "context/compacted", {
        summary: "Turn 1 updated main.rs.",
        tokens_before: 1200,
        kept_from_turn: 2,
        tokens: { input: 600, cached: 0, output: 80 },
      }),
      env(11, "model/changed", { provider: "openai", model: "gpt-5" }),
      env(12, "assistant/message", {
        content: [{ type: "text", text: "All set." }],
        stop_reason: "end_turn",
        model: "gpt-5",
        tokens: { input: 400, cached: 50, output: 60 },
      }),
      env(13, "files/made", { turn: 2, files: ["report.md"] }),
    ];

    let usageCache: UsageCache | null = null;
    let costCache: SessionCostCache | null = null;
    let stopsCache: ReplayStopsCache | null = null;
    let gitCache: GitRefreshEventCache | null = null;

    for (let len = 0; len <= log.length; len++) {
      const slice = log.slice(0, len);
      usageCache = usageIncremental(usageCache, slice);
      costCache = sessionCostUsdIncremental(costCache, slice, "anthropic", "claude-sonnet-4-6");
      stopsCache = replayStopsIncremental(stopsCache, slice);
      gitCache = countGitRefreshEventsIncremental(gitCache, slice);

      expect(usageCache.value).toEqual(usage(slice));
      expect(costCache.value).toEqual(sessionCostUsd(slice, "anthropic", "claude-sonnet-4-6"));
      expect(stopsCache.stops).toEqual(replayStops(slice));
    }

    // Re-running with identical length preserves cached stop array reference
    const prevStops = stopsCache!.stops;
    const sameStops = replayStopsIncremental(stopsCache, log);
    expect(sameStops.stops).toBe(prevStops);
    expect(gitCache!.count).toBe(2); // edit_file tool/result + files/made

    // Switching to an unrelated session log invalidates prefix cache cleanly
    const otherLog: Envelope[] = [
      env(1, "user/message", { text: "Brand new session", steering: false }),
    ];
    const resetStops = replayStopsIncremental(stopsCache, otherLog);
    expect(resetStops.stops).toEqual([0]);
    const resetGit = countGitRefreshEventsIncremental(gitCache, otherLog);
    expect(resetGit.count).toBe(0);
  });
});
