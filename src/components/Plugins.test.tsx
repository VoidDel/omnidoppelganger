import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { createElement } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { I18nProvider } from "../i18n";
import type { MarketplaceView, PluginsView } from "../lib/types";
import { mockApiMethod } from "../test/mockApi";
import { PluginsPage } from "./Plugins";

const sampleView: PluginsView = {
  folder: "/Users/test/.odg/plugins",
  plugins: [
    {
      name: "solidworks-cad-suite",
      display_name: "SolidWorks 3D/2D 智能工程套件",
      version: "1.3.0",
      description: "SolidWorks 参数化 3D 产线构建与批量 2D 工程图导出套件",
      author: "3D22D Engineering Team",
      repository: "https://github.com/example/3D22D",
      directory: "/Users/test/.odg/plugins/solidworks-cad-suite",
      scope: "user",
      enabled: true,
      default_enabled: true,
      removable: true,
      logo_data_url: null,
      suggested_prompts: ["按照 DWG 布局图设计 3D 装配测试线"],
      user_env: {},
      mcp_servers: [
        {
          name: "solidworks-cad-mcp",
          declared_name: "solidworks-cad-mcp",
          transport: "stdio",
          target: "python /Users/test/.odg/plugins/solidworks-cad-suite/scripts/sw2d_mcp_server.py",
          disabled_in_bundle: false,
          default_env: { SW2D_SERVER_URL: "http://192.168.104.17:5080" },
          state: "ready",
          error: null,
          tools: ["sw_health_check", "sw_generate_3d_line", "sw_convert_3d_to_2d"],
        },
      ],
      skills: [
        { name: "photo-to-3d-cad", description: "Photo/DWG to 3D CAD" },
        { name: "batch-3d-to-2d", description: "Batch 3D to 2D drawings" },
      ],
      rules: ["AGENTS.md"],
      agents: [
        {
          name: "cad-engineer",
          description: "专属 SolidWorks 3D/2D 机械与产线 CAD 工程师",
          read_only: false,
        },
      ],
      prompts: [],
      has_hooks: true,
    },
  ],
};

describe("PluginsPage component", () => {
  beforeEach(() => {
    vi.restoreAllMocks();
  });

  it("renders installed plugin bundle metadata, toggles state, saves env overrides, and dispatches suggested prompts", async () => {
    mockApiMethod("listPlugins", async () => sampleView);
    const switchSpy = mockApiMethod("switchPlugin", async (_name, enabled) => ({
      ...sampleView,
      plugins: [{ ...sampleView.plugins[0], enabled }],
    }));
    const saveEnvSpy = mockApiMethod("savePluginEnv", async (_name, env) => ({
      ...sampleView,
      plugins: [{ ...sampleView.plugins[0], user_env: env }],
    }));

    const onChanged = vi.fn();
    const onUsePrompt = vi.fn();

    render(
      createElement(I18nProvider, {
        locale: "zh-CN",
        children: createElement(PluginsPage, {
          onChanged,
          sessionId: "sess-1",
          canInstallProject: true,
          onUsePrompt,
        }),
      }),
    );

    await waitFor(() => {
      expect(screen.getByText("SolidWorks 3D/2D 智能工程套件")).toBeTruthy();
    });

    expect(screen.getByText(/MCP:solidworks-cad-mcp/)).toBeTruthy();
    expect(screen.getByText("/photo-to-3d-cad")).toBeTruthy();
    expect(screen.getByText("@cad-engineer")).toBeTruthy();
    expect(screen.getByText("rules/AGENTS.md")).toBeTruthy();
    expect(screen.getByText("hooks.json")).toBeTruthy();

    // Click suggested prompt chip
    fireEvent.click(screen.getByText("按照 DWG 布局图设计 3D 装配测试线"));
    expect(onUsePrompt).toHaveBeenCalledWith("按照 DWG 布局图设计 3D 装配测试线");

    // Open env overrides panel and save custom SW2D_SERVER_URL
    fireEvent.click(screen.getByTitle("环境变量覆写"));
    expect(screen.getByLabelText("清空「SW2D_SERVER_URL」覆写值")).toBeTruthy();
    const overrideInput = screen.getByPlaceholderText("http://192.168.104.17:5080");
    fireEvent.change(overrideInput, { target: { value: "http://127.0.0.1:5080" } });
    fireEvent.click(screen.getByText("保存并重连"));

    await waitFor(() => {
      expect(saveEnvSpy).toHaveBeenCalledWith(
        "solidworks-cad-suite",
        { SW2D_SERVER_URL: "http://127.0.0.1:5080" },
        "sess-1",
      );
    });
    expect(onChanged).toHaveBeenCalled();

    // Toggle plugin switch off
    fireEvent.click(screen.getByRole("switch"));
    await waitFor(() => {
      expect(switchSpy).toHaveBeenCalledWith("solidworks-cad-suite", false, "sess-1");
    });

    // Clicking Refresh passes `reconnect = true` so failed MCP servers retry
    const listReconnectSpy = mockApiMethod("listPlugins", async () => sampleView);
    fireEvent.click(screen.getByText("刷新"));
    await waitFor(() => {
      expect(listReconnectSpy).toHaveBeenCalledWith("sess-1", true);
    });
  });

  it("clears subfolder selection when changing local folder in install dialog and requires preview review before install", async () => {
    mockApiMethod("listPlugins", async () => sampleView);
    const previewSpy = mockApiMethod("previewPluginInstall", async (source, path) => {
      if (source === "D:\\monorepo" && !path) {
        throw "[ERR_PLUGIN_SUBFOLDERS] choices=plugins/alpha,plugins/beta | No plugin.json at top.";
      }
      if (source === "D:\\monorepo" && path === "plugins/alpha") {
        return {
          name: "alpha",
          display_name: "Alpha",
          version: "1.0.0",
          description: "Alpha plugin",
          source,
          subpath: path,
          git_ref: null,
          resolved_commit_sha: null,
          sha_pinned: false,
          is_git: false,
          already_installed: true,
          mcp_servers: [],
          skills: [],
          rules: [],
          agents: [],
          prompts: [],
          has_hooks: false,
          diff: null,
        };
      }
      return {
        name: "standalone",
        display_name: "Standalone Suite",
        version: "1.0.0",
        description: "Standalone plugin",
        source,
        subpath: path,
        git_ref: null,
        resolved_commit_sha: null,
        sha_pinned: false,
        is_git: false,
        already_installed: false,
        mcp_servers: [{ name: "local-mcp", transport: "stdio", target: "node server.js", disabled: false }],
        skills: ["audit"],
        rules: [],
        agents: [],
        prompts: [],
        has_hooks: false,
        diff: null,
      };
    });
    const installSpy = mockApiMethod("installPlugin", async () => sampleView);

    render(
      createElement(I18nProvider, {
        locale: "zh-CN",
        children: createElement(PluginsPage, {
          onChanged: vi.fn(),
          sessionId: "sess-1",
          canInstallProject: true,
        }),
      }),
    );

    await waitFor(() => {
      expect(screen.getByText("收入灵宝")).toBeTruthy();
    });
    fireEvent.click(screen.getByText("收入灵宝"));

    const folderInput = screen.getByLabelText("文件夹");
    fireEvent.change(folderInput, { target: { value: "D:\\monorepo" } });
    fireEvent.click(screen.getByText("收入"));

    await waitFor(() => {
      expect(screen.getByText("plugins/alpha")).toBeTruthy();
    });
    fireEvent.click(screen.getByText("plugins/alpha"));

    await waitFor(() => {
      expect(screen.getByText("替换同名灵宝")).toBeTruthy();
    });

    // Switch to a standalone folder: stale `plugins/alpha` subpath must be reset to null.
    fireEvent.change(folderInput, { target: { value: "D:\\standalone-plugin" } });
    fireEvent.click(screen.getByText("收入"));

    await waitFor(() => {
      expect(previewSpy).toHaveBeenLastCalledWith("D:\\standalone-plugin", null, "user", "sess-1");
      expect(screen.getByText("收入前验看灵宝细目")).toBeTruthy();
      expect(screen.getByText("node server.js")).toBeTruthy();
    });
    // Must NOT have installed or started MCP before explicit user confirmation!
    expect(installSpy).not.toHaveBeenCalled();

    fireEvent.click(screen.getByText("验明并收入"));
    await waitFor(() => {
      expect(installSpy).toHaveBeenLastCalledWith("D:\\standalone-plugin", null, "user", "sess-1", false, null);
    });
  });

  it("browses third-party marketplaces, adds a source, filters items, and installs or updates plugins", async () => {
    const emptyMarket: MarketplaceView = { sources: [], items: [] };
    const populatedMarket: MarketplaceView = {
      sources: [
        {
          id: "claude-plugins-official",
          name: "Claude Official",
          url: "https://github.com/anthropics/claude-plugins-official.git",
          branch: null,
          enabled: true,
          description: "Official plugin marketplace",
          plugin_count: 2,
          updated_at: "2026-12-02T10:00:00Z",
          last_error: null,
        },
      ],
      items: [
        {
          source_id: "claude-plugins-official",
          source_name: "Claude Official",
          spec: "pr-review-toolkit@claude-plugins-official",
          name: "pr-review-toolkit",
          display_name: "PR Review Toolkit",
          version: "1.1.0",
          description: "Automated pull request review commands and agents",
          author: "Anthropic",
          category: "review",
          homepage: "https://github.com/anthropics/claude-plugins-official",
          install_source: "https://github.com/anthropics/claude-plugins-official.git",
          subpath: "plugins/pr-review-toolkit",
          git_ref: null,
          commit_sha: "a1b2c3d4e5f60718",
          mcp_count: 0,
          skill_count: 1,
          agent_count: 2,
          rule_count: 0,
          prompt_count: 1,
          installed: false,
          installed_version: null,
          has_update: false,
        },
        {
          source_id: "claude-plugins-official",
          source_name: "Claude Official",
          spec: "solidworks-cad-suite@claude-plugins-official",
          name: "solidworks-cad-suite",
          display_name: "SolidWorks 3D/2D 智能工程套件",
          version: "1.4.0",
          description: "CAD modeling & 2D drawing suite",
          author: "3D22D",
          category: "cad",
          homepage: null,
          install_source: "https://github.com/example/3D22D.git",
          subpath: null,
          git_ref: "main",
          commit_sha: null,
          mcp_count: 1,
          skill_count: 2,
          agent_count: 1,
          rule_count: 1,
          prompt_count: 0,
          installed: true,
          installed_version: "1.3.0",
          has_update: true,
        },
      ],
    };

    mockApiMethod("listPlugins", async () => sampleView);
    let currentMarket = emptyMarket;
    mockApiMethod("listPluginMarketplace", async () => currentMarket);
    const addSourceSpy = mockApiMethod("addPluginSource", async () => {
      currentMarket = populatedMarket;
      return populatedMarket;
    });
    const previewSpy = mockApiMethod("previewPluginInstall", async (source) => {
      if (source === "pr-review-toolkit@claude-plugins-official") {
        return {
          name: "pr-review-toolkit",
          display_name: "PR Review Toolkit",
          version: "1.1.0",
          description: "Automated pull request review commands and agents",
          source: "https://github.com/anthropics/claude-plugins-official.git",
          subpath: "plugins/pr-review-toolkit",
          git_ref: null,
          resolved_commit_sha: "a1b2c3d4e5f60718a1b2c3d4e5f60718a1b2c3d4",
          sha_pinned: true,
          is_git: true,
          already_installed: false,
          mcp_servers: [],
          skills: ["pr-review"],
          rules: [],
          agents: ["reviewer"],
          prompts: ["review"],
          has_hooks: false,
          diff: null,
        };
      }
      return {
        name: "solidworks-cad-suite",
        display_name: "SolidWorks 3D/2D 智能工程套件",
        version: "1.4.0",
        description: "CAD modeling & 2D drawing suite",
        source: "https://github.com/example/3D22D.git",
        subpath: null,
        git_ref: "main",
        resolved_commit_sha: "deadbeef12345678deadbeef12345678deadbeef",
        sha_pinned: false,
        is_git: true,
        already_installed: true,
        mcp_servers: [{ name: "cad-mcp", transport: "stdio", target: "python sw2d_v2.py", disabled: false }],
        skills: ["photo-to-3d-cad"],
        rules: ["AGENTS.md"],
        agents: ["cad-engineer"],
        prompts: [],
        has_hooks: true,
        diff: {
          previous_version: "1.3.0",
          next_version: "1.4.0",
          previous_commit_sha: "1111111111111111111111111111111111111111",
          next_commit_sha: "deadbeef12345678deadbeef12345678deadbeef",
          added_mcp: [],
          changed_mcp: [{ name: "cad-mcp", transport: "stdio", target: "python sw2d_v2.py", disabled: false }],
          removed_mcp: [],
          added_skills: [],
          removed_skills: [],
          added_rules: [],
          removed_rules: [],
          added_agents: [],
          removed_agents: [],
          hooks_added: false,
          hooks_removed: false,
        },
      };
    });
    const installSpy = mockApiMethod("installPlugin", async () => sampleView);

    const onChanged = vi.fn();
    render(
      createElement(I18nProvider, {
        locale: "zh-CN",
        children: createElement(PluginsPage, {
          onChanged,
          sessionId: "sess-1",
          canInstallProject: true,
        }),
      }),
    );

    await waitFor(() => {
      expect(screen.getByRole("tab", { name: /灵宝坊/ })).toBeTruthy();
    });
    fireEvent.click(screen.getByRole("tab", { name: /灵宝坊/ }));

    await waitFor(() => {
      expect(screen.getByText("尚未添置任何灵宝坊源址")).toBeTruthy();
    });

    // Open Add Source dialog and add `anthropics/claude-plugins-official`
    fireEvent.click(screen.getAllByText("添置灵宝源")[0]);
    const urlInput = screen.getByLabelText("源址");
    fireEvent.change(urlInput, { target: { value: "anthropics/claude-plugins-official" } });
    fireEvent.click(screen.getByText("添置并同步"));

    await waitFor(() => {
      expect(addSourceSpy).toHaveBeenCalledWith(
        "anthropics/claude-plugins-official",
        null,
        null,
        "sess-1",
      );
      expect(screen.getByText("PR Review Toolkit")).toBeTruthy();
      expect(screen.getByText("#a1b2c3d4")).toBeTruthy();
      expect(screen.getByText("升炼 v1.3.0 → v1.4.0")).toBeTruthy();
    });

    // Filter by search query
    const searchInput = screen.getByLabelText("搜索灵宝坊目录");
    fireEvent.change(searchInput, { target: { value: "review" } });
    expect(screen.getByText("PR Review Toolkit")).toBeTruthy();
    expect(screen.queryByText("升炼 v1.3.0 → v1.4.0")).toBeNull();

    // Install from marketplace (`replace = false`): previews first, then installs with pinned SHA after confirm.
    fireEvent.click(screen.getByLabelText("收入 PR Review Toolkit"));
    await waitFor(() => {
      expect(previewSpy).toHaveBeenCalledWith("pr-review-toolkit@claude-plugins-official", null, "user", "sess-1");
      expect(screen.getByText("收入前验看灵宝细目")).toBeTruthy();
    });
    expect(installSpy).not.toHaveBeenCalled();

    fireEvent.click(screen.getByText("验明并收入"));
    await waitFor(() => {
      expect(installSpy).toHaveBeenCalledWith(
        "pr-review-toolkit@claude-plugins-official",
        null,
        "user",
        "sess-1",
        false,
        "a1b2c3d4e5f60718a1b2c3d4e5f60718a1b2c3d4",
      );
    });

    // Clear search and click update (`replace = true`): shows unpinned warning + MCP diff before installing.
    fireEvent.change(searchInput, { target: { value: "" } });
    fireEvent.click(screen.getByText("升炼 v1.3.0 → v1.4.0"));
    await waitFor(() => {
      expect(screen.getByText("升炼前验看变更差异")).toBeTruthy();
      expect(screen.getByText("上游分支未锁定提交指纹；本次收入将严格钉死到上方所见精确提交。")).toBeTruthy();
      expect(screen.getAllByText("python sw2d_v2.py").length).toBeGreaterThanOrEqual(1);
    });
    expect(installSpy).toHaveBeenCalledTimes(1);

    fireEvent.click(screen.getByText("验明并升炼"));
    await waitFor(() => {
      expect(installSpy).toHaveBeenCalledWith(
        "solidworks-cad-suite@claude-plugins-official",
        null,
        "user",
        "sess-1",
        true,
        "deadbeef12345678deadbeef12345678deadbeef",
      );
    });
  });
});
