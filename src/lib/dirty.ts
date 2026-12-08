import { createContext, useContext, useEffect, useRef } from "react";

/** The layout tab ID currently rendered: forms inside a management tab report unsaved edits to it. */
export const TabIdContext = createContext<number | null>(null);

const dirtyByTab = new Map<number, Set<symbol>>();

export function markDirty(tabId: number, token: symbol) {
  let set = dirtyByTab.get(tabId);
  if (!set) {
    set = new Set();
    dirtyByTab.set(tabId, set);
  }
  set.add(token);
}

export function clearDirty(tabId: number, token: symbol) {
  const set = dirtyByTab.get(tabId);
  if (!set) {
    return;
  }
  set.delete(token);
  if (set.size === 0) {
    dirtyByTab.delete(tabId);
  }
}

export function isTabDirty(tabId: number): boolean {
  return (dirtyByTab.get(tabId)?.size ?? 0) > 0;
}

/** Marks the enclosing tab as holding unsaved changes while `dirty` is true. */
export function useDirty(dirty: boolean) {
  const tabId = useContext(TabIdContext);
  const token = useRef<symbol | null>(null);
  useEffect(() => {
    if (tabId == null) {
      return;
    }
    if (!token.current) {
      token.current = Symbol();
    }
    const id = token.current;
    if (dirty) {
      markDirty(tabId, id);
    } else {
      clearDirty(tabId, id);
    }
    return () => clearDirty(tabId, id);
  }, [tabId, dirty]);
}
