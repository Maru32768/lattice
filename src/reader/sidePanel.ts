import { useEffect } from "react";
import { useStore } from "zustand";
import { createStore, type StoreApi } from "zustand/vanilla";
import type { CompanionState, CompanionTab } from "../layout/layout.ts";

export type { CompanionTab };
export type CompanionSnapshot = CompanionState;

/** `seq`: the last jump to a summary's source that opened the summary, so a remount does not open it again. */
export interface Companion {
  open: boolean;
  tab: CompanionTab;
  seq: number;
}

const DEFAULT_COMPANION: Companion = { open: false, tab: "note", seq: 0 };

function initialCompanion(initial?: CompanionSnapshot): Companion {
  return initial ? { open: initial.open, tab: initial.tab, seq: 0 } : DEFAULT_COMPANION;
}

export interface CompanionStoreState {
  byTab: Readonly<Record<number, Companion>>;
  seed: (tabId: number, initial?: CompanionSnapshot) => void;
  toggle: (tabId: number, fallback?: CompanionSnapshot) => void;
  close: (tabId: number, fallback?: CompanionSnapshot) => void;
  show: (tabId: number, to: CompanionTab, fallback?: CompanionSnapshot) => void;
  toggleTab: (tabId: number, to: CompanionTab, fallback?: CompanionSnapshot) => void;
  showFor: (tabId: number, seq: number, to: CompanionTab, fallback?: CompanionSnapshot) => void;
  forget: (tabId: number) => void;
}

export type CompanionStore = StoreApi<CompanionStoreState>;

export function createCompanionStore(): CompanionStore {
  return createStore<CompanionStoreState>((set, get) => {
    const update = (tabId: number, fallback: CompanionSnapshot | undefined, fn: (cur: Companion, existed: boolean) => Companion | null) => {
      const { byTab } = get();
      const existed = Object.hasOwn(byTab, tabId);
      const cur = existed ? byTab[tabId]! : initialCompanion(fallback);
      const next = fn(cur, existed);
      if (!next) {
        return;
      }
      if (existed && next.open === cur.open && next.tab === cur.tab && next.seq === cur.seq) {
        return;
      }
      set({ byTab: { ...byTab, [tabId]: next } });
    };

    return {
      byTab: {},
      seed: (tabId, initial) => {
        const { byTab } = get();
        if (Object.hasOwn(byTab, tabId)) {
          return;
        }
        set({ byTab: { ...byTab, [tabId]: initialCompanion(initial) } });
      },
      toggle: (tabId, fallback) => update(tabId, fallback, (x) => ({ ...x, open: !x.open })),
      close: (tabId, fallback) => update(tabId, fallback, (x) => ({ ...x, open: false })),
      show: (tabId, to, fallback) => update(tabId, fallback, (x) => ({ ...x, open: true, tab: to })),
      toggleTab: (tabId, to, fallback) => update(tabId, fallback, (x) => (x.open && x.tab === to ? { ...x, open: false } : { ...x, open: true, tab: to })),
      showFor: (tabId, seq, to, fallback) => update(tabId, fallback, (x) => (seq > x.seq ? { open: true, tab: to, seq } : null)),
      forget: (tabId) => {
        const { byTab } = get();
        if (!Object.hasOwn(byTab, tabId)) {
          return;
        }
        const next: Record<number, Companion> = { ...byTab };
        delete next[tabId];
        set({ byTab: next });
      },
    };
  });
}

// The Reader unmounts when another tab is shown, and a page tab turns into a Reader: the companion outlives both here,
// by layout tab, so each pane keeps its own until the app restarts.
export const companionStore = createCompanionStore();

/** Whether `tabId` has mounted and recorded live companion state in this window. */
export function hasCompanion(tabId: number): boolean {
  return Object.hasOwn(companionStore.getState().byTab, tabId);
}

/** Returns the open companion panel of `tabId` for cross-window transfer; undefined when closed. */
export function companionOf(tabId: number): CompanionSnapshot | undefined {
  const c = companionStore.getState().byTab[tabId];
  return c?.open ? { open: true, tab: c.tab } : undefined;
}

/** Drops remembered companion state for a closed or transferred tab. */
export function forgetCompanion(tabId: number) {
  companionStore.getState().forget(tabId);
}

/** The companion of layout tab `tabId`, showing one of `tabs` (the first when its own is not among them). */
export function useCompanion(tabId: number, tabs: readonly CompanionTab[], initial?: CompanionSnapshot) {
  const stored = useStore(companionStore, (s) => s.byTab[tabId]);
  useEffect(() => {
    companionStore.getState().seed(tabId, initial);
  }, [tabId, initial]);
  const c = stored ?? (initial ? { open: initial.open, tab: initial.tab, seq: 0 } : DEFAULT_COMPANION);
  const tab = tabs.includes(c.tab) ? c.tab : tabs[0]!;
  const actions = companionStore.getState();
  return {
    open: c.open,
    tab,
    toggle: () => actions.toggle(tabId, initial),
    close: () => actions.close(tabId, initial),
    show: (to: CompanionTab) => actions.show(tabId, to, initial),
    /** Shows `to`, or closes the companion when it shows that already (a shortcut's second press). */
    toggleTab: (to: CompanionTab) => actions.toggleTab(tabId, to, initial),
    /** Shows `to` for a jump the companion has not answered yet. */
    showFor: (seq: number, to: CompanionTab) => actions.showFor(tabId, seq, to, initial),
  };
}
