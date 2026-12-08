// What this window shows, for an MCP agent's `current` (design-review §23): the backend keeps each window's last word.
// Driven by Zustand store subscriptions (workspaceStore + passageStore) instead of React render effects so selecting
// text never re-renders the root App tree.
import { useEffect } from "react";
import { createStore } from "zustand/vanilla";
import { mcp, type Screen, type ScreenPassage } from "../api";
import { activeTab, allTabs, focusedPane, panes, type Id, type Tab, type Workspace } from "../layout/layout";
import type { WorkspaceStore } from "../layout/workspaceStore";
import { workspaceStore } from "./workspace";

interface PassageState {
  selected: { tab: Id; passage: ScreenPassage } | null;
}

const passageStore = createStore<PassageState>(() => ({ selected: null }));

/** The Reader of `tab` has `passage` selected, or (null) no longer has what it had: another's selection stays. */
export function selectPassage(tab: Id, passage: ScreenPassage | null) {
  const cur = passageStore.getState().selected;
  if (passage) {
    passageStore.setState({ selected: { tab, passage } });
  } else if (cur?.tab === tab) {
    passageStore.setState({ selected: null });
  }
}

const savedOf = (t: Tab | undefined) => (t?.kind === "reader" ? t.articleId : t?.kind === "page" ? t.saved : null);

function buildScreen(layout: Workspace, sel: PassageState["selected"]): Screen {
  const focused = activeTab(focusedPane(layout));
  // In a view (a conversation beside an article, the settings), the document in view beside it is the one the user means.
  const cur =
    focused?.kind === "reader" || focused?.kind === "page"
      ? focused
      : (panes(layout.root)
          .map(activeTab)
          .find((t) => t?.kind === "reader" || t?.kind === "page") ?? focused);
  return {
    focused: savedOf(cur),
    // Another pane may show the same article: the selection is its tab's.
    passage: sel && sel.tab === cur?.id ? sel.passage : null,
    open: allTabs(layout).flatMap((t) => savedOf(t) ?? []),
  };
}

/** Subscribes to `store` and `passageStore`, emitting `mcp.screen` only when the serialized screen changes. */
export function attachScreenSubscription(store: WorkspaceStore, send: (s: Screen) => Promise<unknown> = (s) => mcp.screen(s)): () => void {
  let lastJson: string | null = null;
  const publish = () => {
    const screen = buildScreen(store.getState().layout, passageStore.getState().selected);
    const json = JSON.stringify(screen);
    if (json === lastJson) {
      return;
    }
    lastJson = json;
    // Nothing for the user to do about it: an agent asking `current` gets what this window said last.
    send(screen).catch((e: unknown) => console.warn("telling the MCP server what is open", e));
  };
  publish();
  const unsubWorkspace = store.subscribe(publish);
  const unsubPassage = passageStore.subscribe(publish);
  return () => {
    unsubWorkspace();
    unsubPassage();
  };
}

export function useScreen() {
  useEffect(() => attachScreenSubscription(workspaceStore), []);
}
