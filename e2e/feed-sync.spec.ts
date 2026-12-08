// Slice 1b end-to-end verification: single-cache feed and folder sync across sidebar, FeedsView, and two windows,
// background feed poll updates, delay/reorder/duplicate/drop resilience, and foreground sync-token recovery.
import { test, expect, type MultiWindowRig } from "./multiWindow.ts";
import { callsOf, toRoot } from "./harness.ts";

const DOC_FEEDS_LAYOUT = JSON.stringify({
  root: { kind: "pane", id: 1, tabs: [{ kind: "feeds", id: 2, ask: 1 }], active: 2 },
  focused: 1,
});

async function openFeedsInTwoWindows(rig: MultiWindowRig) {
  const main = await rig.openWindow("main");
  await toRoot(main);
  await main.locator(".nav").getByRole("button", { name: "ソースを管理" }).click();
  await expect(main.locator("main.manage h1")).toHaveText("フィードを管理");

  const doc = await rig.openWindow("doc-1", { storage: { "lattice.window.doc-1": DOC_FEEDS_LAYOUT } });
  await expect(doc.locator("main.manage h1")).toHaveText("フィードを管理");
  await rig.settle();
  return { main, doc };
}

test("feed and folder edits share one cache across sidebar and FeedsView and propagate across windows without redundant refetches", async ({ rig }) => {
  const { main, doc } = await openFeedsInTwoWindows(rig);

  // Opening FeedsView inside main shares main's QueryClient cache: list_feeds was only fetched once on startup.
  expect((await callsOf(main, "list_feeds")).length).toBe(1);
  expect((await callsOf(main, "list_feed_folders")).length).toBe(1);

  const mainFeedsBefore = (await callsOf(main, "list_feeds")).length;
  const mainFoldersBefore = (await callsOf(main, "list_feed_folders")).length;
  const docFeedsBefore = (await callsOf(doc, "list_feeds")).length;
  const docFoldersBefore = (await callsOf(doc, "list_feed_folders")).length;

  // Create a folder in main -> updates main's folder list & doc-1's folder list without refetching list_feeds.
  const foldersCard = main.getByRole("region", { name: "フォルダ" });
  await foldersCard.getByRole("textbox", { name: "フォルダ名" }).fill("Systems");
  await foldersCard.getByRole("button", { name: "作成" }).click();
  await rig.settle();

  await expect(main.locator(".nav-folder .ni[data-folder] .label")).toHaveText(["Systems"]);
  await expect(doc.getByRole("region", { name: "フォルダ" }).getByRole("textbox", { name: "フォルダ「Systems」の名前" })).toHaveValue("Systems");
  expect((await callsOf(main, "list_feed_folders")).length - mainFoldersBefore).toBe(1);
  expect((await callsOf(doc, "list_feed_folders")).length - docFoldersBefore).toBe(1);
  expect((await callsOf(main, "list_feeds")).length - mainFeedsBefore).toBe(0);
  expect((await callsOf(doc, "list_feeds")).length - docFeedsBefore).toBe(0);

  // Move Postgres Weekly into Systems from main -> sidebar in main and table in doc-1 both update.
  await main.getByLabel("Postgres Weeklyのフォルダ").selectOption({ label: "Systems" });
  await rig.settle();

  await expect(
    main
      .locator(".nav-folder")
      .filter({ has: main.locator(".ni-row .label").getByText("Systems", { exact: true }) })
      .locator(".nav-sub .label"),
  ).toHaveText(["Postgres Weekly"]);
  await expect(doc.getByLabel("Postgres Weeklyのフォルダ").locator("option:checked")).toHaveText("Systems");

  // Rename feed in doc-1 -> sidebar & FeedsView in main both show the new name.
  await doc
    .getByRole("row", { name: /Postgres Weekly/ })
    .getByRole("button", { name: "編集" })
    .click();
  await doc.getByLabel("表示名").fill("PG Weekly");
  await doc
    .getByRole("form", { name: /の名前とアイコン/ })
    .getByRole("button", { name: "保存" })
    .click();
  await rig.settle();

  await expect(main.locator(".nav-folder .nav-sub .label")).toHaveText(["PG Weekly"]);
  await expect(main.locator("main.manage .tbl tbody .fn")).toContainText(["PG Weekly"]);

  // Updating and clearing a feed icon in doc-1 propagates to main's Favicon cache too.
  const mainPgRow = main.getByRole("row", { name: /PG Weekly/ });
  await expect(mainPgRow.locator("img.favicon")).toHaveCount(0);
  rig.backend.handle("set_feed_icon", { id: 1, bytes: [137, 80, 78, 71] });
  await rig.settle();
  await expect(mainPgRow.locator("img.favicon")).toHaveAttribute("src", /^data:image\/png;base64,/);

  rig.backend.handle("set_feed_icon", { id: 1, bytes: null });
  await rig.settle();
  await expect(mainPgRow.locator("img.favicon")).toHaveCount(0);
});

test("background feed poll, delayed/reordered/duplicated events, and dropped-event focus recovery work for feeds", async ({ rig }) => {
  const { main, doc } = await openFeedsInTwoWindows(rig);

  // 1. Background poll updates last_error via data-changed in both windows.
  rig.backend.completeFeedPoll(1, { last_error: "503 Service Unavailable" });
  await rig.settle();
  await expect(main.getByRole("row", { name: /Postgres Weekly/ })).toContainText("503 Service Unavailable");
  await expect(doc.getByRole("row", { name: /Postgres Weekly/ })).toContainText("503 Service Unavailable");

  // 2. Delay + Reorder on doc-1.
  rig.setPolicy("doc-1", "data-changed", "hold");
  rig.backend.handle("rename_feed", { id: 1, name: "PG v1" });
  rig.backend.handle("rename_feed", { id: 1, name: "PG v2" });
  await rig.settle();

  await expect(main.locator("main.manage .tbl tbody")).toContainText("PG v2");
  await expect(doc.locator("main.manage .tbl tbody")).not.toContainText("PG v2");
  expect(rig.pending("doc-1", "data-changed")).toHaveLength(2);

  await rig.deliverReversed("doc-1", "data-changed");
  await expect(doc.locator("main.manage .tbl tbody")).toContainText("PG v2");

  // 3. Duplicate delivery only refetches list_feeds once.
  rig.setPolicy("doc-1", "data-changed", { kind: "duplicate", times: 2 });
  const beforeDup = (await callsOf(doc, "list_feeds")).length;
  rig.backend.handle("rename_feed", { id: 1, name: "PG dedup" });
  await rig.settle();
  await expect(doc.locator("main.manage .tbl tbody")).toContainText("PG dedup");
  expect((await callsOf(doc, "list_feeds")).length - beforeDup).toBe(1);

  // 4. Dropped event recovers when doc-1 regains focus via sync_token.
  rig.setPolicy("doc-1", "data-changed", "drop");
  rig.backend.handle("rename_feed", { id: 1, name: "PG recovered" });
  await rig.settle();
  await expect(doc.locator("main.manage .tbl tbody")).not.toContainText("PG recovered");

  await doc.evaluate(() => window.dispatchEvent(new Event("focus")));
  await expect(doc.locator("main.manage .tbl tbody")).toContainText("PG recovered");
});
