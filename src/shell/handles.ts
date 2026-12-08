// Typed imperative handles for mounted tabs and the drawer search input (design-review §44 D5).
// Replaces DOM-action sequence-number props (`saveWordSeq`, `groupRequest`, `focusSeq`, `editAt`)
// so focus/selection/popover actions call the mounted surface directly without React state + effect relays.
import type { Id } from "../layout/layout.ts";

export interface ReaderHandle {
  saveWord: () => void;
  openGroupPicker: () => void;
}

export interface UrlBarHandle {
  focusAndSelect: () => void;
}

export interface DrawerSearchHandle {
  /** Attempts to focus and select the search input; returns false if hidden (e.g. under zoom) so focus retries after commit. */
  focusAndSelect: () => boolean;
}

export interface HandleRegistry {
  registerReader: (tabId: Id, handle: ReaderHandle) => () => void;
  reader: (tabId: Id) => ReaderHandle | undefined;
  registerUrlBar: (tabId: Id, handle: UrlBarHandle) => () => void;
  urlBar: (tabId: Id) => UrlBarHandle | undefined;
  registerDrawerSearch: (handle: DrawerSearchHandle) => () => void;
  focusDrawerSearch: () => void;
  flushDrawerSearchFocus: () => void;
}

export function createHandleRegistry(): HandleRegistry {
  const readers = new Map<Id, ReaderHandle>();
  const urlBars = new Map<Id, UrlBarHandle>();
  let drawerSearch: DrawerSearchHandle | null = null;
  let pendingDrawerFocus = false;

  return {
    registerReader: (tabId, handle) => {
      readers.set(tabId, handle);
      return () => {
        if (readers.get(tabId) === handle) {
          readers.delete(tabId);
        }
      };
    },
    reader: (tabId) => readers.get(tabId),

    registerUrlBar: (tabId, handle) => {
      urlBars.set(tabId, handle);
      return () => {
        if (urlBars.get(tabId) === handle) {
          urlBars.delete(tabId);
        }
      };
    },
    urlBar: (tabId) => urlBars.get(tabId),

    registerDrawerSearch: (handle) => {
      drawerSearch = handle;
      if (pendingDrawerFocus && handle.focusAndSelect()) {
        pendingDrawerFocus = false;
      }
      return () => {
        if (drawerSearch === handle) {
          drawerSearch = null;
        }
      };
    },
    focusDrawerSearch: () => {
      if (drawerSearch?.focusAndSelect()) {
        pendingDrawerFocus = false;
      } else {
        pendingDrawerFocus = true;
      }
    },
    flushDrawerSearchFocus: () => {
      if (pendingDrawerFocus && drawerSearch?.focusAndSelect()) {
        pendingDrawerFocus = false;
      }
    },
  };
}

export const tabHandles = createHandleRegistry();
