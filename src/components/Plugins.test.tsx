import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { createElement } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { I18nProvider } from "../i18n";
import type { PluginsView } from "../lib/types";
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
  });

  it("clears subfolder selection when changing local folder in install dialog", async () => {
    mockApiMethod("listPlugins", async () => sampleView);
    const installSpy = mockApiMethod("installPlugin", async (source, path) => {
      if (source === "D:\\monorepo" && !path) {
        throw "[ERR_PLUGIN_SUBFOLDERS] choices=plugins/alpha,plugins/beta | No plugin.json at top.";
      }
      if (source === "D:\\monorepo" && path === "plugins/alpha") {
        throw "[ERR_PLUGIN_EXISTS] Already installed.";
      }
      return sampleView;
    });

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
      expect(installSpy).toHaveBeenLastCalledWith("D:\\standalone-plugin", null, "user", "sess-1", false);
    });
  });
});
