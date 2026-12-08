// What this window shows, for an MCP agent's `current` (design-review §23): the backend keeps each window's last word.
// Driven by Zustand store subscriptions (workspaceStore + passageStore) instead of React render effects so selecting
// text never re-renders the root App tree.
import { useEffect } from "react";
import { mcp } from "../api";
import { attachScreenSubscription, selectPassage } from "./screenSubscription";
import { workspaceStore } from "./workspace";

export { attachScreenSubscription, selectPassage };

export function useScreen() {
  useEffect(() => attachScreenSubscription(workspaceStore, (s) => mcp.screen(s)), []);
}
