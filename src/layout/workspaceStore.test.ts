import { test } from "node:test";
import assert from "node:assert/strict";
import { open, single, split } from "./layout.ts";
import { attachWorkspaceEffects, createWorkspaceStore, onScreenArticleIds } from "./workspaceStore.ts";

test("workspaceStore keeps snapshot reference stability, suppresses no-op notifications, and supports unsubscribe", () => {
  const store = createWorkspaceStore(single());
  const firstRef = store.getState().layout;
  let calls = 0;
  const unsub = store.subscribe(() => {
    calls += 1;
  });

  // No-op transition returning the same reference must not notify subscribers.
  store.getState().setLayout((l) => l);
  assert.equal(calls, 0);
  assert.equal(store.getState().layout, firstRef);

  // Real transition notifies once and updates the snapshot.
  store.getState().setLayout((l) => open(l, { kind: "reader", articleId: 42 }));
  assert.equal(calls, 1);
  const secondRef = store.getState().layout;
  assert.notEqual(secondRef, firstRef);
  assert.equal(store.getState().layout, secondRef, "subsequent reads keep stable reference");

  // Unsubscribing stops further notifications.
  unsub();
  store.getState().setLayout((l) => open(l, { kind: "reader", articleId: 99 }, "new"));
  assert.equal(calls, 1);
});

test("attachWorkspaceEffects persists changes and reports on-screen article IDs only when they change", () => {
  const store = createWorkspaceStore(single());
  const saved: number[] = [];
  const onScreen: number[][] = [];
  const detach = attachWorkspaceEffects(store, {
    onSave: (l) => saved.push(l.next),
    onScreenChange: (ids) => onScreen.push(ids),
  });

  assert.deepEqual(onScreen, [[]]);
  assert.equal(saved.length, 1);

  // Opening article 5 changes on-screen articles.
  store.getState().setLayout((l) => open(l, { kind: "reader", articleId: 5 }));
  assert.deepEqual(onScreen, [[], [5]]);
  assert.equal(saved.length, 2);

  // Opening a background tab behind article 5 saves layout, but does NOT re-notify on-screen articles.
  store.getState().setLayout((l) => open(l, { kind: "reader", articleId: 9 }, "behind"));
  assert.deepEqual(onScreen, [[], [5]], "background tab does not change on-screen set");
  assert.equal(saved.length, 3);

  // Splitting and opening article 2 adds 2 in sorted order.
  store.getState().setLayout((l) => {
    const s = split(l, l.focused, "row");
    return open(s, { kind: "reader", articleId: 2 });
  });
  assert.deepEqual(onScreenArticleIds(store.getState().layout), [2, 5]);
  assert.deepEqual(onScreen, [[], [5], [2, 5]]);

  detach();
  store.getState().setLayout((l) => open(l, { kind: "reader", articleId: 77 }));
  assert.equal(onScreen.length, 3, "detached subscription stops receiving updates");
});
