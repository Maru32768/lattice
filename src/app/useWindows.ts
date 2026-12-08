import { useEffect, useEffectEvent, useState } from "react";
import { emitTo, listen } from "@tauri-apps/api/event";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { browser, tabDrag, windows } from "../api";
import { fireAndForget } from "../lib/fireAndForget";
import { allTabs, close, docOf, open, serialize, single, tabById, webviewKeys, type Doc, type Id, type Workspace, type Tab } from "../layout/layout";
import type { DropTarget } from "../layout/TabStrip";
import { TAB_DRAG_END, TAB_DRAG_TAKE, type Take } from "../layout/tabDrag";
import { HOST, IS_MAIN, STORAGE } from "./host";
import { draftOf } from "../chat/ChatPane";
import { MAIN, nextDocLabel, openWindows, storageKeys, toMain, toWindow, windowKey } from "./windows";

/** The tab as a `Doc` for another window: a conversation takes its unsent input along. */
function outgoing(t: Tab): Doc {
  const doc = docOf(t);
  return doc.kind === "research" ? { ...doc, draft: draftOf(t.id) || undefined } : doc;
}

/** This pop-out is done: its storage key goes first, so it is not restored at the next start. */
function closeWindow() {
  if (HOST.kind === "doc") {
    void toMain({ kind: "openDocs", label: HOST.label, docs: [] });
  }
  try {
    localStorage.removeItem(STORAGE);
  } catch {
    // Then it comes back at the next start, which is the lesser harm.
  }
  fireAndForget(windows.close());
}

/**
 * The windows (G52): tabs popped out to document windows or sent between them, and a pop-out closing. `layout` is this window's, `forgetPage`
 * lets a page tab leave with its webview.
 */
export function useWindows({
  layout,
  setLayout,
  forgetPage,
  fail,
}: {
  layout: Workspace;
  setLayout: (f: (l: Workspace) => Workspace) => void;
  forgetPage: (t: Tab) => void;
  fail: (e: unknown) => void;
}) {
  /** This window gave a dragged tab away: it stays open, even empty, until the drag ends, since the tab may come back. */
  const [kept, setKept] = useState(false);

  /** A new document window's label, its layout showing `doc` stored for it to load; null if it could not be stored. */
  function storeDocWindow(doc: Doc): string | null {
    const label = nextDocLabel(openWindows(storageKeys()));
    try {
      localStorage.setItem(windowKey(label), serialize(open(single(), doc, "new")));
    } catch (e) {
      fail(e);
      return null;
    }
    return label;
  }

  /** A new document window showing `doc`. False if it could not be stored. */
  function popOutDoc(doc: Doc): boolean {
    const label = storeDocWindow(doc);
    if (label) {
      windows.open(label).catch(fail);
    }
    return label != null;
  }

  /** The tab moves to a new document window; `drag`: torn off a strip, so the drag creates and places the window (design-review §26). */
  function popOutTab(tab: Id, drag = false) {
    const hit = tabById(layout, tab);
    const label = hit && storeDocWindow(outgoing(hit.tab));
    if (!hit || !label) {
      return;
    }
    (drag ? tabDrag.float(label) : windows.open(label)).catch(fail);
    forgetPage(hit.tab);
    setLayout((l) => close(l, tab));
    setKept(drag);
  }

  /** During a drag the tab goes to window `label`, which opens it at once (design-review §26). */
  function passTab(tab: Id, label: string, at?: DropTarget) {
    const hit = tabById(layout, tab);
    if (!hit) {
      return;
    }
    forgetPage(hit.tab);
    setLayout((l) => close(l, tab));
    setKept(true);
    const take: Take = { doc: outgoing(hit.tab), at };
    void emitTo(label, TAB_DRAG_TAKE, take);
  }

  /** The tab goes to window `label`: its focused pane, or the slot `at` it was dropped on. */
  function sendTab(tab: Id, label: string, at?: { pane: Id; index: number }) {
    const hit = tabById(layout, tab);
    if (!hit) {
      return;
    }
    forgetPage(hit.tab);
    setLayout((l) => close(l, tab));
    void toWindow(label, { kind: "open", docs: [outgoing(hit.tab)], at });
  }

  /** Document window: the tab goes back to the main window's focused pane. */
  const returnTab = (tab: Id) => sendTab(tab, MAIN);

  /** × or Alt+F4 on a pop-out: a document window's tabs close with it (メインウィンドウに戻す hands them back). */
  async function closeRequested() {
    // Closed before close_window, which would otherwise park them in main with no tab to show them.
    await Promise.all(webviewKeys(layout).map((k) => browser.close(k).catch(() => {})));
    closeWindow();
  }

  const onCloseRequested = useEffectEvent(closeRequested);
  useEffect(() => {
    if (IS_MAIN) {
      return;
    }
    const sub = getCurrentWindow().onCloseRequested((e) => {
      e.preventDefault();
      void onCloseRequested();
    });
    return () => void sub.then((f) => f());
  }, []);

  useEffect(() => {
    const sub = listen(TAB_DRAG_END, () => setKept(false));
    return () => void sub.then((f) => f());
  }, []);

  // A document window with nothing left closes (its last tab was closed or sent back), once no drag may bring a tab back.
  const empty = HOST.kind === "doc" && allTabs(layout).length === 0;
  useEffect(() => {
    if (empty && !kept) {
      closeWindow();
    }
  }, [empty, kept]);

  return { popOutDoc, popOutTab, passTab, sendTab, returnTab, closeRequested };
}
