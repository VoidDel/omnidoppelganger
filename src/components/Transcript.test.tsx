import { act, fireEvent, render, screen } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Row } from "../lib/fold";
import { streamStore } from "../lib/streamStore";
import { Transcript, type Props as TranscriptProps } from "./Transcript";

function makeRow(overrides: Partial<Row> = {}): Row {
  return {
    key: "row-1",
    turn: 1,
    prompt: {
      text: "请帮我跑测试",
      ts: "2026-11-26T10:00:00.000Z",
      steering: false,
      images: [],
      files: [],
    },
    items: [],
    ...overrides,
  };
}

function renderTranscript(overrides: Partial<TranscriptProps> = {}) {
  const props: TranscriptProps = {
    sessionId: "sess-t1",
    rows: [makeRow()],
    queued: [],
    status: "idle",
    mode: "edit",
    origin: "user",
    sessions: [],
    copied: 0,
    frozen: false,
    onOpen: vi.fn(),
    onDecide: vi.fn(),
    onAnswer: vi.fn(),
    onUndo: vi.fn(),
    ...overrides,
  };
  return { ...render(<Transcript {...props} />), props };
}

describe("Transcript component (P1-15 & P1-13)", () => {
  beforeEach(() => {
    streamStore.clearAll();
  });

  it("dispatches all four approval decisions (allow_once, allow_session, allow_always, deny)", () => {
    const onDecide = vi.fn();
    const row = makeRow({
      items: [
        {
          kind: "tool",
          id: "tool-cmd-1",
          name: "run_command",
          input: { command: "cargo test" },
          turn: 1,
          approval: {
            reason: "command",
            detail: "cargo test",
            grant: "command:cargo test",
          },
        },
      ],
    });
    renderTranscript({ rows: [row], status: "waiting_approval", onDecide });

    fireEvent.click(screen.getByRole("button", { name: "准这一次" }));
    expect(onDecide).toHaveBeenLastCalledWith("tool-cmd-1", "allow_once");

    fireEvent.click(screen.getByRole("button", { name: /之后以「cargo test」开头的命令都准/ }));
    expect(onDecide).toHaveBeenLastCalledWith("tool-cmd-1", "allow_session");

    fireEvent.click(screen.getByRole("button", { name: "此府永准" }));
    expect(onDecide).toHaveBeenLastCalledWith("tool-cmd-1", "allow_always");

    fireEvent.click(screen.getByRole("button", { name: "驳回" }));
    expect(onDecide).toHaveBeenLastCalledWith("tool-cmd-1", "deny");
  });

  it("submits single-select and multi-select ask_user answers and supports declining", () => {
    const onAnswer = vi.fn();
    const row = makeRow({
      items: [
        {
          kind: "tool",
          id: "ask-1",
          name: "ask_user",
          input: {},
          turn: 1,
          question: {
            questions: [
              {
                header: "数据库",
                question: "选哪种数据库？",
                kind: "single",
                options: [{ label: "SQLite" }, { label: "PostgreSQL" }],
              },
              {
                header: "特性",
                question: "开启哪些特性？",
                kind: "multiple",
                options: [{ label: "WAL" }, { label: "FTS5" }, { label: "JSON" }],
              },
            ],
          },
        },
      ],
    });
    renderTranscript({ rows: [row], status: "waiting_approval", onAnswer });

    // Pick single-select option on tab 1
    fireEvent.click(screen.getByLabelText("SQLite"));
    // Switch to tab 2 and pick two checkboxes
    fireEvent.click(screen.getByRole("tab", { name: /特性/ }));
    fireEvent.click(screen.getByLabelText("WAL"));
    fireEvent.click(screen.getByLabelText("FTS5"));

    fireEvent.click(screen.getByRole("button", { name: "呈上答复" }));
    expect(onAnswer).toHaveBeenCalledWith("ask-1", [
      { chosen: ["SQLite"], text: "" },
      { chosen: ["WAL", "FTS5"], text: "" },
    ]);
  });

  it("allows leaving ask_user questions to the agent (null reply)", () => {
    const onAnswer = vi.fn();
    const row = makeRow({
      items: [
        {
          kind: "tool",
          id: "ask-2",
          name: "ask_user",
          input: {},
          turn: 1,
          question: {
            questions: [{ header: "确认", question: "用默认端口？", kind: "single", options: [{ label: "是" }] }],
          },
        },
      ],
    });
    renderTranscript({ rows: [row], status: "waiting_approval", onAnswer });
    fireEvent.click(screen.getByRole("button", { name: "不答，交给分身自定" }));
    expect(onAnswer).toHaveBeenCalledWith("ask-2", null);
  });

  it("opens undo confirmation bubble and invokes onUndo(turn) only when confirmed", () => {
    const onUndo = vi.fn();
    const row = makeRow({
      turn: 2,
      items: [
        {
          kind: "tool",
          id: "edit-1",
          name: "edit_file",
          input: { path: "src/a.ts" },
          turn: 2,
          result: {
            content: "edited",
            isError: false,
            meta: { path: "src/a.ts", added: 3, removed: 1, after: "snap-1" },
          },
        },
      ],
    });
    renderTranscript({ rows: [row], status: "idle", onUndo });

    fireEvent.click(screen.getByRole("button", { name: "撤回这一轮起的改动" }));
    expect(screen.getByText(/分身从这一轮起改的文件都会恢复原样/)).toBeTruthy();
    expect(onUndo).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole("button", { name: "确认撤回" }));
    expect(onUndo).toHaveBeenCalledWith(2);
  });

  it("renders live streaming blocks directly from streamStore without parent prop updates", () => {
    renderTranscript({ sessionId: "live-sess", status: "running" });

    act(() => {
      streamStore.push("live-sess", { type: "thinking_delta", index: 0, text: "正在思考方案…" });
      streamStore.push("live-sess", { type: "text_delta", index: 1, text: "这是实时流式回复。" });
      streamStore.flush();
    });

    expect(screen.getByText("正在思考方案…")).toBeTruthy();
    expect(screen.getByText("这是实时流式回复。")).toBeTruthy();
  });

  it("folds 4+ consecutive quiet read/search tools into a collapsible summary row", () => {
    const quietTools = ["read_file", "search", "find_files", "read_file"].map((name, i) => ({
      kind: "tool" as const,
      id: `q-${i}`,
      name,
      input: { path: `src/f${i}.ts`, pattern: "fn" },
      turn: 1,
      result: { content: "ok", isError: false, meta: { lines: 10, matches: 2, entries: 3 } },
    }));
    renderTranscript({ rows: [makeRow({ items: quietTools })] });

    const summaryBtn = screen.getByRole("button", { name: /查阅.*4 处/ });
    expect(summaryBtn.getAttribute("aria-expanded")).toBe("false");
    fireEvent.click(summaryBtn);
    expect(summaryBtn.getAttribute("aria-expanded")).toBe("true");
  });

  it("renders fork seam divider and fork callback button on eligible turns", () => {
    const onFork = vi.fn();
    const rows = [
      makeRow({ key: "r1", turn: 1, prompt: { text: "旧回合", ts: "2026-11-26T10:00:00Z", steering: false, images: [], files: [] } }),
      makeRow({ key: "r2", turn: 2, prompt: { text: "新分支回合", ts: "2026-11-26T10:01:00Z", steering: false, images: [], files: [] } }),
    ];
    renderTranscript({ rows, copied: 1, onFork });

    expect(screen.getByText("以上是分叉时带过来的前情，以下是这个分叉自己的")).toBeTruthy();
    const forkButtons = screen.getAllByRole("button", { name: "从这里分叉" });
    fireEvent.click(forkButtons[1]);
    expect(onFork).toHaveBeenCalledWith(2, "新分支回合");
  });

  it("renders queued steering message with attached files and images and supports deliver, recall, and cancel", () => {
    const onDeliverNow = vi.fn();
    const onRecallQueued = vi.fn();
    const onCancelQueued = vi.fn();
    const firstMsg = {
      text: "先改测试文件",
      images: [{ media_type: "image/png", data: "iVBORw0KGgo=" }],
      files: ["/workspace/src/app.ts", "/workspace/docs/spec.pdf"],
    };
    renderTranscript({
      status: "running",
      queued: [
        firstMsg,
        {
          text: "",
          images: [],
          files: ["/workspace/notes.md"],
        },
      ],
      onDeliverNow,
      onRecallQueued,
      onCancelQueued,
    });

    expect(screen.getByText("先改测试文件")).toBeTruthy();
    expect(screen.getByText("图片 1")).toBeTruthy();
    expect(screen.getByText("PNG")).toBeTruthy();
    expect(screen.getByText("app.ts")).toBeTruthy();
    expect(screen.getByText("spec.pdf")).toBeTruthy();
    expect(screen.getByText("notes.md")).toBeTruthy();
    fireEvent.click(screen.getAllByRole("button", { name: "撤回修改" })[0]);
    expect(onRecallQueued).toHaveBeenCalledWith(0, firstMsg);
    fireEvent.click(screen.getAllByRole("button", { name: "取消传音" })[1]);
    expect(onCancelQueued).toHaveBeenCalledWith(1);
    expect(onDeliverNow).not.toHaveBeenCalled();
  });

  it("renders steered notice instead of cancelled when interrupted by immediate steering", () => {
    const row = makeRow({
      items: [{ kind: "notice", reason: "steered", error: null }],
    });
    renderTranscript({ rows: [row] });
    expect(screen.getByText("本尊立即传音，已切入新指令。")).toBeTruthy();
  });

  it("renders thinking block content as formatted Markdown when expanded", () => {
    const row = makeRow({
      items: [
        {
          kind: "thinking",
          text: "Check `web::fetch` and *redirect* handling.",
        },
      ],
    });
    const { container } = renderTranscript({ rows: [row] });
    const details = container.querySelector("details.thinking") as HTMLDetailsElement;
    expect(details).toBeTruthy();
    expect(container.querySelector(".thinking-body")).toBeNull();

    details.open = true;
    fireEvent(details, new Event("toggle"));

    expect(container.querySelector(".thinking-body code")?.textContent).toBe("web::fetch");
    expect(container.querySelector(".thinking-body em")?.textContent).toBe("redirect");
  });

  it("renders compact image & file chips with copy/quote actions and zoomable Viewer", () => {
    const onAttachToMain = vi.fn();
    const onAttachToAside = vi.fn();
    const onAttachImageToMain = vi.fn();
    const onAttachImageToAside = vi.fn();
    const sampleImg = { media_type: "image/png", data: "iVBORw0KGgo=" };
    const row = makeRow({
      prompt: {
        text: "看看这个截图和文件",
        ts: "2026-11-26T10:00:00.000Z",
        steering: false,
        images: [sampleImg],
        files: [{ path: "/tmp/demo.txt", bytes: 128, inline: true, is_dir: false }],
      },
    });
    renderTranscript({
      rows: [row],
      onAttachToMain,
      onAttachToAside,
      onAttachImageToMain,
      onAttachImageToAside,
    });

    fireEvent.click(screen.getByRole("button", { name: "引用第 1 张图到对话" }));
    expect(onAttachImageToMain).toHaveBeenCalledWith(sampleImg);
    fireEvent.click(screen.getByRole("button", { name: "引用第 1 张图到旁聊" }));
    expect(onAttachImageToAside).toHaveBeenCalledWith(sampleImg);

    fireEvent.click(screen.getByRole("button", { name: "引用 demo.txt 到对话" }));
    expect(onAttachToMain).toHaveBeenCalledWith("/tmp/demo.txt");
    fireEvent.click(screen.getByRole("button", { name: "引用 demo.txt 到旁聊" }));
    expect(onAttachToAside).toHaveBeenCalledWith("/tmp/demo.txt");

    // Open image in zoomable Viewer and zoom in/reset
    fireEvent.click(screen.getByTitle("点开看大图（支持缩放）"));
    expect(screen.getByText("100%")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "放大" }));
    expect(screen.getByText("125%")).toBeTruthy();
    fireEvent.click(screen.getByTitle("重置为 100%（0）"));
    expect(screen.getByText("100%")).toBeTruthy();
  });

  it("renders left-edge turn rail navigator for multi-turn sessions and scrolls to clicked turn", () => {
    const rows = [
      makeRow({ key: "t1", turn: 1, prompt: { text: "第一轮需求", ts: "2026-11-28T10:00:00Z", steering: false, images: [], files: [] } }),
      makeRow({ key: "t2", turn: 2, prompt: { text: "第二轮追问", ts: "2026-11-28T10:02:00Z", steering: false, images: [], files: [] } }),
    ];
    const { container } = renderTranscript({ rows });
    const scroller = container.querySelector(".transcript") as HTMLDivElement;
    const scrollToSpy = vi.fn();
    scroller.scrollTo = scrollToSpy;

    const nav = screen.getByRole("navigation", { name: "会话轮次导航" });
    expect(nav.querySelectorAll(".turn-rail-dot").length).toBe(2);

    const firstDot = screen.getByRole("button", { name: /跳到第 1 轮：第一轮需求/ });
    fireEvent.mouseEnter(firstDot);
    expect(screen.getByRole("tooltip").textContent).toContain("第一轮需求");

    fireEvent.click(firstDot);
    expect(scrollToSpy).toHaveBeenCalledTimes(1);
    expect(firstDot.getAttribute("aria-current")).toBe("location");
  });

  it("drives rail vein pulse in explicit pixels, preserves Y continuity on resize, and sweeps up on completion", () => {
    const calls: Array<{ keyframes: Keyframe[]; options: KeyframeAnimationOptions; anim: { currentTime: number; cancel: ReturnType<typeof vi.fn> } }> = [];
    const origAnimate = Element.prototype.animate;
    Element.prototype.animate = vi.fn().mockImplementation((keyframes: Keyframe[], options: KeyframeAnimationOptions) => {
      const anim = { currentTime: 0, cancel: vi.fn() };
      calls.push({ keyframes, options, anim });
      return anim as unknown as Animation;
    });

    let trackHeight = 60;
    const origClientHeight = Object.getOwnPropertyDescriptor(HTMLElement.prototype, "clientHeight");
    Object.defineProperty(HTMLElement.prototype, "clientHeight", {
      configurable: true,
      get() {
        return (this as HTMLElement).classList?.contains("vein") ? trackHeight : 0;
      },
    });

    try {
      const row = makeRow({
        items: [{ kind: "thinking", text: "Checking rail alignment" }],
      });
      const { container, rerender } = render(
        <Transcript
          sessionId="sess-vein"
          rows={[row]}
          queued={[]}
          status="running"
          mode="edit"
          origin="user"
          sessions={[]}
          copied={0}
          frozen={false}
          onOpen={vi.fn()}
          onDecide={vi.fn()}
          onAnswer={vi.fn()}
          onUndo={vi.fn()}
        />,
      );

      expect(container.querySelector(".vein-pulse")).toBeTruthy();
      expect(container.querySelector(".vein-tip")).toBeTruthy();
      expect(calls).toHaveLength(1);
      expect(calls[0].keyframes).toEqual([
        { transform: "translate3d(0, -140px, 0)" },
        { transform: "translate3d(0, 60px, 0)" },
      ]);

      // Advance halfway through the initial 200px travel (-140px -> +60px => currentY = -40px)
      const firstDuration = Number(calls[0].options.duration);
      calls[0].anim.currentTime = firstDuration * 0.5;

      // Simulate `.turn-did` growing as subagent/tool cards appear and transition to `idle` (`closing`)
      trackHeight = 260;
      act(() => {
        rerender(
          <Transcript
            sessionId="sess-vein"
            rows={[row]}
            queued={[]}
            status="idle"
            mode="edit"
            origin="user"
            sessions={[]}
            copied={0}
            frozen={false}
            onOpen={vi.fn()}
            onDecide={vi.fn()}
            onAnswer={vi.fn()}
            onUndo={vi.fn()}
          />,
        );
      });

      expect(calls[0].anim.cancel).toHaveBeenCalled();
      const closingCall = calls[calls.length - 1];
      expect(closingCall.options.duration).toBe(900);
      expect(closingCall.keyframes[1]).toEqual({ transform: "translate3d(0, -140px, 0)" });
    } finally {
      Element.prototype.animate = origAnimate;
      if (origClientHeight) {
        Object.defineProperty(HTMLElement.prototype, "clientHeight", origClientHeight);
      } else {
        delete (HTMLElement.prototype as { clientHeight?: number }).clientHeight;
      }
    }
  });

  it("shows streamed `shown` line count when large `read_file` omits total `lines`", () => {
    const row = makeRow({
      items: [
        {
          kind: "tool",
          id: "r_big",
          name: "read_file",
          input: { path: "ecu.arxml", offset: 1, limit: 100 },
          turn: 1,
          result: {
            content: "     1\t<AUTOSAR>",
            isError: false,
            meta: { path: "ecu.arxml", shown: 100, truncated: true },
          },
        },
      ],
    });
    renderTranscript({ rows: [row] });
    expect(screen.getByText("100 行")).toBeTruthy();
  });
});

it("keeps a failed delegation separate from the next agent and opens the right branch", () => {
  const row = makeRow({
    items: [{
      kind: "tool", id: "d", name: "delegate", turn: 1,
      input: { tasks: [{ name: "missing" }, { name: "api", task: "Update API", worktree: true }] },
      agents: [{ name: "api", session: "worker" }],
      result: {
        content: "report", isError: false,
        meta: { agents: [
          { name: "missing", session: null, reason: "error", error: "Unknown provider" },
          { name: "api", session: "worker", reason: "completed", provider: "openai", model: "custom", branch: "odg/test" },
        ] },
      },
    }],
  });
  const { props } = renderTranscript({ rows: [row] });
  expect(screen.getByText("Unknown provider").closest("button")?.disabled).toBe(true);
  expect(screen.getByText("openai / custom")).toBeTruthy();
  fireEvent.click(screen.getByText("odg/test"));
  expect(props.onOpen).toHaveBeenCalledWith("worker");
});

it("collapses large made-files cards by default, defers image reads, and paginates expanded gallery items", () => {
  const picture = vi.fn().mockResolvedValue({ media_type: "image/png", data: "AAAA" });
  const files = Array.from({ length: 15 }, (_, i) => `/repo/icons/icon-${i + 1}.png`);
  const row = makeRow({
    items: [{ kind: "made", turn: 1, files }],
  });
  const { container } = renderTranscript({
    rows: [row],
    onOpenFile: vi.fn().mockResolvedValue("opened"),
    onPicture: picture,
  });

  // Collapsed by default when > 3 files: zero image IPC reads until user expands.
  const toggle = container.querySelector<HTMLButtonElement>(".made-toggle");
  expect(toggle).toBeTruthy();
  expect(toggle?.getAttribute("aria-expanded")).toBe("false");
  expect(container.querySelector(".made-gallery")).toBeNull();
  expect(picture).not.toHaveBeenCalled();

  // Expanding renders the compact gallery with first 12 items + "show remaining 3" button.
  fireEvent.click(toggle!);
  expect(toggle?.getAttribute("aria-expanded")).toBe("true");
  expect(container.querySelectorAll(".made-tile")).toHaveLength(12);
  expect(picture).toHaveBeenCalledTimes(12);

  const moreBtn = screen.getByRole("button", { name: "显示其余 3 个文件" });
  fireEvent.click(moreBtn);
  expect(container.querySelectorAll(".made-tile")).toHaveLength(15);
  expect(picture).toHaveBeenCalledTimes(15);
});
