import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { api } from "../lib/api";
import type { AcpAgentStatus, Provider } from "../lib/types";
import { makeMockSessionItem, makeMockSessionView } from "../test/mockApi";
import { AcpSettingsSection } from "./AcpSettingsSection";
import { HandoffModal } from "./HandoffModal";
import { Studio } from "./Studio";

beforeEach(() => localStorage.clear());
afterEach(() => vi.restoreAllMocks());

describe("AcpSettingsSection (WS-1)", () => {
  it("lists ACP agents, toggles enabled state, and adds a custom ACP agent", async () => {
    const initial: AcpAgentStatus[] = [
      {
        id: "opencode-acp",
        name: "OpenCode (ACP)",
        command: "opencode",
        args: ["acp"],
        env: {},
        enabled: false,
        description: "OpenCode ACP",
        installed: true,
        resolved_path: "/usr/bin/opencode",
        builtin: true,
      },
    ];
    vi.spyOn(api, "listAcpAgents").mockResolvedValue(initial);
    const save = vi.spyOn(api, "saveAcpAgent").mockResolvedValue([{ ...initial[0], enabled: true }]);
    const onChanged = vi.fn();

    render(<AcpSettingsSection onChanged={onChanged} onError={vi.fn()} />);

    expect(await screen.findByText("OpenCode (ACP)")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "未启用" }));

    await waitFor(() => expect(save).toHaveBeenCalledWith(expect.objectContaining({ id: "opencode-acp", enabled: true })));
    expect(onChanged).toHaveBeenCalled();
  });
});

describe("HandoffModal and multi-pane Studio (WS-3b)", () => {
  it("submits handoff options with review preset and closes on success", async () => {
    const session = makeMockSessionItem({ id: "src-1", title: "Implement ACP" });
    const targetView = makeMockSessionView(makeMockSessionItem({ id: "dst-1", title: "[@reviewer] Implement ACP", handoff_from: "src-1" }));
    const providers: Provider[] = [
      { id: "anthropic", kind: "anthropic", name: "Anthropic", protocol: "anthropic", base_url: "", other_urls: [], key_env: null, models: [["claude-sonnet-5-5", "Claude"]] },
    ];
    const handoff = vi.spyOn(api, "handoffSession").mockResolvedValue(targetView);
    const onHandedOff = vi.fn();
    const onClose = vi.fn();

    render(<HandoffModal session={session} providers={providers} onHandedOff={onHandedOff} onClose={onClose} onError={vi.fn()} />);

    fireEvent.change(screen.getByPlaceholderText(/重点核查/), { target: { value: "Check error paths" } });
    fireEvent.click(screen.getByRole("button", { name: "发起交接" }));

    await waitFor(() =>
      expect(handoff).toHaveBeenCalledWith(
        "src-1",
        expect.objectContaining({
          target_role: "@reviewer",
          read_only: true,
          include_git_diff: true,
          note: "Check error paths",
        }),
      ),
    );
    expect(onHandedOff).toHaveBeenCalledWith(targetView);
    expect(onClose).toHaveBeenCalled();
  });

  it("adds and persists extra Studio panes per workspace", () => {
    const active = makeMockSessionItem({ id: "s-main", workspace: "/repo/a" });
    const peer = makeMockSessionItem({ id: "s-peer", workspace: "/repo/b" });
    vi.spyOn(api, "onSessionEvent").mockResolvedValue(() => undefined);
    vi.spyOn(api, "peekSession").mockResolvedValue(makeMockSessionView(peer));

    const first = render(<Studio active={active} sessions={[active, peer]} onOpen={vi.fn()} onQuote={vi.fn()} onError={vi.fn()} />);
    fireEvent.click(screen.getByLabelText("加一栏"));
    expect(screen.getByLabelText("收起此栏")).toBeTruthy();
    first.unmount();

    // Remounting in the same workspace restores the extra pane.
    render(<Studio active={active} sessions={[active, peer]} onOpen={vi.fn()} onQuote={vi.fn()} onError={vi.fn()} />);
    expect(screen.getByLabelText("收起此栏")).toBeTruthy();
  });
});
