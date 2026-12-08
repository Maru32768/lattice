// Window-scoped singleton Zustand stores bound to this window's host role and storage key.
import { applyTransferHandoff, load as loadLayout, single, type Workspace } from "../layout/layout";
import { createWorkspaceStore } from "../layout/workspaceStore";
import { createDrawerStore } from "./drawerStore";
import { HOST, IS_MAIN, STORAGE } from "./host";
import { consumeWindowHandoff } from "./windows";

function loadInitialLayout(): Workspace {
  const loaded = loadLayout(STORAGE);
  if (HOST.kind !== "doc") {
    return loaded;
  }
  const handoff = consumeWindowHandoff(HOST.label);
  return handoff ? applyTransferHandoff(loaded, handoff.transfer) : loaded;
}

export const workspaceStore = createWorkspaceStore(single());
export const drawerStore = createDrawerStore(IS_MAIN);

let hydrated = false;

/**
 * Loads this window's persisted layout and one-shot transfer handoff after spare-window adoption.
 * Deferred from module import so a pre-warmed spare does not read localStorage before the opener writes it.
 */
export function hydrateWorkspace(): void {
  if (hydrated) {
    return;
  }
  hydrated = true;
  workspaceStore.getState().reset(loadInitialLayout());
}
