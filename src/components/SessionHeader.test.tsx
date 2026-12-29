import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { api } from "../lib/api";
import { makeMockSessionItem } from "../test/mockApi";
import { SessionHeader } from "./SessionHeader";

describe("SessionHeader branch switcher", () => {
  beforeEach(() => {
    vi.restoreAllMocks();
  });

  const baseProps = {
    onOpenParent: vi.fn(),
    onOpenSource: vi.fn(),
    onFork: vi.fn(),
    replaying: false,
    onReplay: vi.fn(),
    onLand: vi.fn(),
    panelHidden: false,
    onTogglePanel: vi.fn(),
    onRename: vi.fn(),
    onDelete: vi.fn(),
  };

  it("lists branches, switches to an existing branch, and supports creating a new branch", async () => {
    const session = makeMockSessionItem({ id: "sess-1", branch: "main", status: "idle" });
    vi.spyOn(api, "gitBranches").mockResolvedValue([
      { name: "main", current: true, remote: false, upstream: "origin/main", locked_elsewhere: false },
      { name: "feat/ui", current: false, remote: false, upstream: null, locked_elsewhere: false },
      { name: "wt/busy", current: false, remote: false, upstream: null, locked_elsewhere: true },
    ]);
    const checkoutSpy = vi
      .spyOn(api, "gitCheckout")
      .mockResolvedValueOnce({ ...session, branch: "feat/ui" })
      .mockResolvedValueOnce({ ...session, branch: "feat/new" });
    const onBranchSwitched = vi.fn();
    const onNote = vi.fn();

    render(
      <SessionHeader
        {...baseProps}
        session={session}
        onBranchSwitched={onBranchSwitched}
        onNote={onNote}
        onError={vi.fn()}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: /main/ }));
    const featBtn = await screen.findByRole("menuitemradio", { name: "feat/ui" });
    const lockedBtn = screen.getByRole("menuitemradio", { name: /wt\/busy/ }) as HTMLButtonElement;
    expect(lockedBtn.disabled).toBe(true);

    fireEvent.click(featBtn);
    await waitFor(() => expect(checkoutSpy).toHaveBeenCalledWith("sess-1", "feat/ui", false));
    expect(onBranchSwitched).toHaveBeenCalledWith(expect.objectContaining({ branch: "feat/ui" }));

    // Reopen and create a brand-new branch
    fireEvent.click(screen.getByRole("button", { name: /main/ }));
    const search = await screen.findByPlaceholderText(/搜索分支/);
    fireEvent.change(search, { target: { value: "feat/new" } });
    fireEvent.click(screen.getByRole("menuitem", { name: /新建并切换到「feat\/new」/ }));
    await waitFor(() => expect(checkoutSpy).toHaveBeenCalledWith("sess-1", "feat/new", true));
  });

  it("keeps worktree branch read-only and disables switching while session is running", () => {
    const wtSession = makeMockSessionItem({
      id: "sess-wt",
      branch: "odg/abc123",
      worktree: { origin: "/ws/demo", checkout: "/ws/demo-wt", branch: "odg/abc123" },
    });
    const { rerender } = render(
      <SessionHeader {...baseProps} session={wtSession} onBranchSwitched={vi.fn()} />,
    );
    expect(screen.queryByRole("button", { name: /odg\/abc123/ })).toBeNull();
    expect(screen.getByText("odg/abc123")).toBeTruthy();
    expect(screen.getByText("独立")).toBeTruthy();

    const busySession = makeMockSessionItem({ id: "sess-busy", branch: "main", status: "running" });
    rerender(<SessionHeader {...baseProps} session={busySession} onBranchSwitched={vi.fn()} />);
    const trigger = screen.getByRole("button", { name: /main/ }) as HTMLButtonElement;
    expect(trigger.disabled).toBe(true);
  });
});
