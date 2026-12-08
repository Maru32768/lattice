// Pane and tab tree Zustand store (design-review §44 D3).
// Holds the window's `Workspace` outside React component state so selectors subscribe with stable
// references, no-op transitions emit no notifications, and imperative side effects (persistence,
// on-screen article priority, MCP screen context) attach via store subscriptions.
import { createStore, type StoreApi } from "zustand/vanilla";
import { activeTab, panes, type Workspace } from "./layout.ts";

export interface WorkspaceStoreState {
  layout: Workspace;
  setLayout: (next: Workspace | ((l: Workspace) => Workspace)) => void;
  reset: (next: Workspace) => void;
}

export type WorkspaceStore = StoreApi<WorkspaceStoreState>;

export function createWorkspaceStore(initial: Workspace): WorkspaceStore {
  return createStore<WorkspaceStoreState>((set, get) => ({
    layout: initial,
    setLayout: (next) => {
      const prev = get().layout;
      const updated = typeof next === "function" ? next(prev) : next;
      if (updated === prev) {
        return;
      }
      set({ layout: updated });
    },
    reset: (next) => {
      if (next === get().layout) {
        return;
      }
      set({ layout: next });
    },
  }));
}

/** Sorted unique article IDs currently visible as the active tab of any pane in `layout`. */
export function onScreenArticleIds(layout: Workspace): number[] {
  return [
    ...new Set(
      panes(layout.root).flatMap((p) => {
        const t = activeTab(p);
        return t?.kind === "reader" ? [t.articleId] : t?.kind === "page" && t.saved != null ? [t.saved] : [];
      }),
    ),
  ].sort((a, b) => a - b);
}

/**
 * Attaches non-React workspace subscriptions: layout persistence and on-screen article reporting.
 * Emits the initial snapshot immediately on attach and returns a cleanup function that unsubscribes.
 */
export function attachWorkspaceEffects(
  store: WorkspaceStore,
  effects: {
    onSave: (layout: Workspace) => void;
    onScreenChange: (ids: number[]) => void;
  },
): () => void {
  let lastOnScreenKey: string | null = null;
  const sync = (layout: Workspace) => {
    effects.onSave(layout);
    const ids = onScreenArticleIds(layout);
    const key = ids.join(",");
    if (key !== lastOnScreenKey) {
      lastOnScreenKey = key;
      effects.onScreenChange(ids);
    }
  };
  sync(store.getState().layout);
  return store.subscribe((state, prev) => {
    if (state.layout !== prev.layout) {
      sync(state.layout);
    }
  });
}
