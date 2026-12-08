// Where lists and articles were left: kept on this device, and found again after a remount or a restart.
import { test, expect, callsOf, chips, filterByTag, list, listCount, listRow, listTitle, navItem, toRoot, showImportant } from "./harness.ts";
import { ARTICLES } from "./fixtures.ts";
import { NO_FACETS, scopeKey } from "../src/library/library.ts";
import type { Locator, Page } from "@playwright/test";

// The first article is the snapshot fixture, with blocks of its own.
const LONG = ARTICLES[1].title!;
const para = (i: number) => `Paragraph ${i} of the long article.`;

/** The fixtures with 150 more articles and a long first one, then the app. */
async function start(shell: Page) {
  // The dev server serves from e2e/: the module is /fixtures.ts.
  await shell.route(/\/fixtures\.ts(\?|$)/, async (route) => {
    const res = await route.fetch();
    const more = [
      "ARTICLES.push(...Array.from({ length: 150 }, (_, i) => ({ ...ARTICLES[2], id: 5000 + i, title: `Extra ${i}` })));",
      "genericBlocks = ((plain) => (a) => (a.id === 2 ? [...plain(a), ...Array.from({ length: 80 }, (_, i) => ['paragraph', `Paragraph ${i} of the long article.`, null])] : plain(a)))(genericBlocks);",
      // An article that ends in a long listing, and one with a listing and a paragraph just after it.
      "genericBlocks = ((plain) => (a) => (a.id === 5 ? [...plain(a), ['code', Array.from({ length: 60 }, (_, i) => `listing line ${i}`).join('\\n'), null], ['paragraph', 'The paragraph after the listing.', null], ...Array.from({ length: 40 }, (_, i) => ['paragraph', `More text ${i}.`, null])] : plain(a)))(genericBlocks);",
      "genericBlocks = ((plain) => (a) => (a.id === 4 ? [...plain(a), ['code', Array.from({ length: 150 }, (_, i) => `code line ${i}`).join('\\n'), null]] : plain(a)))(genericBlocks);",
    ].join("\n");
    await route.fulfill({ response: res, body: `${await res.text()}\n${more}\n` });
  });
  await shell.goto("/");
  await expect(list(shell).locator(".row").first()).toBeVisible({ timeout: 30_000 });
}

/** The row at the top of the list, and how far past its top the list is scrolled. */
const listTop = (shell: Page) =>
  list(shell)
    .locator(".list-body")
    .evaluate((el) => {
      const top = el.getBoundingClientRect().top;
      const row = [...el.querySelectorAll<HTMLElement>(".row")].find((r) => r.getBoundingClientRect().bottom > top);
      return row && { title: row.querySelector(".t")?.textContent, past: Math.round(top - row.getBoundingClientRect().top) };
    });

/** The text of the block at the top of the Reader. */
const readerTop = (doc: Locator) =>
  doc.evaluate((el) => {
    const top = el.getBoundingClientRect().top;
    return [...el.querySelectorAll("[id^='b-']")].find((b) => b.getBoundingClientRect().bottom > top)?.textContent;
  });

const stored = (shell: Page, key: string) => shell.evaluate((k) => localStorage.getItem(k) ?? "", key);

test("the list comes back where it was left: after the settings, another list, closing it, and a restart", async ({ shell }) => {
  await start(shell);
  await list(shell)
    .locator(".list-body")
    .evaluate((el) => el.scrollTo(0, 3037));
  await expect.poll(() => stored(shell, "lattice.listPlaces")).toContain("offset");
  const left = await listTop(shell);
  expect(left?.past, "a row partly scrolled past").toBeGreaterThan(0);

  await shell.locator(".rail").getByRole("button", { name: "設定" }).click();
  await shell.keyboard.press("Escape");
  await expect.poll(() => listTop(shell)).toEqual(left);

  await toRoot(shell);
  await navItem(shell, "お気に入り").click();
  await expect.poll(() => listTop(shell)).not.toEqual(left);
  await toRoot(shell);
  await navItem(shell, "すべての記事").click();
  await expect.poll(() => listTop(shell)).toEqual(left);

  await shell.locator(".rail").getByRole("button", { name: "一覧ドロワーを閉じる" }).click();
  await shell.locator(".rail").getByRole("button", { name: "一覧ドロワーを開く" }).click();
  await expect.poll(() => listTop(shell)).toEqual(left);

  await shell.reload();
  await expect.poll(() => listTop(shell), { timeout: 30_000 }).toEqual(left);
});

test("a list scrolled back to its top opens at its top", async ({ shell }) => {
  await start(shell);
  const body = list(shell).locator(".list-body");
  await body.evaluate((el) => el.scrollTo(0, 3000));
  await expect.poll(() => stored(shell, "lattice.listPlaces")).toContain("offset");
  await body.evaluate((el) => el.scrollTo(0, 0));
  await expect.poll(() => stored(shell, "lattice.listPlaces")).toBe("[]");
  await shell.reload();
  await expect(list(shell).locator(".row").first()).toBeVisible({ timeout: 30_000 });
  expect(await body.evaluate((el) => el.scrollTop)).toBe(0);
});

test("an article opens where it was left, also after a restart, and a search result still goes to its passage", async ({ shell }) => {
  await start(shell);
  await (await listRow(shell, LONG)).click();
  const doc = shell.locator(".doc-scroll");
  await doc.getByText(para(40)).evaluate((el) => el.scrollIntoView({ block: "start" }));
  await expect.poll(() => stored(shell, "lattice.readingPlaces")).toContain(para(40));

  await (await listRow(shell, ARTICLES[2].title!)).click();
  await expect(doc.getByText(para(40))).toHaveCount(0);
  await (await listRow(shell, LONG)).click();
  await expect.poll(() => readerTop(doc)).toBe(para(40));

  await shell.reload();
  await expect.poll(() => readerTop(doc), { timeout: 30_000 }).toBe(para(40));

  // "mvcc" is in the article's second block, near its top.
  await shell.keyboard.press("/");
  await shell.keyboard.type("mvcc");
  await shell.keyboard.press("Enter");
  await shell.getByRole("region", { name: "検索結果" }).locator(".sgrp", { hasText: LONG }).locator(".hit").click();
  await expect(doc.locator("#b-202")).toBeInViewport();
  await expect.poll(() => readerTop(doc)).not.toBe(para(40));

  await doc.evaluate((el) => el.scrollTo(0, 0));
  await expect.poll(() => stored(shell, "lattice.readingPlaces")).not.toContain(para(40));
});

test("the Page view opens where the Reader was, and the Reader where the Page view was", async ({ shell }) => {
  await start(shell);
  await (await listRow(shell, LONG)).click();
  const doc = shell.locator(".doc-scroll");
  await doc.getByText(para(30)).evaluate((el) => el.scrollIntoView({ block: "start" }));
  await shell.getByRole("button", { name: "Page", exact: true }).click();
  const opened = async () => ((await callsOf(shell, "browser_open")).at(-1) as { place: { text: string; at: number } | null }).place;
  await expect.poll(async () => (await opened())?.text).toBe(para(30));
  expect((await opened())!.at, "near the block's top").toBeLessThan(0.5);

  const tab = ((await callsOf(shell, "browser_open")).at(-1) as { tab: string }).tab;
  const url = ARTICLES[1].original_url;
  await shell.evaluate(
    ([t, u]) => window.__e2e.emit("browser-page", { tab: t, url: u, loading: false, can_go_back: false, can_go_forward: false }),
    [tab, url],
  );
  // Taken once the page's article is looked up for its address: until then the tab's article may be the last page's.
  await expect
    .poll(async () => {
      await shell.evaluate((t) => window.__e2e.emit("browser-place", { tab: t, place: { text: "Paragraph 60 of the long", at: 0 } }), tab);
      return stored(shell, "lattice.readingPlaces");
    })
    .toContain("Paragraph 60 of the long");
  await shell.getByRole("button", { name: "Reader", exact: true }).click();
  await expect.poll(() => readerTop(doc)).toBe(para(60));

  // The page read back to its top: the article, and this tab's Reader too, start at the top.
  await shell.getByRole("button", { name: "Page", exact: true }).click();
  await expect.poll(async () => (await opened())?.text).toBe(para(60));
  const again = ((await callsOf(shell, "browser_open")).at(-1) as { tab: string }).tab;
  await shell.evaluate(
    ([t, u]) => window.__e2e.emit("browser-page", { tab: t, url: u, loading: false, can_go_back: false, can_go_forward: false }),
    [again, url],
  );
  await expect
    .poll(async () => {
      await shell.evaluate((t) => window.__e2e.emit("browser-place", { tab: t, place: null }), again);
      return stored(shell, "lattice.readingPlaces");
    })
    .not.toContain("Paragraph 60");
  await shell.getByRole("button", { name: "Reader", exact: true }).click();
  await expect(doc.getByText(para(79))).toBeAttached();
  await shell.waitForTimeout(300);
  expect(await doc.evaluate((el) => el.scrollTop)).toBe(0);
  // The page comes back in its webview with no place, which `browser_open` takes for its top.
  await shell.getByRole("button", { name: "Page", exact: true }).click();
  await expect.poll(async () => (await callsOf(shell, "browser_open")).at(-1)).toMatchObject({ tab: again, place: null, fromReader: true });
});

test("the same article in two tabs keeps a place in each", async ({ shell }) => {
  await start(shell);
  await (await listRow(shell, LONG)).click();
  const doc = shell.locator(".doc-scroll");
  await doc.getByText(para(20)).evaluate((el) => el.scrollIntoView({ block: "start" }));
  await (await listRow(shell, LONG)).click({ modifiers: ["Control"] });
  const tabs = shell.getByRole("tab");
  await expect(tabs).toHaveCount(2);
  await tabs.nth(1).click();
  await expect.poll(() => readerTop(doc), "a new tab opens where the article was left").toBe(para(20));
  await doc.getByText(para(50)).evaluate((el) => el.scrollIntoView({ block: "start" }));
  await expect.poll(() => stored(shell, "lattice.readingPlaces")).toContain(para(50));
  await tabs.nth(0).click();
  await expect.poll(() => readerTop(doc)).toBe(para(20));
  await tabs.nth(1).click();
  await expect.poll(() => readerTop(doc)).toBe(para(50));
  // Shown again at its own place, a tab's Page view opens there, not at the other tab's.
  await tabs.nth(0).click();
  await expect.poll(() => readerTop(doc)).toBe(para(20));
  await shell.getByRole("button", { name: "Page", exact: true }).click();
  await expect.poll(async () => ((await callsOf(shell, "browser_open")).at(-1) as { place: { text: string } | null }).place?.text).toBe(para(20));
});

test("a page whose article was deleted keeps no place for it", async ({ shell }) => {
  await start(shell);
  await (await listRow(shell, LONG)).click();
  await shell.getByRole("button", { name: "Page", exact: true }).click();
  await expect.poll(async () => (await callsOf(shell, "browser_open")).length).toBeGreaterThan(0);
  const tab = ((await callsOf(shell, "browser_open")).at(-1) as { tab: string }).tab;
  const place = (text: string) => shell.evaluate(([t, x]) => window.__e2e.emit("browser-place", { tab: t, place: { text: x, at: 0 } }), [tab, text]);
  await shell.evaluate(
    ([t, u]) => window.__e2e.emit("browser-page", { tab: t, url: u, loading: false, can_go_back: false, can_go_forward: false }),
    [tab, ARTICLES[1].original_url],
  );
  await expect
    .poll(async () => {
      await place("Paragraph 5 of the long");
      return stored(shell, "lattice.readingPlaces");
    })
    .toContain("Paragraph 5 of the long");

  await shell.getByRole("button", { name: /^その他/ }).click();
  await shell.getByRole("menuitem", { name: "ライブラリから削除…" }).click();
  await shell.getByRole("alertdialog").getByRole("button", { name: "削除", exact: true }).click();
  await expect.poll(() => callsOf(shell, "delete_articles")).toEqual([{ ids: [ARTICLES[1].id] }]);
  // Its id may come back for the next article saved: the page, no longer saved, writes nothing under it.
  await place("Paragraph 9 of the long");
  await shell.waitForTimeout(300);
  expect(await stored(shell, "lattice.readingPlaces")).not.toContain("Paragraph 9 of the long");
});

test("an article read into the long listing at its end opens there again", async ({ shell }) => {
  await start(shell);
  const listing = ARTICLES[3].title!;
  await (await listRow(shell, listing)).click();
  const doc = shell.locator(".doc-scroll");
  await expect(doc.getByText("code line 149")).toBeAttached();
  await doc.evaluate((el) => el.scrollTo(0, el.scrollHeight));
  const end = await doc.evaluate((el) => el.scrollTop);
  expect(end).toBeGreaterThan(0);
  await expect.poll(() => stored(shell, "lattice.readingPlaces")).toContain("code line 0");
  await (await listRow(shell, ARTICLES[2].title!)).click();
  await (await listRow(shell, listing)).click();
  await expect.poll(() => doc.evaluate((el) => el.scrollTop)).toBeGreaterThan(end - 50);
  // The Page view cannot find a listing (pre is not translated): it gets the last prose above it.
  const lastProse = ARTICLES[3].language === "ja" ? "実運用で得た知見をまとめた。" : "Measure before you optimize.";
  await shell.getByRole("button", { name: "Page", exact: true }).click();
  await expect.poll(async () => ((await callsOf(shell, "browser_open")).at(-1) as { place: { text: string } | null }).place?.text).toBe(lastProse);
});

test("a Page view place the Reader does not have leaves the tab's own, and stays for the page", async ({ shell }) => {
  await start(shell);
  await (await listRow(shell, LONG)).click();
  const doc = shell.locator(".doc-scroll");
  await doc.getByText(para(20)).evaluate((el) => el.scrollIntoView({ block: "start" }));
  await shell.getByRole("button", { name: "Page", exact: true }).click();
  await expect.poll(async () => (await callsOf(shell, "browser_open")).length).toBeGreaterThan(0);
  const tab = ((await callsOf(shell, "browser_open")).at(-1) as { tab: string }).tab;
  await shell.evaluate(
    ([t, u]) => window.__e2e.emit("browser-page", { tab: t, url: u, loading: false, can_go_back: false, can_go_forward: false }),
    [tab, ARTICLES[1].original_url],
  );
  const comments = "A comment under the article, which the Reader does not have.";
  await expect
    .poll(async () => {
      await shell.evaluate(([t, x]) => window.__e2e.emit("browser-place", { tab: t, place: { text: x, at: 0 } }), [tab, comments]);
      return stored(shell, "lattice.readingPlaces");
    })
    .toContain(comments);
  await shell.getByRole("button", { name: "Reader", exact: true }).click();
  await expect.poll(() => readerTop(doc), "the tab's own place").toBe(para(20));
  // A block above growing (a translation arriving) moves the scrollTop by itself, through scroll anchoring.
  await doc.getByText(para(5)).evaluate((el) => (el.style.paddingBottom = "300px"));
  await shell.waitForTimeout(500);
  await shell.getByRole("button", { name: "Page", exact: true }).click();
  await expect
    .poll(async () => ((await callsOf(shell, "browser_open")).at(-1) as { place: { text: string } | null }).place?.text, "not this Reader's top over it")
    .toBe(comments);
});

test("in a listing, the Reader keeps its place there and gives the Page view the paragraph after it", async ({ shell }) => {
  await start(shell);
  const article = ARTICLES[4].title!;
  await (await listRow(shell, article)).click();
  const doc = shell.locator(".doc-scroll");
  await doc.getByText("listing line 0").evaluate((el) => {
    const scroller = el.closest(".doc-scroll")!;
    const code = el.closest("[id^='b-']")!;
    scroller.scrollTop += code.getBoundingClientRect().top - scroller.getBoundingClientRect().top + code.getBoundingClientRect().height * 0.6;
  });
  await expect.poll(() => stored(shell, "lattice.readingPlaces")).toContain("The paragraph after the listing.");
  await shell.getByRole("button", { name: "Page", exact: true }).click();
  await expect
    .poll(async () => ((await callsOf(shell, "browser_open")).at(-1) as { place: { text: string } | null }).place?.text)
    .toBe("The paragraph after the listing.");
  await shell.getByRole("button", { name: "Reader", exact: true }).click();
  await expect.poll(() => readerTop(doc), "inside the listing again").toContain("listing line 0");
});

test("a Page view place the Reader lacks gives way once the reader moves, also back to where the Reader opened", async ({ shell }) => {
  await start(shell);
  await (await listRow(shell, LONG)).click();
  const doc = shell.locator(".doc-scroll");
  await doc.getByText(para(20)).evaluate((el) => el.scrollIntoView({ block: "start" }));
  await shell.getByRole("button", { name: "Page", exact: true }).click();
  await expect.poll(async () => (await callsOf(shell, "browser_open")).length).toBeGreaterThan(0);
  const tab = ((await callsOf(shell, "browser_open")).at(-1) as { tab: string }).tab;
  await shell.evaluate(
    ([t, u]) => window.__e2e.emit("browser-page", { tab: t, url: u, loading: false, can_go_back: false, can_go_forward: false }),
    [tab, ARTICLES[1].original_url],
  );
  const comments = "A comment under the article, which the Reader does not have.";
  await expect
    .poll(async () => {
      await shell.evaluate(([t, x]) => window.__e2e.emit("browser-place", { tab: t, place: { text: x, at: 0 } }), [tab, comments]);
      return stored(shell, "lattice.readingPlaces");
    })
    .toContain(comments);
  await shell.getByRole("button", { name: "Reader", exact: true }).click();
  await expect.poll(() => readerTop(doc)).toBe(para(20));
  await doc.getByText(para(30)).evaluate((el) => el.scrollIntoView({ block: "start" }));
  await expect.poll(() => stored(shell, "lattice.readingPlaces")).toContain(para(30));
  await doc.getByText(para(20)).evaluate((el) => el.scrollIntoView({ block: "start" }));
  await expect.poll(() => stored(shell, "lattice.readingPlaces"), "back where it opened is the reader's place too").toContain(para(20));
});

/** The Library list, from the drawer's upper level. */
const showLibrary = async (page: Page) => {
  await toRoot(page);
  await navItem(page, "ライブラリ").click();
  await expect(listTitle(page)).toHaveText("ライブラリ");
};

test("each list shows the filters last used in it: after the settings, another list, and a restart", async ({ app }) => {
  await showLibrary(app);
  await filterByTag(app, "rust");

  await app.locator(".rail").getByRole("button", { name: "設定" }).click();
  await app.keyboard.press("Escape");
  await showLibrary(app);
  await expect(chips(app)).toHaveText("タグrust");

  await toRoot(app);
  await navItem(app, "お気に入り").click();
  await expect(listTitle(app)).toHaveText("お気に入り");
  await expect(chips(app), "nothing kept for this list").toHaveCount(0);
  await showLibrary(app);
  await expect(chips(app)).toHaveText("タグrust");

  await toRoot(app);
  await navItem(app, "すべての記事").click();
  await filterByTag(app, "postgres");
  await app.reload();
  await expect(listTitle(app), "the list the app starts in").toHaveText("すべての記事", { timeout: 30_000 });
  await expect(chips(app)).toHaveText("タグpostgres");
  await showLibrary(app);
  await expect(chips(app)).toHaveText("タグrust");
});

test("a list whose filters were cleared, chip by chip or with Esc, shows none again", async ({ app }) => {
  await showLibrary(app);
  await filterByTag(app, "rust");
  await list(app).getByRole("button", { name: "タグの絞り込みを解除" }).click();
  await expect(chips(app)).toHaveCount(0);
  await toRoot(app);
  await navItem(app, "お気に入り").click();
  await showLibrary(app);
  await expect(chips(app)).toHaveCount(0);

  await filterByTag(app, "rust");
  await app.keyboard.press("Escape");
  await expect(chips(app)).toHaveCount(0);
  await toRoot(app);
  await navItem(app, "お気に入り").click();
  await showLibrary(app);
  await expect(chips(app)).toHaveCount(0);
});

test("the 重要 chip follows a threshold changed while another list is shown", async ({ app }) => {
  await showImportant(app);
  await filterByTag(app, "postgres");
  await toRoot(app);
  await navItem(app, "お気に入り").click();
  await app.locator(".rail").getByRole("button", { name: "設定" }).click();
  await app
    .getByRole("navigation", { name: "設定カテゴリ" })
    .locator(".ni")
    .filter({ has: app.locator(".label").getByText("重要度", { exact: true }) })
    .click();
  const threshold = app.locator("#relevance-threshold");
  await threshold.selectOption("5");
  await threshold.evaluate((e) => (e as HTMLElement).blur());
  await app.keyboard.press("Escape");
  await expect(listTitle(app)).toHaveText("お気に入り");
  await toRoot(app);
  await navItem(app, "すべての記事").click();
  const chip = list(app).locator(".chip.tog").filter({ hasText: /^重要/ });
  await expect(chip, "the new threshold took effect").toHaveText("重要5+");
  await expect(chip).toHaveAttribute("aria-pressed", "true");
  await expect(chips(app)).toHaveText("タグpostgres");
  await expect(listCount(app)).toHaveText(new RegExp(`^${ARTICLES.filter((a) => a.relevance === 5 && a.tags.includes("postgres")).length} / `));
});

/** What each list keeps when the app starts. */
const keepFacets = (shell: Page, kept: unknown) => shell.addInitScript((v) => localStorage.setItem("lattice.scopeFacets", v), JSON.stringify(kept));
const openFeeds = async (shell: Page) => {
  await toRoot(shell);
  await shell.locator(".nav").getByRole("button", { name: "ソースを管理" }).click();
  await expect(shell.locator("main.manage h1")).toHaveText("フィードを管理");
};

test("a deleted group leaves no filters behind, in its own list, in the others, or in a group made with its id", async ({ shell }) => {
  const kept = [
    [scopeKey({ kind: "group", id: 2 }), { ...NO_FACETS, tags: ["rust"] }],
    [scopeKey({ kind: "kind", article_kind: "library" }), { ...NO_FACETS, groups: [2] }],
    [scopeKey({ kind: "all" }), { ...NO_FACETS, groups: [2] }],
  ];
  await keepFacets(shell, kept);
  await shell.goto("/");
  await expect(chips(shell)).toHaveText("ワークスペースRust勉強会");
  const remove = async (name: string) => {
    await toRoot(shell);
    await navItem(shell, name).click();
    await toRoot(shell);
    await navItem(shell, name).click({ button: "right" });
    await shell.getByRole("menuitem", { name: "削除" }).click();
    await shell
      .getByRole("alertdialog", { name: `ワークスペース「${name}」を削除しますか？` })
      .getByRole("button", { name: "削除", exact: true })
      .click();
  };
  await remove("Rust勉強会");
  await expect(listTitle(shell)).toHaveText("すべての記事");
  await toRoot(shell);
  await expect(navItem(shell, "Rust勉強会")).toHaveCount(0);
  await expect(chips(shell)).toHaveCount(0);
  await showLibrary(shell);
  await expect(chips(shell)).toHaveCount(0);

  // With 空のグループ gone too, the next group gets Rust勉強会's id, as SQLite gives out the highest one again.
  await remove("空のワークスペース");
  await toRoot(shell);
  await expect(navItem(shell, "空のワークスペース")).toHaveCount(0);
  await shell.locator(".nav").getByRole("button", { name: "ワークスペースを管理" }).click();
  await shell.getByRole("textbox", { name: "ワークスペースを作成" }).fill("新規");
  await shell.getByRole("textbox", { name: "ワークスペースを作成" }).press("Enter");
  await toRoot(shell);
  await navItem(shell, "新規").click();
  await expect(listTitle(shell)).toHaveText("新規");
  await expect(chips(shell)).toHaveCount(0);
  expect(await stored(shell, "lattice.scopeFacets")).toBe("[]");
});

test("a feed removed on the feeds screen leaves the shown list's filters and the kept ones", async ({ shell }) => {
  await keepFacets(shell, [
    [scopeKey({ kind: "feed", id: 1 }), { ...NO_FACETS, tags: ["postgres"] }],
    [scopeKey({ kind: "all" }), { ...NO_FACETS, feeds: [1] }],
  ]);
  await shell.goto("/");
  await expect(chips(shell)).toHaveText("ソースPostgres Weekly");
  await openFeeds(shell);
  await shell.getByRole("button", { name: "Postgres Weeklyを削除" }).click();
  await shell.getByRole("button", { name: "フィードを削除" }).click();
  await expect(shell.getByRole("row", { name: /Postgres Weekly/ })).toHaveCount(0);
  // Esc goes back without choosing a list, so the chips shown are the ones held, not ones read again.
  await shell.keyboard.press("Escape");
  await expect(listTitle(shell)).toHaveText("すべての記事");
  await expect(chips(shell)).toHaveCount(0);
  await expect.poll(() => stored(shell, "lattice.scopeFacets")).toBe("[]");
});

test("a deleted folder's filters do not open a folder made with its id", async ({ shell }) => {
  await keepFacets(shell, [[scopeKey({ kind: "folder", id: 1 }), { ...NO_FACETS, tags: ["rust"] }]]);
  await shell.goto("/");
  await expect(list(shell).locator(".row").first()).toBeVisible();
  const folders = shell.getByRole("region", { name: "フォルダ" });
  const make = async (name: string) => {
    await folders.getByRole("textbox", { name: "フォルダ名" }).fill(name);
    await folders.getByRole("button", { name: "作成" }).click();
    await expect(folders.getByRole("textbox", { name: `フォルダ「${name}」の名前` })).toHaveValue(name);
    await shell.getByLabel("Postgres Weeklyのフォルダ").selectOption({ label: name });
    await toRoot(shell);
    await expect(navItem(shell, name)).toBeVisible();
  };
  await openFeeds(shell);
  await make("A");
  await toRoot(shell);
  await navItem(shell, "A").click();
  await expect(chips(shell), "the kept filters belong to the first folder").toHaveText("タグrust");
  await toRoot(shell);
  await navItem(shell, "A").click({ button: "right" });
  await shell.getByRole("menuitem", { name: "削除" }).click();
  await shell.getByRole("alertdialog", { name: "フォルダ「A」を削除しますか？" }).getByRole("button", { name: "削除", exact: true }).click();
  await toRoot(shell);
  await expect(navItem(shell, "A")).toHaveCount(0);
  await openFeeds(shell);
  await make("B");
  await toRoot(shell);
  await navItem(shell, "B").click();
  await expect(listTitle(shell)).toHaveText("B");
  await expect(chips(shell)).toHaveCount(0);
  expect(await stored(shell, "lattice.scopeFacets")).toBe("[]");
});
