// Per-article stickies editing session store (design-review §44 D3).
// The Reader unmounts when another article, tab or screen is shown: what was asked outlives it here, by article id, and an
// answer that comes meanwhile is put here too.
import { createStore, type StoreApi } from "zustand/vanilla";
import type { Sticky, StickyKind, StickyOrigin } from "../api.ts";
import { asksLeft, goneOf, isFollowUp, isSame, type Ask, type Passage, type Step } from "./stickies.ts";

export interface Stickies {
  saved: Sticky[];
  asks: Ask[];
  /** The stickies that have the answers to asks of this window, by the ask's key. */
  answers: ReadonlyMap<number, number>;
  /** Those folded in this window, by `isSame`. */
  folded: Sticky[];
  /** The key of the last ask opened on the article's text, which folds the stickies there before it. */
  latest: number;
  /**
   * For each ask opened on the text, in order, the folded ones it found and those it folded. Closed unsent, it gives them back,
   * unless one has been folded or unfolded since, or to the one opened after it. A sent one's stays, as what it folded does.
   */
  undo: Undo[];
  /** The memo drafts, by sticky id. */
  drafts: ReadonlyMap<number, Draft>;
  /** Why the saved ones could not be read. */
  error: string | null;
}

/** メモに下書き: the model writing it, what went wrong, or its text as the reader has it. */
export type Draft = { step: "pending" } | { step: "failed"; error: string } | { step: "ready"; text: string };

interface Undo {
  ask: number;
  latest: number;
  folded: Sticky[];
  made: Sticky[];
}

export interface StickiesBackend {
  listStickies: (articleId: number) => Promise<Sticky[]>;
  stickyFollowUp: (input: { id: number; question: string }) => Promise<Sticky>;
  stickyAsk: (input: {
    articleId: number;
    blockId: number | null;
    parent: number | null;
    origin: StickyOrigin;
    kind: StickyKind;
    quote: string;
    quotePrefix: string | null;
    quoteSuffix: string | null;
    question: string;
  }) => Promise<Sticky>;
  stickyNoteDraft: (id: number) => Promise<string>;
  deleteSticky: (id: number) => Promise<void>;
}

export const NO_STICKIES: Stickies = {
  saved: [],
  asks: [],
  answers: new Map(),
  folded: [],
  latest: 0,
  undo: [],
  drafts: new Map(),
  error: null,
};

export interface StickiesStoreState {
  byArticle: Readonly<Record<number, Stickies>>;
  load: (article: number) => Promise<void>;
  changeAsk: (article: number, key: number, change: { question: string } | Step) => void;
  dropAsk: (article: number, key: number) => void;
  sendAsk: (article: number, ask: Ask) => Promise<void>;
  openAsk: (article: number, about: (Passage & { kind: StickyKind }) | { sticky: number }) => number;
  draftNote: (article: number, sticky: number) => Promise<void>;
  changeDraft: (article: number, sticky: number, text: string) => void;
  dropDraft: (article: number, sticky: number) => void;
  foldSticky: (article: number, sticky: Sticky, fold: boolean) => void;
  deleteSticky: (article: number, id: number) => Promise<void>;
}

export type StickiesStore = StoreApi<StickiesStoreState>;

export function createStickiesStore(backend: StickiesBackend): StickiesStore {
  /** Grows with each read or completed mutation per article: an older read that lands last must not undo a newer read or mutation. */
  const reads = new Map<number, number>();
  const bumpRead = (article: number) => {
    const seq = (reads.get(article) ?? 0) + 1;
    reads.set(article, seq);
    return seq;
  };
  let keys = 0;

  return createStore<StickiesStoreState>((set, get) => {
    const of = (article: number) => get().byArticle[article] ?? NO_STICKIES;

    const put = (article: number, change: Partial<Stickies>) => {
      const was = of(article);
      const now: Stickies = { ...was, ...change };
      const gone = goneOf(was.saved, now.saved);
      const next: Stickies =
        gone.length === 0
          ? now
          : {
              ...now,
              asks: asksLeft(now.asks, gone),
              answers: new Map([...now.answers].filter(([, id]) => !gone.some((s) => s.id === id))),
              drafts: new Map([...now.drafts].filter(([id]) => !gone.some((s) => s.id === id))),
            };
      if (
        next.saved === was.saved &&
        next.asks === was.asks &&
        next.answers === was.answers &&
        next.folded === was.folded &&
        next.latest === was.latest &&
        next.undo === was.undo &&
        next.drafts === was.drafts &&
        next.error === was.error
      ) {
        return;
      }
      set({ byArticle: { ...get().byArticle, [article]: next } });
    };

    const putDraft = (article: number, sticky: number, draft: Draft | null) => {
      const cur = of(article).drafts;
      if (draft === null && !cur.has(sticky)) {
        return;
      }
      const drafts = new Map(cur);
      if (draft) {
        drafts.set(sticky, draft);
      } else {
        drafts.delete(sticky);
      }
      put(article, { drafts });
    };

    const answerTo = (article: number, ask: Ask) => {
      const { question } = ask;
      if (isFollowUp(ask)) {
        return backend.stickyFollowUp({ id: ask.sticky, question });
      }
      const { blockId, parent, origin, kind, quote, quotePrefix, quoteSuffix } = ask;
      return backend.stickyAsk({ articleId: article, blockId, parent, origin, kind, quote, quotePrefix, quoteSuffix, question });
    };

    const changeAsk = (article: number, key: number, change: { question: string } | Step) => {
      const asks = of(article).asks;
      if (!asks.some((a) => a.key === key)) {
        return;
      }
      put(article, { asks: asks.map((a) => (a.key === key ? { ...a, ...change } : a)) });
    };

    const load = async (article: number) => {
      const seq = bumpRead(article);
      const read: Partial<Stickies> = await backend.listStickies(article).then(
        (saved): Partial<Stickies> => ({ saved, error: null }),
        (e: unknown): Partial<Stickies> => ({ error: String(e) }),
      );
      if (reads.get(article) !== seq) {
        return;
      }
      const was = of(article);
      if (read.saved && read.saved.length === 0 && was.saved.length === 0 && was.error === null && read.error === null) {
        return;
      }
      put(article, read);
    };

    const sendAsk = async (article: number, ask: Ask) => {
      const { key } = ask;
      const { latest } = of(article);
      const readBefore = reads.get(article) ?? 0;
      changeAsk(article, key, { step: "pending" });
      try {
        const sticky = await answerTo(article, ask);
        const reloadDuring = (reads.get(article) ?? 0) !== readBefore;
        // Always invalidate any read started before this commit; if a read started while the IPC was in flight,
        // start a guaranteed post-commit reload afterwards so concurrent changes and reload errors still surface.
        bumpRead(article);
        const { saved, asks, answers, folded, undo } = of(article);
        // One that a list read since it was stored has is as new, or has another window's follow-up already: a sticky only gets
        // more messages.
        const newest = saved.find((s) => isSame(s, sticky) && s.messages.length >= sticky.messages.length) ?? sticky;
        // Had it been here as others were opened on the text, it would have folded then, and unfolds once those still open have
        // closed unsent. A folding the same before is the same after, for the checks of `dropAsk`.
        const late = !isFollowUp(ask) && of(article).latest > latest;
        const added = new Map<Sticky[], Sticky[]>();
        const fold = (some: Sticky[]) => added.get(some) ?? added.set(some, [...some, newest]).get(some)!;
        const since = undo.findIndex((u) => u.ask > latest);
        put(article, {
          saved: [...saved.filter((s) => s.id !== sticky.id), newest].toSorted((a, b) => a.id - b.id),
          asks: asks.filter((a) => a.key !== key),
          answers: new Map(answers).set(key, sticky.id),
          ...(late && {
            folded: fold(folded),
            undo: undo.map((u, j) => (since < 0 || j < since ? u : { ...u, made: fold(u.made), folded: j > since ? fold(u.folded) : u.folded })),
          }),
        });
        if (reloadDuring) {
          void load(article);
        }
      } catch (e) {
        changeAsk(article, key, { step: "failed", error: String(e) });
      }
    };

    return {
      byArticle: {},
      load,
      changeAsk,
      dropAsk: (article, key) => {
        const { asks, folded, undo } = of(article);
        if (!asks.some((a) => a.key === key)) {
          return;
        }
        const i = undo.findIndex((u) => u.ask === key);
        const [was, rest] = [undo[i], undo.toSpliced(i, 1)];
        const next = rest[i];
        // Unless the reader has folded or unfolded one, it is as if it had not been opened: one opened since then found them as
        // this one did. Else its folding stays, and so it does for an answer that waited as it opened.
        const back = !was
          ? {}
          : next
            ? { undo: next.folded === was.made ? rest.with(i, { ...next, latest: was.latest, folded: was.folded }) : rest }
            : folded === was.made
              ? { latest: was.latest, undo: rest, folded: was.folded }
              : { undo: rest };
        put(article, { asks: asks.filter((a) => a.key !== key), ...back });
      },
      sendAsk,
      openAsk: (article, about) => {
        const ask: Ask = { ...about, key: ++keys, question: "", step: "writing" };
        const { asks, saved, folded, latest, undo } = of(article);
        // The stickies there make room for it at its block's height.
        const room =
          !isFollowUp(ask) && ask.origin === "text" ? { folded: saved, latest: ask.key, undo: [...undo, { ask: ask.key, latest, folded, made: saved }] } : {};
        put(article, { asks: [...asks, ask], ...room });
        if (!isFollowUp(ask) && ask.kind !== "question") {
          void sendAsk(article, ask);
        }
        return ask.key;
      },
      draftNote: async (article, sticky) => {
        const pending: Draft = { step: "pending" };
        putDraft(article, sticky, pending);
        const draft = await backend.stickyNoteDraft(sticky).then(
          (text): Draft => ({ step: "ready", text }),
          (e: unknown): Draft => ({ step: "failed", error: String(e) }),
        );
        // Not on a sticky deleted meanwhile, nor on a new one that SQLite gave its id again.
        if (of(article).drafts.get(sticky) === pending) {
          putDraft(article, sticky, draft);
        }
      },
      changeDraft: (article, sticky, text) => putDraft(article, sticky, { step: "ready", text }),
      dropDraft: (article, sticky) => putDraft(article, sticky, null),
      foldSticky: (article, sticky, fold) => {
        const cur = of(article).folded;
        const has = cur.some((s) => isSame(s, sticky));
        if (!fold && !has) {
          return;
        }
        const others = cur.filter((s) => !isSame(s, sticky));
        put(article, { folded: fold ? [...others, sticky] : others });
      },
      deleteSticky: async (article, id) => {
        const readBefore = reads.get(article) ?? 0;
        await backend.deleteSticky(id);
        const reloadDuring = (reads.get(article) ?? 0) !== readBefore;
        bumpRead(article);
        put(article, { saved: of(article).saved.filter((s) => s.id !== id) });
        if (reloadDuring) {
          void load(article);
        }
      },
    };
  });
}
