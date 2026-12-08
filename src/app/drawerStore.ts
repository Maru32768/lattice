// Main-window drawer Zustand store (design-review §44 D3).
// Holds drawer hierarchy & pin state, scope, facets, grouping, search mode, list cursor, and chosen workbench.
// Pop-outs never mutate persistent drawer storage (`isMain: false`).
import { createStore, type StoreApi } from "zustand/vanilla";
import type { SearchKind } from "../api.ts";
import { DEFAULT_PLACE, NO_FACETS, activeDims, isFacets, loadDrawerPlace, saveDrawerPlace, scopeKey, type Facets, type Scope } from "../library/library.ts";
import type { DrawerLevel, SiteFocus } from "../library/ListDrawer";
import type { Grouping } from "../library/ListPane";
import { placeStore } from "../lib/places.ts";

export interface SearchRequest {
  query: string;
  kind: SearchKind;
}

const PINNED_KEY = "lattice.drawer.pinned";
const ACTIVE_WORKBENCH_KEY = "lattice.workbench";
const RECENT_SEARCHES_KEY = "lattice.recentSearches";

/** The facets last used in each scope on this device: choosing a scope shows them again, also after a restart. */
export const scopeFacets = placeStore<Facets>("lattice.scopeFacets", 100, isFacets);

export function loadDrawerPinned(): boolean {
  try {
    return localStorage.getItem(PINNED_KEY) !== "0";
  } catch {
    return true;
  }
}

export function saveDrawerPinned(on: boolean) {
  try {
    localStorage.setItem(PINNED_KEY, on ? "1" : "0");
  } catch {
    // Blocked storage: lasts until the window closes.
  }
}

export function loadStoredWorkbenchId(): number | null {
  try {
    const v = Number(localStorage.getItem(ACTIVE_WORKBENCH_KEY));
    return Number.isInteger(v) && v > 0 ? v : null;
  } catch {
    return null;
  }
}

export function loadRecentSearches(): string[] {
  try {
    const v: unknown = JSON.parse(localStorage.getItem(RECENT_SEARCHES_KEY) ?? "[]");
    return Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : [];
  } catch {
    return [];
  }
}

export interface DrawerState {
  isMain: boolean;
  pinned: boolean;
  drawerOpen: boolean;
  level: DrawerLevel;
  siteFocus: SiteFocus;
  scopeState: Scope;
  facetsKept: Facets;
  group: Grouping;
  pathShown: boolean;
  cursor: number | null;
  activeWorkbench: number | null;
  searchRequest: SearchRequest | "idle" | null;
  searchKind: SearchKind;
  searchHitSel: number;
  searchFocus: number;
  recentSearches: string[];

  setPinned: (on: boolean) => void;
  togglePinned: () => void;
  setDrawerOpen: (next: boolean | ((open: boolean) => boolean)) => void;
  showDrawer: (level?: DrawerLevel) => void;
  showSite: (focus: SiteFocus) => void;
  leaveOverlay: () => void;
  setLevel: (level: DrawerLevel) => void;
  setSiteFocus: (focus: SiteFocus) => void;
  setScopeState: (scope: Scope) => void;
  setFacets: (next: Facets | ((prev: Facets) => Facets)) => void;
  setGroup: (group: Grouping) => void;
  setPathShown: (shown: boolean) => void;
  setCursor: (cursor: number | null) => void;
  setActiveWorkbench: (id: number | null) => void;
  resetPlace: () => void;
  startSearch: (query: string) => void;
  enterSearch: () => void;
  exitSearch: () => void;
  setSearchKind: (kind: SearchKind) => void;
  setSearchHitSel: (next: number | ((prev: number) => number)) => void;
}

export type DrawerStore = StoreApi<DrawerState>;

export function facetsOfScope(s: Scope, isMain: boolean): Facets {
  return isMain ? (scopeFacets.get(scopeKey(s)) ?? NO_FACETS) : NO_FACETS;
}

export function createDrawerStore(isMain: boolean): DrawerStore {
  const savedPlace = (isMain ? loadDrawerPlace() : null) ?? DEFAULT_PLACE;
  const pinned = loadDrawerPinned();
  return createStore<DrawerState>((set, get) => ({
    isMain,
    pinned,
    drawerOpen: pinned,
    level: savedPlace.level,
    siteFocus: savedPlace.site,
    scopeState: savedPlace.scope,
    facetsKept: facetsOfScope(savedPlace.scope, isMain),
    group: "none",
    pathShown: false,
    cursor: null,
    activeWorkbench: isMain ? loadStoredWorkbenchId() : null,
    searchRequest: null,
    searchKind: "all",
    searchHitSel: 0,
    searchFocus: 0,
    recentSearches: isMain ? loadRecentSearches() : [],

    setPinned: (on) => {
      if (get().pinned === on) {
        return;
      }
      set({ pinned: on });
    },
    togglePinned: () => {
      const next = !get().pinned;
      set({ pinned: next });
    },
    setDrawerOpen: (next) => {
      const prev = get().drawerOpen;
      const value = typeof next === "function" ? next(prev) : next;
      if (value === prev) {
        return;
      }
      set({ drawerOpen: value });
    },
    showDrawer: (level) => {
      const cur = get();
      const nextLevel = level ?? cur.level;
      if (cur.drawerOpen && cur.level === nextLevel) {
        return;
      }
      set({ drawerOpen: true, level: nextLevel });
    },
    showSite: (focus) => {
      const cur = get();
      if (cur.siteFocus === focus && cur.drawerOpen && cur.level === "sites") {
        return;
      }
      set({ siteFocus: focus, drawerOpen: true, level: "sites" });
    },
    leaveOverlay: () => {
      const cur = get();
      if (!cur.pinned && cur.drawerOpen) {
        set({ drawerOpen: false });
      }
    },
    setLevel: (level) => {
      if (get().level === level) {
        return;
      }
      set({ level });
    },
    setSiteFocus: (siteFocus) => {
      if (get().siteFocus === siteFocus) {
        return;
      }
      set({ siteFocus });
    },
    setScopeState: (scopeState) => {
      if (get().scopeState === scopeState) {
        return;
      }
      set({ scopeState });
    },
    setFacets: (next) => {
      const prev = get().facetsKept;
      const value = typeof next === "function" ? next(prev) : next;
      if (value === prev) {
        return;
      }
      set({ facetsKept: value });
    },
    setGroup: (group) => {
      if (get().group === group) {
        return;
      }
      set({ group });
    },
    setPathShown: (pathShown) => {
      if (get().pathShown === pathShown) {
        return;
      }
      set({ pathShown });
    },
    setCursor: (cursor) => {
      if (get().cursor === cursor) {
        return;
      }
      set({ cursor });
    },
    setActiveWorkbench: (activeWorkbench) => {
      if (get().activeWorkbench === activeWorkbench) {
        return;
      }
      set({ activeWorkbench });
    },
    resetPlace: () => {
      const main = get().isMain;
      set({
        scopeState: DEFAULT_PLACE.scope,
        facetsKept: facetsOfScope(DEFAULT_PLACE.scope, main),
        level: DEFAULT_PLACE.level,
        siteFocus: DEFAULT_PLACE.site,
      });
    },
    startSearch: (query) => {
      const cur = get();
      const recentSearches = [query, ...cur.recentSearches.filter((x) => x !== query)].slice(0, 5);
      set({
        searchHitSel: 0,
        searchRequest: { query, kind: cur.searchKind },
        recentSearches,
      });
    },
    enterSearch: () => {
      const cur = get();
      set({
        searchRequest: cur.searchRequest ?? "idle",
        searchFocus: cur.searchFocus + 1,
      });
    },
    exitSearch: () => {
      if (get().searchRequest === null) {
        return;
      }
      set({ searchRequest: null });
    },
    setSearchKind: (searchKind) => {
      const cur = get();
      const searchRequest = cur.searchRequest && cur.searchRequest !== "idle" ? { ...cur.searchRequest, kind: searchKind } : cur.searchRequest;
      set({ searchKind, searchHitSel: 0, searchRequest });
    },
    setSearchHitSel: (next) => {
      const prev = get().searchHitSel;
      const value = typeof next === "function" ? next(prev) : next;
      if (value === prev) {
        return;
      }
      set({ searchHitSel: value });
    },
  }));
}

/** Subscribes main-window drawer persistence (pin, drawer place, recent searches, scope facets) outside React effects. */
export function attachDrawerPersistence(store: DrawerStore): () => void {
  return store.subscribe((state, prev) => {
    if (!state.isMain) {
      return;
    }
    if (state.pinned !== prev.pinned) {
      saveDrawerPinned(state.pinned);
    }
    if (state.scopeState !== prev.scopeState || state.level !== prev.level || state.siteFocus !== prev.siteFocus) {
      saveDrawerPlace({ scope: state.scopeState, level: state.level, site: state.siteFocus === "new" ? null : state.siteFocus });
    }
    if (state.recentSearches !== prev.recentSearches) {
      try {
        localStorage.setItem(RECENT_SEARCHES_KEY, JSON.stringify(state.recentSearches));
      } catch {
        // Blocked storage: recent searches are simply not kept.
      }
    }
    if (state.activeWorkbench !== prev.activeWorkbench && state.activeWorkbench != null) {
      try {
        localStorage.setItem(ACTIVE_WORKBENCH_KEY, String(state.activeWorkbench));
      } catch {
        // Blocked storage: the scratch desk comes back after a restart.
      }
    }
  });
}

/** Saves active facets for `scope` when running in the main window. */
export function persistScopeFacets(scope: Scope, facets: Facets, isMain: boolean) {
  if (!isMain) {
    return;
  }
  scopeFacets.set(scopeKey(scope), activeDims(facets).length > 0 ? facets : null);
}
