import { act, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { api } from "../lib/api";
import type { JobSnapshot } from "../lib/types";
import { AgentJobsPane } from "./AgentJobsPane";

vi.mock("../lib/api", () => ({ api: { listJobs: vi.fn(), readJobOutput: vi.fn() } }));
const job: JobSnapshot = { id: "1", command: "current", running: false, pid: null, exit_code: 0, started_at: 0, stopped: false, output_bytes: 1 };
const pane = (id: string) => <AgentJobsPane sessionId={id} runs={[]} onError={vi.fn()} onSendToChat={vi.fn()} />;
afterEach(() => {
  vi.useRealTimers();
  vi.resetAllMocks();
});

it("ignores a previous session's late list response", async () => {
  let finish!: (jobs: JobSnapshot[]) => void;
  vi.mocked(api.listJobs).mockReturnValueOnce(new Promise((resolve) => { finish = resolve; })).mockResolvedValue([job]);
  const view = render(pane("A"));
  view.rerender(pane("B"));
  await screen.findByText("current");
  await act(async () => finish([{ ...job, command: "stale" }]));
  expect(screen.queryByText("stale")).toBeNull();
  expect(screen.getByText("current")).toBeTruthy();
});

it("reads completed output once across list polls and stops polling on unmount", async () => {
  vi.useFakeTimers();
  vi.mocked(api.listJobs).mockResolvedValue([job]);
  vi.mocked(api.readJobOutput).mockResolvedValueOnce({ job, output: "done" }).mockImplementation(() => new Promise(() => {}));
  const view = render(pane("A"));
  await act(async () => vi.advanceTimersByTimeAsync(0));
  fireEvent.click(screen.getByText("current"));
  await act(async () => vi.advanceTimersByTimeAsync(6000));
  expect(screen.getByText("done")).toBeTruthy();
  expect(api.readJobOutput).toHaveBeenCalledTimes(1);
  view.unmount();
  expect(vi.getTimerCount()).toBe(0);
});

it("waits for a running job's pending read before starting the next polling interval", async () => {
  vi.useFakeTimers();
  const live = { ...job, running: true, exit_code: null };
  vi.mocked(api.listJobs).mockResolvedValue([live]);
  let finish!: (view: { job: JobSnapshot; output: string }) => void;
  vi.mocked(api.readJobOutput).mockReturnValueOnce(new Promise((resolve) => { finish = resolve; }))
    .mockResolvedValue({ job: live, output: "later" });
  const view = render(pane("A"));
  await act(async () => vi.advanceTimersByTimeAsync(0));
  fireEvent.click(screen.getByText("current"));
  await act(async () => vi.advanceTimersByTimeAsync(5000));
  expect(api.readJobOutput).toHaveBeenCalledTimes(1);
  await act(async () => finish({ job: live, output: "first" }));
  await act(async () => vi.advanceTimersByTimeAsync(1199));
  expect(api.readJobOutput).toHaveBeenCalledTimes(1);
  await act(async () => vi.advanceTimersByTimeAsync(1));
  expect(api.readJobOutput).toHaveBeenCalledTimes(2);
  view.unmount();
});
