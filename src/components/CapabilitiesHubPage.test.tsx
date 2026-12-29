import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { api } from "../lib/api";
import { makeMockSettingsView } from "../test/mockApi";
import { CapabilitiesHubPage } from "./CapabilitiesHubPage";

describe("CapabilitiesHubPage (P2)", () => {
  beforeEach(() => {
    vi.restoreAllMocks();
  });

  it("aggregates plugins, skills, and MCP servers with live search, kind filters, and tab switching", async () => {
    vi.spyOn(api, "listPlugins").mockResolvedValue({
      folder: "/tmp/.odg/plugins",
      plugins: [
        {
          name: "alpha-kit",
          display_name: "Alpha Kit",
          version: "1.2.0",
          description: "Automation toolkit for builds",
          author: "odg",
          repository: null,
          directory: "/tmp/.odg/plugins/alpha-kit",
          scope: "user",
          enabled: true,
          default_enabled: true,
          removable: true,
          logo_data_url: null,
          suggested_prompts: [],
          user_env: {},
          mcp_servers: [],
          skills: [],
          rules: [],
          agents: [],
          prompts: [],
          has_hooks: false,
        },
      ],
    });
    vi.spyOn(api, "listSkills").mockResolvedValue({
      folder: "/tmp/.odg/skills",
      skills: [
        {
          name: "code-review",
          description: "Structured code review checklist",
          directory: "/tmp/.odg/skills/code-review",
          builtin: true,
          installed: true,
          edited: false,
        },
        {
          name: "docx",
          description: "Word document generator",
          directory: "/tmp/.odg/skills/docx",
          builtin: true,
          installed: false,
          edited: false,
        },
      ],
    });

    const settings = makeMockSettingsView({
      mcp_config: JSON.stringify({
        mcpServers: {
          "custom-db": { command: "npx", args: ["-y", "custom-db"] },
        },
      }),
      mcp_servers: [{ name: "custom-db", state: "ready", error: null, tools: ["query", "schema"] }],
    });

    const onTabChange = vi.fn();
    render(
      <CapabilitiesHubPage
        settings={settings}
        activeSessionId={null}
        canInstallProject={false}
        onTabChange={onTabChange}
        onRefresh={vi.fn()}
        onSaveMcp={vi.fn(async () => null)}
      />,
    );

    expect(await screen.findByText("Alpha Kit")).toBeTruthy();
    expect(screen.getByText("code-review")).toBeTruthy();
    expect(screen.getByText("custom-db")).toBeTruthy();

    // Filter by search query
    fireEvent.change(screen.getByRole("searchbox"), { target: { value: "toolkit" } });
    expect(screen.getByText("Alpha Kit")).toBeTruthy();
    expect(screen.queryByText("code-review")).toBeNull();

    // Clear search and toggle "Enabled only"
    fireEvent.change(screen.getByRole("searchbox"), { target: { value: "" } });
    fireEvent.click(screen.getByRole("button", { name: "仅看已启用" }));
    expect(screen.getByText("code-review")).toBeTruthy();
    expect(screen.queryByText("docx")).toBeNull();

    // Click Manage on a card jumps to its dedicated tab
    const manageButtons = screen.getAllByRole("button", { name: "管理" });
    fireEvent.click(manageButtons[0]);
    await waitFor(() => expect(onTabChange).toHaveBeenCalledWith("plugins"));
  });
});
