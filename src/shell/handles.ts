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
  focusAndSelect: () => void;
}

export interface HandleRegistry {
  registerReader: (tabId: Id, handle: ReaderHandle) => () => void;
  reader: (tabId: Id) => ReaderHandle | undefined;
  registerUrlBar: (tabId: Id, handle: UrlBarHandle) => () => void;
  urlBar: (tabId: Id) => UrlBarHandle | undefined;
  registerDrawerSearch: (handle: DrawerSearchHandle) => () => void;
  focusDrawerSearch: () => void;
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
      if (pendingDrawerFocus) {
        pendingDrawerFocus = false;
        handle.focusAndSelect();
      }
      return () => {
        if (drawerSearch === handle) {
          drawerSearch = null;
        }
      };
    },
    focusDrawerSearch: () => {
      if (drawerSearch) {
        pendingDrawerFocus = false;
        drawerSearch.focusAndSelect();
      } else {
        pendingDrawerFocus = true;
      }
    },
  };
}

export const tabHandles = createHandleRegistry();
