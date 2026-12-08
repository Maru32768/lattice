import { useEffect, useEffectEvent, useRef, useState } from "react";
import { emitTo, listen } from "@tauri-apps/api/event";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { browser, tabDrag, windows } from "../api";
import { fireAndForget } from "../lib/fireAndForget";
import {
  allTabs,
  close,
  docFromTransfer,
  forgetSaved,
  open,
  serialize,
  single,
  tabById,
  transferOf,
  webviewKeys,
  type Doc,
  type Id,
  type Tab,
  type TabTransfer,
  type Workspace,
} from "../layout/layout";
import type { DropTarget } from "../layout/TabStrip";
import { TAB_DRAG_END, TAB_DRAG_TAKE, type Take } from "../layout/tabDrag";
import { HOST, IS_MAIN, STORAGE } from "./host";
import { draftOf, pendingOf } from "../chat/ChatPane";
import { companionOf, forgetCompanion, hasCompanion } from "../reader/sidePanel";
import {
  MAIN,
  TRANSFER_ACK,
  newTransferId,
  openWindows,
  storageKeys,
  toMain,
  toWindow,
  windowHandoffKey,
  windowKey,
  type TransferAck,
  type WindowHandoff,
} from "./windows";

const TRANSFER_ACK_TIMEOUT_MS = 5000;
const POPOUT_ACK_TIMEOUT_MS = 10000;

/** The tab as a cross-window transfer payload: includes draft, pending chat, open companion, and Reader language. */
function outgoing(t: Tab): TabTransfer {
  if (t.kind === "reader" || t.kind === "page") {
    return transferOf(t, hasCompanion(t.id) ? { companion: companionOf(t.id) } : undefined);
  }
  return transferOf(t, {
    draft: t.kind === "research" ? draftOf(t.id) || undefined : undefined,
    pending: t.kind === "research" ? pendingOf(t.id) : undefined,
  });
}

/** Stores a new document window's initial layout and optional one-shot transfer handoff; returns the serialized layout. */
function writeDocWindow(label: string, doc: Doc, handoff?: WindowHandoff): string {
  const serialized = serialize(open(single(), doc, "new"));
  localStorage.setItem(windowKey(label), serialized);
  if (handoff) {
    localStorage.setItem(windowHandoffKey(label), JSON.stringify(handoff));
  }
  return serialized;
}

/** Removes a failed or closed document window's storage entries (when `expected` is given, only if still owned by this write). */
function clearDocWindow(label: string, expected?: string) {
  const key = windowKey(label);
  try {
    if (expected !== undefined && localStorage.getItem(key) !== expected) {
      return;
    }
    forgetSaved(key);
    localStorage.removeItem(key);
    localStorage.removeItem(windowHandoffKey(label));
  } catch {
    // Blocked storage: nothing to clean up.
  }
}

interface AckWaiter {
  resolve: (result: "ok" | "rejected" | "timeout") => void;
  timer: number;
}

interface LateTransfer {
  tab: Id;
  snapshot: string;
  retryKey: string;
  drag: boolean;
}

/** Reserves a label, stores the layout + optional handoff, and opens or floats the new document window; rolls back on error. */
async function openNewDocWindow(
  doc: Doc,
  handoff: WindowHandoff | undefined,
  drag: boolean,
): Promise<{ ok: true; label: string; token: number; writtenLayout: string } | { ok: false; error: unknown }> {
  let reservation: { label: string; token: number } | null = null;
  let writtenLayout: string | undefined;
  try {
    reservation = await windows.reserveLabel(openWindows(storageKeys()));
    writtenLayout = writeDocWindow(reservation.label, doc, handoff);
    await (drag ? tabDrag.float(reservation.label) : windows.open(reservation.label));
    return { ok: true, label: reservation.label, token: reservation.token, writtenLayout };
  } catch (error) {
    if (reservation) {
      if (writtenLayout !== undefined) {
        clearDocWindow(reservation.label, writtenLayout);
      }
      fireAndForget(windows.releaseLabel(reservation.label, reservation.token));
    }
    return { ok: false, error };
  }
}

/** Sends a cross-window event and waits for its `TRANSFER_ACK`, distinguishing explicit rejection from timeout. */
async function sendWithAck(
  map: Map<string, AckWaiter>,
  transferId: string,
  timeoutMs: number,
  send: () => Promise<unknown>,
): Promise<{ status: "ok" | "rejected" | "timeout" | "send-error"; error: unknown }> {
  let resolveAck!: (result: "ok" | "rejected" | "timeout") => void;
  const ackPromise = new Promise<"ok" | "rejected" | "timeout">((resolve) => {
    resolveAck = resolve;
  });
  const timer = window.setTimeout(() => {
    if (map.delete(transferId)) {
      resolveAck("timeout");
    }
  }, timeoutMs);
  map.set(transferId, { resolve: resolveAck, timer });
  try {
    await send();
  } catch (error) {
    if (map.delete(transferId)) {
      window.clearTimeout(timer);
      resolveAck("rejected");
    }
    return { status: "send-error", error };
  }
  const status = await ackPromise;
  return { status, error: status === "ok" ? null : new Error("tab transfer was not acknowledged") };
}

/** This pop-out is done: its storage key goes first, so it is not restored at the next start. */
function closeWindow() {
  if (HOST.kind === "doc") {
    void toMain({ kind: "openDocs", label: HOST.label, docs: [] });
    clearDocWindow(HOST.label);
  } else {
    forgetSaved(STORAGE);
    try {
      localStorage.removeItem(STORAGE);
    } catch {
      // Then it comes back at the next start, which is the lesser harm.
    }
  }
  fireAndForget(windows.close());
}

/**
 * The windows (G52): tabs popped out to document windows or sent between them, and a pop-out closing. `layout` is this window's, `forgetPage`
 * lets a page tab leave with its webview.
 */
export function useWindows({
  layout,
  layoutRef,
  setLayout,
  forgetPage,
  fail,
}: {
  layout: Workspace;
  layoutRef: { current: Workspace };
  setLayout: (f: (l: Workspace) => Workspace) => void;
  forgetPage: (t: Tab) => void;
  fail: (e: unknown) => void;
}) {
  /** This window gave a dragged tab away: it stays open, even empty, until the drag ends, since the tab may come back. */
  const [kept, setKept] = useState(false);
  /** Tabs currently awaiting destination acknowledgement or new-window creation: guards against duplicate transfers. */
  const pendingTabs = useRef(new Set<Id>());
  /** Outstanding transfer acknowledgements keyed by `transferId`. */
  const awaitingAcks = useRef(new Map<string, AckWaiter>());
  /** Timed-out transfers still eligible to close the source tab cleanly if a late ack arrives. */
  const lateAcks = useRef(new Map<string, LateTransfer>());
  /** Stable transferId per `(tab, target, snapshot)` reused when retrying after a lost ack so destination dedup prevents duplicates. */
  const retryIds = useRef(new Map<string, string>());
  const me = getCurrentWindow().label;

  function finishAccepted(tab: Id, snapshot: string, retryKey: string, markKept: boolean) {
    retryIds.current.delete(retryKey);
    const current = tabById(layoutRef.current, tab)?.tab;
    if (!current) {
      return;
    }
    // Keep post-send edits (e.g. typed draft or navigation while waiting for ack) rather than silently discarding them.
    if (JSON.stringify(outgoing(current)) !== snapshot) {
      return;
    }
    forgetPage(current);
    forgetCompanion(tab);
    setLayout((l) => close(l, tab));
    if (markKept) {
      setKept(true);
    }
  }

  const onLateAck = useEffectEvent((transferId: string, ok: boolean) => {
    const late = lateAcks.current.get(transferId);
    if (!late) {
      return;
    }
    lateAcks.current.delete(transferId);
    if (ok) {
      finishAccepted(late.tab, late.snapshot, late.retryKey, late.drag);
    } else {
      retryIds.current.delete(late.retryKey);
    }
  });

  useEffect(() => {
    const map = awaitingAcks.current;
    const late = lateAcks.current;
    const sub = getCurrentWindow().listen<TransferAck>(TRANSFER_ACK, (e) => {
      const waiter = map.get(e.payload.transferId);
      if (waiter) {
        map.delete(e.payload.transferId);
        window.clearTimeout(waiter.timer);
        waiter.resolve(e.payload.ok ? "ok" : "rejected");
        return;
      }
      onLateAck(e.payload.transferId, e.payload.ok);
    });
    return () => {
      void sub.then((f) => f());
      for (const [, waiter] of map) {
        window.clearTimeout(waiter.timer);
        waiter.resolve("rejected");
      }
      map.clear();
      late.clear();
    };
  }, []);

  /** A new document window showing `doc`. Resolves false if reserving, storing, or opening failed. */
  async function popOutDoc(doc: Doc): Promise<boolean> {
    const res = await openNewDocWindow(doc, undefined, false);
    if (!res.ok) {
      fail(res.error);
      return false;
    }
    return true;
  }

  /** The tab moves to a new document window; waits for the new frontend's acknowledgement before dropping the source tab. */
  async function popOutTab(tab: Id, drag = false) {
    const hit = tabById(layoutRef.current, tab);
    if (!hit || pendingTabs.current.has(tab)) {
      return;
    }
    pendingTabs.current.add(tab);
    const transfer = outgoing(hit.tab);
    const snapshot = JSON.stringify(transfer);
    const retryKey = `${tab}:popout:${snapshot}`;
    const transferId = newTransferId();
    const opened = await sendWithAck(awaitingAcks.current, transferId, POPOUT_ACK_TIMEOUT_MS, async () => {
      const res = await openNewDocWindow(docFromTransfer(transfer), { transfer, transferId, from: me }, drag);
      if (!res.ok) {
        throw res.error;
      }
    });
    pendingTabs.current.delete(tab);
    if (opened.status === "ok") {
      finishAccepted(tab, snapshot, retryKey, drag);
      return;
    }
    if (opened.status === "timeout") {
      lateAcks.current.set(transferId, { tab, snapshot, retryKey, drag });
    }
    fail(opened.error);
  }

  /** During a drag the tab goes to window `label`, which opens it and acknowledges before this window drops it (design-review §26). */
  async function passTab(tab: Id, label: string, at?: DropTarget) {
    const hit = tabById(layoutRef.current, tab);
    if (!hit || pendingTabs.current.has(tab)) {
      return;
    }
    pendingTabs.current.add(tab);
    const transfer = outgoing(hit.tab);
    const snapshot = JSON.stringify(transfer);
    const retryKey = `${tab}:drag:${label}:${snapshot}`;
    const transferId = retryIds.current.get(retryKey) ?? newTransferId();
    retryIds.current.set(retryKey, transferId);
    const take: Take = { doc: transfer, at, transferId, from: me };
    const result = await sendWithAck(awaitingAcks.current, transferId, TRANSFER_ACK_TIMEOUT_MS, () => emitTo(label, TAB_DRAG_TAKE, take));
    pendingTabs.current.delete(tab);
    if (result.status === "ok") {
      finishAccepted(tab, snapshot, retryKey, true);
      return;
    }
    if (result.status === "timeout") {
      lateAcks.current.set(transferId, { tab, snapshot, retryKey, drag: true });
    } else {
      retryIds.current.delete(retryKey);
    }
  }

  /** The tab goes to window `label`: its focused pane, or the slot `at` it was dropped on; dropped here only after acknowledgement. */
  async function sendTab(tab: Id, label: string, at?: { pane: Id; index: number }) {
    const hit = tabById(layoutRef.current, tab);
    if (!hit || pendingTabs.current.has(tab)) {
      return;
    }
    pendingTabs.current.add(tab);
    const transfer = outgoing(hit.tab);
    const snapshot = JSON.stringify(transfer);
    const retryKey = `${tab}:send:${label}:${snapshot}`;
    const transferId = retryIds.current.get(retryKey) ?? newTransferId();
    retryIds.current.set(retryKey, transferId);
    const result = await sendWithAck(awaitingAcks.current, transferId, TRANSFER_ACK_TIMEOUT_MS, () =>
      toWindow(label, { kind: "open", docs: [transfer], at, transferId, from: me }),
    );
    pendingTabs.current.delete(tab);
    if (result.status === "ok") {
      finishAccepted(tab, snapshot, retryKey, false);
      return;
    }
    if (result.status === "timeout") {
      lateAcks.current.set(transferId, { tab, snapshot, retryKey, drag: false });
    } else {
      retryIds.current.delete(retryKey);
    }
    fail(result.error);
  }

  /** Document window: the tab goes back to the main window's focused pane. */
  const returnTab = (tab: Id) => void sendTab(tab, MAIN);

  /** × or Alt+F4 on a pop-out: a document window's tabs close with it (メインウィンドウに戻す hands them back). */
  async function closeRequested() {
    // Closed before close_window, which would otherwise park them in main with no tab to show them.
    await Promise.all(webviewKeys(layoutRef.current).map((k) => browser.close(k).catch(() => {})));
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
