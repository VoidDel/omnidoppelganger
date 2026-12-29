import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { api } from "../lib/api";
import type { Envelope, WorkflowDef } from "../lib/types";
import { formatVisualAnnotationsQuote } from "../lib/visualAnnotation";
import { foldWorkflow } from "../lib/workflowView";
import { ArtifactAnnotator } from "./ArtifactAnnotator";
import { PreviewPane } from "./PreviewPane";
import { WorkflowLauncher } from "./WorkflowLauncher";
import { WorkflowTimeline } from "./WorkflowTimeline";

afterEach(() => vi.restoreAllMocks());

describe("Visual Artifact & Preview Annotation (WS-4)", () => {
  it("formats visual annotations cleanly in English with zero CJK", () => {
    const quote = formatVisualAnnotationsQuote(
      [
        {
          id: "v1",
          index: 1,
          target: {
            kind: "preview",
            url: "http://localhost:5173/settings",
            selector: "#save-btn",
            tagName: "button",
            textSnippet: "Save",
            viewport: { w: 1440, h: 900 },
          },
          rect: { x: 0.2, y: 0.3, w: 0.1, h: 0.05 },
          comment: "Increase horizontal padding",
        },
      ],
      "en",
    );
    expect(quote).not.toBeNull();
    expect(quote!.content).toContain("#save-btn");
    expect(quote!.content).toContain("Increase horizontal padding");
    expect(quote!.content).not.toMatch(/[\u4e00-\u9fff]/);
  });

  it("places numbered pins on image artifacts and emits structured quote", () => {
    const onQuote = vi.fn();
    render(
      <ArtifactAnnotator kind="image" path="mockups/hero.png" naturalWidth={800} naturalHeight={600} onQuote={onQuote}>
        <img alt="hero" src="data:image/png;base64,AAAA" />
      </ArtifactAnnotator>,
    );

    fireEvent.click(screen.getByRole("button", { name: "点选批注" }));
    fireEvent.click(screen.getByAltText("hero"));

    const input = screen.getByPlaceholderText(/描述此处/);
    fireEvent.change(input, { target: { value: "对齐标题左边缘" } });
    fireEvent.click(screen.getByRole("button", { name: "添加标注" }));

    fireEvent.click(screen.getByRole("button", { name: "发送 1 条视觉批注给分身" }));
    expect(onQuote).toHaveBeenCalledTimes(1);
    expect(onQuote.mock.calls[0][0].content).toContain("mockups/hero.png");
    expect(onQuote.mock.calls[0][0].content).toContain("对齐标题左边缘");
  });

  it("verifies postMessage nonce on preview picker before accepting visual picks", async () => {
    vi.spyOn(api, "startPreviewProxy").mockResolvedValue({
      id: "px-1",
      proxy_url: "http://127.0.0.1:45555/",
      target_url: "http://localhost:3000/",
      nonce: "secret-nonce-1",
    });
    const stopProxy = vi.spyOn(api, "stopPreviewProxy").mockResolvedValue(true);
    const onQuote = vi.fn();

    render(<PreviewPane workspace="/repo" onQuote={onQuote} />);
    fireEvent.change(screen.getByLabelText("本地服务地址"), { target: { value: "http://localhost:3000/" } });
    fireEvent.click(screen.getByRole("button", { name: "打开" }));
    fireEvent.click(screen.getByRole("button", { name: "点选批注" }));

    await screen.findByText("批注中（点击画面元素）");

    // Wrong nonce must be ignored.
    fireEvent(
      window,
      new MessageEvent("message", {
        data: { type: "odg-visual-pick", nonce: "wrong-nonce", selector: "#evil", tagName: "div" },
      }),
    );
    expect(screen.queryByText(/#evil/)).toBeNull();

    // Matching nonce opens the annotation composer.
    fireEvent(
      window,
      new MessageEvent("message", {
        data: {
          type: "odg-visual-pick",
          nonce: "secret-nonce-1",
          selector: "#submit-btn",
          tagName: "button",
          textSnippet: "Submit",
          pathname: "/checkout",
          viewport: { w: 1280, h: 800 },
          rect: { x: 0.1, y: 0.2, w: 0.15, h: 0.05 },
        },
      }),
    );
    expect(await screen.findByText(/#submit-btn/)).toBeTruthy();
    fireEvent.change(screen.getByPlaceholderText(/描述此处/), { target: { value: "Make button jade" } });
    fireEvent.click(screen.getByRole("button", { name: "添加标注" }));
    fireEvent.click(screen.getByRole("button", { name: "发送 1 条视觉批注给分身" }));

    expect(onQuote).toHaveBeenCalledTimes(1);
    expect(onQuote.mock.calls[0][0].content).toContain("#submit-btn");
    expect(stopProxy).toHaveBeenCalledWith("px-1");
  });
});

describe("Declarative Multi-Stage Workflows (WS-5)", () => {
  it("projects workflow progress from events and advances gate via WorkflowTimeline", async () => {
    const events: Envelope[] = [
      {
        seq: 1,
        ts: "2026-12-27T00:00:00Z",
        type: "workflow/started",
        data: {
          workflow_id: "feature-dev-review",
          name: "Feature Dev",
          stages: [
            { id: "plan", title: "Plan" },
            { id: "impl", title: "Implement" },
          ],
        },
      },
      {
        seq: 2,
        ts: "2026-12-27T00:01:00Z",
        type: "workflow/stage_updated",
        data: { stage_id: "plan", status: "waiting_gate" },
      },
    ];
    const wf = foldWorkflow(events)!;
    expect(wf.stages[0].status).toBe("waiting_gate");

    const advance = vi.spyOn(api, "advanceWorkflowGate").mockResolvedValue({
      state: { ...wf, current_stage_index: 1 },
      spawned_session_id: "child-9",
    });
    const onOpenSession = vi.fn();

    render(<WorkflowTimeline sessionId="s1" workflow={wf} status="idle" onOpenSession={onOpenSession} onError={vi.fn()} />);
    fireEvent.click(screen.getByRole("button", { name: "通过并进入下一阶段" }));

    await waitFor(() => expect(advance).toHaveBeenCalledWith("s1", "approve", null));
    expect(onOpenSession).toHaveBeenCalledWith("child-9");
  });

  it("loads workflow definitions and starts selected workflow with inputs", async () => {
    const defs: WorkflowDef[] = [
      {
        schema_version: 1,
        id: "bugfix-tdd",
        name: "Bugfix (TDD)",
        description: "Fix with test",
        inputs: [{ key: "symptom", label: "Bug", required: true }],
        use_worktree: false,
        stages: [
          { id: "s1", title: "Diagnose", mode: "plan", read_only: true, fresh_session: false, prompt: "Check {{symptom}}", gate: "human_approval" },
        ],
      },
    ];
    vi.spyOn(api, "listWorkflows").mockResolvedValue(defs);
    const start = vi.spyOn(api, "startWorkflow").mockResolvedValue({
      workflow_id: "bugfix-tdd",
      name: "Bugfix (TDD)",
      inputs: { symptom: "crash" },
      stages: [{ id: "s1", title: "Diagnose", status: "running" }],
      current_stage_index: 0,
    });
    const onStarted = vi.fn();

    render(<WorkflowLauncher sessionId="s1" onStarted={onStarted} onClose={vi.fn()} onError={vi.fn()} />);
    const input = await screen.findByLabelText(/Bug/);
    fireEvent.change(input, { target: { value: "crash" } });
    fireEvent.click(screen.getByRole("button", { name: "启动流程" }));

    await waitFor(() => expect(start).toHaveBeenCalledWith("s1", "bugfix-tdd", { symptom: "crash" }));
    expect(onStarted).toHaveBeenCalled();
  });

  it("renders visual flowchart nodes in WorkflowLauncher and opens stage prompt inspector on click", async () => {
    const defs: WorkflowDef[] = [
      {
        schema_version: 1,
        id: "feature-dev",
        name: "Feature Dev",
        description: "Plan then build",
        inputs: [],
        use_worktree: true,
        stages: [
          {
            id: "plan",
            title: "Design Plan",
            mode: "plan",
            read_only: true,
            fresh_session: false,
            prompt: "Draft architecture plan carefully",
            gate: "human_approval",
          },
          {
            id: "impl",
            title: "Implement",
            mode: "edit",
            read_only: false,
            fresh_session: true,
            prompt: "Write code and tests",
            gate: "auto",
          },
        ],
      },
    ];
    vi.spyOn(api, "listWorkflows").mockResolvedValue(defs);

    const { container } = render(
      <WorkflowLauncher sessionId="s1" onStarted={vi.fn()} onClose={vi.fn()} onError={vi.fn()} />,
    );

    const planNode = await screen.findByRole("button", { name: /Design Plan/ });
    expect(container.querySelector(".wf-canvas")).toBeTruthy();
    expect(container.textContent).toContain("独立工作树");
    expect(container.textContent).toContain("人工放行");

    fireEvent.click(planNode);
    expect(container.querySelector(".wf-inspector")?.textContent).toContain("Draft architecture plan carefully");
  });

  it("renders live visual flowchart in WorkflowTimeline and opens stage sub-session from inspector", async () => {
    const wf = {
      workflow_id: "feature-dev",
      name: "Feature Dev",
      inputs: {},
      current_stage_index: 1,
      stages: [
        { id: "plan", title: "Plan", status: "passed" as const, session_id: "sub-plan-1", summary: "Plan approved" },
        { id: "impl", title: "Implement", status: "running" as const },
      ],
    };
    const onOpenSession = vi.fn();

    const { container } = render(
      <WorkflowTimeline sessionId="s1" workflow={wf} status="running" onOpenSession={onOpenSession} onError={vi.fn()} />,
    );

    fireEvent.click(screen.getByRole("button", { name: /Plan/ }));
    expect(container.querySelector(".wf-inspector")?.textContent).toContain("Plan approved");
    fireEvent.click(screen.getByRole("button", { name: "查看阶段分身" }));
    expect(onOpenSession).toHaveBeenCalledWith("sub-plan-1");
  });
});
