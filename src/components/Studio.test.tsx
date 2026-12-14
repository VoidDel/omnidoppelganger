import { act, fireEvent, render, renderHook, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { api } from "../lib/api";
import { useWorkbenchState } from "../hooks/useWorkbenchState";
import { makeMockSessionItem, makeMockSessionView } from "../test/mockApi";
import { Studio, previewUrl } from "./Studio";
import { SidePanel } from "./SidePanel";

const active = makeMockSessionItem();
const peer = makeMockSessionItem({ id: "branch", workspace: "/trees/api", worktree: { checkout: "/trees/api", origin: active.workspace, branch: "odg/api" } });
const props = { active, sessions: [active, peer], onOpen: vi.fn(), onQuote: vi.fn(), onError: vi.fn() };

beforeEach(() => localStorage.clear());
afterEach(() => vi.restoreAllMocks());

it("only embeds explicit HTTP loopback previews and never persists credentials or query strings", () => {
  for (const bad of ["javascript:alert(1)", "http://localhost.example.com", "http://localhost@external.test", "http://a:b@localhost", "file:///tmp/example", "https://example.com"]) {
    expect(previewUrl(bad)).toBeNull();
  }
  expect(previewUrl("http://127.0.0.1:5050")).toBe("http://127.0.0.1:5050/");
  const first = render(<Studio {...props} />);
  fireEvent.click(screen.getByText("预览"));
  fireEvent.change(screen.getByLabelText("本地服务地址"), { target: { value: "http://localhost:3000/page?secret=1" } });
  fireEvent.click(screen.getByText("打开"));
  expect(screen.getByTitle("本地服务预览").getAttribute("sandbox")).not.toContain("allow-same-origin");
  first.unmount();
  render(<Studio {...props} />);
  expect((screen.getByLabelText("本地服务地址") as HTMLInputElement).value).toBe("http://localhost:3000/");
  expect(screen.queryByTitle("本地服务预览")).toBeNull();
});

it("reads the peer without navigating and sends only to the selected session", async () => {
  const unsubscribe = vi.fn();
  vi.spyOn(api, "onSessionEvent").mockResolvedValue(unsubscribe);
  const peek = vi.spyOn(api, "peekSession").mockResolvedValue(makeMockSessionView(peer));
  const send = vi.spyOn(api, "sendMessage").mockResolvedValue(false);
  const { unmount } = render(<Studio {...props} />);
  fireEvent.change(screen.getByLabelText("选择副窗分身"), { target: { value: peer.id } });
  fireEvent.change(await screen.findByLabelText("副窗消息"), { target: { value: "开始测试" } });
  fireEvent.click(screen.getByText("发送"));
  await waitFor(() => expect(send).toHaveBeenCalledWith(peer.id, "开始测试"));
  expect(peek).toHaveBeenCalledWith(peer.id);
  expect(props.onOpen).not.toHaveBeenCalled();
  unmount();
  await waitFor(() => expect(unsubscribe).toHaveBeenCalled());
});

it("routes job actions to the selected worktree", async () => {
  vi.spyOn(api, "listJobs").mockResolvedValue([]);
  const { unmount } = render(<Studio {...props} />);
  fireEvent.click(screen.getByText("运行环境"));
  fireEvent.change(screen.getByLabelText("选择运行环境"), { target: { value: peer.id } });
  expect(api.listJobs).toHaveBeenLastCalledWith(peer.id);
  expect(screen.getByText(peer.workspace)).toBeTruthy();
  unmount();
});

it("restores the last panel within its workspace only", () => {
  const panel = (workspace: string) => <SidePanel workspace={workspace} files={[]} runs={[]} todos={[]} products={[]}
    width={460} onResize={vi.fn()} narrow={false} onWiden={vi.fn()} working={false}
    studioPane={<span>恢复分屏</span>} workspaceFilesPane={<span>目录</span>} gitPane={<span>版本</span>} />;
  const first = render(panel("one"));
  fireEvent.click(screen.getByRole("button", { name: "分屏工作台" }));
  first.unmount();
  const second = render(panel("two"));
  expect(screen.queryByText("恢复分屏")).toBeNull();
  second.unmount();
  render(panel("one"));
  expect(screen.getByText("恢复分屏")).toBeTruthy();
});

it("restores editor order and active diff without carrying tabs into a different project", () => {
  const options = { inChat: true, isProjectSession: true, replaying: false, selectedGitRepo: null, leftTab: "sessions" as const, setLeftTab: vi.fn() };
  const { result, rerender } = renderHook((workspace: string) => useWorkbenchState({ ...options, activeWorkspace: workspace }), { initialProps: "/one" });
  act(() => result.current.openWorkbenchFile("notes.md"));
  act(() => result.current.openWorkbenchDiff("lib/main.rs", "staged"));
  const selected = result.current.activeTabId;
  rerender("/two");
  expect(result.current.wbTabs).toHaveLength(0);
  rerender("/one");
  expect(result.current.wbTabs.map((tab) => tab.path)).toEqual(["notes.md", "lib/main.rs"]);
  expect(result.current.activeTabId).toBe(selected);
  expect(result.current.showWorkbench).toBe(true);
});
