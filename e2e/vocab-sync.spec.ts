// Slice 1a end-to-end verification: vocabulary cache sync across two windows, overlay/job notifications,
// delay/reorder/duplicate/drop resilience, foreground sync-token recovery, and StrictMode subscription hygiene.
import { test, expect, type MultiWindowRig } from "./multiWindow.ts";
import { ARTICLES, SNAPSHOT_ID } from "./fixtures.ts";
import { callsOf } from "./harness.ts";

const snapshot = ARTICLES.find((a) => a.id === SNAPSHOT_ID)!;
const DOC_LAYOUT = JSON.stringify({
  root: { kind: "pane", id: 1, tabs: [{ kind: "reader", id: 2, articleId: SNAPSHOT_ID }], active: 2 },
  focused: 1,
});

async function openVocabMainAndReaderDoc(rig: MultiWindowRig) {
  const main = await rig.openWindow("main");
  await main.locator(".rail").getByRole("button", { name: "知識" }).click();
  await main.getByRole("group", { name: "知識" }).getByRole("button", { name: "単語帳" }).click();
  await expect(main.locator(".vocab")).toBeVisible();

  const doc = await rig.openWindow("doc-1", { storage: { "lattice.window.doc-1": DOC_LAYOUT } });
  await expect(doc.locator(".art-title")).toHaveText(snapshot.title!);
  await doc.locator(".docbar").getByRole("button", { name: "原文", exact: true }).click();
  await expect(doc.locator("#b-106 .vw")).toHaveText("Write skew");
  // Wait for any initial clean-read recording triggered when the short article opens in English.
  await rig.settle();
  await expect.poll(async () => (await callsOf(main, "vocab_list")).length).toBeGreaterThanOrEqual(1);
  return { main, doc };
}

test("vocab edits and deletions in main propagate to doc-1 Reader marks without redundant refetch", async ({ rig }) => {
  const { main, doc } = await openVocabMainAndReaderDoc(rig);
  const vocabMain = main.locator(".vocab");
  const row = (word: string) => vocabMain.locator("tbody tr", { hasText: word });

  const mainCallsBefore = (await callsOf(main, "vocab_list")).length;
  const docCallsBefore = (await callsOf(doc, "vocab_list")).length;

  // Previously vocab_set_meaning emitted no event and left other windows stale.
  await row("write skew").getByRole("button", { name: "write skewの操作" }).click();
  await main.getByRole("menuitem", { name: "意味を編集" }).click();
  await vocabMain.getByRole("textbox", { name: "write skewの意味" }).fill("書込み競合");
  await vocabMain.getByRole("button", { name: "保存" }).click();
  await rig.settle();

  await expect(row("write skew")).toContainText("書込み競合");
  await expect(doc.locator("#b-106 .vw")).toHaveAttribute("title", "書込み競合");
  // Response applied the change once; the matching broadcast event was deduplicated (and StrictMode did not double-subscribe).
  expect((await callsOf(main, "vocab_list")).length - mainCallsBefore).toBe(1);
  expect((await callsOf(doc, "vocab_list")).length - docCallsBefore).toBe(1);

  // Deleting the entry in main removes the underline from doc-1 as well.
  await row("write skew").getByRole("button", { name: "write skewの操作" }).click();
  await main.getByRole("menuitem", { name: "削除" }).click();
  await main.getByRole("alertdialog", { name: "「write skew」を削除しますか？" }).getByRole("button", { name: "削除" }).click();
  await rig.settle();

  await expect(row("write skew")).toHaveCount(0);
  await expect(doc.locator("#b-106 .vw")).toHaveCount(0);
});

test("overlay captures and background enrichment jobs reach both windows via data-changed", async ({ rig }) => {
  const { main, doc } = await openVocabMainAndReaderDoc(rig);
  const vocabMain = main.locator(".vocab");

  // 1. Page overlay captures a word from a remote page.
  rig.backend.overlayVocabCapture({
    surface: "consistent",
    sentence: "Every transaction reads from a consistent snapshot taken when it starts.",
    article_id: SNAPSHOT_ID,
    block_id: 102,
    url: snapshot.original_url,
  });
  await rig.settle();

  await expect(vocabMain.locator("tbody tr", { hasText: "consistent" })).toBeVisible();
  await expect(doc.locator("#b-102 .vw")).toHaveText("consistent");

  // 2. Background vocab enrichment job fills in the failed entry `bloat` (id=1).
  rig.backend.completeVocabJob(1, { state: "ready", meaning: "肥大化(ジョブ完了)" });
  await rig.settle();

  await expect(vocabMain.locator("tbody tr", { hasText: "bloat" })).toContainText("肥大化(ジョブ完了)");
});

test("delayed, reordered, and duplicated data-changed events converge cleanly on doc-1", async ({ rig }) => {
  const { main, doc } = await openVocabMainAndReaderDoc(rig);
  const vocabMain = main.locator(".vocab");

  // Delay + Reorder: hold doc-1 events while main makes two sequential edits, then deliver in reverse order.
  rig.setPolicy("doc-1", "data-changed", "hold");
  rig.backend.handle("vocab_set_meaning", { id: 2, meaning: "第1版の意味" });
  rig.backend.handle("vocab_set_meaning", { id: 2, meaning: "第2版の意味" });
  await rig.settle();

  await expect(vocabMain.locator("tbody tr", { hasText: "write skew" })).toContainText("第2版の意味");
  // doc-1 has not received the held notifications yet.
  await expect(doc.locator("#b-106 .vw")).toHaveAttribute("title", "書き込みスキュー");
  expect(rig.pending("doc-1", "data-changed")).toHaveLength(2);

  await rig.deliverReversed("doc-1", "data-changed");
  await expect(doc.locator("#b-106 .vw")).toHaveAttribute("title", "第2版の意味");

  // Duplicate: send the same event twice and confirm doc-1 only refetches once.
  rig.setPolicy("doc-1", "data-changed", { kind: "duplicate", times: 2 });
  const beforeDup = (await callsOf(doc, "vocab_list")).length;
  rig.backend.handle("vocab_set_meaning", { id: 2, meaning: "重複耐性の意味" });
  await rig.settle();

  await expect(doc.locator("#b-106 .vw")).toHaveAttribute("title", "重複耐性の意味");
  expect((await callsOf(doc, "vocab_list")).length - beforeDup).toBe(1);
});

test("dropped events and external-process writes recover on window focus via sync_token", async ({ rig }) => {
  const { doc } = await openVocabMainAndReaderDoc(rig);

  // 1. Dropped broadcast event: doc-1 stays stale until it regains focus.
  rig.setPolicy("doc-1", "data-changed", "drop");
  rig.backend.handle("vocab_set_meaning", { id: 2, meaning: "欠落から回復" });
  await rig.settle();
  await expect(doc.locator("#b-106 .vw")).toHaveAttribute("title", "書き込みスキュー");

  await doc.evaluate(() => window.dispatchEvent(new Event("focus")));
  await expect(doc.locator("#b-106 .vw")).toHaveAttribute("title", "欠落から回復");

  // 2. External-process write (like lattice-cli bumping SQLite PRAGMA data_version without Tauri events).
  rig.backend.completeVocabJob(2, { meaning: "別プロセスからの更新" }, { externalProcess: true, silent: true });
  await doc.evaluate(() => window.dispatchEvent(new Event("focus")));
  await expect(doc.locator("#b-106 .vw")).toHaveAttribute("title", "別プロセスからの更新");
});
