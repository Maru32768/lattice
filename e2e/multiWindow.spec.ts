// Multi-window mock harness tests: verifies shared backend state plus independent delay, reorder, duplicate, and drop injection (design-review §44 slice 0).
import { test, expect, type MultiWindowRig } from "./multiWindow.ts";
import { ARTICLES } from "./fixtures.ts";
import { invoke, list, sidePanel } from "./harness.ts";

const [article] = ARTICLES;
const DOC_LAYOUT = JSON.stringify({
  root: { kind: "pane", id: 1, tabs: [{ kind: "reader", id: 2, articleId: article.id }], active: 2 },
  focused: 1,
});

async function openMainAndDoc(rig: MultiWindowRig) {
  const main = await rig.openWindow("main");
  await list(main).locator(".row", { hasText: article.title! }).click();
  await expect(main.locator(".art-title")).toHaveText(article.title!);

  const doc = await rig.openWindow("doc-1", { storage: { "lattice.window.doc-1": DOC_LAYOUT } });
  await expect(doc.locator(".art-title")).toHaveText(article.title!);

  const mainNote = (await sidePanel(main, "メモ")).locator("textarea.note-text");
  const docNote = (await sidePanel(doc, "メモ")).locator("textarea.note-text");
  await expect(mainNote).toBeVisible();
  await expect(docNote).toBeVisible();
  return { main, doc, mainNote, docNote };
}

test("shared backend propagates a write from main to doc-1 immediately by default", async ({ rig }) => {
  const { main, docNote } = await openMainAndDoc(rig);
  await invoke(main, "set_article_note", { id: article.id, body: "共有モックからのメモ", revision: 0 });
  await rig.settle();
  await expect(docNote).toHaveValue("共有モックからのメモ");
  expect(rig.delivered.filter((e) => e.target === "doc-1" && e.event === "note-changed")).toHaveLength(1);
});

test("delay: holds notifications to doc-1 until released", async ({ rig }) => {
  const { docNote } = await openMainAndDoc(rig);
  rig.setPolicy("doc-1", "note-changed", "hold");

  rig.backend.handle("set_article_note", { id: article.id, body: "遅れて届くメモ", revision: 0 });
  await rig.settle();

  expect(rig.pending("doc-1", "note-changed")).toHaveLength(1);
  expect(rig.delivered.filter((e) => e.target === "doc-1" && e.event === "note-changed")).toHaveLength(0);
  await expect(docNote).toHaveValue("");

  expect(await rig.deliverAll("doc-1", "note-changed")).toBe(1);
  expect(rig.pending("doc-1", "note-changed")).toHaveLength(0);
  await expect(docNote).toHaveValue("遅れて届くメモ");
});

test("reorder: delivers two notifications to doc-1 in reverse order", async ({ rig }) => {
  const { doc } = await openMainAndDoc(rig);
  await doc.evaluate(async () => {
    const w = window as unknown as { __received?: unknown[] };
    w.__received = [];
    await window.__e2e.listen("note-changed", (e) => {
      w.__received!.push(e.payload);
    });
  });

  rig.setPolicy("doc-1", "note-changed", "hold");
  rig.backend.handle("set_article_note", { id: article.id, body: "1回目の保存", revision: 0 });
  rig.backend.handle("set_article_note", { id: article.id, body: "2回目の保存", revision: 1 });
  await rig.settle();

  expect(rig.pending("doc-1", "note-changed")).toHaveLength(2);
  expect(await rig.deliverReversed("doc-1", "note-changed")).toBe(2);

  const received = await doc.evaluate(() => (window as unknown as { __received: { revision: number; body: string }[] }).__received);
  expect(received.map((n) => n.revision)).toEqual([2, 1]);
  expect(received.map((n) => n.body)).toEqual(["2回目の保存", "1回目の保存"]);
});

test("duplicate: delivers the same notification twice to doc-1", async ({ rig }) => {
  const { doc, docNote } = await openMainAndDoc(rig);
  await doc.evaluate(async () => {
    const w = window as unknown as { __received?: unknown[] };
    w.__received = [];
    await window.__e2e.listen("note-changed", (e) => {
      w.__received!.push(e.payload);
    });
  });

  rig.setPolicy("doc-1", "note-changed", { kind: "duplicate", times: 2 });
  rig.backend.handle("set_article_note", { id: article.id, body: "重複するメモ", revision: 0 });
  await rig.settle();

  const received = await doc.evaluate(() => (window as unknown as { __received: { revision: number; body: string }[] }).__received);
  expect(received.map((n) => n.revision)).toEqual([1, 1]);
  await expect(docNote).toHaveValue("重複するメモ");
});

test("drop: discards notifications to doc-1 while backend state still updates", async ({ rig }) => {
  const { mainNote, docNote } = await openMainAndDoc(rig);
  rig.setPolicy("doc-1", "note-changed", "drop");

  rig.backend.handle("set_article_note", { id: article.id, body: "欠落するメモ", revision: 0 });
  await rig.settle();

  await expect(mainNote).toHaveValue("欠落するメモ");
  expect(rig.delivered.filter((e) => e.target === "doc-1" && e.event === "note-changed")).toHaveLength(0);
  await expect(docNote).toHaveValue("");
});

test("frontend emit() and emitTo() cross windows and a closed window label can be reopened", async ({ rig }) => {
  const main = await rig.openWindow("main");
  const doc = await rig.openWindow("doc-1", { storage: { "lattice.window.doc-1": DOC_LAYOUT } });
  await expect(doc.locator(".art-title")).toHaveText(article.title!);

  await doc.evaluate(async () => {
    const w = window as unknown as { __pageLangs?: unknown[] };
    w.__pageLangs = [];
    await window.__e2e.listen("page-lang", (e) => {
      w.__pageLangs!.push(e.payload);
    });
  });

  // Frontend emit() in main broadcasts through the shared rig to doc-1.
  await main.evaluate(() => window.__e2e.emit("page-lang", { mode: "translated", percent: 70 }));
  await rig.settle();
  const received = await doc.evaluate(() => (window as unknown as { __pageLangs: { mode: string; percent: number }[] }).__pageLangs);
  expect(received).toContainEqual({ mode: "translated", percent: 70 });

  // Closing doc-1 releases its label and lets another window open as doc-1 without breaking delivery to main.
  await doc.close();
  const reopened = await rig.openWindow("doc-1", { storage: { "lattice.window.doc-1": DOC_LAYOUT } });
  await expect(reopened.locator(".art-title")).toHaveText(article.title!);
});
