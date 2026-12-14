import { fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { I18nProvider } from "../i18n";
import type { ToolItem } from "../lib/fold";
import { PlanCard, SignSheet, ToolCard, presented, sealOf, voided, weigh } from "./ToolCard";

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
});
