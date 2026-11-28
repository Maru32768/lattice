// What this window shows, for an MCP agent's `current` (design-review §23): the backend keeps each window's last word.
import { useEffect, useSyncExternalStore } from "react";
import { mcp, type Screen, type ScreenPassage } from "../api";
import { activeTab, allTabs, focusedPane, type Tab, type Workspace } from "../layout/layout";
import { HOST } from "./host";

let selected: { owner: object; passage: ScreenPassage } | null = null;
const listeners = new Set<() => void>();

/** The Reader `owner` has `passage` selected, or (null) no longer has what it had: another's selection stays. */
export function selectPassage(owner: object, passage: ScreenPassage | null) {
  if (passage) {
    selected = { owner, passage };
  } else if (selected?.owner === owner) {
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

/** The saved article a tab shows: an unsaved page has none. */
const savedOf = (t: Tab | undefined) => (t?.kind === "reader" ? t.articleId : (t?.saved ?? null));

export function useScreen(layout: Workspace) {
  const passage = useSyncExternalStore(subscribe, () => selected?.passage ?? null);
  // A string, so that a resize or a scroll, which make a new layout, sends nothing.
  const screen = JSON.stringify({
    focused: savedOf(activeTab(focusedPane(layout))),
    passage,
    open: [...new Set(allTabs(layout).flatMap((t) => savedOf(t) ?? []))],
  });
  useEffect(() => {
    if (HOST.kind !== "chat") {
      // Nothing for the user to do about it: an agent asking `current` gets what this window said last.
      mcp.screen(JSON.parse(screen) as Screen).catch((e: unknown) => console.warn("telling the MCP server what is open", e));
    }
  }, [screen]);
}
