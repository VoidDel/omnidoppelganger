import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { makeMockProvider, makeMockSettingsView } from "../test/mockApi";
import { ProvidersSection } from "./ProvidersSection";

describe("ProvidersSection (Kettu-inspired provider/model setup)", () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    // happy-dom implements HTMLDialogElement.showModal cleanly; ensure polyfill if absent.
    if (!HTMLDialogElement.prototype.showModal) {
      HTMLDialogElement.prototype.showModal = function () {
        this.setAttribute("open", "");
      };
    }
  });

  it("renders provider cards, supports 1-click Set as Default, live connection test, and quick-add catalog", async () => {
    const anthropic = makeMockProvider({ id: "anthropic", kind: "anthropic", name: "Anthropic", protocol: "anthropic" });
    const openai = makeMockProvider({
      id: "openai",
      kind: "openai",
      name: "OpenAI",
      protocol: "responses",
      key_env: "OPENAI_API_KEY",
      models: [["gpt-5.4", "GPT-5.4"]],
    });
    const ollama = makeMockProvider({
      id: "ollama",
      kind: "ollama",
      name: "Ollama",
      protocol: { chat: "openai" },
      key_env: null,
      base_url: "http://127.0.0.1:11434/v1",
      models: [["qwen2.5-coder", "Qwen 2.5 Coder"]],
    });

    const view = makeMockSettingsView({
      providers: [anthropic, openai, ollama],
      kinds: [
        {
          id: "anthropic",
          name: "Anthropic",
          protocol: "anthropic",
          key_env: "ANTHROPIC_API_KEY",
          base_url: "",
          other_urls: [],
          models: [],
        },
        {
          id: "openai",
          name: "OpenAI",
          protocol: "responses",
          key_env: "OPENAI_API_KEY",
          base_url: "https://api.openai.com/v1",
          other_urls: [],
          models: [],
        },
        {
          id: "deepseek",
          name: "DeepSeek",
          protocol: { chat: "deepseek" },
          key_env: "DEEPSEEK_API_KEY",
          base_url: "https://api.deepseek.com/v1",
          other_urls: [],
          models: [],
        },
        {
          id: "ollama",
          name: "Ollama",
          protocol: { chat: "openai" },
          key_env: null,
          base_url: "http://127.0.0.1:11434/v1",
          other_urls: [],
          models: [],
        },
      ],
      keys: {
        anthropic: { source: "saved", preview: "sk-ant-...1234", plaintext: false },
        openai: { source: "env", preview: null, plaintext: false },
      },
      settings: {
        ...makeMockSettingsView().settings,
        provider: "anthropic",
        base_urls: { ollama: "http://127.0.0.1:11434/v1" },
      },
    });

    const onSavePatch = vi.fn();
    const listModels = vi.fn().mockResolvedValue([
      ["gpt-5.4", "GPT-5.4"],
      ["gpt-5.4-mini", "GPT-5.4 Mini"],
    ]);

    render(
      <ProvidersSection
        view={view}
        listModels={listModels}
        onSavePatch={onSavePatch}
        onSaveKey={vi.fn()}
        onAdd={vi.fn().mockResolvedValue(null)}
        onRemove={vi.fn()}
        onRefresh={vi.fn()}
      />,
    );

    expect(screen.getByText("已启用 3/3")).toBeTruthy();

    // 1-click Set as Default on OpenAI card
    const setDefaultBtns = screen.getAllByRole("button", { name: "设为默认" });
    fireEvent.click(setDefaultBtns[0]);
    expect(onSavePatch).toHaveBeenCalledWith(
      expect.objectContaining({ provider: "openai", model: "gpt-5.4" }),
    );

    // 1-click Test connection on OpenAI card
    const testBtns = screen.getAllByRole("button", { name: "测试" });
    fireEvent.click(testBtns[1]);
    await waitFor(() => expect(listModels).toHaveBeenCalledWith("openai"));
    expect(await screen.findByText("连通 · 2 门心法")).toBeTruthy();

    // Quick-add catalog shows unconfigured DeepSeek and opens dialog pre-selected
    fireEvent.click(screen.getByRole("button", { name: /DeepSeek/ }));
    const keyInput = (await screen.findByLabelText("API 密钥")) as HTMLInputElement;
    expect(keyInput.type).toBe("password");
    fireEvent.click(screen.getByRole("button", { name: "显示密钥" }));
    expect(keyInput.type).toBe("text");
  });
});
