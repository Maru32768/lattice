// A workbench's pad as this window writes it, shared by every view of it (the drawer's header, the Pad tab), so that what
// one types, saves or is told is newer shows in the other at once. Per desk, until the app restarts: a view closing
// (the unpinned drawer, a tab) takes no writing with it.
import { useStore } from "zustand";
import { createStore, type StoreApi } from "zustand/vanilla";
import type { Pad, PadSave, WorkbenchRow } from "../api.ts";

/** A pad being written: its text, and the revision of the stored pad it was written from. */
export interface Draft {
  body: string;
  base: number;
}

export interface PadState {
  /** Null while nobody writes. */
  draft: Draft | null;
  /** The pad a save here last answered with, which may be newer than the desk row the window has. */
  saved: Pad | null;
  error: unknown;
  /** Grows when the text changes other than by typing in a Vim editor, which takes its text only as it comes up. */
  epoch: number;
}

const EMPTY: PadState = { draft: null, saved: null, error: null, epoch: 0 };

export interface PadStoreState {
  byDesk: Readonly<Record<number, PadState>>;
  put: (id: number, patch: Partial<PadState>) => void;
  setDraft: (id: number, draft: Draft | null, typed?: boolean) => void;
  savePad: (id: number, d: Draft, send: (body: string, revision: number) => Promise<PadSave>) => Promise<void>;
}

export type PadStore = StoreApi<PadStoreState>;

export function createPadStore(): PadStore {
  return createStore<PadStoreState>((set, get) => {
    const padOf = (id: number) => get().byDesk[id] ?? EMPTY;
    const put = (id: number, patch: Partial<PadState>) => {
      const cur = padOf(id);
      const next: PadState = { ...cur, ...patch };
      if (Object.is(next.draft, cur.draft) && Object.is(next.saved, cur.saved) && Object.is(next.error, cur.error) && next.epoch === cur.epoch) {
        return;
      }
      set({ byDesk: { ...get().byDesk, [id]: next } });
    };

    return {
      byDesk: {},
      put,
      setDraft: (id, draft, typed = false) => put(id, { draft, error: null, ...(!typed && { epoch: padOf(id).epoch + 1 }) }),
      savePad: (id, d, send) =>
        send(d.body, d.base).then(
          (r) => {
            const { kind: _kind, ...saved } = r;
            const now = padOf(id).draft;
            // What was typed while it saved stays open, written from the pad this save left.
            const draft = r.kind === "saved" && now ? (now.body === d.body ? null : { ...now, base: r.revision }) : now;
            put(id, { saved, draft, error: null });
          },
          (e: unknown) => put(id, { error: e }),
        ),
    };
  });
}

export const padStore = createPadStore();

export const usePad = (id: number) => useStore(padStore, (s) => s.byDesk[id] ?? EMPTY);

/** `typed`: from a Vim editor, which already shows it. */
export const setDraft = (id: number, draft: Draft | null, typed = false) => padStore.getState().setDraft(id, draft, typed);

/** The newest stored pad this window knows of. */
export const storedPad = (desk: WorkbenchRow, s: PadState): Pad =>
  s.saved && s.saved.revision > desk.pad_revision ? s.saved : { workbench_id: desk.id, body: desk.pad_body, revision: desk.pad_revision };

/** Saved elsewhere since the draft was begun: nothing saves over that until the user picks which to keep. */
export const isNewer = (desk: WorkbenchRow, s: PadState) => s.draft != null && storedPad(desk, s).revision > s.draft.base;

/** Saves `d` unless a newer pad landed; that one is kept to show, and the draft stays for the user to choose. */
export function savePad(id: number, d: Draft, send: (body: string, revision: number) => Promise<PadSave>) {
  return padStore.getState().savePad(id, d, send);
}
