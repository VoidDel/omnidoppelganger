import { fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { I18nProvider } from "../i18n";
import type { ToolItem } from "../lib/fold";
import { DelegateCard, PlanCard, SignSheet, ToolCard, presented, sealOf, voided, weigh } from "./ToolCard";

function makeTool(overrides: Partial<ToolItem> = {}): ToolItem {
  return {
    kind: "tool",
    id: "tu-1",
    turn: 1,
    name: "read_file",
    input: { path: "src/main.rs" },
    ...overrides,
  };
}

describe("ToolCard, PlanCard, SignSheet, and tool metadata helpers", () => {
  it("computes seals, visual weights, presented(), and voided() accurately", () => {
    expect(sealOf(makeTool({ name: "read_file" }))).toBe("读");
    expect(sealOf(makeTool({ name: "edit_file" }))).toBe("改");
    expect(sealOf(makeTool({ name: "run_command" }))).toBe("行");
    expect(sealOf(makeTool({ name: "install_plugin" }))).toBe("宝");
    expect(sealOf(makeTool({ name: "delegate" }))).toBe("遣");
    expect(sealOf(makeTool({ name: "await_subagents" }))).toBe("汇");
    expect(sealOf(makeTool({ name: "stop_subagent" }))).toBe("止");
    expect(sealOf(makeTool({ name: "mcp__github__list_issues" }))).toBe("器");

    expect(weigh(makeTool({ name: "read_file" }))).toBe("live");
    expect(weigh(makeTool({ name: "read_file", result: { content: "ok", isError: false, meta: null } }))).toBe("quiet");
    expect(weigh(makeTool({ name: "edit_file", result: { content: "ok", isError: false, meta: null } }))).toBe("wrote");
    expect(weigh(makeTool({ name: "run_command", result: { content: "ok", isError: false, meta: null } }))).toBe("act");
    expect(weigh(makeTool({ name: "run_command", result: { content: "boom", isError: true, meta: null } }))).toBe("failed");

    const denied = makeTool({ approval: { reason: "command", detail: "rm -rf /", decision: "deny" } });
    expect(voided(denied)).toBe(true);
    expect(voided(makeTool({ undone: true }))).toBe(true);
    expect(voided(makeTool())).toBe(false);

    const planTool = makeTool({ name: "present_plan", input: { plan: "# Step 1\nDo work" } });
    expect(presented(planTool)).toBe(true);
    expect(presented(makeTool({ name: "present_plan", input: {} }))).toBe(false);
  });

  it("renders ToolCard for completed, errored, and file-edit tools", () => {
    const completed = makeTool({
      name: "run_command",
      input: { command: "cargo test" },
      result: {
        content: "test result: ok. 10 passed",
        isError: false,
        meta: { command: "cargo test", output: "test result: ok. 10 passed", exit_code: 0 },
      },
    });
    const { rerender } = render(
      <I18nProvider locale="zh-CN">
        <ToolCard tool={completed} />
      </I18nProvider>,
    );
    expect(screen.getByText("cargo test")).toBeTruthy();

    const failed = makeTool({
      name: "edit_file",
      input: { path: "src/lib.rs" },
      result: { content: "match not found", isError: true, meta: null },
    });
    rerender(
      <I18nProvider locale="zh-CN">
        <ToolCard tool={failed} />
      </I18nProvider>,
    );
    expect(screen.getByText("src/lib.rs")).toBeTruthy();
  });

  it("renders PlanCard markdown content", () => {
    const planTool = makeTool({
      name: "present_plan",
      input: { plan: "## Implementation Plan\n\n- Add regression tests" },
    });
    render(
      <I18nProvider locale="zh-CN">
        <PlanCard tool={planTool} />
      </I18nProvider>,
    );
    expect(screen.getByText("Implementation Plan")).toBeTruthy();
    expect(screen.getByText("Add regression tests")).toBeTruthy();
  });

  it("fires all SignSheet approval decisions and hides actions when frozen", () => {
    const onDecide = vi.fn();
    const pendingCommand = makeTool({
      id: "tu-cmd",
      name: "run_command",
      input: { command: "git push origin main" },
      approval: {
        reason: "command",
        detail: "git push origin main",
        grant: "command:git push",
      },
    });

    const { rerender } = render(
      <I18nProvider locale="zh-CN">
        <SignSheet tool={pendingCommand} mode="edit" frozen={false} onDecide={onDecide} />
      </I18nProvider>,
    );

    expect(screen.getByText("git push origin main")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "准这一次" }));
    expect(onDecide).toHaveBeenCalledWith("tu-cmd", "allow_once");

    fireEvent.click(screen.getByRole("button", { name: "此府永准" }));
    expect(onDecide).toHaveBeenCalledWith("tu-cmd", "allow_always");

    fireEvent.click(screen.getByRole("button", { name: "驳回" }));
    expect(onDecide).toHaveBeenCalledWith("tu-cmd", "deny");

    // In frozen replay mode, approval actions are hidden
    rerender(
      <I18nProvider locale="zh-CN">
        <SignSheet tool={pendingCommand} mode="edit" frozen={true} onDecide={onDecide} />
      </I18nProvider>,
    );
    expect(screen.getByText("当时分身停在这里，候本尊定夺。")).toBeTruthy();
  });

  it("renders DelegateCard with 2-row summary, split action, and batch worktree land button", () => {
    const onOpen = vi.fn();
    const onOpenSplit = vi.fn();
    const onLand = vi.fn();
    const onLandBatch = vi.fn();
    const makeChild = (id: string, title: string, branch: string) => ({
      id,
      title,
      worktree: { origin: "/repo", branch, checkout: `/wt/${id}` },
      parent: "root",
      schedule: null,
      fork: null,
      aside: null,
      workspace: `/wt/${id}`,
      provider: "anthropic",
      model: "claude-sonnet-4-6",
      effort: null,
      mode: "auto" as const,
      context_limit: 100000,
      context_ceiling: 200000,
      branch,
      vision: true,
      created_at: "2026-01-01T00:00:00Z",
      updated_at: "2026-01-01T00:00:00Z",
      turn_open: false,
      awaiting_approval: false,
      status: "idle" as const,
    });
    const sessions = [makeChild("s-api", "api", "odg/api"), makeChild("s-ui", "ui", "odg/ui")];
    const delegateTool = makeTool({
      name: "delegate",
      input: {
        tasks: [
          { name: "api", task: "Build API", worktree: true },
          { name: "ui", task: "Build UI", worktree: true, resume_session: "s-ui" },
        ],
      },
      result: {
        content: "done",
        isError: false,
        meta: {
          agents: [
            { session: "s-api", name: "api", reason: "completed", branch: "odg/api", summary: "Added /items endpoint", changed_files: 2, elapsed_ms: 4200 },
            { session: "s-ui", name: "ui", reason: "completed", branch: "odg/ui", summary: "Rendered list view", changed_files: 1, elapsed_ms: 3100, resumed: true },
          ],
        },
      },
    });

    render(
      <I18nProvider locale="zh-CN">
        <DelegateCard tool={delegateTool} family={{ sessions, onOpen, onOpenSplit, onLand, onLandBatch }} />
      </I18nProvider>,
    );

    expect(screen.getByText("Added /items endpoint")).toBeTruthy();
    expect(screen.getByText("Rendered list view")).toBeTruthy();
    expect(screen.getByText("改 2 文件")).toBeTruthy();
    expect(screen.getByText("续聊")).toBeTruthy();

    fireEvent.click(screen.getAllByRole("button", { name: "分屏看" })[0]);
    expect(onOpenSplit).toHaveBeenCalledWith("s-api");

    fireEvent.click(screen.getByRole("button", { name: /一键并回全部工作树/ }));
    expect(onLandBatch).toHaveBeenCalledWith(["s-api", "s-ui"]);
  });

  it("renders syntax-highlighted edit diff header with +/- stats inside SignSheet", () => {
    const onDecide = vi.fn();
    const pendingEdit = makeTool({
      id: "tu-edit",
      name: "edit_file",
      input: {
        path: "src/app.ts",
        old_string: "const a = 1;",
        new_string: "const a = 2;\nconst b = 3;",
      },
      approval: {
        reason: "edit",
        detail: "src/app.ts",
        grant: "edit",
      },
    });

    const { container } = render(
      <I18nProvider locale="zh-CN">
        <SignSheet tool={pendingEdit} mode="manual" frozen={false} onDecide={onDecide} />
      </I18nProvider>,
    );

    expect(screen.getByText("+2")).toBeTruthy();
    expect(screen.getByText("−1")).toBeTruthy();
    expect(container.querySelector(".diff .hljs")).toBeTruthy();
  });

  it("renders SMAT team_board, team_manage, and self-managing DelegateCard with dynamically recruited peers", () => {
    expect(sealOf(makeTool({ name: "team_board" }))).toBe("板");
    expect(sealOf(makeTool({ name: "team_manage" }))).toBe("阵");

    const boardPost = makeTool({
      name: "team_board",
      input: { action: "post", kind: "finding", title: "API schema" },
      result: { content: "Posted note #2", isError: false, meta: { action: "post", id: 2, count: 2 } },
    });
    const { rerender } = render(
      <I18nProvider locale="zh-CN">
        <ToolCard tool={boardPost} />
      </I18nProvider>,
    );
    expect(screen.getByText("看板发布")).toBeTruthy();
    expect(screen.getByText(/API schema/)).toBeTruthy();
    expect(screen.getByText("#2")).toBeTruthy();

    const manageRecruit = makeTool({
      name: "team_manage",
      input: { action: "recruit", name: "beta", inherit_context: true },
      result: { content: "Recruited beta", isError: false, meta: { action: "recruit", name: "beta", remaining: 10 } },
    });
    rerender(
      <I18nProvider locale="zh-CN">
        <ToolCard tool={manageRecruit} />
      </I18nProvider>,
    );
    expect(screen.getByText("招募同伴")).toBeTruthy();
    expect(screen.getByText("beta")).toBeTruthy();
    expect(screen.getByText("已入队")).toBeTruthy();

    const smatDelegate = makeTool({
      name: "delegate",
      input: {
        self_managing: true,
        max_agents: 8,
        tasks: [{ name: "alpha", task: "Coordinate team" }],
      },
      result: {
        content: "all done",
        isError: false,
        meta: {
          self_managing: true,
          agents: [
            { session: "s-alpha", name: "alpha", reason: "completed", summary: "Handed off to beta", elapsed_ms: 1200 },
            {
              session: "s-beta",
              name: "beta",
              reason: "completed",
              summary: "Implemented core",
              elapsed_ms: 2100,
              recruited_by: "alpha",
            },
          ],
        },
      },
    });
    rerender(
      <I18nProvider locale="zh-CN">
        <DelegateCard tool={smatDelegate} family={{ sessions: [], onOpen: vi.fn() }} />
      </I18nProvider>,
    );
    expect(screen.getByText(/自组织阵营/)).toBeTruthy();
    expect(screen.getByText("beta")).toBeTruthy();
    expect(screen.getByText("由 alpha 招募")).toBeTruthy();
    expect(screen.getByText("Implemented core")).toBeTruthy();
  });
});
