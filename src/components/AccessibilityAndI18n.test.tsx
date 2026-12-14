import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { I18nProvider } from "../i18n";
import { makeMockGitStatus, makeMockSessionItem, makeMockSettingsView, mockApiMethod } from "../test/mockApi";
import { GitPanel } from "./GitPanel";
import { SettingsPage } from "./Settings";
import { Sidebar, SIDEBAR_WIDTH } from "./Sidebar";
import { PANEL_WIDTH, SidePanel } from "./SidePanel";
import { SkillsPage } from "./Skills";

describe("Frontend accessibility & English localization contracts", () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    mockApiMethod("getUsageLedgerSummary", async () => ({
      days: 30,
      total_requests: 0,
      total_input_tokens: 0,
      total_cached_tokens: 0,
      total_cache_write_tokens: 0,
      total_output_tokens: 0,
      total_reasoning_tokens: 0,
      total_api_cost_usd: 0,
      total_sub_api_equivalent_usd: 0,
      sub_monthly_budget_usd: 0,
      unpriced_requests: 0,
      by_model: [],
      by_workspace: [],
      by_day: [],
      by_provider: [],
    }) as never);
    mockApiMethod("runtimeStatus", async () => ({
      status: { state: "missing" as const, outdated: false },
      python_version: "3.12",
      download_mb: 30,
      libreoffice: null,
      supported: true,
    }));
    mockApiMethod("onRuntimeProgress", async () => () => undefined);
    mockApiMethod("languageServers", async () => []);
    mockApiMethod("listSkills", async () => ({
      folder: "~/.odg/skills",
      skills: [
        {
          name: "code-review",
          description: "Review code changes",
          directory: "~/.odg/skills/code-review",
          builtin: true,
          installed: false,
          edited: false,
        },
      ],
    }));
    mockApiMethod("gitLog", async () => []);
  });

  it("uses aria-selected (never aria-pressed) on Settings ledger role=tab buttons", () => {
    const view = makeMockSettingsView();
    render(
      <I18nProvider locale="en">
        <SettingsPage
          view={view}
          initialTab="ledger"
          onTabChange={vi.fn()}
          listModels={vi.fn(async () => [])}
          onSave={vi.fn(async () => undefined)}
          onSaveKey={vi.fn(async () => undefined)}
          onAddProvider={vi.fn(async () => ({ id: "custom", view }))}
          onRemoveProvider={vi.fn(async () => undefined)}
          onRefresh={vi.fn()}
          onRevoke={vi.fn(async () => undefined)}
        />
      </I18nProvider>,
    );

    const tabs = screen.getAllByRole("tab");
    const ledgerTabs = tabs.filter((el) => ["Usage", "Pricing", "Subscriptions"].includes(el.textContent ?? ""));
    expect(ledgerTabs).toHaveLength(3);
    for (const tab of ledgerTabs) {
      expect(tab.getAttribute("aria-pressed")).toBeNull();
      expect(tab.getAttribute("aria-selected")).toMatch(/^(true|false)$/);
    }
    expect(ledgerTabs[0].getAttribute("aria-selected")).toBe("true");
    fireEvent.click(ledgerTabs[1]);
    expect(ledgerTabs[1].getAttribute("aria-selected")).toBe("true");
    expect(ledgerTabs[0].getAttribute("aria-selected")).toBe("false");
  });

  it("exposes aria-valuemin and aria-valuemax on focusable Sidebar and SidePanel resize separators and aria-label on icon buttons", () => {
    const { container } = render(
      <I18nProvider locale="en">
        <Sidebar
          sessions={[makeMockSessionItem()]}
          activeId="sess-1"
          page="chat"
          width={260}
          onResize={vi.fn()}
          onHome={vi.fn()}
          onMcp={vi.fn()}
          onSkills={vi.fn()}
          onSchedules={vi.fn()}
          onChat={vi.fn()}
          onOpen={vi.fn()}
          onNew={vi.fn()}
          onNewIn={vi.fn()}
          onSettings={vi.fn()}
          onSearch={vi.fn(async () => [])}
        />
        <SidePanel
          files={[
            {
              path: "src/app.ts",
              file: "/workspace/demo/src/app.ts",
              added: 3,
              removed: 1,
              created: false,
              gone: false,
              hunks: [],
            },
          ]}
          runs={[]}
          todos={[]}
          products={[
            {
              path: "/workspace/demo/report.pdf",
              how: "delivered",
              turn: 1,
              versions: [{ version: 1, how: "delivered", turn: 1 }],
            },
          ]}
          workspace="/workspace/demo"
          width={380}
          sidebarWidth={260}
          onResize={vi.fn()}
          narrow={false}
          onWiden={vi.fn()}
          working={false}
          onInspectFile={vi.fn()}
          onOpenFile={vi.fn(async () => "opened")}
          onTogglePanel={vi.fn()}
        />
      </I18nProvider>,
    );

    const separators = screen.getAllByRole("separator");
    expect(separators.length).toBeGreaterThanOrEqual(2);
    const sidebarSep = separators[0];
    expect(sidebarSep.getAttribute("aria-valuemin")).toBe(String(SIDEBAR_WIDTH.least));
    expect(sidebarSep.getAttribute("aria-valuemax")).toBe(String(SIDEBAR_WIDTH.most));
    expect(sidebarSep.getAttribute("aria-valuenow")).toBe("260");

    const panelSep = separators[1];
    expect(panelSep.getAttribute("aria-valuemin")).toBe(String(PANEL_WIDTH.least));
    expect(Number(panelSep.getAttribute("aria-valuemax"))).toBeGreaterThanOrEqual(PANEL_WIDTH.least);
    expect(panelSep.getAttribute("aria-valuenow")).toBe("380");

    // Icon-only action buttons in SidePanel expose explicit localized aria-labels
    expect(screen.getByRole("button", { name: "Collapse side panel" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Open report.pdf" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Reveal report.pdf in folder" })).toBeTruthy();
    expect(container.querySelectorAll("button.icon-button").length).toBeGreaterThanOrEqual(2);
  });

  it("renders GitPanel and SkillsPage in English without hardcoded Chinese strings", async () => {
    const status = makeMockGitStatus({
      staged: [{ path: "src/index.ts", status: "M", orig_path: null }],
      unstaged: [{ path: "README.md", status: "M", orig_path: null }],
      untracked: [{ path: "notes.txt", status: "?", orig_path: null }],
    });

    const { container } = render(
      <I18nProvider locale="en">
        <GitPanel
          sessionId="sess-1"
          workspace="/workspace/demo"
          isWorktree={false}
          status={status}
          working={false}
          onStatusChanged={vi.fn()}
          onBranchSwitched={vi.fn()}
          onOpenDiff={vi.fn()}
          onOpenFile={vi.fn()}
          onAskReview={vi.fn()}
          onNote={vi.fn()}
          onError={vi.fn()}
        />
        <SkillsPage embedded onChanged={vi.fn()} />
      </I18nProvider>,
    );

    await waitFor(() => expect(screen.getByText("Built-in Skills")).toBeTruthy());
    expect(screen.getByText("Staged (1)")).toBeTruthy();
    expect(screen.getByText("Changes (1)")).toBeTruthy();
    expect(screen.getByText("Untracked (1)")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Ask Agent to Review" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "+ Add Skill" })).toBeTruthy();
    const clone = container.cloneNode(true) as HTMLElement;
    for (const decorative of clone.querySelectorAll('[aria-hidden="true"]')) {
      decorative.remove();
    }
    expect(clone.textContent ?? "").not.toMatch(/[\u4e00-\u9fff]/);
  });
});
