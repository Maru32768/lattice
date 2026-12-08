import { Suspense, useEffect, useEffectEvent, useRef, useState } from "react";
import { listen } from "@tauri-apps/api/event";
import { useStore } from "zustand";
import { api, type ArticleView, type Note } from "../api";
import { useT } from "../i18n";
import { VimEditor, VimMode, useVimEnabled } from "../vim/vim";
import { createNoteStore, previewNote, type NoteEntry, type NoteSaveOutcome } from "./noteStore";

/** Typing pauses this long before the memo is saved. */
const SAVE_MS = 800;

let nextPanelId = 0;
const allocPanelId = () => ++nextPanelId;

export const noteStore = createNoteStore(api);

// Every article's, not only those open: a panel that opens later starts from the copy here. Behind the saves on their
// way: the event of one can come before its answer, and is no news after it.
listen<Note>("note-changed", (e) => {
  void noteStore.getState().onRemoteNote(e.payload);
}).catch(() => {});

/** Whether the article has a memo: the toolbar marks サイドパネル. */
export const useHasNote = (view: ArticleView) => useStore(noteStore, (s) => previewNote(s.byArticle[view.article.id], view.note).text.trim() !== "");

/**
 * Adds `text` to the end of the article's memo as stored, after a blank line; the panels show it at once. Resolves to the
 * error, or null.
 */
export function addToNote(view: ArticleView, text: string) {
  return noteStore.getState().addToNote(view.note, text);
}

/** メモ in the side panel: the user's plain-text note on the article, saved as they type. `onClose`: Vim's `:q`. */
export function NotePanel({ view, onClose }: { view: ArticleView; onClose: () => void }) {
  const t = useT();
  const id = view.article.id;
  const [panelId] = useState(allocPanelId);
  const entry = useStore(noteStore, (s) => s.byArticle[id]);
  const [initial] = useState(() => previewNote(noteStore.getState().byArticle[id], view.note));
  const text = entry ? entry.text : initial.text;
  const theirs = entry ? entry.theirs : initial.theirs;
  const error = entry ? entry.error : initial.error;
  /**
   * How many times the Vim editor came up again, and whether it takes the keyboard then: it takes its text only as it
   * comes up, and the keyboard only then.
   */
  const [shown, setShown] = useState({ n: 0, focus: true });
  const [status, setStatus] = useState<"saving" | "saved" | null>(null);
  const vimOn = useVimEnabled();
  const [vimMode, setVimMode] = useState("INSERT");
  const timer = useRef(0);
  const panel = useRef<HTMLDivElement>(null);
  /** Text typed in this panel (or held for retry) not yet sent. */
  const pending = useRef<string | null>(initial.error ? initial.text : null);
  /** Last text shown by this panel's Vim editor instance, to avoid needless remounts that would drop Vim undo. */
  const vimText = useRef(initial.text);
  const seenText = useRef(noteStore.getState().byArticle[id]?.textSeq ?? 0);
  const seenSave = useRef(noteStore.getState().byArticle[id]?.lastSave?.seq ?? 0);

  const flush = () => {
    clearTimeout(timer.current);
    const body = pending.current;
    pending.current = null;
    const cur = noteStore.getState().byArticle[id];
    // Text held for a retry may be behind what another panel on this article has saved since, and nothing saves over a newer memo the panel warns of.
    if (body == null || !cur || cur.text !== body || cur.theirs) {
      return;
    }
    setStatus("saving");
    void noteStore.getState().save(id, body);
  };

  const syncOnMount = useEffectEvent((_articleId: number) => {
    noteStore.getState().syncView(view.note);
  });
  // The copy may have come from this panel's view, read after a save the window has not heard of yet: news to another
  // panel on the article, which would save its older text from that save's revision.
  useEffect(() => {
    syncOnMount(id);
  }, [id]);

  const onSaveOutcome = useEffectEvent((cur: NoteEntry, outcome: NoteSaveOutcome) => {
    if (outcome.error === null) {
      setStatus(cur.theirs ? null : "saved");
      return;
    }
    // The next way out (a blur, `:w`, closing) tries again. Only the newest text: an older one would overwrite what is queued or saved after it.
    if (cur.text === outcome.body) {
      pending.current = outcome.body;
    }
    setStatus(null);
  });
  useEffect(() => {
    const outcome = entry?.lastSave;
    if (!entry || !outcome || outcome.seq === seenSave.current) {
      return;
    }
    seenSave.current = outcome.seq;
    onSaveOutcome(entry, outcome);
  }, [entry]);

  // Peer typing, `addToNote`, remote saves, or loading the saved memo update the store; sync peer editors and drop stale timers.
  const onStoreTextChange = useEffectEvent((cur: NoteEntry) => {
    if (cur.lastEditor === panelId) {
      return;
    }
    clearTimeout(timer.current);
    pending.current = null;
    setStatus(null);
    if (cur.text !== vimText.current) {
      vimText.current = cur.text;
      // Where the keyboard was: text added from a sticky or typed in another pane leaves it there.
      const focus = panel.current?.contains(document.activeElement) ?? false;
      setShown((s) => ({ n: s.n + 1, focus }));
    }
  });
  useEffect(() => {
    if (!entry) {
      return;
    }
    if (entry.textSeq !== seenText.current) {
      seenText.current = entry.textSeq;
      onStoreTextChange(entry);
    }
  }, [entry]);

  const typed = (value: string) => {
    vimText.current = value;
    noteStore.getState().setText(id, value, initial.saved, panelId);
    setStatus(null);
    pending.current = value;
    clearTimeout(timer.current);
    timer.current = window.setTimeout(flush, SAVE_MS);
  };
  // The buttons go with the warning, so the keyboard goes back to the editor. Keeping this window's text leaves the editor as
  // it is: made again, Vim would lose its undo.
  const focusEditor = () => panel.current?.querySelector<HTMLElement>('textarea, [role="textbox"]')?.focus();
  const keepMine = () => {
    focusEditor();
    const cur = noteStore.getState().byArticle[id];
    if (cur?.theirs) {
      setStatus("saving");
      void noteStore.getState().keepMine(id);
    }
  };
  const loadSaved = () => {
    focusEditor();
    noteStore.getState().loadSaved(id);
  };
  // Closing the panel or leaving the article saves what was typed.
  const flushOnLeave = useEffectEvent(flush);
  useEffect(() => () => flushOnLeave(), []);

  const shownStatus = theirs ? null : status;

  return (
    <div ref={panel} className="note-panel">
      <div className="note-h">
        <span className="qz-n" role="status">
          {shownStatus === "saving" ? t("notePanel.saving") : shownStatus === "saved" ? t("notePanel.saved") : ""}
        </span>
        {vimOn && <VimMode mode={vimMode} />}
      </div>
      {theirs && (
        <div className="note warn col note-newer" role="alert">
          <span>{t("notePanel.newer")}</span>
          <div className="btn-row">
            <button className="btn sm" onClick={keepMine}>
              {t("notePanel.keepMine")}
            </button>
            <button className="btn sm" onClick={loadSaved}>
              {t("notePanel.loadSaved")}
            </button>
          </div>
        </div>
      )}
      {vimOn ? (
        <Suspense fallback={<div className="note-text vim-editor" />}>
          <VimEditor
            key={shown.n}
            className="note-text vim-editor"
            initial={text}
            label={t("notePanel.title")}
            placeholder={t("notePanel.placeholder")}
            autoFocus={shown.focus}
            onChange={typed}
            onWrite={flush}
            onQuit={onClose}
            onMode={setVimMode}
            onBlur={flush}
          />
        </Suspense>
      ) : (
        <textarea
          className="note-text"
          value={text}
          autoFocus
          spellCheck={false}
          placeholder={t("notePanel.placeholder")}
          aria-label={t("notePanel.title")}
          onChange={(e) => typed(e.target.value)}
          onBlur={flush}
        />
      )}
      {error && (
        <p className="qz-note error-text note-error" role="alert">
          {t.msg(error)}
        </p>
      )}
    </div>
  );
}
