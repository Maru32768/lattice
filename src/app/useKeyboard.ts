import { useEffect, useEffectEvent, useRef, useState } from "react";
import { flushSync } from "react-dom";
import { listen } from "@tauri-apps/api/event";
import { getCurrentWebview } from "@tauri-apps/api/webview";
import { browser } from "../api";
import { fireAndForget } from "../lib/fireAndForget";
import { getBindings, useBindings } from "../lib/keys";
import { IDLE, actionFor, chordFrom, keyOf, pageKeys, passesOn, scopeOf, stepKeys, type ActionId, type KeyScope, type KeySeq } from "../lib/keymap";
import { focusPane, isPaneMove, paneAfter, paneOf, type PaneMove } from "../layout/panes";
import { activeTab, focus as focusLayout, focusedPane, pageByKey, tabById, unzoom, type Id, type Workspace } from "../layout/layout";
import { openOverlays, pageClickable } from "../ui/Popover";
import { vimBridge } from "../vim/vim";
import { IS_MAIN } from "./host";
import { workspaceStore } from "./workspace";

/** Shortcuts that, pressed in the page, open something in the app: the page's webview gives up the keyboard. */
const LEAVES_PAGE = new Set<ActionId>(["palette", "command", "keyHelp", "newTab", "tabList", "switchWorkbench", "popOut", "paneNumbers", "copyUrl"]);
/** What has a right-click menu: list rows, document tabs (H3), and the navigation's groups, folders and feeds. */
export const MENU_TARGETS = ".row[data-id], [role='tab'][data-tab], [data-folder], [data-group], [data-feed]";
/** Showing the hint covers a page's webview, which would flash on every `gg`: which-key's delay. */
const HINT_MS = 400;
/** How long after the app gives a page the keyboard a focus event from that page is this, not a click. */
const KEYED_MS = 500;
/** CodeMirror's root, which is only ever there for a Vim editor. */
const EDITOR = ".cm-editor";

type SetLayout = (f: (l: Workspace) => Workspace) => void;

export const focusApp = () =>
  getCurrentWebview()
    .setFocus()
    .catch(() => {});

const focusedDoc = () => document.querySelector<HTMLElement>(".dpane.focused");
const paneById = (id: number) => document.querySelector<HTMLElement>(`[data-pane-id='${id}']`);

/** The page pane `p` shows, by its webview's key. */
const pageIn = (p: Element | null) => p?.querySelector<HTMLElement>("[data-page-key]")?.dataset.pageKey;

/**
 * Which pane has the keyboard: the one focus was moved to (outlined until the pointer is used), and
 * the one it or the pointer was in last. A click in a document pane, or in a page, focuses that
 * pane: the next document opens there.
 */
export function usePaneFocus(layout: Workspace, setLayout: SetLayout) {
  const [kbPane, setKbPane] = useState<string | null>(null);
  const lastPane = useRef<HTMLElement | null>(null);
  /** The page `focusPage` gave the keyboard to, and until when. WebView2 can send two focus events for that, or none if the page had the focus. */
  const keyedPage = useRef<{ tab: string; until: number } | null>(null);
  useEffect(() => {
    const focusin = (e: FocusEvent) => {
      const p = paneOf(e.target as Element);
      if (p) {
        lastPane.current = p;
      }
      setKbPane((k) => k && (p?.dataset.pane ?? null));
    };
    const pointer = (e: PointerEvent) => {
      setKbPane(null);
      const p = paneOf(e.target as Element);
      lastPane.current = p;
      if (p?.dataset.paneId) {
        setLayout((l) => focusLayout(l, Number(p.dataset.paneId)));
      }
    };
    window.addEventListener("focusin", focusin);
    window.addEventListener("pointerdown", pointer, true);
    return () => {
      window.removeEventListener("focusin", focusin);
      window.removeEventListener("pointerdown", pointer, true);
    };
  }, [setLayout]);

  const onPageFocus = useEffectEvent((tab: string) => {
    // The click never reached this document: replay it as a press outside every open menu and
    // popover (Radix dismisses a left press on its click). Not for a page under an overlay: hiding
    // it behind its still gives it the focus too, which would close the menu that hid it. Nor when
    // the keys moved here: no click, and the pane keeps its outline.
    const keyed = keyedPage.current?.tab === tab && performance.now() < keyedPage.current.until;
    if (!keyed && pageClickable(tab)) {
      document.body.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true }));
      document.body.click();
    }
    const t = pageByKey(layout, tab);
    const hit = t && tabById(layout, t.id);
    // A page out of sight under the zoom can get the focus as one hidden behind its still does: the user chose nothing.
    if (!hit || (layout.zoomed != null && layout.zoomed !== hit.pane.id)) {
      return;
    }
    setLayout((l) => focusLayout(l, hit.pane.id));
    if (!keyed) {
      setKbPane(null);
    }
    lastPane.current = paneById(hit.pane.id);
  });
  useEffect(() => {
    const sub = listen<{ tab: string }>("browser-focus", (e) => onPageFocus(e.payload.tab));
    return () => void sub.then((f) => f());
  }, []);

  /**
   * The pane the keyboard is in: the one with DOM focus, else the last it or the pointer was in,
   * while that is still on screen. A document pane stands for the documents: whichever is focused by
   * now, as a split or a close moves that.
   */
  const keyPane = () => {
    const last = lastPane.current;
    return paneOf(document.activeElement) ?? (last?.dataset.paneId ? focusedDoc() : last?.isConnected ? last : null);
  };
  const setLastPane = (p: HTMLElement | null) => {
    lastPane.current = p;
  };

  /** The keyboard goes to the page `tab`; what the app focused last is stale from here on. */
  const focusPage = (tab: string) => {
    lastPane.current = focusedDoc();
    keyedPage.current = { tab, until: performance.now() + KEYED_MS };
    (document.activeElement as HTMLElement | null)?.blur();
    fireAndForget(browser.focus(tab));
  };

  /** The keyboard goes into pane `p`, whichever kind it is; a document pane also takes the focus. */
  const enterPane = (p: HTMLElement) => {
    const page = pageIn(p);
    if (page) {
      focusPage(page);
    } else {
      focusPane(p);
    }
    setKbPane(p.dataset.pane!);
    if (p.dataset.paneId) {
      setLayout((l) => focusLayout(l, Number(p.dataset.paneId)));
    }
  };

  /** The focus goes to document pane `id` and the keyboard with it: from a document, `followDoc` takes it along once that pane is on screen. */
  const enterDoc = (id: number) => {
    const p = paneById(id);
    if (p && keyPane()?.dataset.pane !== "doc") {
      enterPane(p);
    } else {
      setLayout((l) => focusLayout(l, id));
    }
  };

  /**
   * The keyboard goes to what document pane `id` shows (a page by its webview's key, else the app's
   * own document): for when a key or a closing overlay changed that. Only from the document: a list
   * that opens articles keeps its cursor, and a field or a tab in that pane keeps what it has.
   */
  const followDoc = (id: number, shown: string | number | undefined) => {
    const active = document.activeElement as HTMLElement;
    const pane = paneById(id);
    if (keyPane()?.dataset.pane !== "doc" || (active !== document.body && pane?.contains(active))) {
      return;
    }
    if (typeof shown === "string") {
      return focusPage(shown);
    }
    active.blur();
    void focusApp();
    pane?.querySelector<HTMLElement>(".doc-scroll")?.focus();
  };

  return { kbPane, setKbPane, keyPane, setLastPane, focusPage, enterPane, enterDoc, followDoc };
}

/**
 * The key sequence under way (`stepKeys`'s state), and the hint for a chord's first key, which shows
 * after a moment so a quick `gg` never draws it. A pointer press ends the sequence.
 */
export function useKeySeq() {
  const seq = useRef(IDLE);
  const [hint, setHint] = useState<{ first: string; scope: KeyScope } | null>(null);
  const timer = useRef(0);
  const track = (next: KeySeq, scope: KeyScope = "list", onHint?: () => void) => {
    seq.current = next;
    clearTimeout(timer.current);
    setHint(null);
    const first = next.first;
    if (first) {
      timer.current = window.setTimeout(() => {
        setHint({ first, scope });
        onHint?.();
      }, HINT_MS);
    }
  };
  const onPointer = useEffectEvent(() => track(IDLE));
  useEffect(() => {
    const press = () => onPointer();
    window.addEventListener("pointerdown", press, true);
    return () => window.removeEventListener("pointerdown", press, true);
  }, []);
  return { seq, hint, track };
}

export type ActionHandlers = Record<Exclude<ActionId, PaneMove>, (count: number, sequence: string, tabId?: Id) => void>;

/**
 * The app's shortcuts: keys pressed in the app, and the ones a page's overlay forwards. A key runs
 * its action unless a field, an open overlay or a control owns it. Also sends the page overlay the
 * bindings it reads. Returns how to run an action by id, for the palette.
 */
export function useShortcuts({
  actions,
  keySeq,
  layout,
  setLayout,
  focus,
  docKeys,
  drawer,
  searching,
}: {
  actions: ActionHandlers;
  keySeq: ReturnType<typeof useKeySeq>;
  layout: Workspace;
  setLayout: SetLayout;
  focus: ReturnType<typeof usePaneFocus>;
  /** The list drawer is on screen: without it, a key no pane claims is the documents'. */
  drawer: boolean;
  /** Whether the drawer is currently in search mode. */
  searching?: boolean;
  /** Whether the document's mode took the key: it hears each key first. */
  docKeys: (key: string) => boolean;
}) {
  const bindings = useBindings();
  /** The event `onKey` read last: the capture listener can read one before the bubbling one gets it. */
  const read = useRef<KeyboardEvent | null>(null);
  useEffect(() => {
    fireAndForget(browser.setKeys(pageKeys(bindings)));
  }, [bindings]);

  /** The pane focus moved to, if any. */
  function movePane(move: PaneMove, from: HTMLElement | null): HTMLElement | null {
    // Zoomed, no other pane is on screen to measure: as in tmux, the move ends the zoom and goes by where the panes then are.
    if (layout.zoomed != null) {
      flushSync(() => setLayout(unzoom));
    }
    const p = paneAfter(move, from);
    if (p) {
      focus.enterPane(p);
    }
    return p;
  }

  function run(id: ActionId, count: number, sequence: string) {
    if (isPaneMove(id)) {
      movePane(id, focus.keyPane());
    } else {
      actions[id](count, sequence);
    }
  }

  const onKey = useEffectEvent((e: KeyboardEvent) => {
    if (e.defaultPrevented || e.isComposing || e === read.current) {
      return;
    }
    read.current = e;
    const key = keyOf(e);
    if (!key) {
      return;
    }
    if (docKeys(key)) {
      return e.preventDefault();
    }
    const t = e.target as HTMLElement;
    const seq = keySeq.seq.current;
    if (!seq.first) {
      // The menu key / Shift+F10: the context menu of the focused row or tab, else of the list cursor's row.
      if ((key === "ContextMenu" || key === "Shift+F10") && !openOverlays()) {
        const on = t.closest?.<HTMLElement>(MENU_TARGETS) ?? document.querySelector<HTMLElement>(".row.cur");
        if (!on) {
          return;
        }
        e.preventDefault();
        on.focus();
        // The menu opens at the event's point: under the start of the element.
        const r = on.getBoundingClientRect();
        on.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: r.left + 16, clientY: r.bottom }));
        return;
      }
      // A drag handle being moved with the keyboard owns the arrows, Space and Enter.
      if (t.closest("[aria-roledescription='sortable']")) {
        return;
      }
    }
    const inField = !!t.closest("input, textarea, select, [contenteditable='true'], [data-lattice-field]");
    // A pop-out has no list for the keys to mean, and under the zoom none is on screen.
    const scope = scopeOf(focus.keyPane()?.dataset.pane ?? (IS_MAIN && layout.zoomed == null && drawer ? "list" : "doc"));
    const active = activeTab(focusedPane(layout));
    const focusedTabKind = active?.kind ?? null;
    const hasArticle = active?.kind === "reader" || (active?.kind === "page" && active.saved != null);
    const keyCtx = { scope, inField, now: Date.now(), drawerOpen: drawer, searching: !!searching, focusedTabKind, hasArticle };
    const step = stepKeys(getBindings(), seq, key, keyCtx);
    // An open popover, menu or the palette owns the keys (j / k move inside it); the palette's own key still toggles it.
    if (!seq.first && openOverlays() && !(step.kind === "run" && step.action.id === "palette")) {
      return;
    }
    keySeq.track(step.seq, scope);
    if (step.kind === "none") {
      return;
    }
    // The hint took the keyboard from this page to read the second key: it goes back, unless the action moves on.
    const backTo = seq.first && !inField ? pageIn(focus.keyPane()) : undefined;
    if (step.kind !== "run") {
      e.preventDefault();
      if (backTo) {
        focus.focusPage(backTo);
      }
      return;
    }
    const { id } = step.action;
    // The key goes on to what has the focus, as tmux's send-prefix passes it. The page the hint took the keyboard from cannot get it: the action runs it there.
    if (passesOn(step) && !backTo) {
      // Outside a field the key would reach only the app's own list or document, which do what the prefix does there alone (Ctrl+B pages up).
      const own = inField ? undefined : actionFor(getBindings(), key, scope, keyCtx);
      if (own) {
        e.preventDefault();
        // Send-prefix takes no count, so the one typed before the prefix is still the sequence's.
        run(own.id, own.counted ? Math.max(1, seq.count) : 1, key);
      }
      return;
    }
    // Esc in a field only leaves the field; panes that own an Esc (palette, search) handle it first. A Vim editor keeps it for its modes.
    if (inField && id === "escape") {
      return t.closest(EDITOR) ? undefined : t.blur();
    }
    // Enter on a control activates it; on a list row or search hit it opens the cursor.
    if ((id === "open" || id === "openPage") && t.closest("button, a, [role='button']") && !t.closest(".row, .hit")) {
      return;
    }
    // Plain keys on a focused button would also activate it.
    e.preventDefault();
    run(id, step.count, step.sequence);
    if (backTo && !LEAVES_PAGE.has(id) && !isPaneMove(id)) {
      focus.focusPage(backTo);
      // The next key lands in the page, whose own sequence knows nothing of this chord: it would run that key as its own.
      if (step.seq.repeat) {
        fireAndForget(browser.repeatKeys(backTo, step.seq.repeat.first));
      }
    }
  });

  // What the page overlay forwarded: keyboard focus is in that page's pane. Its `stepKeys` has read
  // the keys, so this is a whole sequence, a chord's first key, or empty for one that ended there.
  const onPageKey = useEffectEvent(({ tab, key, count }: { tab: string; key: string; count: number }) => {
    if (!key) {
      return keySeq.track(IDLE);
    }
    // A page on screen can call this by itself: while the user is in the app it would run shortcuts under their hands.
    // shortcut: a side page still can while the keyboard is in another page, which this document cannot tell apart; upgrade by having the backend track WebView2's focus.
    if (document.hasFocus()) {
      return;
    }
    // What the app focused last is stale (j / k in the nav would step the nav).
    const liveLayout = workspaceStore.getState().layout;
    const page = pageByKey(liveLayout, tab);
    const hit = page && tabById(liveLayout, page.id);
    // Ignore queued keys from a page that has already closed so they cannot act on another focused tab.
    if (!page || !hit) {
      return;
    }
    (document.activeElement as HTMLElement | null)?.blur();
    const pane = hit.pane.id;
    const paneEl = paneById(pane);
    setLayout((l) => focusLayout(l, pane));
    focus.setLastPane(paneEl);
    const pageCtx = { scope: "doc" as const, drawerOpen: drawer, searching: !!searching, focusedTabKind: "page", hasArticle: page.saved != null };
    // A page under the hint hides, and the backend refuses a hidden page's keys: from then on the app reads the second key.
    if (chordFrom(getBindings(), key, "doc", pageCtx)) {
      return keySeq.track({ ...IDLE, first: key }, "doc", () => void focusApp());
    }
    keySeq.track(IDLE);
    const action = actionFor(getBindings(), key, "doc", pageCtx);
    // A chord skips the check: the hint for its first key counts as an open overlay itself.
    if (!action || (!key.includes(" ") && openOverlays() && action.id !== "palette")) {
      return;
    }
    if (isPaneMove(action.id)) {
      const to = movePane(action.id, paneEl);
      if (to && !pageIn(to)) {
        void focusApp();
      }
      return;
    }
    if (LEAVES_PAGE.has(action.id)) {
      void focusApp();
    }
    actions[action.id](count, key, page.id);
  });

  // The engine in a Vim editor would use the app's keys and stop them (the default prefix Ctrl+A is its increment), and the find bar stops what
  // is typed in it, so the app reads these first and keeps those it claims. A key the vimrc maps in this mode is the
  // engine's, as in insert mode are the keys it edits with (Ctrl+W deletes a word there, not the tab) unless one is the prefix. The second key of a
  // chord under way is the app's wherever it lands.
  const onCaptureKey = useEffectEvent((e: KeyboardEvent) => {
    const editor = (e.target as Element).closest(EDITOR);
    if (keySeq.seq.current.first || (editor && !vimBridge.owns(e, editor))) {
      onKey(e);
      if (e.defaultPrevented) {
        e.stopPropagation();
      }
    }
  });
  const onEditorAction = useEffectEvent((id: ActionId) => run(id, 1, ""));

  useEffect(() => {
    const capture = (e: KeyboardEvent) => onCaptureKey(e);
    const down = (e: KeyboardEvent) => {
      if (!(e.target as Element).closest(EDITOR)) {
        onKey(e);
      }
    };
    window.addEventListener("keydown", capture, true);
    window.addEventListener("keydown", down);
    vimBridge.run = (id) => onEditorAction(id);
    const unlisten = listen<{ tab: string; key: string; count: number }>("browser-key", (e) => onPageKey(e.payload));
    return () => {
      window.removeEventListener("keydown", capture, true);
      window.removeEventListener("keydown", down);
      void unlisten.then((f) => f());
    };
  }, []);

  return { run };
}
