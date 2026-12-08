// Slice 1c end-to-end verification: two-window propagation of article edits (read/favorite/tag/relevance/title/delete),
// per-article get_article isolation, pop-out startup query gating, and dropped-event focus recovery.
import { test, expect } from "./multiWindow.ts";
import { ARTICLES, SNAPSHOT_ID } from "./fixtures.ts";
import { callsOf, list, sidePanel } from "./harness.ts";

const SECOND_ARTICLE = ARTICLES.find((a) => a.id !== SNAPSHOT_ID && a.title && a.fetch_status === "ok" && a.extraction_status === "ok")!;

const docLayout = (articleId: number) =>
  JSON.stringify({
    root: { kind: "pane", id: 1, tabs: [{ kind: "reader", id: 2, articleId }], active: 2 },
    focused: 1,
  });

const twoTabDocLayout = (firstId: number, secondId: number) =>
  JSON.stringify({
    root: {
      kind: "pane",
      id: 1,
      tabs: [
        { kind: "reader", id: 2, articleId: firstId },
        { kind: "reader", id: 3, articleId: secondId },
      ],
      active: 2,
    },
    focused: 1,
  });

test("pop-out Reader window skips library-wide list queries on startup and isolates per-article refetches", async ({ rig }) => {
  const main = await rig.openWindow("main");
  await expect(list(main).locator(".row").first()).toBeVisible({ timeout: 30_000 });

  const doc = await rig.openWindow("doc-1", { storage: { "lattice.window.doc-1": twoTabDocLayout(SNAPSHOT_ID, SECOND_ARTICLE.id) } });
  await expect(doc.locator(".reader h1")).toBeVisible();
  await rig.settle();

  // Plain pop-out Reader window must not pull library-wide collections on startup.
  expect(await callsOf(doc, "list_articles")).toHaveLength(0);
  expect(await callsOf(doc, "list_feeds")).toHaveLength(0);
  expect(await callsOf(doc, "list_feed_folders")).toHaveLength(0);
  expect(await callsOf(doc, "list_tags")).toHaveLength(0);
  expect(await callsOf(doc, "list_workbenches")).toHaveLength(0);
  expect(await callsOf(doc, "relevance_status")).toHaveLength(0);

  // Per-article isolation: mutating SNAPSHOT_ID refetches get_article(SNAPSHOT_ID) in doc-1, NOT SECOND_ARTICLE.
  const getCallsBefore = (await callsOf(doc, "get_article")) as { id: number }[];
  const secondReadsBefore = getCallsBefore.filter((c) => c.id === SECOND_ARTICLE.id).length;
  const firstReadsBefore = getCallsBefore.filter((c) => c.id === SNAPSHOT_ID).length;

  rig.backend.handle("set_article_title", { id: SNAPSHOT_ID, title: "Updated Snapshot Title" });
  await rig.settle();

  await expect(doc.locator(".reader h1")).toHaveText("Updated Snapshot Title");
  await expect(list(main).locator(".row", { hasText: "Updated Snapshot Title" })).toBeVisible();

  const getCallsAfter = (await callsOf(doc, "get_article")) as { id: number }[];
  expect(getCallsAfter.filter((c) => c.id === SNAPSHOT_ID).length).toBe(firstReadsBefore + 1);
  expect(getCallsAfter.filter((c) => c.id === SECOND_ARTICLE.id).length).toBe(secondReadsBefore);
});

test("read, favorite, tag, relevance, and deletion propagate between main and pop-out windows", async ({ rig }) => {
  const main = await rig.openWindow("main");
  await expect(list(main).locator(".row").first()).toBeVisible({ timeout: 30_000 });

  // Open two tabs in doc-1 so closing one deleted tab keeps doc-1 alive with the remaining tab.
  const doc = await rig.openWindow("doc-1", { storage: { "lattice.window.doc-1": twoTabDocLayout(SNAPSHOT_ID, SECOND_ARTICLE.id) } });
  await expect(doc.locator(".reader h1")).toBeVisible();
  await rig.settle();

  // 1. Toggle favorite in doc-1 -> main's list row reflects favorite immediately.
  const favBtn = doc.locator(".docbar").getByRole("button", { name: /お気に入り/ });
  const wasFav = (await favBtn.getAttribute("aria-pressed")) === "true";
  await favBtn.click();
  await rig.settle();
  await expect(favBtn).toHaveAttribute("aria-pressed", String(!wasFav));
  const mainRow = list(main).locator(`.row[data-id="${SNAPSHOT_ID}"]`);
  if (!wasFav) {
    await expect(mainRow.locator(".fav")).toBeVisible();
  } else {
    await expect(mainRow.locator(".fav")).toHaveCount(0);
  }

  // 2. Toggle read in doc-1 -> main's list row reflects unread/read state.
  const readBtn = doc.locator(".docbar").getByRole("button", { name: /既読|未読/ });
  await readBtn.click();
  await rig.settle();
  await expect(mainRow).not.toHaveClass(/\bread\b/);

  // 3. Add a tag and change relevance -> doc-1 Reader's Info side panel reflects both live.
  const info = await sidePanel(doc, "情報");
  rig.backend.handle("add_tag", { id: SNAPSHOT_ID, name: "sync-tag" });
  await rig.settle();
  await expect(info).toContainText("sync-tag");

  // 4. Change relevance score -> doc-1 Reader's Info side panel reflects the new score.
  rig.backend.handle("set_relevance", { id: SNAPSHOT_ID, score: 5 });
  await rig.settle();
  await expect(info.locator(".cp-relevance")).toContainText("重要度5/5 · 手動");

  // 5. Deleting SNAPSHOT_ID in main closes its tab in doc-1 while keeping SECOND_ARTICLE open.
  rig.backend.handle("delete_articles", { ids: [SNAPSHOT_ID] });
  await rig.settle();
  await expect(doc.locator(".reader h1")).toHaveText(SECOND_ARTICLE.title!);
  await expect(list(main).locator(`.row[data-id="${SNAPSHOT_ID}"]`)).toHaveCount(0);
});

test("dropped library data-changed event recovers when window regains focus via sync_token", async ({ rig }) => {
  const main = await rig.openWindow("main");
  await expect(list(main).locator(".row").first()).toBeVisible({ timeout: 30_000 });

  const doc = await rig.openWindow("doc-1", { storage: { "lattice.window.doc-1": docLayout(SNAPSHOT_ID) } });
  await expect(doc.locator(".reader h1")).toBeVisible();
  await rig.settle();

  rig.setPolicy("doc-1", "data-changed", "drop");
  rig.backend.handle("set_article_title", { id: SNAPSHOT_ID, title: "Recovered After Drop" });
  await rig.settle();
  await expect(list(main).locator(".row", { hasText: "Recovered After Drop" })).toBeVisible();
  await expect(doc.locator(".reader h1")).not.toHaveText("Recovered After Drop");

  // Focus triggers ChangeCoordinator.reconcile() -> sync_token seq gap detected -> refetches get_article.
  await doc.evaluate(() => window.dispatchEvent(new Event("focus")));
  await expect(doc.locator(".reader h1")).toHaveText("Recovered After Drop");
});

test("reopening a closed article after marking it unread marks it read again despite cached view", async ({ rig }) => {
  const main = await rig.openWindow("main");
  await expect(list(main).locator(".row").first()).toBeVisible({ timeout: 30_000 });
  const row = list(main).locator(`.row[data-id="${SNAPSHOT_ID}"]`);

  // 1. Open article -> marked read.
  await row.click();
  await rig.settle();
  await expect(main.locator(".reader h1")).toBeVisible();
  await expect(row).toHaveClass(/\bread\b/);

  // 2. Close its tab (leaving cached ArticleView inside gcTime), then mark it unread.
  await main
    .locator(".dpane")
    .getByRole("button", { name: /を閉じる$/ })
    .click();
  await rig.settle();
  rig.backend.handle("set_read", { id: SNAPSHOT_ID, read: false });
  await rig.settle();
  await expect(row).not.toHaveClass(/\bread\b/);

  // 3. Reopen the same article -> must mark read again rather than trusting the stale cached view.
  await row.click();
  await rig.settle();
  await expect(row).toHaveClass(/\bread\b/);
});
