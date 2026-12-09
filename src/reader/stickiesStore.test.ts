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

test("stickiesStore drops reads started mid-mutation and surfaces a fresh post-commit reload error", async () => {
  const reads: Array<{ resolve: (s: Sticky[]) => void; reject: (e: Error) => void }> = [];
  let resolveDelete!: () => void;
  let resolveAsk!: (s: Sticky) => void;
  let resolveFollowUp!: (s: Sticky) => void;
  const store = createStickiesStore(
    makeBackend({
      listStickies: () =>
        new Promise<Sticky[]>((resolve, reject) => {
          reads.push({ resolve, reject });
        }),
      deleteSticky: () =>
        new Promise<void>((resolve) => {
          resolveDelete = resolve;
        }),
      stickyAsk: () =>
        new Promise<Sticky>((resolve) => {
          resolveAsk = resolve;
        }),
      stickyFollowUp: () =>
        new Promise<Sticky>((resolve) => {
          resolveFollowUp = resolve;
        }),
    }),
  );

  // Seed sticky 10.
  const seed = store.getState().load(1);
  reads.shift()!.resolve([makeSticky(10)]);
  await seed;

  // Mid-mutation read during deleteSticky must not resurrect sticky 10, while its post-commit follow-up reload runs.
  const deleting = store.getState().deleteSticky(1, 10);
  const midDeleteRead = store.getState().load(1);
  const staleDeleteRead = reads.shift()!;
  resolveDelete();
  await deleting;
  assert.deepEqual(store.getState().byArticle[1]?.saved, []);
  staleDeleteRead.resolve([makeSticky(10)]);
  await midDeleteRead;
  assert.deepEqual(store.getState().byArticle[1]?.saved, [], "mid-delete stale read must not resurrect sticky 10");
  assert.equal(reads.length, 1, "post-commit reload scheduled after mid-mutation read");
  reads.shift()!.resolve([]);
  await Promise.resolve();
  assert.deepEqual(store.getState().byArticle[1]?.saved, []);

  // Mid-mutation read during sendAsk must not drop sticky 20 or prune its answer mapping.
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
  const asking = store.getState().sendAsk(1, ask);
  const midAskRead = store.getState().load(1);
  const staleAskRead = reads.shift()!;
  resolveAsk(makeSticky(20));
  await asking;
  staleAskRead.resolve([]);
  await midAskRead;
  assert.deepEqual(
    store.getState().byArticle[1]?.saved.map((s) => s.id),
    [20],
    "mid-ask stale read must not drop sticky 20",
  );
  assert.equal(store.getState().byArticle[1]?.answers.get(askKey), 20);
  assert.equal(reads.length, 1);
  reads.shift()!.resolve([makeSticky(20)]);
  await Promise.resolve();

  // Mid-mutation reload triggered during follow-up surfaces a post-commit list_stickies error without losing the new answer.
  const followKey = store.getState().openAsk(1, { sticky: 20 });
  const follow = store.getState().byArticle[1]?.asks.find((a) => a.key === followKey);
  assert.ok(follow);
  const following = store.getState().sendAsk(1, follow);
  const midFollowRead = store.getState().load(1);
  const staleFollowRead = reads.shift()!;
  resolveFollowUp({
    ...makeSticky(20),
    messages: [
      { id: 200, question: "", answer: "answer 20", citations: [] },
      { id: 201, question: "why?", answer: "because", citations: [] },
    ],
  });
  await following;
  staleFollowRead.resolve([makeSticky(20)]);
  await midFollowRead;
  assert.equal(store.getState().byArticle[1]?.saved[0]?.messages.length, 2, "mid-follow-up stale read must not revert thread");
  assert.equal(reads.length, 1);
  reads.shift()!.reject(new Error("list_stickies failed"));
  await new Promise((r) => setTimeout(r, 0));
  assert.match(store.getState().byArticle[1]?.error ?? "", /list_stickies failed/);
  assert.equal(store.getState().byArticle[1]?.saved[0]?.messages.length, 2);
});
