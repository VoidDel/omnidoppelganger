export type StudioPaneMode = "split" | "preview" | "runtime" | "board";

export interface ExtraStudioPane {
  id: string;
  mode: StudioPaneMode;
  targetId: string;
}

const MAX_EXTRA_PANES = 2; // Primary Studio slot + up to 2 extra slots = 3 side panes (+ main chat = 4 total).

export function loadExtraPanes(workspace: string): ExtraStudioPane[] {
  try {
    const raw = localStorage.getItem(`odg.studio.panes.${workspace}`);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed
      .filter(
        (p): p is ExtraStudioPane =>
          typeof p === "object" &&
          p !== null &&
          typeof p.id === "string" &&
          (p.mode === "split" || p.mode === "preview" || p.mode === "runtime" || p.mode === "board") &&
          typeof p.targetId === "string",
      )
      .slice(0, MAX_EXTRA_PANES);
  } catch {
    return [];
  }
}

export function saveExtraPanes(workspace: string, panes: ExtraStudioPane[]): void {
  try {
    const key = `odg.studio.panes.${workspace}`;
    if (panes.length === 0) localStorage.removeItem(key);
    else localStorage.setItem(key, JSON.stringify(panes.slice(0, MAX_EXTRA_PANES)));
  } catch {
    // Ignore storage errors in private mode.
  }
}

export function canAddExtraPane(panes: ExtraStudioPane[]): boolean {
  return panes.length < MAX_EXTRA_PANES;
}
