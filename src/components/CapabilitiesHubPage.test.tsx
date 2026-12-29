import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { api } from "../lib/api";
import { makeMockSettingsView } from "../test/mockApi";
import { CapabilitiesHubPage } from "./CapabilitiesHubPage";

describe("CapabilitiesHubPage (P2)", () => {
  beforeEach(() => {
    vi.restoreAllMocks();
  });

  it("renders localized titles, supports inline toggles, filtering, and tab switching", async () => {
    const pluginItem = {
      name: "alpha-kit",
      display_name: "Alpha Kit",
      version: "1.2.0",
      description: "Automation toolkit for builds",
      author: "odg",
      repository: null,
      directory: "/tmp/.odg/plugins/alpha-kit",
      scope: "user" as const,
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
    };

    vi.spyOn(api, "listPlugins").mockResolvedValue({
      folder: "/tmp/.odg/plugins",
      plugins: [pluginItem],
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
    const switchPluginSpy = vi.spyOn(api, "switchPlugin").mockResolvedValue({
      folder: "/tmp/.odg/plugins",
      plugins: [{ ...pluginItem, enabled: false }],
    });
    const switchSkillSpy = vi.spyOn(api, "switchSkill").mockResolvedValue({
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
          installed: true,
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
    // Localized Chinese titles for built-in skills
    expect(screen.getByText("审查改动")).toBeTruthy();
    expect(screen.getByText("Word 文档")).toBeTruthy();
    expect(screen.getByText("custom-db")).toBeTruthy();

    // Inline switch toggles a built-in skill directly from the hub
    const docxSwitch = screen.getByRole("switch", { name: "启用 Word 文档" });
    fireEvent.click(docxSwitch);
    await waitFor(() => expect(switchSkillSpy).toHaveBeenCalledWith("docx", true, false));

    // Inline switch toggles a plugin directly from the hub
    const pluginSwitch = screen.getByRole("switch", { name: "停用 Alpha Kit" });
    fireEvent.click(pluginSwitch);
    await waitFor(() => expect(switchPluginSpy).toHaveBeenCalledWith("alpha-kit", false, null));

    // Filter by search query
    fireEvent.change(screen.getByRole("searchbox"), { target: { value: "toolkit" } });
    expect(screen.getByText("Alpha Kit")).toBeTruthy();
    expect(screen.queryByText("审查改动")).toBeNull();

    // Clear search and toggle "Enabled only"
    fireEvent.change(screen.getByRole("searchbox"), { target: { value: "" } });
    fireEvent.click(screen.getByRole("button", { name: "仅看已启用" }));
    expect(screen.getByText("审查改动")).toBeTruthy();
    expect(screen.queryByText("Alpha Kit")).toBeNull();

    // Click Manage on an enabled card jumps to its dedicated tab
    const manageButtons = screen.getAllByRole("button", { name: "管理" });
    fireEvent.click(manageButtons[0]);
    await waitFor(() => expect(onTabChange).toHaveBeenCalledWith("skills"));
  });
});
