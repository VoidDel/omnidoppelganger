import type { SessionItem } from "./types";

export interface SessionTreeNode {
  session: SessionItem;
  /** Depth from top-level visible ancestor: 0 = main/orphan, 1 = direct child, 2 = grandchild. */
  depth: number;
  /** Direct child ids present in the indexed set. */
  children: string[];
}

export interface SessionTreeIndex {
  byId: Map<string, SessionItem>;
  /** Direct children map (parentId -> child SessionItems in original list order). */
  childrenByParent: Map<string, SessionItem[]>;
  /** Depth of each session within the indexed set (0 for roots/orphans). */
  depthOf: Map<string, number>;
  /** Top-level ancestor id for each session (self if root). */
  rootOf: Map<string, string>;
  /** Ancestor chain from root down to direct parent (excluding self). */
  ancestorsOf: (id: string) => SessionItem[];
  /** All descendants in pre-order DFS with their exact depth. */
  descendantsOf: (id: string, opts?: { includeArchived?: boolean; activeId?: string | null }) => SessionTreeNode[];
  /** Aggregate descendant counts (total, active running/awaiting, archived). */
  statsOf: (id: string) => { total: number; visible: number; running: number; waiting: number; archived: number };
}

/**
 * Build a cycle-safe hierarchical index for sessions and their subagents (`parent` links).
 * Preserves input ordering among siblings.
 */
export function buildSessionTree(sessions: SessionItem[]): SessionTreeIndex {
  const byId = new Map<string, SessionItem>();
  for (const session of sessions) {
    byId.set(session.id, session);
  }

  const childrenByParent = new Map<string, SessionItem[]>();
  for (const session of sessions) {
    const parentId = session.parent;
    if (parentId && parentId !== session.id && byId.has(parentId)) {
      const list = childrenByParent.get(parentId);
      if (list) list.push(session);
      else childrenByParent.set(parentId, [session]);
    }
  }

  const depthOf = new Map<string, number>();
  const rootOf = new Map<string, string>();

  for (const session of sessions) {
    let depth = 0;
    let cur = session;
    const visited = new Set<string>([session.id]);
    while (cur.parent && byId.has(cur.parent) && !visited.has(cur.parent)) {
      visited.add(cur.parent);
      cur = byId.get(cur.parent)!;
      depth += 1;
    }
    depthOf.set(session.id, depth);
    rootOf.set(session.id, cur.id);
  }

  const ancestorsOf = (id: string): SessionItem[] => {
    const chain: SessionItem[] = [];
    const visited = new Set<string>([id]);
    let cur = byId.get(id);
    while (cur?.parent && byId.has(cur.parent) && !visited.has(cur.parent)) {
      visited.add(cur.parent);
      const parent = byId.get(cur.parent)!;
      chain.push(parent);
      cur = parent;
    }
    return chain.reverse();
  };

  const descendantsOf = (
    id: string,
    opts?: { includeArchived?: boolean; activeId?: string | null },
  ): SessionTreeNode[] => {
    const includeArchived = opts?.includeArchived ?? false;
    const activeId = opts?.activeId ?? null;
    const out: SessionTreeNode[] = [];
    const visited = new Set<string>([id]);

    const walk = (parentId: string, depth: number) => {
      const kids = childrenByParent.get(parentId);
      if (!kids) return;
      for (const child of kids) {
        if (visited.has(child.id)) continue;
        visited.add(child.id);
        const childKids = childrenByParent.get(child.id) ?? [];
        const hasVisibleDescendant =
          child.id === activeId ||
          child.status !== "idle" ||
          hasActiveOrUnarchived(child.id, activeId, includeArchived);
        if (!includeArchived && child.archived && !hasVisibleDescendant) {
          continue;
        }
        out.push({
          session: child,
          depth,
          children: childKids.map((k) => k.id),
        });
        walk(child.id, depth + 1);
      }
    };

    const hasActiveOrUnarchived = (startId: string, active: string | null, incArch: boolean): boolean => {
      const stack = [...(childrenByParent.get(startId) ?? [])];
      const seen = new Set<string>([startId]);
      while (stack.length > 0) {
        const node = stack.pop()!;
        if (seen.has(node.id)) continue;
        seen.add(node.id);
        if (node.id === active || node.status !== "idle" || incArch || !node.archived) return true;
        for (const next of childrenByParent.get(node.id) ?? []) stack.push(next);
      }
      return false;
    };

    walk(id, (depthOf.get(id) ?? 0) + 1);
    return out;
  };

  const statsOf = (id: string) => {
    const all = descendantsOf(id, { includeArchived: true });
    let running = 0;
    let waiting = 0;
    let archived = 0;
    for (const node of all) {
      if (node.session.status === "running") running += 1;
      else if (node.session.status === "waiting_approval") waiting += 1;
      if (node.session.archived) archived += 1;
    }
    return {
      total: all.length,
      visible: all.length - archived,
      running,
      waiting,
      archived,
    };
  };

  return {
    byId,
    childrenByParent,
    depthOf,
    rootOf,
    ancestorsOf,
    descendantsOf,
    statsOf,
  };
}
