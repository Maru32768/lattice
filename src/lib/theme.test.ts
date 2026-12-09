import { test } from "node:test";
import assert from "node:assert/strict";
import { resolveTheme, setDocumentTheme } from "./theme.ts";

function makeFakeDoc() {
  return { documentElement: { dataset: {} as Record<string, string | undefined> } } as unknown as Document;
}

function makeFakeMedia(initial: boolean, legacy = false) {
  let matches = initial;
  const listeners = new Set<() => void>();
  const mq = legacy
    ? {
        get matches() {
          return matches;
        },
        addListener(fn: () => void) {
          listeners.add(fn);
        },
        removeListener(fn: () => void) {
          listeners.delete(fn);
        },
      }
    : {
        get matches() {
          return matches;
        },
        addEventListener(_type: "change", fn: () => void) {
          listeners.add(fn);
        },
        removeEventListener(_type: "change", fn: () => void) {
          listeners.delete(fn);
        },
      };
  return {
    win: { matchMedia: () => mq },
    setDark(next: boolean) {
      matches = next;
      for (const fn of listeners) {
        fn();
      }
    },
    listenerCount: () => listeners.size,
  };
}

test("resolveTheme maps system to paper/dark and preserves explicit themes", () => {
  assert.equal(resolveTheme("system", false), "paper");
  assert.equal(resolveTheme("system", true), "dark");
  assert.equal(resolveTheme("paper", true), "paper");
  assert.equal(resolveTheme("white", true), "white");
  assert.equal(resolveTheme("sepia", true), "sepia");
  assert.equal(resolveTheme("dark", false), "dark");
});

test("setDocumentTheme resolves system immediately, tracks OS changes, and detaches on explicit theme", () => {
  const doc = makeFakeDoc();
  const media = makeFakeMedia(false);

  setDocumentTheme("system", doc, media.win);
  assert.equal(doc.documentElement.dataset.theme, "paper");
  assert.equal(media.listenerCount(), 1);

  media.setDark(true);
  assert.equal(doc.documentElement.dataset.theme, "dark");

  media.setDark(false);
  assert.equal(doc.documentElement.dataset.theme, "paper");

  setDocumentTheme("sepia", doc, media.win);
  assert.equal(doc.documentElement.dataset.theme, "sepia");
  assert.equal(media.listenerCount(), 0);

  media.setDark(true);
  assert.equal(doc.documentElement.dataset.theme, "sepia");

  const dispose = setDocumentTheme("system", doc, media.win);
  assert.equal(doc.documentElement.dataset.theme, "dark");
  assert.equal(media.listenerCount(), 1);

  dispose();
  assert.equal(media.listenerCount(), 0);
});

test("setDocumentTheme supports legacy addListener/removeListener media queries", () => {
  const doc = makeFakeDoc();
  const media = makeFakeMedia(true, true);

  const dispose = setDocumentTheme("system", doc, media.win);
  assert.equal(doc.documentElement.dataset.theme, "dark");
  assert.equal(media.listenerCount(), 1);

  media.setDark(false);
  assert.equal(doc.documentElement.dataset.theme, "paper");

  dispose();
  assert.equal(media.listenerCount(), 0);
});
