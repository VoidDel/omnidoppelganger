import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { I18nProvider } from "../i18n";
import type { Provider, RawListedModel } from "../lib/types";
import { ModelList } from "./Pickers";

const PROVIDERS: Provider[] = [
  {
    id: "moonshot",
    kind: "moonshot",
    name: "Kimi",
    protocol: { chat: "chat/completions" },
    base_url: "",
    other_urls: [],
    key_env: "MOONSHOT_API_KEY",
    models: [["k3.1-pro", "K3.1 Pro"]],
  },
  {
    id: "deepseek",
    kind: "deepseek",
    name: "DeepSeek",
    protocol: { chat: "chat/completions" },
    base_url: "",
    other_urls: [],
    key_env: "DEEPSEEK_API_KEY",
    models: [["deepseek-flash", "DeepSeek Flash"]],
  },
];

describe("ModelList", () => {
  beforeEach(() => {
    localStorage.clear();
  });

  it("never falls back to another provider's stale model list when switching tabs back", async () => {
    const onAutoFallback = vi.fn();
    const onPick = vi.fn();

    let resolveMoonshotSecond: ((models: RawListedModel[]) => void) | null = null;
    let moonshotCalls = 0;
    const listModels = vi.fn((provider: string) => {
      if (provider === "deepseek") {
        return Promise.resolve([{ id: "deepseek-flash", name: "DeepSeek Flash" }]);
      }
      moonshotCalls += 1;
      if (moonshotCalls === 1) {
        return Promise.resolve([{ id: "kimi-for-coding", name: "Kimi for Coding" }]);
      }
      return new Promise<RawListedModel[]>((resolve) => {
        resolveMoonshotSecond = resolve;
      });
    });

    render(
      <I18nProvider locale="zh-CN">
        <ModelList
          providers={PROVIDERS}
          listed={() => true}
          keyed={() => true}
          providerId="moonshot"
          model="k3.1-pro"
          listModels={listModels}
          onAutoFallback={onAutoFallback}
          onPick={onPick}
        />
      </I18nProvider>,
    );

    // Initial load on moonshot: k3.1-pro is not in moonshot's list, so it falls back to kimi-for-coding.
    await waitFor(() => {
      expect(onAutoFallback).toHaveBeenCalledWith("moonshot", "kimi-for-coding");
    });
    onAutoFallback.mockClear();

    // Switch tab to DeepSeek and let DeepSeek's model list load.
    fireEvent.click(screen.getByRole("tab", { name: "DeepSeek" }));
    await waitFor(() => {
      expect(screen.getByText("deepseek-flash")).toBeTruthy();
    });

    // Clear cache so switching back to Kimi enters an async fetch while DeepSeek's list was previously displayed.
    localStorage.clear();
    fireEvent.click(screen.getByRole("tab", { name: "Kimi" }));

    // Must NEVER emit onAutoFallback("moonshot", "deepseek-flash")!
    expect(onAutoFallback).not.toHaveBeenCalledWith("moonshot", "deepseek-flash");

    if (resolveMoonshotSecond) {
      (resolveMoonshotSecond as (models: RawListedModel[]) => void)([{ id: "kimi-for-coding", name: "Kimi for Coding" }]);
    }
    await waitFor(() => {
      expect(screen.getByText("kimi-for-coding")).toBeTruthy();
    });
    expect(onAutoFallback).not.toHaveBeenCalledWith("moonshot", "deepseek-flash");
  });
});
