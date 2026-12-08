import { test } from "node:test";
import assert from "node:assert/strict";
import type { Sticky } from "../api.ts";
import { createStickiesStore, NO_STICKIES, type StickiesBackend } from "./stickiesStore.ts";

function makeSticky(id: number, articleId = 1): Sticky {
  return {
    id,
    article_id: articleId,
    block_id: 1,
    parent: null,
    origin: "text",
    kind: "question",
    quote: "hello",
    quote_prefix: "",
    quote_suffix: "",
    messages: [{ id: id * 10, question: "", answer: `answer ${id}`, citations: [] }],
  };
}

function makeBackend(overrides: Partial<StickiesBackend> = {}): StickiesBackend {
  return {
    listStickies: () => Promise.resolve([]),
    stickyFollowUp: ({ id }) => Promise.resolve(makeSticky(id)),
    stickyAsk: ({ articleId }) => Promise.resolve(makeSticky(100, articleId)),
    stickyNoteDraft: (id) => Promise.resolve(`draft for ${id}`),
    deleteSticky: () => Promise.resolve(),
    ...overrides,
  };
}

test("stickiesStore keeps stable per-article snapshots, suppresses no-ops, and respects load order", async () => {
  let resolveFirst!: (s: Sticky[]) => void;
  let resolveSecond!: (s: Sticky[]) => void;
  let listCalls = 0;
  const store = createStickiesStore(
    makeBackend({
      listStickies: () =>
        new Promise<Sticky[]>((resolve) => {
          listCalls += 1;
          if (listCalls === 1) {
            resolveFirst = resolve;
          } else {
            resolveSecond = resolve;
          }
        }),
    }),
  );

  let notifications = 0;
  const unsub = store.subscribe(() => {
    notifications += 1;
  });

  // No-op mutations do not notify.
  store.getState().dropAsk(1, 999);
  store.getState().dropDraft(1, 999);
  store.getState().foldSticky(1, makeSticky(1), false);
  assert.equal(notifications, 0);

  // Older load resolving after a newer load must not overwrite newer saved stickies.
  const first = store.getState().load(1);
  const second = store.getState().load(1);
  resolveSecond([makeSticky(2)]);
  await second;
  assert.deepEqual(
    store.getState().byArticle[1]?.saved.map((s) => s.id),
    [2],
  );
  const afterSecond = store.getState().byArticle[1];
  resolveFirst([makeSticky(1)]);
  await first;
  assert.equal(store.getState().byArticle[1], afterSecond);

  // Opening and dropping an unsent ask on text folds and restores existing stickies.
  const key = store.getState().openAsk(1, {
    blockId: 1,
    parent: null,
    origin: "text",
    kind: "question",
    quote: "hello",
    quotePrefix: "",
    quoteSuffix: "",
  });
  assert.equal(store.getState().byArticle[1]?.folded.length, 1);
  store.getState().dropAsk(1, key);
  assert.equal(store.getState().byArticle[1]?.folded.length, 0);
  assert.equal(store.getState().byArticle[1]?.asks.length, 0);

  // Updating article 2 does not change article 1's snapshot reference.
  const art1Ref = store.getState().byArticle[1];
  store.getState().changeDraft(2, 5, "memo");
  assert.equal(store.getState().byArticle[1], art1Ref);
  assert.equal(store.getState().byArticle[3] ?? NO_STICKIES, NO_STICKIES);

  // Deleting a sticky prunes its draft and answer entries.
  store.getState().changeDraft(1, 2, "memo for 2");
  assert.equal(store.getState().byArticle[1]?.drafts.get(2)?.step, "ready");
  await store.getState().deleteSticky(1, 2);
  assert.equal(store.getState().byArticle[1]?.saved.length, 0);
  assert.equal(store.getState().byArticle[1]?.drafts.has(2), false);

  const beforeUnsub = notifications;
  unsub();
  store.getState().changeDraft(2, 5, "updated");
  assert.equal(notifications, beforeUnsub);
});

test("stickiesStore ignores stale in-flight list reads that resolve after deleteSticky or sendAsk", async () => {
  const pendingReads: Array<(s: Sticky[]) => void> = [];
  const store = createStickiesStore(
    makeBackend({
      listStickies: () =>
        new Promise<Sticky[]>((resolve) => {
          pendingReads.push(resolve);
        }),
      stickyAsk: ({ articleId }) => Promise.resolve(makeSticky(20, articleId)),
    }),
  );

  // Seed article 1 with sticky 10.
  const initialLoad = store.getState().load(1);
  pendingReads.shift()!([makeSticky(10)]);
  await initialLoad;
  assert.deepEqual(
    store.getState().byArticle[1]?.saved.map((s) => s.id),
    [10],
  );

  // Start a read, delete sticky 10 while the read is in flight, then resolve the stale read with [10].
  const staleBeforeDelete = store.getState().load(1);
  await store.getState().deleteSticky(1, 10);
  assert.deepEqual(store.getState().byArticle[1]?.saved, []);
  pendingReads.shift()!([makeSticky(10)]);
  await staleBeforeDelete;
  assert.deepEqual(store.getState().byArticle[1]?.saved, [], "stale read must not resurrect a deleted sticky");

  // Start a read, complete sendAsk (sticky 20) while the read is in flight, then resolve the stale read with [].
  const staleBeforeAsk = store.getState().load(1);
  const askKey = store.getState().openAsk(1, {
    blockId: 1,
    parent: null,
    origin: "text",
    kind: "question",
    quote: "hello",
    quotePrefix: "",
    quoteSuffix: "",
  });
  const ask = store.getState().byArticle[1]?.asks.find((a) => a.key === askKey);
  assert.ok(ask);
  await store.getState().sendAsk(1, ask);
  assert.deepEqual(
    store.getState().byArticle[1]?.saved.map((s) => s.id),
    [20],
  );
  assert.equal(store.getState().byArticle[1]?.answers.get(askKey), 20);

  pendingReads.shift()!([]);
  await staleBeforeAsk;
  assert.deepEqual(
    store.getState().byArticle[1]?.saved.map((s) => s.id),
    [20],
    "stale read must not erase a newly answered sticky",
  );
  assert.equal(store.getState().byArticle[1]?.answers.get(askKey), 20, "stale read must not prune the answer mapping");
});
