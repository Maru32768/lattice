// Pop-out windows (G52, design-review §26): which window this frontend runs in (its Tauri label),
// where each window keeps its layout, and the requests a pop-out sends the main window.
import { emitTo } from "@tauri-apps/api/event";
import type { OpenDoc } from "../chat/chat";
import { parseTransfer, type Id, type TabTransfer } from "../layout/layout.ts";
import { TRANSFER_ACK, ackTransfer, createTransferDedup, newTransferId, type TransferAck } from "../layout/tabDrag.ts";
import type { Facets, Scope } from "../library/library";

export const MAIN = "main";

export type Host = { kind: "main" } | { kind: "doc"; label: string };

/** What a window shows, from its label: `main` or `doc-<n>` (one pane tree of tabs). Anything else is the main shell. */
export function hostOf(label: string): Host {
  if (/^doc-\d+$/.test(label)) {
    return { kind: "doc", label };
  }
  return { kind: "main" };
}

const PREFIX = "lattice.window.";
const HANDOFF_PREFIX = "lattice.transfer.";

/** A pop-out's storage key (its layout). The key's presence means the window is open, so main restores it at startup. */
export const windowKey = (label: string) => PREFIX + label;

/** One-shot transfer handoff key carrying transient state (`companion`, `pending`) to a newly opened pop-out. */
export const windowHandoffKey = (label: string) => HANDOFF_PREFIX + label;

/** One-shot transfer handoff payload written for a newly opened pop-out window. */
export interface WindowHandoff {
  transfer: TabTransfer;
  transferId?: string;
  from?: string;
}

/** Cached per-window boot handoff so React StrictMode double-init reads the exact same payload after removal. */
const consumedHandoffs = new Map<string, WindowHandoff | null>();

/** Reads and removes the one-shot transfer handoff for `label`, caching the result for the lifetime of this page. */
export function consumeWindowHandoff(label: string): WindowHandoff | null {
  if (consumedHandoffs.has(label)) {
    return consumedHandoffs.get(label) ?? null;
  }
  let handoff: WindowHandoff | null = null;
  const key = windowHandoffKey(label);
  try {
    const raw = localStorage.getItem(key);
    localStorage.removeItem(key);
    if (raw) {
      const parsed: unknown = JSON.parse(raw);
      if (typeof parsed === "object" && parsed !== null && "transfer" in parsed) {
        const obj = parsed as { transfer?: unknown; transferId?: unknown; from?: unknown };
        const transfer = parseTransfer(obj.transfer);
        if (transfer) {
          handoff = {
            transfer,
            ...(typeof obj.transferId === "string" && obj.transferId ? { transferId: obj.transferId } : {}),
            ...(typeof obj.from === "string" && obj.from ? { from: obj.from } : {}),
          };
        }
      } else {
        const transfer = parseTransfer(parsed);
        if (transfer) {
          handoff = { transfer };
        }
      }
    }
  } catch {
    handoff = null;
  }
  consumedHandoffs.set(label, handoff);
  return handoff;
}

/**
 * What a window does with the Page language when it starts. The overlay config in the backend is
 * one for every page webview, so only the main window sends it; a document window asks main for
 * the current choice (its own default would turn translation off everywhere).
 */
export const pageLangOnStart = (h: Host): "send" | "ask" => (h.kind === "main" ? "send" : "ask");

/** The pop-outs that are (or were, before a restart) open, from the storage keys. */
export const openWindows = (keys: string[]) =>
  keys
    .filter((k) => k.startsWith(PREFIX))
    .map((k) => k.slice(PREFIX.length))
    .filter((l) => hostOf(l).kind !== "main");

/** The lowest document-window label not in `open`. */
export function nextDocLabel(open: string[]): string {
  for (let n = 1; ; n++) {
    if (!open.includes(`doc-${n}`)) {
      return `doc-${n}`;
    }
  }
}

export function storageKeys(): string[] {
  try {
    return Array.from({ length: localStorage.length }, (_, i) => localStorage.key(i)!);
  } catch {
    return [];
  }
}

export { TRANSFER_ACK, ackTransfer, createTransferDedup, newTransferId, type TransferAck };

/**
 * What a pop-out asks the main window to do: it has no sidebar or list of its own. `open` also goes
 * to a document window (a tab dragged onto its strip lands in slot `at`).
 */
export type MainRequest =
  | { kind: "open"; docs: TabTransfer[]; at?: { pane: Id; index: number }; transferId?: string; from?: string }
  /** A document window's saved articles in tabs, for the chat's 開いている記事 (empty as it closes). */
  | { kind: "openDocs"; label: string; docs: OpenDoc[] }
  /** A document window started: send it every window's open articles (`open-docs`). */
  | { kind: "docsWanted" }
  /** A document window started: send it the Page language (`page-lang`). */
  | { kind: "pageLang" }
  | { kind: "scope"; scope: Scope }
  | { kind: "facets"; facets: Facets }
  | { kind: "search"; query?: string };

export const MAIN_REQUEST = "main-request";
export const toWindow = (label: string, r: MainRequest) => emitTo(label, MAIN_REQUEST, r);
export const toMain = (r: MainRequest) => toWindow(MAIN, r);
