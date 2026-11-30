import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { I18nProvider } from "../i18n";
import { WindowControls } from "./WindowControls";

const mockWin = {
  minimize: vi.fn(() => Promise.resolve()),
  toggleMaximize: vi.fn(() => Promise.resolve()),
  close: vi.fn(() => Promise.resolve()),
  isMaximized: vi.fn(() => Promise.resolve(false)),
  isFullscreen: vi.fn(() => Promise.resolve(false)),
  onResized: vi.fn((_cb: () => void) => Promise.resolve(() => undefined)),
};

vi.mock("@tauri-apps/api/window", () => ({
  getCurrentWindow: () => mockWin,
}));

describe("WindowControls", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockWin.isMaximized.mockResolvedValue(false);
    mockWin.isFullscreen.mockResolvedValue(false);
    delete document.documentElement.dataset.winOverlay;
    delete (window as unknown as Record<string, unknown>).__TAURI_INTERNALS__;
  });

  afterEach(() => {
    delete document.documentElement.dataset.winOverlay;
    delete (window as unknown as Record<string, unknown>).__TAURI_INTERNALS__;
  });

  it("renders nothing when Windows borderless overlay mode is inactive", () => {
    const { container } = render(
      <I18nProvider locale="zh-CN">
        <WindowControls />
      </I18nProvider>,
    );
    expect(container.firstChild).toBeNull();
  });

  it("renders localized controls, invokes Tauri window actions, and toggles maximize/restore label", async () => {
    document.documentElement.dataset.winOverlay = "true";
    (window as unknown as Record<string, unknown>).__TAURI_INTERNALS__ = {};

    let maximized = false;
    mockWin.isMaximized.mockImplementation(() => Promise.resolve(maximized));
    mockWin.toggleMaximize.mockImplementation(() => {
      maximized = !maximized;
      return Promise.resolve();
    });

    render(
      <I18nProvider locale="zh-CN">
        <WindowControls />
      </I18nProvider>,
    );

    const group = screen.getByRole("group", { name: "窗口控制" });
    expect(group.getAttribute("data-tauri-drag-region")).toBe("false");

    fireEvent.click(screen.getByLabelText("最小化"));
    expect(mockWin.minimize).toHaveBeenCalledTimes(1);

    fireEvent.click(screen.getByLabelText("最大化"));
    await waitFor(() => {
      expect(screen.getByLabelText("向下还原")).toBeTruthy();
    });
    expect(mockWin.toggleMaximize).toHaveBeenCalledTimes(1);

    fireEvent.click(screen.getByLabelText("关闭"));
    expect(mockWin.close).toHaveBeenCalledTimes(1);

    act(() => {
      window.dispatchEvent(new Event("blur"));
    });
    expect(group.classList.contains("unfocused")).toBe(true);

    act(() => {
      window.dispatchEvent(new Event("focus"));
    });
    expect(group.classList.contains("unfocused")).toBe(false);
  });

  it("hides caption buttons while window is in OS fullscreen mode", async () => {
    document.documentElement.dataset.winOverlay = "true";
    (window as unknown as Record<string, unknown>).__TAURI_INTERNALS__ = {};
    mockWin.isFullscreen.mockResolvedValue(true);

    const { container } = render(
      <I18nProvider locale="en">
        <WindowControls />
      </I18nProvider>,
    );

    await waitFor(() => {
      expect(container.querySelector(".win-controls")).toBeNull();
    });
  });
});
