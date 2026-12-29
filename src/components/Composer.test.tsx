import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { api } from "../lib/api";
import type { SlashCommand } from "../lib/slash";
import { makeMockProvider, makeMockUsage } from "../test/mockApi";
import { Composer, type ComposerDraft, type ComposerProps } from "./Composer";

function setupBaseMocks() {
  vi.spyOn(api, "getModelUsage").mockResolvedValue([]);
  vi.spyOn(api, "onFilesDragged").mockResolvedValue(() => undefined);
  vi.spyOn(api, "listModels").mockResolvedValue([["claude-sonnet-4-6", "Claude Sonnet 4.6"]]);
}

function renderComposer(overrides: Partial<ComposerProps> = {}) {
  const provider = makeMockProvider();
  const props: ComposerProps = {
    status: "idle",
    providers: [provider],
    listed: () => true,
    keyed: () => true,
    providerId: "anthropic",
    model: "claude-sonnet-4-6",
    effort: "high",
    effortSet: false,
    efforts: ["low", "medium", "high", "xhigh", "max"],
    onEffort: vi.fn(),
    vision: true,
    mode: "edit",
    usage: makeMockUsage({ context: 1200 }),
    contextLimit: 160_000,
    contextCeiling: 160_000,
    contextSetting: 160_000,
    contextAuto: true,
    onLimit: vi.fn(),
    onCompact: vi.fn(),
    onModel: vi.fn(),
    listModels: api.listModels,
    planReady: false,
    onMode: vi.fn(),
    onCarryOut: vi.fn(),
    onSend: vi.fn(),
    onStop: vi.fn(),
    sessionKey: "sess-1",
    workspace: "/ws/demo",
    seed: null,
    commands: [],
    ...overrides,
  };
  return { ...render(<Composer {...props} />), props };
}

describe("Composer component (P1-15 & P2-12)", () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    setupBaseMocks();
  });

  it("filters slash commands on '/' input and runs the chosen command on Enter", async () => {
    const user = userEvent.setup();
    const runReview = vi.fn();
    const commands: SlashCommand[] = [
      { name: "review", label: "审查", aliases: ["审查"], hint: "审查未提交改动", run: runReview },
      { name: "init", label: "立规矩", aliases: ["规矩"], hint: "生成 AGENTS.md", run: vi.fn() },
    ];
    renderComposer({ commands });

    const input = screen.getByRole("textbox");
    await user.type(input, "/rev");
    const listbox = screen.getByRole("listbox", { name: "命令" });
    expect(listbox.textContent).toContain("/review");
    expect(listbox.textContent).not.toContain("/init");

    await user.keyboard("{Enter}");
    expect(runReview).toHaveBeenCalledTimes(1);
    expect((input as HTMLTextAreaElement).value).toBe("");
  });

  it("does not send when Enter confirms an IME candidate on macOS", () => {
    const { props } = renderComposer();
    const input = screen.getByRole("textbox");

    fireEvent.compositionStart(input);
    fireEvent.change(input, { target: { value: "你好" } });
    // WKWebView may end composition before delivering the Enter that confirmed the candidate.
    fireEvent.compositionEnd(input);
    fireEvent.keyDown(input, { key: "Enter", code: "Enter", keyCode: 13, which: 13, isComposing: false });

    expect(props.onSend).not.toHaveBeenCalled();

    fireEvent.keyUp(input, { key: "Enter", code: "Enter", keyCode: 13, which: 13 });
    fireEvent.keyDown(input, { key: "Enter", code: "Enter", keyCode: 13, which: 13 });
    expect(props.onSend).toHaveBeenCalledWith("你好", [], []);
  });

  it("autocompletes @file mentions from workspace search and attaches the selected file", async () => {
    const user = userEvent.setup();
    const searchSpy = vi.spyOn(api, "searchWorkspaceFiles").mockResolvedValue([
      { name: "App.tsx", path: "src/App.tsx", dir: "src" },
      { name: "api.ts", path: "src/lib/api.ts", dir: "src/lib" },
    ]);
    const attachSpy = vi.spyOn(api, "attachFiles").mockResolvedValue([
      { kind: "file", path: "/ws/demo/src/App.tsx", name: "App.tsx", bytes: 512, inline: true },
    ]);

    renderComposer();
    const input = screen.getByRole("textbox");
    await user.type(input, "请检查 @App");

    await waitFor(() => {
      expect(searchSpy).toHaveBeenCalledWith("sess-1", "App", 24);
      expect(screen.getByRole("listbox", { name: "引用文件" })).toBeTruthy();
    });

    await user.keyboard("{Enter}");
    expect((input as HTMLTextAreaElement).value).toContain("@src/App.tsx ");
    await waitFor(() => {
      expect(attachSpy).toHaveBeenCalledWith(["/ws/demo/src/App.tsx"]);
      expect(screen.getByText("App.tsx")).toBeTruthy();
    });
  });

  it("collapses oversized pasted text into a chip and calls removePastedFile when removed unsent", async () => {
    const saveSpy = vi.spyOn(api, "savePastedFile").mockResolvedValue({
      kind: "file",
      path: "/Users/test/.odg/pastes/paste-1.txt",
      name: "paste-1.txt",
      bytes: 4200,
      inline: true,
    });
    const removeSpy = vi.spyOn(api, "removePastedFile").mockResolvedValue(undefined);

    renderComposer();
    const input = screen.getByRole("textbox");
    const longPaste = Array.from({ length: 45 }, (_, i) => `line ${i + 1}: some long log output content`).join("\n");

    fireEvent.paste(input, {
      clipboardData: {
        items: [],
        getData: (type: string) => (type === "text/plain" ? longPaste : ""),
      },
    });

    await waitFor(() => {
      expect(saveSpy).toHaveBeenCalledTimes(1);
      expect(screen.getByText("paste-1.txt")).toBeTruthy();
    });

    fireEvent.click(screen.getByRole("button", { name: "去掉 paste-1.txt" }));
    await waitFor(() => {
      expect(removeSpy).toHaveBeenCalledWith("/Users/test/.odg/pastes/paste-1.txt");
    });
    expect(screen.queryByText("paste-1.txt")).toBeNull();
  });

  it("executes inline !command on Enter and attaches its output as a quote chip", async () => {
    const user = userEvent.setup();
    const inlineSpy = vi.spyOn(api, "runInlineCommand").mockResolvedValue({
      command: "git status -s",
      output: " M src/App.tsx\n",
      exit_code: 0,
      timed_out: false,
      truncated: false,
    });

    const { props } = renderComposer();
    const input = screen.getByRole("textbox");
    await user.type(input, "!git status -s{Enter}");

    await waitFor(() => {
      expect(inlineSpy).toHaveBeenCalledWith("sess-1", "git status -s");
      expect(screen.getByText("! git status -s")).toBeTruthy();
    });
    expect(props.onSend).not.toHaveBeenCalled();
  });

  it("cycles mode on Shift+Tab", () => {
    const onMode = vi.fn();
    renderComposer({ mode: "edit", onMode });
    const input = screen.getByRole("textbox");
    fireEvent.keyDown(input, { key: "Tab", shiftKey: true });
    expect(onMode).toHaveBeenCalledWith("plan");
  });

  it("isolates drafts per sessionKey across session switches", async () => {
    const user = userEvent.setup();
    const drafts = new Map<string, ComposerDraft>();
    const provider = makeMockProvider();

    const baseProps: ComposerProps = {
      status: "idle",
      providers: [provider],
      listed: () => true,
      keyed: () => true,
      providerId: "anthropic",
      model: "claude-sonnet-4-6",
      effort: "high",
      effortSet: false,
      efforts: ["low", "medium", "high"],
      onEffort: vi.fn(),
      vision: true,
      mode: "edit",
      usage: makeMockUsage(),
      contextLimit: 160_000,
      contextCeiling: 160_000,
      contextSetting: 160_000,
      contextAuto: true,
      onLimit: vi.fn(),
      onCompact: vi.fn(),
      onModel: vi.fn(),
      listModels: api.listModels,
      planReady: false,
      onMode: vi.fn(),
      onCarryOut: vi.fn(),
      onSend: vi.fn(),
      onStop: vi.fn(),
      trustable: false,
      workspace: "/ws/demo",
      drafts,
      seed: null,
      commands: [],
    };

    const { rerender } = render(<Composer key="s1" {...baseProps} sessionKey="s1" />);
    await user.type(screen.getByRole("textbox"), "draft for session one");
    expect(drafts.get("s1")?.text).toBe("draft for session one");

    rerender(<Composer key="s2" {...baseProps} sessionKey="s2" />);
    expect((screen.getByRole("textbox") as HTMLTextAreaElement).value).toBe("");
    await user.type(screen.getByRole("textbox"), "draft for session two");

    rerender(<Composer key="s1" {...baseProps} sessionKey="s1" />);
    expect((screen.getByRole("textbox") as HTMLTextAreaElement).value).toBe("draft for session one");
  });

  it("allows clearing active model rate-limit cooldown from the stones popup", async () => {
    const futureIso = new Date(Date.now() + 90_000).toISOString();
    vi.spyOn(api, "getModelUsage").mockResolvedValue([
      {
        provider: "anthropic",
        model: "claude-sonnet-4-6",
        requests: 5,
        input_tokens: 1000,
        cached_tokens: 200,
        output_tokens: 300,
        today_key: "2026-11-26",
        today_requests: 5,
        today_input_tokens: 1000,
        today_cached_tokens: 200,
        today_output_tokens: 300,
        cooldown_until: futureIso,
        cooldown_reason: "429 rate limit",
      },
    ]);
    const clearSpy = vi.spyOn(api, "clearModelCooldown").mockResolvedValue([]);

    renderComposer();
    await waitFor(() => {
      expect(screen.getByText(/冷却/)).toBeTruthy();
    });

    fireEvent.click(screen.getByRole("button", { name: /灵石/ }));
    const clearBtn = await screen.findByRole("button", { name: "清除冷却" });
    fireEvent.click(clearBtn);
    expect(clearSpy).toHaveBeenCalledWith("anthropic", "claude-sonnet-4-6");
  });

  it("restricts bypass mode to worktree sessions and requires confirmation when trustable", async () => {
    const onMode = vi.fn();
    const { unmount } = renderComposer({ onMode, trustable: false });

    fireEvent.click(screen.getByRole("button", { name: /禁制/ }));
    const disabledBypass = await screen.findByRole("menuitemradio", { name: /全权托付/ });
    expect((disabledBypass as HTMLButtonElement).disabled).toBe(true);
    unmount();

    renderComposer({ onMode, trustable: true });
    fireEvent.click(screen.getByRole("button", { name: /禁制/ }));
    const bypassItem = await screen.findByRole("menuitemradio", { name: /全权托付/ });
    expect((bypassItem as HTMLButtonElement).disabled).toBe(false);

    fireEvent.click(bypassItem);
    expect(onMode).not.toHaveBeenCalled();

    const confirmBtn = await screen.findByRole("button", { name: "确认托付" });
    fireEvent.click(confirmBtn);
    expect(onMode).toHaveBeenCalledWith("bypass");
  });

  it("renders the rotating Light edge and aura in bypass mode while running", () => {
    const { container } = renderComposer({ mode: "bypass", status: "running" });
    const frame = container.querySelector(".composer-frame.working.trusted");
    expect(frame).toBeTruthy();
    expect(frame?.querySelector(":scope > .aura")).toBeTruthy();
    expect(frame?.querySelector(":scope > .edge")).toBeTruthy();
  });

  it("shows an inline ghost next-step suggestion after recalling the agent, accepts it on Tab, and dismisses on Escape", async () => {
    const user = userEvent.setup();
    const { container, rerender, props } = renderComposer({
      status: "idle",
      cancelledNextStep: { key: "3", kind: "after_edits" },
    });

    const input = screen.getByRole("textbox") as HTMLTextAreaElement;
    const ghost = container.querySelector(".composer-ghost");
    expect(ghost?.textContent).toContain("先别继续改动，简明汇报刚才改了哪些文件、做到哪一步，等我确认后再继续。");
    expect(ghost?.textContent).toContain("Tab");
    expect(input.placeholder).toBe("");

    // Pressing Tab accepts the ghost suggestion directly into the textarea
    fireEvent.keyDown(input, { key: "Tab" });
    expect(input.value).toBe("先别继续改动，简明汇报刚才改了哪些文件、做到哪一步，等我确认后再继续。");
    expect(container.querySelector(".composer-ghost")).toBeNull();

    // Clearing the textarea brings the ghost suggestion back; pressing Escape dismisses it for this turn
    await user.clear(input);
    expect(container.querySelector(".composer-ghost")).toBeTruthy();
    fireEvent.keyDown(input, { key: "Escape" });
    expect(container.querySelector(".composer-ghost")).toBeNull();
    expect(input.placeholder).not.toBe("");

    // A later cancelled turn re-shows the ghost suggestion with its predicted prompt
    rerender(<Composer {...props} cancelledNextStep={{ key: "4", kind: "after_command" }} />);
    expect(container.querySelector(".composer-ghost")?.textContent).toContain("跳过刚才那个命令");
  });

  it("shows circular context ring percentage and compact toolbar prompt stash save/restore", async () => {
    localStorage.removeItem("odg.promptStash");
    const user = userEvent.setup();
    const { container } = renderComposer({
      workspace: "/tmp/demo-repo",
      usage: makeMockUsage({ context: 50_000 }),
      contextLimit: 200_000,
    });

    // Context ring shows explicit percentage (50k / 200k = 25%)
    expect(container.querySelector(".ctx-ring-pct")?.textContent).toBe("25%");
    expect(container.querySelector(".composer-env")).toBeNull();

    // Prompt Stash saves current draft, shows badge count, clears input, and restores on click
    const input = screen.getByRole("textbox") as HTMLTextAreaElement;
    await user.type(input, "暂存一条稍后再发的指令");
    fireEvent.click(screen.getByRole("button", { name: "暂存当前输入" }));
    fireEvent.click(await screen.findByRole("menuitem", { name: "暂存当前输入" }));
    expect(input.value).toBe("");
    expect(container.querySelector(".stash-count-pill")?.textContent).toBe("1");

    fireEvent.click(screen.getByRole("button", { name: /暂存 \(1\)/ }));
    fireEvent.click(await screen.findByText("暂存一条稍后再发的指令"));
    expect(input.value).toBe("暂存一条稍后再发的指令");
  });

  it("ignores accompanying screenshot when pasting spreadsheet tabular text", () => {
    renderComposer();
    const input = screen.getByRole("textbox");
    const shot = new File([new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])], "sheet.png", {
      type: "image/png",
    });

    fireEvent.paste(input, {
      clipboardData: {
        items: [{ kind: "file", type: "image/png", getAsFile: () => shot }],
        getData: (type: string) => (type === "text/plain" ? "A\tB\n1\t2" : ""),
      },
    });

    expect(screen.queryByRole("button", { name: /去掉第 1 张图/ })).toBeNull();
  });

  it("degrades pasted image on non-vision model and animated GIF to file links, and supports two-step Backspace deletion", async () => {
    const stagedSpy = vi.spyOn(api, "savePastedBytes").mockResolvedValue({
      kind: "file",
      path: "/Users/test/.odg/pastes/staged-1.gif",
      name: "staged-1.gif",
      bytes: 35,
      inline: false,
    });
    const animatedGif = new Uint8Array([
      0x47, 0x49, 0x46, 0x38, 0x39, 0x61, 1, 0, 1, 0, 0x00, 0, 0,
      0x2c, 0, 0, 0, 0, 1, 0, 1, 0, 0x00, 2, 1, 0x44, 0x00,
      0x2c, 0, 0, 0, 0, 1, 0, 1, 0, 0x00, 2, 1, 0x44, 0x00,
      0x3b,
    ]);
    const gifFile = new File([animatedGif], "demo.gif", { type: "image/gif" });
    const pngFile = new File([new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])], "shot.png", {
      type: "image/png",
    });

    const { container, props } = renderComposer({ vision: false });
    const input = screen.getByRole("textbox");

    // Paste animated GIF + static PNG onto a non-vision model: both attach with `.warn` instead of blocking!
    fireEvent.paste(input, {
      clipboardData: {
        items: [
          { kind: "file", type: "image/gif", getAsFile: () => gifFile },
          { kind: "file", type: "image/png", getAsFile: () => pngFile },
        ],
        getData: () => "",
      },
    });

    await waitFor(() => {
      expect(container.querySelectorAll(".attachment.shot-tile.warn").length).toBe(2);
    });
    expect(container.querySelector(".shot-badge.gif")?.textContent).toBe("GIF");

    // First Backspace in empty composer highlights the last attachment (shot.png), without deleting yet
    fireEvent.keyDown(input, { key: "Backspace" });
    expect(container.querySelectorAll(".attachment.shot-tile.selected").length).toBe(1);
    expect(container.querySelectorAll(".attachment.shot-tile").length).toBe(2);

    // Second Backspace deletes the highlighted last attachment (shot.png), leaving demo.gif
    fireEvent.keyDown(input, { key: "Backspace" });
    expect(container.querySelectorAll(".attachment.shot-tile").length).toBe(1);

    // Submitting sends the animated GIF via staged file path (empty `images` array!)
    fireEvent.keyDown(input, { key: "Enter" });
    await waitFor(() => {
      expect(stagedSpy).toHaveBeenCalledTimes(1);
      expect(props.onSend).toHaveBeenCalledWith("", [], ["/Users/test/.odg/pastes/staged-1.gif"]);
    });
  });
});
