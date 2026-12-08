import { useEffect } from "react";
import { listen } from "@tauri-apps/api/event";
import { useStore } from "zustand";
import { api, type Sticky, type StickyKind } from "../api";
import type { Ask, Passage, Step } from "./stickies";
import { createStickiesStore, NO_STICKIES, type Draft, type Stickies } from "./stickiesStore";

export type { Draft, Stickies };

export const stickiesStore = createStickiesStore(api);

/** The article's stickies, read again when this or another window asks or deletes one. */
export function useStickies(article: number): Stickies {
  useEffect(() => {
    void stickiesStore.getState().load(article);
    const sub = listen<number>("stickies-changed", (e) => {
      if (e.payload === article) {
        void stickiesStore.getState().load(article);
      }
    });
    return () => void sub.then((f) => f());
  }, [article]);
  return useStore(stickiesStore, (s) => s.byArticle[article] ?? NO_STICKIES);
}

export const changeAsk = (article: number, key: number, change: { question: string } | Step) => stickiesStore.getState().changeAsk(article, key, change);

export const dropAsk = (article: number, key: number) => stickiesStore.getState().dropAsk(article, key);

/** Sends it; the answer takes its place. One that failed can be sent again. */
export const sendAsk = (article: number, ask: Ask) => stickiesStore.getState().sendAsk(article, ask);

/** Asks about a passage at once, or opens a card, or in a sticky, to write the question. Returns the ask's key. */
export const openAsk = (article: number, about: (Passage & { kind: StickyKind }) | { sticky: number }): number =>
  stickiesStore.getState().openAsk(article, about);

/** Has the model write a memo draft of the sticky, or write it again after it failed. */
export const draftNote = (article: number, sticky: number) => stickiesStore.getState().draftNote(article, sticky);

export const changeDraft = (article: number, sticky: number, text: string) => stickiesStore.getState().changeDraft(article, sticky, text);

export const dropDraft = (article: number, sticky: number) => stickiesStore.getState().dropDraft(article, sticky);

export const foldSticky = (article: number, sticky: Sticky, fold: boolean) => stickiesStore.getState().foldSticky(article, sticky, fold);

export const deleteSticky = (article: number, id: number) => stickiesStore.getState().deleteSticky(article, id);
