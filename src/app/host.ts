import { getCurrentWindow } from "@tauri-apps/api/window";
import { LAYOUT_KEY } from "../layout/layout";
import { hostOf, windowKey } from "./windows";

/** Which window this frontend runs in (design-review §26): the main shell or a document pop-out (one pane tree). */
export const HOST = hostOf(getCurrentWindow().label);
export const IS_MAIN = HOST.kind === "main";
/** Where this window's layout lives; a pop-out's key also marks it as open. */
export const STORAGE = HOST.kind === "main" ? LAYOUT_KEY : windowKey(HOST.label);

/** Where a document opens: the focused pane's active tab, a new tab in front (Ctrl+T, a menu's 新しいタブで開く) or behind (Ctrl / middle click). */
export type { Where } from "../layout/layout";
