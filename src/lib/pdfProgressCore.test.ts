import assert from "node:assert/strict";
import test from "node:test";
import { createPdfProgressStore, pdfProgressPercent, type PdfProgress } from "./pdfProgressCore.ts";

test("pdfProgressPercent maps model, pages, assemble, and boundary counts cleanly", () => {
  assert.equal(pdfProgressPercent(null), null);
  assert.equal(pdfProgressPercent({ op: "import", article_id: null, phase: "model", done: 0, total: 10 }), null);
  assert.equal(pdfProgressPercent({ op: "import", article_id: null, phase: "pages", done: 0, total: 0 }), null);
  assert.equal(pdfProgressPercent({ op: "import", article_id: null, phase: "pages", done: 0, total: 84 }), 0);
  assert.equal(pdfProgressPercent({ op: "import", article_id: null, phase: "pages", done: 42, total: 84 }), 50);
  assert.equal(pdfProgressPercent({ op: "import", article_id: null, phase: "pages", done: 99, total: 84 }), 100);
  assert.equal(pdfProgressPercent({ op: "reextract", article_id: 1, phase: "assemble", done: 84, total: 84 }), 100);
});

test("pdfProgressStore tracks import lifecycle and ignores stale events when idle", () => {
  const store = createPdfProgressStore();
  let notifications = 0;
  const unsub = store.subscribe(() => {
    notifications += 1;
  });

  // Stale import event while idle must be ignored.
  const ev1: PdfProgress = { op: "import", article_id: null, phase: "pages", done: 3, total: 10 };
  store.applyEvent(ev1);
  assert.equal(store.getState().importProgress, null);
  assert.equal(notifications, 0);

  store.beginImportFile();
  store.applyEvent(ev1);
  assert.deepEqual(store.getState().importProgress, ev1);

  // Starting the next file in a batch clears the previous file's progress immediately.
  store.beginImportFile();
  assert.equal(store.getState().importProgress, null);

  store.endImport();
  assert.equal(store.getState().importing, false);
  store.applyEvent(ev1);
  assert.equal(store.getState().importProgress, null);
  unsub();
});

test("pdfProgressStore deduplicates concurrent reextracts per article and cleans up on error", async () => {
  const store = createPdfProgressStore();
  let release!: () => void;
  const blocker = new Promise<void>((resolve) => {
    release = resolve;
  });

  let started = 0;
  const first = store.runReextract(219, async () => {
    started += 1;
    await blocker;
    return "ok";
  });
  // Concurrent call for the same article is ignored while in flight.
  const duplicate = await store.runReextract(219, () => {
    started += 1;
    return Promise.resolve("dup");
  });
  assert.equal(duplicate, undefined);
  assert.equal(started, 1);
  assert.equal(store.getState().reextract.has(219), true);
  assert.equal(store.getState().reextract.get(219), null);

  // Progress for another inactive article is ignored; progress for 219 updates state.
  store.applyEvent({ op: "reextract", article_id: 999, phase: "pages", done: 1, total: 5 });
  assert.equal(store.getState().reextract.has(999), false);
  const p219: PdfProgress = { op: "reextract", article_id: 219, phase: "pages", done: 12, total: 84 };
  store.applyEvent(p219);
  assert.deepEqual(store.getState().reextract.get(219), p219);

  release();
  assert.equal(await first, "ok");
  assert.equal(store.getState().reextract.has(219), false);

  // Failure clears active reextract state cleanly.
  await assert.rejects(
    store.runReextract(219, () => Promise.reject(new Error("boom"))),
    /boom/,
  );
  assert.equal(store.getState().reextract.has(219), false);
});
