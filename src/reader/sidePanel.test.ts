import { test } from "node:test";
import assert from "node:assert/strict";
import { createCompanionStore } from "./sidePanel.ts";

test("companionStore maintains stable snapshots, suppresses no-ops, and respects unsubscribe", () => {
  const store = createCompanionStore();
  let calls = 0;
  const unsub = store.subscribe(() => {
    calls += 1;
  });

  // Seeding records initial state once; subsequent seed is a no-op.
  store.getState().seed(1, { open: true, tab: "summary" });
  assert.equal(calls, 1);
  const first = store.getState().byTab[1];
  assert.deepEqual(first, { open: true, tab: "summary", seq: 0 });
  store.getState().seed(1, { open: false, tab: "note" });
  assert.equal(calls, 1);
  assert.equal(store.getState().byTab[1], first);

  // No-op show / showFor / forget do not notify subscribers.
  store.getState().show(1, "summary");
  store.getState().showFor(1, 0, "summary");
  store.getState().forget(999);
  assert.equal(calls, 1);

  // toggleTab closes when already showing that tab, and opens when switching.
  store.getState().toggleTab(1, "summary");
  assert.equal(calls, 2);
  assert.equal(store.getState().byTab[1]?.open, false);
  store.getState().close(1);
  assert.equal(calls, 2, "closing an already closed companion is a no-op");

  // showFor opens only when seq advances.
  store.getState().showFor(1, 3, "note");
  assert.equal(calls, 3);
  assert.deepEqual(store.getState().byTab[1], { open: true, tab: "note", seq: 3 });
  store.getState().showFor(1, 2, "summary");
  assert.equal(calls, 3);

  // Updating tab 2 keeps tab 1's snapshot reference identical.
  const tab1Ref = store.getState().byTab[1];
  store.getState().show(2, "info");
  assert.equal(store.getState().byTab[1], tab1Ref);

  // Forgetting removes the entry, and unsubscribed listeners stop firing.
  store.getState().forget(1);
  assert.equal(Object.hasOwn(store.getState().byTab, 1), false);
  const beforeUnsub = calls;
  unsub();
  store.getState().toggle(2);
  assert.equal(calls, beforeUnsub);
});
