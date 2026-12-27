import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { I18nProvider } from "../i18n";
import { api } from "../lib/api";
import { ChannelsSettingsSection } from "./ChannelsSettingsSection";

describe("ChannelsSettingsSection (WS-6)", () => {
  beforeEach(() => {
    vi.restoreAllMocks();
  });

  afterEach(() => {
    cleanup();
  });

  it("lists channels, saves a write-only secret, and triggers a test ping", async () => {
    vi.spyOn(api, "listChannels").mockResolvedValue([
      {
        id: "wh-team",
        name: "Team Hook",
        kind: "webhook",
        enabled: true,
        interactive_approval: false,
        allowed_senders: [],
        endpoint_url: "https://hooks.example.com/odg",
        has_secret: false,
      },
    ]);
    const saveSecret = vi.spyOn(api, "saveChannelSecret").mockResolvedValue([
      {
        id: "wh-team",
        name: "Team Hook",
        kind: "webhook",
        enabled: true,
        interactive_approval: false,
        allowed_senders: [],
        endpoint_url: "https://hooks.example.com/odg",
        has_secret: true,
      },
    ]);
    const testChannel = vi.spyOn(api, "testChannel").mockResolvedValue("Delivered test ping to Team Hook");

    render(
      <I18nProvider locale="zh-CN">
        <ChannelsSettingsSection />
      </I18nProvider>,
    );

    expect(await screen.findByText("Team Hook")).toBeTruthy();

    const secretInput = screen.getByPlaceholderText("输入 Bot Token 或 Webhook 签名密钥（仅写不回显）");
    fireEvent.change(secretInput, { target: { value: "my-signing-secret" } });
    fireEvent.click(screen.getByText("保存密钥"));

    await waitFor(() => expect(saveSecret).toHaveBeenCalledWith("wh-team", "my-signing-secret"));
    expect(await screen.findByText("已存密钥")).toBeTruthy();

    fireEvent.click(screen.getByText("测试推送"));
    await waitFor(() => expect(testChannel).toHaveBeenCalledWith("wh-team"));
    expect(await screen.findByText("Delivered test ping to Team Hook")).toBeTruthy();
  });
});
