// What this window shows, for an MCP agent's `current` (design-review §23): the backend keeps each window's last word.
import { useEffect, useSyncExternalStore } from "react";
import { mcp, type Screen, type ScreenPassage } from "../api";
import { activeTab, allTabs, focusedPane, panes, type Id, type Tab, type Workspace } from "../layout/layout";

let selected: { tab: Id; passage: ScreenPassage } | null = null;
const listeners = new Set<() => void>();

/** The Reader of `tab` has `passage` selected, or (null) no longer has what it had: another's selection stays. */
export function selectPassage(tab: Id, passage: ScreenPassage | null) {
  if (passage) {
    selected = { tab, passage };
  } else if (selected?.tab === tab) {
    selected = null;
  } else {
    return;
  }
  listeners.forEach((l) => l());
}

const subscribe = (l: () => void) => {
  listeners.add(l);
  return () => listeners.delete(l);
};

const savedOf = (t: Tab | undefined) => (t?.kind === "reader" ? t.articleId : t?.kind === "page" ? t.saved : null);

export function useScreen(layout: Workspace) {
  const sel = useSyncExternalStore(subscribe, () => selected);
  const focused = activeTab(focusedPane(layout));
  // In a view (a conversation beside an article, the settings), the document in view beside it is the one the user means.
  const cur =
    focused?.kind === "reader" || focused?.kind === "page"
      ? focused
      : (panes(layout.root)
          .map(activeTab)
          .find((t) => t?.kind === "reader" || t?.kind === "page") ?? focused);
  // A string, so that a resize or a scroll, which make a new layout, sends nothing.
  const screen = JSON.stringify({
    focused: savedOf(cur),
    // Another pane may show the same article: the selection is its tab's.
    passage: sel && sel.tab === cur?.id ? sel.passage : null,
    open: allTabs(layout).flatMap((t) => savedOf(t) ?? []),
  });
  useEffect(() => {
    // Nothing for the user to do about it: an agent asking `current` gets what this window said last.
    mcp.screen(JSON.parse(screen) as Screen).catch((e: unknown) => console.warn("telling the MCP server what is open", e));
  }, [screen]);
}
