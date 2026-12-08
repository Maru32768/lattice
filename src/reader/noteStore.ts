// Per-article memo editing session store (design-review §44 D3).
// Saving does not reload the article view (it would reload the library too), and a panel remounted by a pane
// swap comes up before the old one has flushed. So each article's copy outlives the view's `note` here.
import { createStore, type StoreApi } from "zustand/vanilla";
import type { Note, NoteSave } from "../api.ts";

export interface NoteSaveOutcome {
  seq: number;
  error: string | null;
  body: string;
}

/**
 * This window's copy of an article's memo: the text it shows, the stored memo that text was written from, and a newer one
 * another window saved while this one had text not yet saved (`theirs`), which the panel warns of.
 */
export interface NoteEntry {
  /** Monotonic identity of the active copy; increments on external replacement so stale queued saves are dropped. */
  session: number;
  text: string;
  saved: Note;
  theirs: Note | null;
  /**
   * The error of an article's last save that failed: its text is only here, so the panel that comes up next says so and saves again.
   */
  error: string | null;
  /** Increments on every text change (local or external) so peer panels stay synchronized. */
  textSeq: number;
  /** Panel instance id that performed the latest local `setText`, or null when text changed externally. */
  lastEditor: number | null;
  /** Last save/add outcome for this article, observed by mounted panels. */
  lastSave: NoteSaveOutcome | null;
}

export interface NoteBackend {
  setArticleNote: (id: number, body: string, revision: number) => Promise<NoteSave>;
  appendArticleNote: (id: number, text: string) => Promise<Note>;
}

// A blank memo is stored as "", whatever blank text was typed.
export const differs = (text: string, saved: Note) => text !== saved.body && !(saved.body === "" && text.trim() === "");
export const unsent = (entry: Pick<NoteEntry, "text" | "saved">) => differs(entry.text, entry.saved);

/** Read-only view of an article's current memo copy, falling back to `note` when nothing unsent or conflicting exists. */
export function previewNote(existing: NoteEntry | undefined, note: Note): Pick<NoteEntry, "text" | "saved" | "theirs" | "error"> {
  if (existing && (unsent(existing) || existing.theirs || note.revision <= existing.saved.revision)) {
    return existing;
  }
  return { text: note.body, saved: note, theirs: null, error: null };
}

export interface NoteStoreState {
  byArticle: Readonly<Record<number, NoteEntry>>;
  /** Seeds or advances an article's copy from a loaded `ArticleView`'s `note`. */
  syncView: (note: Note) => NoteEntry;
  /** Records locally typed text from `editorId` so peer panels sync without remounting the originating editor. */
  setText: (id: number, value: string, fallbackNote: Note, editorId?: number) => void;
  /** Saves after earlier queued saves/adds, from the revision they leave; resolves to the error, or null. */
  save: (id: number, body: string) => Promise<string | null>;
  /** Adds `text` to the end of the article's memo as stored, after a blank line; panels show it at once. */
  addToNote: (note: Note, text: string) => Promise<string | null>;
  /** Keeps this window's unsent text over `theirs` and queues a save from `theirs`'s revision. */
  keepMine: (id: number) => Promise<string | null> | null;
  /** Replaces this window's unsent text with `theirs`. */
  loadSaved: (id: number) => void;
  /** Queues an incoming `note-changed` event behind in-flight saves. */
  onRemoteNote: (note: Note) => Promise<void>;
}

export type NoteStore = StoreApi<NoteStoreState>;

export function createNoteStore(backend: NoteBackend): NoteStore {
  /** Saves and adds run one at a time, in order: two in flight could land out of order and keep the older text. */
  let queue: Promise<unknown> = Promise.resolve();
  let nextSession = 0;
  let nextSaveSeq = 0;

  return createStore<NoteStoreState>((set, get) => {
    const entryOf = (id: number) => get().byArticle[id];
    const setEntry = (id: number, entry: NoteEntry) => {
      set({ byArticle: { ...get().byArticle, [id]: entry } });
    };

    const syncView = (note: Note): NoteEntry => {
      const id = note.article_id;
      const existing = entryOf(id);
      if (existing && (unsent(existing) || existing.theirs || note.revision <= existing.saved.revision)) {
        return existing;
      }
      const next: NoteEntry = {
        session: ++nextSession,
        text: note.body,
        saved: note,
        theirs: null,
        error: null,
        textSeq: existing ? existing.textSeq + 1 : 0,
        lastEditor: null,
        lastSave: existing?.lastSave ?? null,
      };
      setEntry(id, next);
      return next;
    };

    /** Another window's save, or the memo one of this window's saves was refused for: shown when nothing here is unsent. */
    const take = (note: Note) => {
      const id = note.article_id;
      const existing = entryOf(id);
      if (existing && note.revision <= Math.max(existing.saved.revision, existing.theirs?.revision ?? 0)) {
        return;
      }
      if (!existing || !unsent(existing) || !differs(existing.text, note)) {
        setEntry(id, {
          session: ++nextSession,
          text: note.body,
          saved: note,
          theirs: null,
          error: existing?.error ?? null,
          textSeq: (existing?.textSeq ?? 0) + 1,
          lastEditor: null,
          lastSave: existing?.lastSave ?? null,
        });
      } else {
        setEntry(id, {
          ...existing,
          theirs: note,
          lastEditor: null,
        });
      }
    };

    /**
     * The memo added to with `text` as stored (`append_article_note`), as this window's copy then stands. `base` is the stored
     * memo the copy went from when the add was sent, and `based` whether the copy's text was that memo.
     */
    const added = (note: Note, shown: string, base: Note, based: boolean) => {
      const id = note.article_id;
      const cur = entryOf(id);
      if (!cur || cur.theirs) {
        take(note);
      } else if (cur.saved === base && note.revision === base.revision + 1) {
        // Added right onto the memo the copy went from. When the save before it failed, that text is still unsent here, on top.
        setEntry(id, { ...cur, saved: note });
      } else if (cur.saved === base && based && cur.text === shown) {
        // The copy was behind a save it had not heard of yet.
        setEntry(id, {
          ...cur,
          session: ++nextSession,
          text: note.body,
          saved: note,
          theirs: null,
          textSeq: cur.textSeq + 1,
          lastEditor: null,
        });
      } else {
        // A save came between, or the copy changed meanwhile: the memo as stored is news to it.
        take(note);
      }
    };

    const save = (id: number, body: string): Promise<string | null> => {
      const startSession = entryOf(id)?.session;
      const ended = queue
        .then(() => {
          const cur = entryOf(id);
          // A copy replaced while this waited (another window's memo taken in, the saved memo loaded) no longer holds what
          // `body` was typed over: sent from its revision, it would save over that memo.
          // Text added from a sticky saves what was typed before it, which the panel may have sent already. Spaces over a
          // blank memo would only raise its revision, and another window with typing of its own would warn of a save.
          return cur && cur.session === startSession && differs(body, cur.saved) ? backend.setArticleNote(id, body, cur.saved.revision) : null;
        })
        .then(
          (r) => {
            const cur = entryOf(id);
            if (cur) {
              if (r) {
                const { kind, ...note } = r;
                if (kind === "saved") {
                  setEntry(id, { ...cur, saved: note, error: null, lastSave: { seq: ++nextSaveSeq, error: null, body } });
                } else {
                  setEntry(id, { ...cur, error: null });
                  take(note);
                  const after = entryOf(id);
                  if (after) {
                    setEntry(id, { ...after, lastSave: { seq: ++nextSaveSeq, error: null, body } });
                  }
                }
              } else {
                setEntry(id, { ...cur, error: null, lastSave: { seq: ++nextSaveSeq, error: null, body } });
              }
            }
            return null;
          },
          (e: unknown) => {
            const msg = String(e);
            const cur = entryOf(id);
            if (cur) {
              setEntry(id, { ...cur, error: msg, lastSave: { seq: ++nextSaveSeq, error: msg, body } });
            }
            return msg;
          },
        );
      queue = ended;
      return ended;
    };

    return {
      byArticle: {},
      syncView,
      setText: (id, value, fallbackNote, editorId) => {
        const existing = entryOf(id);
        if (existing) {
          if (existing.text === value && existing.error === null) {
            return;
          }
          setEntry(id, {
            ...existing,
            text: value,
            error: null,
            textSeq: existing.textSeq + 1,
            lastEditor: editorId ?? null,
          });
          return;
        }
        setEntry(id, {
          session: ++nextSession,
          text: value,
          saved: fallbackNote,
          theirs: null,
          error: null,
          textSeq: 1,
          lastEditor: editorId ?? null,
          lastSave: null,
        });
      },
      save,
      addToNote: (note, text) => {
        const id = note.article_id;
        const entry = syncView(note);
        const before = entry.text;
        const startSession = entry.session;
        const baseAtStart = entry.saved;
        if (unsent(entry) && !entry.theirs) {
          void save(id, before);
        }
        const was = before.trimEnd();
        const shown = was ? `${was}\n\n${text}` : text;
        const latest = entryOf(id) ?? entry;
        setEntry(id, { ...latest, text: shown, textSeq: latest.textSeq + 1, lastEditor: null });
        const ended = queue
          .then(async () => {
            // The text before the add is stored, or behind what is: the memo the text goes after holds all of it then. Of the
            // copy the add was shown in: one that replaced it meanwhile (the saved memo loaded) never showed the add.
            const cur = entryOf(id);
            const base = cur && cur.session === startSession ? cur.saved : baseAtStart;
            return { note: await backend.appendArticleNote(id, text), base, based: !differs(before, base) };
          })
          .then(
            ({ note: appended, base, based }) => {
              const cur = entryOf(id);
              // Not based on what is stored when the save before it failed (that error stands, and the panel tries again) or the panel warns.
              const error = based ? null : (cur?.error ?? null);
              if (cur && error === null && cur.error !== null) {
                setEntry(id, { ...cur, error: null });
              }
              added(appended, shown, base, based);
              const after = entryOf(id);
              if (after) {
                setEntry(id, { ...after, error, lastSave: { seq: ++nextSaveSeq, error, body: after.text } });
              }
              return null;
            },
            (e: unknown) => {
              const msg = String(e);
              const cur = entryOf(id);
              if (cur) {
                setEntry(id, { ...cur, error: msg, lastSave: { seq: ++nextSaveSeq, error: msg, body: shown } });
              }
              return msg;
            },
          );
        queue = ended;
        return ended;
      },
      keepMine: (id) => {
        const cur = entryOf(id);
        if (!cur?.theirs) {
          return null;
        }
        setEntry(id, { ...cur, saved: cur.theirs, theirs: null, lastEditor: null });
        return save(id, cur.text);
      },
      loadSaved: (id) => {
        const cur = entryOf(id);
        if (!cur?.theirs) {
          return;
        }
        setEntry(id, {
          ...cur,
          session: ++nextSession,
          text: cur.theirs.body,
          saved: cur.theirs,
          theirs: null,
          error: null,
          textSeq: cur.textSeq + 1,
          lastEditor: null,
        });
      },
      onRemoteNote: (note) => {
        const done = queue.then(() => take(note));
        queue = done;
        return done;
      },
    };
  });
}
