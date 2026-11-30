import { getCurrentWindow } from "@tauri-apps/api/window";
import { useEffect, useState } from "react";
import { useI18n } from "../i18n";

export function isWindowsOverlayEnabled(): boolean {
  return typeof document !== "undefined" && document.documentElement.dataset.winOverlay === "true";
}

function hasTauriRuntime(): boolean {
  return typeof window !== "undefined" && "__TAURI_INTERNALS__" in window;
}

/**
 * Custom caption buttons (Minimize / Maximize-Restore / Close) anchored to the
 * top-right corner when running borderless (`decorations: false`) on Windows.
 */
export function WindowControls() {
  const { t } = useI18n();
  const enabled = isWindowsOverlayEnabled();
  const [maximized, setMaximized] = useState(false);
  const [fullscreen, setFullscreen] = useState(false);
  const [focused, setFocused] = useState(() => (typeof document !== "undefined" ? document.hasFocus() : true));

  useEffect(() => {
    if (!enabled || typeof window === "undefined") return;
    const onFocus = () => setFocused(true);
    const onBlur = () => setFocused(false);
    window.addEventListener("focus", onFocus);
    window.addEventListener("blur", onBlur);

    let alive = true;
    let unlistenResize: (() => void) | undefined;

    if (hasTauriRuntime()) {
      const win = getCurrentWindow();
      const syncWindowState = () => {
        win
          .isMaximized()
          .then((next) => {
            if (alive) setMaximized(next);
          })
          .catch(() => undefined);
        win
          .isFullscreen()
          .then((next) => {
            if (alive) setFullscreen(next);
          })
          .catch(() => undefined);
      };
      syncWindowState();
      win
        .onResized(() => syncWindowState())
        .then((fn) => {
          if (alive) {
            unlistenResize = fn;
          } else {
            fn();
          }
        })
        .catch(() => undefined);
    }

    return () => {
      alive = false;
      window.removeEventListener("focus", onFocus);
      window.removeEventListener("blur", onBlur);
      unlistenResize?.();
    };
  }, [enabled]);

  if (!enabled || fullscreen) return null;

  const handleMinimize = () => {
    if (!hasTauriRuntime()) return;
    void getCurrentWindow().minimize().catch(() => undefined);
  };

  const handleToggleMaximize = () => {
    if (!hasTauriRuntime()) return;
    const win = getCurrentWindow();
    void win
      .toggleMaximize()
      .then(() => win.isMaximized())
      .then(setMaximized)
      .catch(() => undefined);
  };

  const handleClose = () => {
    if (!hasTauriRuntime()) return;
    void getCurrentWindow().close().catch(() => undefined);
  };

  const maxLabel = maximized ? t("window.restore") : t("window.maximize");

  return (
    <div
      className={`win-controls${focused ? "" : " unfocused"}`}
      role="group"
      aria-label={t("window.controlsAria")}
      data-tauri-drag-region="false"
    >
      <button
        type="button"
        className="win-control"
        tabIndex={-1}
        title={t("window.minimize")}
        aria-label={t("window.minimize")}
        onClick={handleMinimize}
      >
        <svg width="10" height="10" viewBox="0 0 10 10" aria-hidden="true" shapeRendering="crispEdges">
          <path d="M 0,5.5 H 10" fill="none" stroke="currentColor" strokeWidth="1" />
        </svg>
      </button>
      <button
        type="button"
        className="win-control"
        tabIndex={-1}
        title={maxLabel}
        aria-label={maxLabel}
        onClick={handleToggleMaximize}
      >
        {maximized ? (
          <svg width="10" height="10" viewBox="0 0 10 10" aria-hidden="true">
            <rect x="0.5" y="2.5" width="7" height="7" rx="1" fill="none" stroke="currentColor" strokeWidth="1" />
            <path
              d="M 2.5,2.5 V 1.5 A 1,1 0 0 1 3.5,0.5 H 8.5 A 1,1 0 0 1 9.5,1.5 V 6.5 A 1,1 0 0 1 8.5,7.5 H 7.5"
              fill="none"
              stroke="currentColor"
              strokeWidth="1"
            />
          </svg>
        ) : (
          <svg width="10" height="10" viewBox="0 0 10 10" aria-hidden="true">
            <rect x="0.5" y="0.5" width="9" height="9" rx="1" fill="none" stroke="currentColor" strokeWidth="1" />
          </svg>
        )}
      </button>
      <button
        type="button"
        className="win-control close"
        tabIndex={-1}
        title={t("window.close")}
        aria-label={t("window.close")}
        onClick={handleClose}
      >
        <svg width="10" height="10" viewBox="0 0 10 10" aria-hidden="true" shapeRendering="geometricPrecision">
          <path
            d="M 0.5,0.5 L 9.5,9.5 M 9.5,0.5 L 0.5,9.5"
            fill="none"
            stroke="currentColor"
            strokeWidth="1.1"
            strokeLinecap="round"
          />
        </svg>
      </button>
    </div>
  );
}
