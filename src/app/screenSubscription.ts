// Pure MCP screen subscription driven by Zustand stores (workspaceStore + passageStore).
import { createStore } from "zustand/vanilla";
import type { Screen, ScreenPassage } from "../api.ts";
import { activeTab, allTabs, focusedPane, panes, type Id, type Tab, type Workspace } from "../layout/layout.ts";
import type { WorkspaceStore } from "../layout/workspaceStore.ts";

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

export function buildScreen(layout: Workspace, sel: PassageState["selected"]): Screen {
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

/** Subscribes to `store` and `passageStore`, emitting `send` only when the serialized screen changes. */
export function attachScreenSubscription(store: WorkspaceStore, send: (s: Screen) => Promise<unknown>): () => void {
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
