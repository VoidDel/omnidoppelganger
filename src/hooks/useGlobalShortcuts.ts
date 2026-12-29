import { getCurrentWindow } from "@tauri-apps/api/window";
import { type Dispatch, type SetStateAction, useEffect, useRef, useState } from "react";
import { SIDEBAR_WIDTH, fitSidebar } from "../components/Sidebar";
import { PANEL_WIDTH, fitPanel } from "../components/SidePanel";
import type { Settings } from "../lib/types";

const PANEL_KEY = "odg.panel";
const SIDEBAR_KEY = "odg.sidebar";

export function useSidebar() {
  const [sidebar, setSidebar] = useState<{ width: number; hidden: boolean }>(() => {
    try {
      const kept = JSON.parse(localStorage.getItem(SIDEBAR_KEY) ?? "{}");
      return {
        width: typeof kept.width === "number" ? fitSidebar(kept.width) : SIDEBAR_WIDTH.initial,
        hidden: kept.hidden === true,
      };
    } catch {
      return { width: SIDEBAR_WIDTH.initial, hidden: false };
    }
  });
  useEffect(() => {
    try {
      localStorage.setItem(SIDEBAR_KEY, JSON.stringify(sidebar));
    } catch {
      // Ignore storage errors
    }
  }, [sidebar]);
  return [sidebar, setSidebar] as const;
}

export function useCompactLayout() {
  const [compact, setCompact] = useState(
    () => typeof window !== "undefined" && typeof window.matchMedia === "function" && window.matchMedia("(max-width: 1100px)").matches,
  );
  useEffect(() => {
    if (typeof window === "undefined" || typeof window.matchMedia !== "function") return;
    const media = window.matchMedia("(max-width: 1100px)");
    const sync = () => setCompact(media.matches);
    sync();
    media.addEventListener("change", sync);
    return () => media.removeEventListener("change", sync);
  }, []);
  return compact;
}

export function usePanel(workspace?: string) {
  const key = workspace ? PANEL_KEY + "." + workspace : PANEL_KEY;
  const load = () => {
    try {
      const kept = JSON.parse(localStorage.getItem(key) ?? localStorage.getItem(PANEL_KEY) ?? "{}");
      return { width: typeof kept.width === "number" ? fitPanel(kept.width) : PANEL_WIDTH.initial,
        hidden: kept.hidden === true, pinned: kept.pinned === true };
    } catch { return { width: PANEL_WIDTH.initial, hidden: false, pinned: false }; }
  };
  const [scope, setScope] = useState(key);
  const [panel, setPanel] = useState(load);
  if (key !== scope) {
    setScope(key);
    setPanel(load());
  }
  useEffect(() => {
    try { localStorage.setItem(scope, JSON.stringify(panel)); } catch { /* private mode */ }
  }, [scope, panel]);
  return [panel, setPanel] as const;
}

const pressed = { x: 0, y: 0 };
if (typeof window !== "undefined") {
  window.addEventListener("pointerdown", (event) => Object.assign(pressed, { x: event.clientX, y: event.clientY }), true);
  if ("__TAURI_INTERNALS__" in window) {
    const plat = navigator.platform || navigator.userAgent;
    if (/Mac/i.test(plat)) {
      document.documentElement.dataset.macosOverlay = "true";
    } else if (/Win/i.test(plat)) {
      document.documentElement.dataset.winOverlay = "true";
    }
  }
}

function setTheme(next: "light" | "dark", palette: string | null, uiStyle: "modern" | "talisman", spread: boolean) {
  const root = document.documentElement;
  const currentPalette = root.dataset.palette ?? null;
  const currentStyle = root.dataset.uiStyle ?? "modern";
  if (root.dataset.theme === next && currentPalette === palette && currentStyle === uiStyle) return;
  const still = typeof window.matchMedia === "function" && window.matchMedia("(prefers-reduced-motion: reduce)").matches;
  const swap = () => {
    root.dataset.theme = next;
    root.dataset.uiStyle = uiStyle;
    if (palette) {
      root.dataset.palette = palette;
    } else {
      delete root.dataset.palette;
    }
  };
  if (!spread || still || !("startViewTransition" in document)) return swap();
  const x = pressed.x || window.innerWidth - 40;
  const y = pressed.y || 40;
  const reach = Math.hypot(Math.max(x, window.innerWidth - x), Math.max(y, window.innerHeight - y));
  root.style.setProperty("--spread-x", `${x}px`);
  root.style.setProperty("--spread-y", `${y}px`);
  root.style.setProperty("--spread-r", `${reach}px`);
  (document as Document & { startViewTransition: (update: () => void) => unknown }).startViewTransition(swap);
}

export function useTheme(
  theme: Settings["theme"] | undefined,
  lightTheme?: Settings["light_theme"],
  darkTheme?: Settings["dark_theme"],
  uiStyle?: Settings["ui_style"],
) {
  const read = useRef(false);
  useEffect(() => {
    if (typeof window === "undefined" || typeof window.matchMedia !== "function") return;
    const system = window.matchMedia("(prefers-color-scheme: dark)");
    const resolvedStyle: "modern" | "talisman" = uiStyle === "talisman" ? "talisman" : "modern";
    const apply = (spread: boolean) => {
      const isDark = theme === "dark" || (theme !== "light" && system.matches);
      if (isDark) {
        const darkPalette = darkTheme && darkTheme !== "midnight" ? darkTheme : null;
        setTheme("dark", darkPalette, resolvedStyle, spread);
      } else {
        const lightPalette = lightTheme && lightTheme !== "aurora" ? lightTheme : null;
        setTheme("light", lightPalette, resolvedStyle, spread);
      }
      if ("__TAURI_INTERNALS__" in window) {
        const nativeTheme = theme === "light" || theme === "dark" ? theme : null;
        void getCurrentWindow().setTheme(nativeTheme).catch(() => undefined);
      }
    };
    apply(read.current);
    if (theme !== undefined) read.current = true;
    const follow = () => apply(true);
    system.addEventListener("change", follow);
    return () => system.removeEventListener("change", follow);
  }, [theme, lightTheme, darkTheme, uiStyle]);
}

export interface UseGlobalShortcutsOptions {
  inChat: boolean;
  isProjectSession: boolean;
  hasActive: boolean;
  compactLayout: boolean;
  drawerOpen: boolean;
  setDrawerOpen: Dispatch<SetStateAction<boolean>>;
  setJumping: Dispatch<SetStateAction<"all" | "files" | null>>;
  setSidebar: Dispatch<SetStateAction<{ width: number; hidden: boolean }>>;
  summonTerminal: () => void;
  summonBoard?: () => void;
}

export function useGlobalShortcuts({
  inChat,
  isProjectSession,
  hasActive,
  compactLayout,
  drawerOpen,
  setDrawerOpen,
  setJumping,
  setSidebar,
  summonTerminal,
  summonBoard,
}: UseGlobalShortcutsOptions) {
  const shortcutContext = useRef({ inChat, isProjectSession, hasActive, compactLayout, drawerOpen });
  shortcutContext.current = { inChat, isProjectSession, hasActive, compactLayout, drawerOpen };

  useEffect(() => {
    const key = (event: KeyboardEvent) => {
      if (
        event.key === "Escape" &&
        !event.defaultPrevented &&
        shortcutContext.current.compactLayout &&
        shortcutContext.current.drawerOpen &&
        !document.querySelector("dialog[open], .slash-menu, [role='menu'], .confirm-bubble, .combo-list") &&
        !(event.target instanceof HTMLElement && event.target.closest(".xterm"))
      ) {
        event.preventDefault();
        setDrawerOpen(false);
        return;
      }
      const mod = event.ctrlKey || event.metaKey;
      const lower = event.key.toLowerCase();
      if (mod && !event.altKey && lower === "k") {
        event.preventDefault();
        if (document.querySelector("dialog[open]:not(.jump)")) return;
        setJumping((cur) => (cur === "all" ? null : "all"));
        return;
      }
      if (mod && !event.altKey && lower === "p" && shortcutContext.current.isProjectSession) {
        event.preventDefault();
        if (document.querySelector("dialog[open]:not(.jump)")) return;
        setJumping((cur) => (cur === "files" ? null : "files"));
        return;
      }
      if (mod && !event.altKey && !event.shiftKey && lower === "b") {
        event.preventDefault();
        setSidebar((cur) => ({ ...cur, hidden: !cur.hidden }));
        return;
      }
      if (mod && !event.altKey && event.shiftKey && lower === "b" && shortcutContext.current.isProjectSession) {
        event.preventDefault();
        summonBoard?.();
        return;
      }
      if (
        shortcutContext.current.hasActive &&
        ((mod && !event.altKey && lower === "j") || (event.ctrlKey && !event.altKey && event.key === "`"))
      ) {
        event.preventDefault();
        summonTerminal();
      }
    };
    window.addEventListener("keydown", key);
    return () => window.removeEventListener("keydown", key);
  }, [setDrawerOpen, setJumping, setSidebar, summonTerminal, summonBoard]);
}
