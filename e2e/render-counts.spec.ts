import type { Page } from "@playwright/test";
import { ARTICLES, NOW, SNAPSHOT_ID } from "./fixtures.ts";
import { callsOf, drawer, expect, invoke, list, test } from "./harness.ts";
import { assertMounted, expectZeroRenders, installRenderProbe, measureRenders } from "./renderCounts.ts";

const SNAPSHOT_HEADING = SNAPSHOT_ID * 100 + 1;
const SNAPSHOT_BLOCK_6 = SNAPSHOT_ID * 100 + 6;
const DOC_COMPONENTS = ["DocAreaSection", "DocArea", "Reader", "ReaderBlock", "ArticleTools"];

async function openSnapshotAndInstall(app: Page) {
  await list(app).locator(".row").filter({ hasText: "Snapshot" }).first().click();
  await expect(app.locator(`#b-${SNAPSHOT_HEADING}`)).toBeVisible();
  await expect(app.locator(`#b-${SNAPSHOT_BLOCK_6}`)).toBeVisible();
  await installRenderProbe(app);
  await assertMounted(app, ["App", ...DOC_COMPONENTS, "ListDrawer", "ListPane"]);
}

test("toggling the drawer never re-renders DocArea or Reader", async ({ app }) => {
  await openSnapshotAndInstall(app);

  const closeReport = await measureRenders(app, async () => {
    await app.getByRole("button", { name: "一覧ドロワーを閉じる" }).click();
    await expect(drawer(app)).toBeHidden();
  });
  expect(closeReport.counts.App ?? 0, "positive control: App commits on drawer close").toBeGreaterThan(0);
  await expectZeroRenders(app, closeReport, DOC_COMPONENTS, "drawer close");

  const openReport = await measureRenders(app, async () => {
    await app.getByRole("button", { name: "一覧ドロワーを開く" }).click();
    await expect(drawer(app)).toBeVisible();
  });
  expect((openReport.counts.App ?? 0) + (openReport.counts.ListDrawer ?? 0), "positive control: drawer open commits").toBeGreaterThan(0);
  await expectZeroRenders(app, openReport, DOC_COMPONENTS, "drawer open");
});

test("toggling the article side panel re-renders Reader without re-rendering ReaderBlock", async ({ app }) => {
  await openSnapshotAndInstall(app);

  const openPanel = await measureRenders(app, async () => {
    await app.locator(".docbar").getByRole("button", { name: "サイドパネル", exact: true }).click();
    await expect(app.getByRole("complementary", { name: "サイドパネル" })).toBeVisible();
  });
  expect(openPanel.counts.Reader ?? 0, "positive control: Reader updates when opening its side panel").toBeGreaterThan(0);
  await expectZeroRenders(app, openPanel, ["ReaderBlock"], "side panel open");

  const closePanel = await measureRenders(app, async () => {
    await app.locator(".docbar").getByRole("button", { name: "サイドパネル", exact: true }).click();
    await expect(app.getByRole("complementary", { name: "サイドパネル" })).toHaveCount(0);
  });
  expect(closePanel.counts.Reader ?? 0, "positive control: Reader updates when closing its side panel").toBeGreaterThan(0);
  await expectZeroRenders(app, closePanel, ["ReaderBlock"], "side panel close");
});

test("flipping a single block only re-renders that ReaderBlock", async ({ app }) => {
  await openSnapshotAndInstall(app);

  const report = await measureRenders(app, async () => {
    const target = app.locator(`#b-${SNAPSHOT_BLOCK_6}`);
    await target.getByRole("button", { name: "このblockを原文に切り替え" }).click();
    await expect(target).toContainText("Write skew");
  });

  const blockKeys = report.byKey.ReaderBlock ?? {};
  const targetKey = String(SNAPSHOT_BLOCK_6);
  expect(Object.keys(blockKeys), "only the flipped block key should commit").toEqual([targetKey]);
  expect(blockKeys[targetKey] ?? 0, "positive control: flipped block renders").toBeGreaterThan(0);
  expect(report.counts.ReaderBlock ?? 0, "total ReaderBlock renders must match only the flipped block").toBe(blockKeys[targetKey]);
});

test("palette toggle, filter chip toggle, and window focus never re-render Reader", async ({ app }) => {
  await openSnapshotAndInstall(app);

  const openPalette = await measureRenders(app, async () => {
    await app.keyboard.press("Control+p");
    await expect(app.getByRole("dialog", { name: "コマンドパレット" })).toBeVisible();
  });
  expect(openPalette.counts.App ?? 0, "positive control: palette open commits").toBeGreaterThan(0);
  await expectZeroRenders(app, openPalette, DOC_COMPONENTS, "palette open");

  const closePalette = await measureRenders(app, async () => {
    await app.keyboard.press("Escape");
    await expect(app.getByRole("dialog", { name: "コマンドパレット" })).toBeHidden();
  });
  expect(closePalette.counts.App ?? 0, "positive control: palette close commits").toBeGreaterThan(0);
  await expectZeroRenders(app, closePalette, DOC_COMPONENTS, "palette close");

  const chipToggle = await measureRenders(app, async () => {
    const unread = list(app).locator(".chip.tog").filter({ hasText: "未読" });
    await unread.click();
    await expect(unread).toHaveAttribute("aria-pressed", "true");
  });
  expect(chipToggle.counts.ListPane ?? 0, "positive control: ListPane commits on chip toggle").toBeGreaterThan(0);
  await expectZeroRenders(app, chipToggle, DOC_COMPONENTS, "filter chip toggle");

  const focusToggle = await measureRenders(app, async () => {
    await app.clock.setFixedTime(NOW + 60_000);
    await app.evaluate(() => window.dispatchEvent(new Event("focus")));
  });
  expect(focusToggle.counts.App ?? 0, "positive control: window focus triggers App tick").toBeGreaterThan(0);
  await expectZeroRenders(app, focusToggle, DOC_COMPONENTS, "window focus");
});

test("palette toggle while search hits are shown never re-renders Reader", async ({ app }) => {
  await openSnapshotAndInstall(app);
  await app.locator("#search-q").fill("mvcc");
  await app.locator("#search-q").press("Enter");
  await expect(app.getByRole("region", { name: "検索結果" })).toBeVisible();
  await app.getByRole("region", { name: "検索結果" }).locator(".hit").first().click();
  await expect(app.locator(".docbar")).toContainText(/\d+\s*\/\s*\d+/);

  const report = await measureRenders(app, async () => {
    await app.keyboard.press("Control+p");
    await expect(app.getByRole("dialog", { name: "コマンドパレット" })).toBeVisible();
  });
  expect(report.counts.App ?? 0, "positive control: palette open commits").toBeGreaterThan(0);
  await expectZeroRenders(app, report, DOC_COMPONENTS, "palette open with active search hits");
});

test("reextract progress for another article never re-renders the open Reader", async ({ app }) => {
  await openSnapshotAndInstall(app);
  const otherId = SNAPSHOT_ID + 1;

  const otherReport = await measureRenders(app, async () => {
    await app.evaluate(async (id) => {
      await window.__e2e.runReextract(id, async () => {
        await window.__e2e.emit("pdf-progress", { op: "reextract", article_id: id, phase: "pages", done: 1, total: 5 });
        await new Promise((r) => setTimeout(r, 50));
      });
    }, otherId);
  });
  await expectZeroRenders(app, otherReport, DOC_COMPONENTS, "other article pdf reextract lifecycle");

  const selfReport = await measureRenders(app, async () => {
    await app.evaluate(async (id) => {
      await window.__e2e.runReextract(id, async () => {
        await window.__e2e.emit("pdf-progress", { op: "reextract", article_id: id, phase: "pages", done: 1, total: 5 });
        await new Promise((r) => setTimeout(r, 50));
      });
    }, SNAPSHOT_ID);
  });
  expect(selfReport.counts.Reader ?? 0, "positive control: own reextract updates Reader").toBeGreaterThan(0);
  expect(selfReport.counts.ArticleTools ?? 0, "positive control: own reextract updates ArticleTools").toBeGreaterThan(0);
});

test("starring another article or opening a background tab never re-renders the open Reader", async ({ app }) => {
  await openSnapshotAndInstall(app);
  const other = ARTICLES.find((a) => a.id !== SNAPSHOT_ID)!;

  const readsBefore = (await callsOf(app, "list_articles")).length;
  const starReport = await measureRenders(app, async () => {
    await invoke(app, "set_favorite", { id: other.id, favorite: !other.favorite });
    await app.evaluate((id) => window.__e2e.emitDataChange([{ kind: "article", id }]), other.id);
    await expect.poll(async () => (await callsOf(app, "list_articles")).length).toBeGreaterThan(readsBefore);
  });
  expect(starReport.counts.App ?? 0, "positive control: library updates on other article star").toBeGreaterThan(0);
  await expectZeroRenders(app, starReport, ["Reader", "ReaderBlock", "ArticleTools"], "starring another article");

  const bgReport = await measureRenders(app, async () => {
    await list(app).locator(".row").nth(1).click({ button: "middle" });
    await expect(app.locator(".dpane").first().getByRole("tab")).toHaveCount(2);
  });
  expect(bgReport.counts.TabStrip ?? 0, "positive control: TabStrip renders the new background tab").toBeGreaterThan(0);
  await expectZeroRenders(app, bgReport, ["Reader", "ReaderBlock", "ArticleTools"], "opening a background tab");
});

test("moving the list cursor with j only re-renders at most two ArticleRowView rows", async ({ app }) => {
  await openSnapshotAndInstall(app);
  await assertMounted(app, ["ArticleRowView"]);
  await list(app).locator(".row").first().focus();

  const moveReport = await measureRenders(app, async () => {
    await app.keyboard.press("j");
  });
  expect(moveReport.counts.ArticleRowView ?? 0, "positive control: cursor move updates the previous and next rows").toBeGreaterThan(0);
  expect(moveReport.counts.ArticleRowView ?? 0, "cursor move should only update the two rows whose selection changed").toBeLessThanOrEqual(2);
  await expectZeroRenders(app, moveReport, ["App", "ListPane", ...DOC_COMPONENTS], "list cursor move");
});
