import { test } from "node:test";
import assert from "node:assert/strict";
import { createPadStore, isNewer, storedPad } from "./padStore.ts";
import type { PadSave, WorkbenchRow } from "../api.ts";

const deskRow: WorkbenchRow = {
  id: 7,
  name: "Research",
  color: null,
  description: null,
  is_scratch: false,
  layout_json: null,
  pad_body: "stored",
  pad_revision: 2,
  position: 0,
  created_at: "2026-01-01T00:00:00Z",
  updated_at: "2026-01-01T00:00:00Z",
  count: 0,
};

test("padStore tracks per-desk drafts, bumps epoch only for non-typed edits, suppresses no-ops, and handles saves", async () => {
  const store = createPadStore();
  let calls = 0;
  const unsub = store.subscribe(() => {
    calls += 1;
  });

  // Typed edit with same draft reference & null error is a no-op.
  store.getState().setDraft(7, null, true);
  assert.equal(calls, 0);

  const d1 = { body: "hello", base: 2 };
  store.getState().setDraft(7, d1, true);
  assert.equal(calls, 1);
  assert.equal(store.getState().byDesk[7]?.epoch, 0);
  store.getState().setDraft(7, d1, true);
  assert.equal(calls, 1, "identical typed draft is a no-op");

  // Non-typed draft bumps epoch so Vim editors remount with new text.
  store.getState().setDraft(7, { body: "reset", base: 2 }, false);
  assert.equal(calls, 2);
  assert.equal(store.getState().byDesk[7]?.epoch, 1);

  // Updating desk 8 leaves desk 7's reference untouched.
  const desk7Ref = store.getState().byDesk[7];
  store.getState().setDraft(8, { body: "other", base: 0 }, true);
  assert.equal(store.getState().byDesk[7], desk7Ref);

  // Saving keeps newer typing that arrived in flight, rebased onto the saved revision.
  let release!: (r: PadSave) => void;
  const saving = store.getState().savePad(
    7,
    { body: "reset", base: 2 },
    () =>
      new Promise<PadSave>((resolve) => {
        release = resolve;
      }),
  );
  store.getState().setDraft(7, { body: "reset + more", base: 2 }, true);
  release({ kind: "saved", workbench_id: 7, body: "reset", revision: 3 });
  await saving;

  const after = store.getState().byDesk[7];
  assert.equal(after.saved?.revision, 3);
  assert.deepEqual(after.draft, { body: "reset + more", base: 3 });
  assert.equal(storedPad(deskRow, after).revision, 3);
  assert.equal(isNewer(deskRow, after), false);

  // A "newer" response preserves the local draft and marks conflict via isNewer.
  assert.ok(after.draft);
  await store.getState().savePad(7, after.draft, () =>
    Promise.resolve({
      kind: "newer",
      workbench_id: 7,
      body: "remote",
      revision: 4,
    }),
  );
  const conflicted = store.getState().byDesk[7];
  assert.equal(isNewer(deskRow, conflicted), true);
  assert.deepEqual(conflicted.draft, { body: "reset + more", base: 3 });

  const beforeUnsub = calls;
  unsub();
  store.getState().setDraft(7, null, false);
  assert.equal(calls, beforeUnsub);
});
