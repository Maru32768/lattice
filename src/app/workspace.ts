// Window-scoped singleton Zustand stores bound to this window's host role and storage key.
import { applyTransferHandoff, load as loadLayout, type Workspace } from "../layout/layout";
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

export const workspaceStore = createWorkspaceStore(loadInitialLayout());
export const drawerStore = createDrawerStore(IS_MAIN);
