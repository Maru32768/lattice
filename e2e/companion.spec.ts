import { test, expect, list, callsOf, invoke, openPage, sidePanel } from "./harness.ts";
import { SNAPSHOT_ID } from "./fixtures.ts";
import type { Page } from "@playwright/test";

const SNAPSHOT_HEADING = SNAPSHOT_ID * 100 + 1;

async function openSnapshot(app: Page) {
  await list(app).locator(".row").filter({ hasText: "Snapshot" }).first().click();
  await expect(app.locator(`#b-${SNAPSHOT_HEADING}`)).toBeVisible();
}

test("Aa sets the theme, typeface, size, line spacing and width of the Reader, and they stay after a restart", async ({ app }) => {
  await openSnapshot(app);
  const button = app.locator(".docbar").getByRole("button", { name: "文字と配色" });
  await button.click();
  const pop = app.getByRole("dialog", { name: "文字と配色" });
  await pop.getByRole("group", { name: "テーマ" }).getByRole("button", { name: "セピア" }).click();
  await pop.getByRole("group", { name: "書体" }).getByRole("button", { name: "ゴシック" }).click();
  await pop.getByRole("button", { name: "文字を大きく" }).click();
  await pop.getByRole("button", { name: "文字を大きく" }).click();
  await pop.getByRole("group", { name: "行間" }).getByRole("button", { name: "広め" }).click();
  const wider = pop.getByRole("button", { name: "本文の幅を広く" });
  await wider.click();
  await wider.click();
  await expect(pop.getByRole("group", { name: "文字サイズ" }).getByRole("status")).toHaveText("19px");
  await expect(pop.getByRole("group", { name: "本文の幅" }).getByRole("status")).toHaveText("6/10");

  const looks = () =>
    app.evaluate(() => {
      const prose = getComputedStyle(document.querySelector(".blocks")!);
      return {
        theme: document.documentElement.dataset.theme ?? null,
        size: prose.fontSize,
        lineHeight: prose.lineHeight,
        sans: prose.fontFamily.startsWith('"Noto Sans JP'),
        width: getComputedStyle(document.querySelector(".reader")!).maxWidth,
      };
    });
  const set = { theme: "sepia", size: "19px", lineHeight: "38px", sans: true, width: "1040px" };
  await expect.poll(looks).toEqual(set);
  const saved = ((await callsOf(app, "set_ui_prefs")).at(-1) as { prefs: Record<string, string> }).prefs["lattice.typography"];
  expect(JSON.parse(saved ?? "null") as unknown).toEqual({ theme: "sepia", font: "sans", size: 19, lineHeight: "wide", width: 6 });

  for (let i = 0; i < 4; i++) {
    await wider.click();
  }
  await expect(pop.getByRole("group", { name: "本文の幅" }).getByRole("status")).toHaveText("最大");
  await expect(wider).toBeDisabled();
  await expect.poll(async () => (await looks()).width).toBe("100%");
  const savedFull = ((await callsOf(app, "set_ui_prefs")).at(-1) as { prefs: Record<string, string> }).prefs["lattice.typography"];
  expect(JSON.parse(savedFull ?? "null") as unknown).toEqual({ theme: "sepia", font: "sans", size: 19, lineHeight: "wide", width: 10 });

  await app.reload();
  await openSnapshot(app);
  await expect.poll(looks, "the next start reads them back").toEqual({ ...set, width: "100%" });

  await app.emulateMedia({ colorScheme: "light" });
  await app.locator(".docbar").getByRole("button", { name: "文字と配色" }).click();
  await pop.getByRole("group", { name: "テーマ" }).getByRole("button", { name: "システム" }).click();
  await expect.poll(async () => (await looks()).theme, "system theme resolves to paper under light OS").toBe("paper");
  await app.emulateMedia({ colorScheme: "dark" });
  await expect.poll(async () => (await looks()).theme, "system theme follows OS dark live").toBe("dark");
  await app.emulateMedia({ colorScheme: "light" });
  await expect.poll(async () => (await looks()).theme, "system theme follows OS light live").toBe("paper");
});

test("本文の幅 steps the Reader across 1 to 10 (full), including beside stickies", async ({ app }) => {
  await app.setViewportSize({ width: 1800, height: 900 });
  await openSnapshot(app);
  const readerWidth = () => app.locator(".reader").evaluate((el) => Math.round(el.getBoundingClientRect().width));
  await expect.poll(readerWidth).toBe(840);

  await app.locator(".docbar").getByRole("button", { name: "文字と配色" }).click();
  const group = app.getByRole("dialog", { name: "文字と配色" }).getByRole("group", { name: "本文の幅" });
  const narrower = group.getByRole("button", { name: "本文の幅を狭く" });
  const wider = group.getByRole("button", { name: "本文の幅を広く" });
  await narrower.click();
  await narrower.click();
  await expect(group.getByRole("status")).toHaveText("2/10");
  await expect.poll(readerWidth).toBe(640);
  for (let i = 0; i < 4; i++) {
    await wider.click();
  }
  await expect(group.getByRole("status")).toHaveText("6/10");
  await expect.poll(readerWidth).toBe(1040);
  for (let i = 0; i < 4; i++) {
    await wider.click();
  }
  await expect(group.getByRole("status")).toHaveText("最大");
  await expect.poll(async () => (await readerWidth()) > 1200).toBe(true);

  await app.keyboard.press("Escape");
  await invoke(app, "sticky_ask", {
    articleId: SNAPSHOT_ID,
    blockId: SNAPSHOT_ID * 100 + 3,
    parent: null,
    origin: "text",
    kind: "term",
    quote: "MVCC",
    question: "",
  });
  await expect(app.locator(".stickies[data-beside]")).toHaveCount(1);
  const layout = () =>
    app.evaluate(() => {
      const r = document.querySelector(".reader")!.getBoundingClientRect();
      const s = document.querySelector(".stickies[data-beside] > .sticky")!.getBoundingClientRect();
      return { readerW: Math.round(r.width), readerRight: Math.round(r.right), stickyLeft: Math.round(s.left) };
    });
  await expect.poll(async () => (await layout()).readerW > 1060).toBe(true);
  const fullBeside = await layout();
  expect(fullBeside.stickyLeft, "sticky stays right of full-width text").toBeGreaterThanOrEqual(fullBeside.readerRight - 1);

  await app.locator(".docbar").getByRole("button", { name: "文字と配色" }).click();
  const group2 = app.getByRole("dialog", { name: "文字と配色" }).getByRole("group", { name: "本文の幅" });
  const narrower2 = group2.getByRole("button", { name: "本文の幅を狭く" });
  for (let i = 0; i < 4; i++) {
    await narrower2.click();
  }
  await expect.poll(async () => (await layout()).readerW).toBe(1020);
  await narrower2.click();
  await narrower2.click();
  await expect.poll(async () => (await layout()).readerW).toBe(820);
  await narrower2.click();
  await narrower2.click();
  await expect.poll(async () => (await layout()).readerW).toBe(620);

  await app.keyboard.press("Escape");
  await app.getByRole("group", { name: "表示言語" }).getByRole("button", { name: "対訳", exact: true }).click();
  await expect.poll(async () => (await layout()).readerW > 1000).toBe(true);
  await expect(app.locator(".bi").first()).toHaveCSS("display", "grid");
});

test("the side panel's tabs: メモ, 要約･目次 with the article's headings, and 情報; the Reader keeps its stickies beside the text", async ({ app }) => {
  await openSnapshot(app);
  await app.locator(".docbar").getByRole("button", { name: "サイドパネル", exact: true }).click();
  const panel = app.getByRole("complementary", { name: "サイドパネル" });
  await expect(panel.getByRole("tab")).toHaveText(["メモ", "要約･目次", /^学習\d*$/, "情報"]);
  await expect(panel.getByRole("tab", { name: "メモ" })).toHaveAttribute("aria-selected", "true");
  await expect(panel.getByRole("textbox", { name: "メモ" })).toBeVisible();

  const summary = await sidePanel(app, "要約･目次");
  await expect(summary.locator(".summary-body")).toContainText("MVCCで実装する");
  const doc = app.locator(".doc-scroll").first();
  await doc.evaluate((e) => (e.scrollTop = e.scrollHeight));
  await summary.getByRole("navigation", { name: "目次" }).getByRole("button", { name: "Snapshot isolation" }).click();
  await expect(app.locator(`#b-${SNAPSHOT_HEADING}`)).toBeInViewport();

  const info = await sidePanel(app, "情報");
  await expect(info.locator(".cp-meta")).toContainText("保存日");
  await expect(info.locator(".cp-tags .chip").first()).toBeVisible();
  await expect(app.locator(".reader .art-chips"), "the article's own top is title and text only").toHaveCount(0);

  await app.locator(".docbar").getByRole("button", { name: "サイドパネル", exact: true }).click();
  await expect(panel).toHaveCount(0);
  await app.locator(".docbar").getByRole("button", { name: "サイドパネル", exact: true }).click();
  await expect(panel.getByRole("tab", { name: "情報" }), "it opens again at the tab left").toHaveAttribute("aria-selected", "true");
});

test("in the Page view the side panel's 付箋 deck lists the article's stickies, folds them, and shows a passage in the Reader", async ({ app }) => {
  await invoke(app, "sticky_ask", {
    articleId: SNAPSHOT_ID,
    blockId: SNAPSHOT_ID * 100 + 3,
    parent: null,
    origin: "text",
    kind: "term",
    quote: "MVCC",
    question: "",
  });
  await openPage(app, "Snapshot");
  const toggle = app.locator(".docbar").getByRole("button", { name: "サイドパネル", exact: true });
  await expect(toggle, "the toolbar marks an article with stickies").toHaveAttribute("data-marked", "true");
  const deck = await sidePanel(app, "付箋");
  const card = deck.locator(".sticky");
  await expect(card).toHaveCount(1);
  await expect(card.locator(".sticky-quote").first()).toHaveText("MVCC");

  await card.getByRole("button", { name: "付箋をたたむ" }).click();
  await expect(card).toHaveAttribute("data-folded", "true");
  await card.getByRole("button", { name: "付箋を広げる" }).click();
  await expect(card).not.toHaveAttribute("data-folded");

  await card.getByRole("button", { name: "Readerで表示" }).click();
  await expect(app.locator(`#b-${SNAPSHOT_ID * 100 + 3}`)).toHaveAttribute("data-focus-tone", "cite");
  await expect(app.locator(`#b-${SNAPSHOT_ID * 100 + 3} .blk-label`)).toHaveText("付箋の出典");
  await expect(app.locator(".stickies > .sticky"), "the Reader shows them beside the text").toHaveCount(1);
  await expect(app.getByRole("complementary", { name: "サイドパネル" }).getByRole("tab", { name: "付箋" })).toHaveCount(0);
});

const twoReaders = {
  root: {
    kind: "split",
    id: 90,
    dir: "row",
    sizes: [0.5, 0.5],
    children: [
      { kind: "pane", id: 1, tabs: [{ kind: "reader", id: 2, articleId: SNAPSHOT_ID }], active: 2 },
      { kind: "pane", id: 3, tabs: [{ kind: "reader", id: 4, articleId: 2 }], active: 4 },
    ],
  },
  focused: 1,
};

test("Aa in one pane's Reader starts from what another pane's changed", async ({ shell }) => {
  await shell.setViewportSize({ width: 1600, height: 800 });
  await shell.addInitScript((layout) => localStorage.setItem("lattice.layout", layout), JSON.stringify(twoReaders));
  await shell.goto("/");
  await expect(list(shell).locator(".row").first()).toBeVisible({ timeout: 30_000 });
  const [left, right] = [0, 1].map((i) => shell.locator(".dpane").nth(i));
  const pop = shell.getByRole("dialog", { name: "文字と配色" });
  await right.locator(".docbar").getByRole("button", { name: "文字と配色" }).click();
  await pop.getByRole("group", { name: "テーマ" }).getByRole("button", { name: "セピア" }).click();
  await shell.keyboard.press("Escape");
  await left.locator(".docbar").getByRole("button", { name: "文字と配色" }).click();
  await expect(pop.getByRole("group", { name: "テーマ" }).getByRole("button", { name: "セピア" })).toHaveAttribute("aria-pressed", "true");
  await pop.getByRole("button", { name: "文字を大きく" }).click();
  await expect(pop.getByRole("group", { name: "文字サイズ" }).getByRole("status")).toHaveText("18px");
  await expect.poll(() => shell.evaluate(() => document.documentElement.dataset.theme), "the theme stays").toBe("sepia");
  const saved = ((await callsOf(shell, "set_ui_prefs")).at(-1) as { prefs: Record<string, string> }).prefs["lattice.typography"];
  expect(JSON.parse(saved ?? "null")).toMatchObject({ theme: "sepia", size: 18 });
});

test("each pane keeps its own Reader language and side panel as the focus moves between them", async ({ shell }) => {
  await shell.setViewportSize({ width: 1600, height: 800 });
  await shell.addInitScript((layout) => localStorage.setItem("lattice.layout", layout), JSON.stringify(twoReaders));
  await shell.goto("/");
  await expect(list(shell).locator(".row").first()).toBeVisible({ timeout: 30_000 });
  const [left, right] = [0, 1].map((i) => shell.locator(".dpane").nth(i));
  const lang = (pane: typeof left) => pane.getByRole("group", { name: "表示言語" });
  await expect(lang(left).getByRole("button", { name: /混在/ })).toHaveAttribute("aria-pressed", "true");
  await expect(lang(right).getByRole("button", { name: /混在/ })).toHaveAttribute("aria-pressed", "true");

  await lang(left).getByRole("button", { name: "原文" }).click();
  await expect(lang(left).getByRole("button", { name: "原文" })).toHaveAttribute("aria-pressed", "true");
  await lang(right).getByRole("button", { name: "日本語の割合を上げる(=)" }).click();
  await expect(lang(right).getByRole("button", { name: /混在/ })).toHaveText("混在 80%");
  await expect(lang(left).getByRole("button", { name: "原文" }), "the other pane's pick leaves this one as it was").toHaveAttribute("aria-pressed", "true");
  await expect(lang(left).getByRole("button", { name: /混在/ })).toHaveText("混在 70%");

  await sidePanel(left, "情報");
  await sidePanel(right, "要約･目次");
  // A narrow pane's side panel covers its article: the focus moves by the toolbars.
  await lang(left).getByRole("button", { name: "原文" }).click();
  await expect(left).toHaveClass(/\bfocused\b/);
  await lang(right).getByRole("button", { name: /混在/ }).click();
  await expect(right).toHaveClass(/\bfocused\b/);
  await expect(left.getByRole("tab", { name: "情報" })).toHaveAttribute("aria-selected", "true");
  await expect(right.getByRole("tab", { name: "要約･目次" })).toHaveAttribute("aria-selected", "true");
  await right.getByRole("button", { name: "サイドパネルを閉じる" }).click();
  await expect(right.getByRole("complementary", { name: "サイドパネル" })).toHaveCount(0);
  await expect(left.getByRole("complementary", { name: "サイドパネル" }), "closing one pane's leaves the other's open").toBeVisible();
});
