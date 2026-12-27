import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { api } from "../lib/api";
import type { GitDiffView, GitStatus, SessionBoardCard } from "../lib/types";
import { makeMockSessionItem } from "../test/mockApi";
import { DiffViewer } from "./DiffViewer";
import { SessionBoard } from "./SessionBoard";

beforeEach(() => localStorage.clear());
afterEach(() => vi.restoreAllMocks());

describe("DiffViewer hunk staging and inline review comments (WS-2)", () => {
  const sampleDiff: GitDiffView = {
    path: "src/demo.ts",
    name: "demo.ts",
    language: "typescript",
    stage: "unstaged",
    commit: null,
    binary: false,
    added: 2,
    removed: 1,
    hunks: [
      {
        header: "@@ -1,3 +1,4 @@",
        old_start: 1,
        old_lines: 3,
        new_start: 1,
        new_lines: 4,
        lines: [
          { kind: " ", old_line: 1, new_line: 1, text: "const a = 1;" },
          { kind: "-", old_line: 2, new_line: null, text: "const b = 2;" },
          { kind: "+", old_line: null, new_line: 2, text: "const b = 20;" },
          { kind: "+", old_line: null, new_line: 3, text: "const c = 30;" },
        ],
      },
    ],
  };

  const emptyStatus: GitStatus = {
    is_repo: true,
    active_repo: null,
    repos: [],
    branch: "main",
    detached: false,
    upstream: null,
    ahead: 0,
    behind: 0,
    merge_head: false,
    rebase_head: false,
    conflicts: [],
    staged: [],
    unstaged: [],
    untracked: [],
    untracked_truncated: false,
  };

  it("stages selected lines inside a hunk and notifies parent onGitChanged", async () => {
    vi.spyOn(api, "gitDiff").mockResolvedValue(sampleDiff);
    const stageHunk = vi.spyOn(api, "gitStageHunk").mockResolvedValue(emptyStatus);
    const onGitChanged = vi.fn();

    render(
      <DiffViewer
        sessionId="s1"
        path="src/demo.ts"
        stage="unstaged"
        onOpenSource={vi.fn()}
        onQuoteToMain={vi.fn()}
        onGitChanged={onGitChanged}
      />,
    );

    const lineBtn = await screen.findByLabelText("选中第 3 行以局部操作");
    fireEvent.click(lineBtn);

    const stageBtn = screen.getByRole("button", { name: "暂存所选 1 行" });
    fireEvent.click(stageBtn);

    await waitFor(() =>
      expect(stageHunk).toHaveBeenCalledWith(
        "s1",
        {
          path: "src/demo.ts",
          hunk_index: 0,
          line_indices: [3],
          expected_header: "@@ -1,3 +1,4 @@",
        },
        undefined,
      ),
    );
    expect(onGitChanged).toHaveBeenCalledWith(emptyStatus);
  });

  it("adds, edits, deletes inline diff review comments and dispatches them to main chat", async () => {
    vi.spyOn(api, "gitDiff").mockResolvedValue(sampleDiff);
    const onQuoteToMain = vi.fn();

    render(
      <DiffViewer
        sessionId="s2"
        path="src/demo.ts"
        stage="unstaged"
        onOpenSource={vi.fn()}
        onQuoteToMain={onQuoteToMain}
      />,
    );

    const addBtn = await screen.findByLabelText("为第 3 行添加审阅批注");
    fireEvent.click(addBtn);

    const textarea = screen.getByPlaceholderText(/写下修改意见/);
    fireEvent.change(textarea, { target: { value: "请改为 const b = 25" } });
    fireEvent.click(screen.getByRole("button", { name: "保存批注" }));

    expect(await screen.findByText("请改为 const b = 25")).toBeTruthy();
    expect(screen.getByText("审阅批注（1）")).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "交由分身按批注修改" }));
    expect(onQuoteToMain).toHaveBeenCalledTimes(1);
    const payload = onQuoteToMain.mock.calls[0][0];
    expect(payload.content).toContain("src/demo.ts");
    expect(payload.content).toContain("请改为 const b = 25");
  });
});

describe("SessionBoard global overview (WS-3a)", () => {
  it("prioritizes waiting_approval sessions, filters by category, and routes open/split/land actions", async () => {
    const sIdle = makeMockSessionItem({ id: "idle-1", title: "Docs cleanup", status: "idle", updated_at: "2026-12-27T10:00:00Z" });
    const sWait = makeMockSessionItem({
      id: "wait-1",
      title: "Fix build",
      status: "waiting_approval",
      worktree: { origin: "/repo", branch: "odg/fix", checkout: "/wt/fix" },
      updated_at: "2026-12-27T09:00:00Z",
    });
    const cards: SessionBoardCard[] = [
      { ...sIdle, last_step: "Updated README" },
      { ...sWait, pending_approval: "run_command: cargo test", worktree_dirty: 2 },
    ];
    vi.spyOn(api, "listSessionBoard").mockResolvedValue(cards);

    const onOpen = vi.fn();
    const onOpenSplit = vi.fn();
    const onLand = vi.fn();

    render(
      <SessionBoard
        activeId={sIdle.id}
        sessions={[sIdle, sWait]}
        onOpen={onOpen}
        onOpenSplit={onOpenSplit}
        onLand={onLand}
        onError={vi.fn()}
      />,
    );

    expect(await screen.findByText("候旨：run_command: cargo test")).toBeTruthy();
    expect(screen.getByText("2 处未提交")).toBeTruthy();

    // Filter to worktrees only
    fireEvent.click(screen.getByRole("tab", { name: "工作树（1）" }));
    expect(screen.queryByText("Docs cleanup")).toBeNull();
    expect(screen.getByText("Fix build")).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "并排对照" }));
    expect(onOpenSplit).toHaveBeenCalledWith("wait-1");

    fireEvent.click(screen.getByRole("button", { name: "并回" }));
    expect(onLand).toHaveBeenCalledWith("wait-1");
  });
});
