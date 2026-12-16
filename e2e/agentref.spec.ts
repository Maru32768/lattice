// エージェント用にコピー: the reference to an article, or to the passage selected in it, that an agent's `get` reads.
import { test, expect, list, callsOf, openPage, chatScope, pickScope } from "./harness.ts";
import { ARTICLES, SNAPSHOT_ID } from "./fixtures.ts";
import type { Page } from "@playwright/test";
import type { Screen } from "../src/api";

const article = ARTICLES.find((a) => a.id !== SNAPSHOT_ID && a.title && a.fetch_status === "ok" && a.language !== "ja")!;
/** Its two paragraphs, after the heading. */
const [first, second] = [article.id * 100 + 2, article.id * 100 + 3];
const ref = `lattice:article/${article.id}`;

const clipboard = (page: Page) => page.evaluate(() => navigator.clipboard.readText());
const menu = (page: Page) => page.getByRole("menu");
const bar = (page: Page) => page.locator(".vw-cap");
/** What the window last told the MCP server it shows. */
const sent = async (page: Page) => ((await callsOf(page, "mcp_screen")).at(-1) as { screen: Screen } | undefined)?.screen;

test.beforeEach(async ({ app }) => {
  await app.context().grantPermissions(["clipboard-read", "clipboard-write"]);
  await app.evaluate(() => navigator.clipboard.writeText(""));
});

test("the row's, the tab's and the Reader's menus copy the article's reference", async ({ app }) => {
  const row = list(app).locator(".row", { hasText: article.title! });
  await row.click({ button: "right" });
  await menu(app).getByRole("menuitem", { name: "エージェント用にコピー" }).click();
  await expect.poll(() => clipboard(app)).toBe(ref);

  await row.click();
  await expect(app.locator(".art-title")).toHaveText(article.title!);
  await app.evaluate(() => navigator.clipboard.writeText(""));
  await app.locator(".dpane").first().getByRole("tab").first().click({ button: "right" });
  await menu(app).getByRole("menuitem", { name: "エージェント用にコピー" }).click();
  await expect.poll(() => clipboard(app)).toBe(ref);

  await app.evaluate(() => navigator.clipboard.writeText(""));
  await app.locator(".docbar [aria-haspopup=menu]").last().click();
  await menu(app).getByRole("menuitem", { name: "エージェント用にコピー" }).click();
  await expect.poll(() => clipboard(app)).toBe(ref);

  // A right-click leaves the open article selected: the item copies the row's article, not that one.
  const other = ARTICLES.find((a) => a.id !== article.id && a.title && a.fetch_status === "ok")!;
  await app.evaluate(() => navigator.clipboard.writeText(""));
  await list(app).locator(".row", { hasText: other.title! }).click({ button: "right" });
  await expect(app.locator(".art-title")).toHaveText(article.title!);
  await menu(app).getByRole("menuitem", { name: "エージェント用にコピー" }).click();
  await expect.poll(() => clipboard(app)).toBe(`lattice:article/${other.id}`);
});

test("the bar over a selected passage copies the blocks it starts and ends in", async ({ app }) => {
  await list(app).locator(".row", { hasText: article.title! }).click();
  await expect(app.locator(".art-title")).toHaveText(article.title!);

  // A triple click selects up to the start of the next block, which the passage does not take.
  await app.locator(`#b-${first} p`).click({ clickCount: 3 });
  await bar(app).getByRole("button", { name: "エージェント用にコピー" }).click();
  await expect(bar(app)).toHaveText("参照をコピーしました");
  await expect.poll(() => clipboard(app)).toBe(`${ref}#b${first}`);

  await app.evaluate(
    ([from, to]) => {
      const [start, end] = [from, to].map((id) => document.querySelector(`#b-${id} p`)!);
      const r = document.createRange();
      r.setStart(start, 0);
      r.setEnd(end, end.childNodes.length);
      start.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true }));
      getSelection()!.removeAllRanges();
      getSelection()!.addRange(r);
      end.dispatchEvent(new MouseEvent("mouseup", { bubbles: true }));
    },
    [first, second],
  );
  await bar(app).getByRole("button", { name: "エージェント用にコピー" }).click();
  await expect.poll(() => clipboard(app)).toBe(`${ref}#b${first}-b${second}`);

  // A drag from the blank space after a paragraph's last line starts at that paragraph's end, taking none of it.
  await app.evaluate(
    ([from, to]) => {
      const [start, end] = [from, to].map((id) => document.querySelector(`#b-${id} p`)!);
      const r = document.createRange();
      r.setStart(start, start.childNodes.length);
      r.setEnd(end, end.childNodes.length);
      start.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true }));
      getSelection()!.removeAllRanges();
      getSelection()!.addRange(r);
      end.dispatchEvent(new MouseEvent("mouseup", { bubbles: true }));
    },
    [first, second],
  );
  await bar(app).getByRole("button", { name: "エージェント用にコピー" }).click();
  await expect.poll(() => clipboard(app)).toBe(`${ref}#b${second}`);
});

test("an open tooltip's text does not make the paragraph it hangs from part of the reference", async ({ app }) => {
  const snapshot = ARTICLES.find((a) => a.id === SNAPSHOT_ID)!;
  await list(app).locator(".row", { hasText: snapshot.title! }).click();
  await app.locator("#b-102 .sent").hover();
  await expect(app.locator("#b-102 .pop")).toBeVisible();
  // As a drag down from the blank after the first paragraph's line, across its tooltip.
  await app.evaluate(() => {
    const [start, end] = ["#b-102 p", "#b-103 p"].map((s) => document.querySelector(s)!);
    const r = document.createRange();
    r.setStart(start, start.childNodes.length);
    r.setEnd(end, end.childNodes.length);
    start.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true }));
    getSelection()!.removeAllRanges();
    getSelection()!.addRange(r);
    end.dispatchEvent(new MouseEvent("mouseup", { bubbles: true }));
  });
  await bar(app).getByRole("button", { name: "エージェント用にコピー" }).click();
  await expect.poll(() => clipboard(app)).toBe(`lattice:article/${SNAPSHOT_ID}#b103`);
});

test("the window tells the MCP server its articles, the one in focus and the passage selected in it", async ({ app }) => {
  const other = ARTICLES.find((a) => a.id !== article.id && a.title && a.fetch_status === "ok")!;
  await list(app).locator(".row", { hasText: other.title! }).click();
  await expect.poll(() => sent(app)).toEqual({ focused: other.id, passage: null, open: [other.id] });
  await list(app)
    .locator(".row", { hasText: article.title! })
    .click({ modifiers: ["Control"] });
  await app.locator(".dpane").first().getByRole("tab").nth(1).click();
  await expect(app.locator(".art-title")).toHaveText(article.title!);
  await expect.poll(() => sent(app)).toEqual({ focused: article.id, passage: null, open: [other.id, article.id] });

  await app.locator(`#b-${first} p`).click({ clickCount: 3 });
  await expect(bar(app)).toBeVisible();
  const quote = (await app.locator(`#b-${first} p`).textContent())!.trim();
  await expect.poll(async () => (await sent(app))?.passage).toEqual({ ref: `${ref}#b${first}`, text: expect.stringContaining(quote.slice(0, 20)) });
  // Leaving the selection drops it.
  await app.locator(".art-title").click();
  await expect(bar(app)).toBeHidden();
  await expect.poll(async () => (await sent(app))?.passage).toBeNull();
});

test("a passage stays selected for the agent when its bar closes over it", async ({ app }) => {
  await list(app).locator(".row", { hasText: article.title! }).click();
  await app.locator(`#b-${first} p`).click({ clickCount: 3 });
  await expect.poll(async () => (await sent(app))?.passage?.ref).toBe(`${ref}#b${first}`);
  // The bar closes 2 s after a copy, and on a scroll, the text staying selected.
  await bar(app).getByRole("button", { name: "エージェント用にコピー" }).click();
  await expect(bar(app)).toBeHidden();
  expect(await app.evaluate(() => window.getSelection()!.isCollapsed)).toBe(false);
  expect((await sent(app))?.passage?.ref).toBe(`${ref}#b${first}`);
  // Low enough for the article to scroll.
  await app.setViewportSize({ width: 1440, height: 500 });
  await app.locator(`#b-${first} p`).click({ clickCount: 3 });
  await expect(bar(app)).toBeVisible();
  expect(await app.locator(".doc-scroll").evaluate((el) => (el.scrollBy(0, 40), el.scrollTop)), "the article scrolls").toBeGreaterThan(0);
  await expect(bar(app)).toBeHidden();
  expect(await app.evaluate(() => window.getSelection()!.isCollapsed)).toBe(false);
  expect((await sent(app))?.passage?.ref).toBe(`${ref}#b${first}`);
  // Keys (visual mode, a find's next match) move the selection with the bar closed.
  await app.evaluate(
    ([a, b]) => window.getSelection()!.setBaseAndExtent(document.querySelector(`#b-${a} p`)!, 0, document.querySelector(`#b-${b} p`)!, 1),
    [first, second],
  );
  await expect.poll(async () => (await sent(app))?.passage?.ref).toBe(`${ref}#b${first}-b${second}`);
  await app.locator(".art-title").click();
  await expect.poll(async () => (await sent(app))?.passage).toBeNull();
});

test("a passage selected in one pane is not the other pane's, though it shows the same article", async ({ app }) => {
  await list(app).locator(".row", { hasText: article.title! }).click();
  await app.keyboard.press("Control+\\");
  await list(app).locator(".row", { hasText: article.title! }).click();
  await expect(app.locator(".dpane .art-title")).toHaveText([article.title!, article.title!]);
  await app.locator(".dpane").first().locator(`#b-${first} p`).click({ clickCount: 3 });
  await expect.poll(async () => (await sent(app))?.passage?.ref).toBe(`${ref}#b${first}`);
  // A key, not a click, so that the selection stays.
  await app.keyboard.press("Control+L");
  await expect(app.locator(".dpane").nth(1)).toHaveClass(/focused/);
  await expect.poll(() => sent(app)).toMatchObject({ focused: article.id, passage: null });
});

test("a saved article's page opened behind is open before it is shown", async ({ app }) => {
  const other = ARTICLES.find((a) => a.id !== article.id && a.title && a.fetch_status === "ok")!;
  await openPage(app, article.title!);
  await list(app)
    .locator(".row", { hasText: other.title! })
    .click({ modifiers: ["Control"] });
  await expect.poll(() => sent(app)).toEqual({ focused: article.id, passage: null, open: [article.id, other.id] });
  await app.locator(".dpane").first().getByRole("tab").nth(1).click();
  await expect.poll(() => sent(app)).toEqual({ focused: other.id, passage: null, open: [article.id, other.id] });
});

test("the articles of a pane not in focus are open, and the focused pane's is the one in focus", async ({ app }) => {
  const other = ARTICLES.find((a) => a.id !== article.id && a.title && a.fetch_status === "ok")!;
  await list(app).locator(".row", { hasText: article.title! }).click();
  await app.keyboard.press("Control+\\");
  await list(app).locator(".row", { hasText: other.title! }).click();
  await expect(app.locator(".dpane .art-title")).toHaveText([article.title!, other.title!]);
  await expect.poll(() => sent(app)).toEqual({ focused: other.id, passage: null, open: [article.id, other.id] });
  await app.locator(".dpane").first().locator(".art-title").click();
  await expect.poll(() => sent(app)).toEqual({ focused: article.id, passage: null, open: [article.id, other.id] });
});

test("a Reader turned into the Page view takes its selection with it", async ({ app }) => {
  await list(app).locator(".row", { hasText: article.title! }).click();
  await app.locator(`#b-${first} p`).click({ clickCount: 3 });
  await expect.poll(async () => (await sent(app))?.passage?.ref).toBe(`${ref}#b${first}`);
  await app.locator(".docbar").getByRole("button", { name: "Page" }).click();
  await expect.poll(async () => (await callsOf(app, "browser_open")).length).toBeGreaterThan(0);
  const { tab, url } = (await callsOf(app, "browser_open")).at(-1) as { tab: string; url: string };
  await app.evaluate((p) => window.__e2e.emit("browser-page", p), { tab, url, loading: false, can_go_back: false, can_go_forward: false });
  await expect.poll(() => sent(app)).toEqual({ focused: article.id, passage: null, open: [article.id] });
});

test("a page names its saved article through an anchor, and through pushState while its lookup waits, and none once it leaves for another page until that one's lookup answers", async ({
  shell,
}) => {
  // The lookups wait, as the backend's do, so that each step's state is on screen before the answer.
  await shell.addInitScript(() => void (window.__e2eHold = ["article_for_url"]));
  await shell.goto("/");
  await expect(list(shell).locator(".row").first()).toBeVisible({ timeout: 30_000 });
  const other = ARTICLES.find((a) => a.id !== article.id && a.title && a.fetch_status === "ok")!;
  await openPage(shell, article.title!);
  const { tab, url } = (await callsOf(shell, "browser_open")).at(-1) as { tab: string; url: string };
  await list(shell)
    .locator(".row", { hasText: other.title! })
    .click({ modifiers: ["Control"] });
  await shell.locator(".rail").getByRole("button", { name: "対話" }).click();
  await pickScope(shell, article.title!);
  const indexed = shell.locator(".docbar .indexed");
  const go = async (to: string, loading: boolean) => {
    await shell.evaluate((p) => window.__e2e.emit("browser-page", p), { tab, url: to, loading, can_go_back: true, can_go_forward: false });
    await expect(shell.locator(".docbar .url-pill")).toHaveAttribute("title", to);
  };
  const named = async (id: number | null) => {
    await expect.poll(() => sent(shell)).toEqual({ focused: id, passage: null, open: id == null ? [other.id] : [id, other.id] });
    await expect(chatScope(shell)).toHaveText(id === article.id ? article.title! : "開いている記事すべて(1件)");
    await expect(indexed).toHaveCount(id == null ? 0 : 1);
  };
  await named(article.id);

  await go(`${url}#part`, false);
  await named(article.id);
  await go(`${url}?page=2`, false);
  await named(article.id);
  // Back (a popstate): its own answer first, then the late ones for the URLs it was at before, none found (?page=2), which are dropped.
  await go(`${url}#part`, false);
  await shell.evaluate(() => window.__e2e.release("article_for_url", -1));
  await named(article.id);
  await shell.evaluate(() => window.__e2e.release("article_for_url"));
  await named(article.id);

  // A link: the next document starts loading while the lookup for the page it left still waits.
  await go(`${url}#again`, false);
  await go(other.original_url, true);
  await named(null);
  await shell.evaluate(() => window.__e2e.release("article_for_url"));
  await shell.evaluate(() => new Promise((r) => setTimeout(r, 100)));
  await named(null);
  await go(other.original_url, false);
  await named(null);
  await shell.evaluate(() => window.__e2e.release("article_for_url"));
  await expect.poll(() => sent(shell)).toMatchObject({ focused: other.id });
  await expect(indexed).toHaveCount(1);
});

test("a saved page restored with the window keeps its article through a redirect on the load that reopens it", async ({ shell }) => {
  const url = article.original_url;
  const layout = { root: { kind: "pane", id: 1, tabs: [{ kind: "page", id: 3, key: "k1", url, title: "P", saved: article.id }], active: 3 }, focused: 1 };
  await shell.addInitScript((l) => {
    localStorage.setItem("lattice.layout", l);
    window.__e2eHold = ["article_for_url"];
  }, JSON.stringify(layout));
  await shell.goto("/");
  await expect(list(shell).locator(".row").first()).toBeVisible({ timeout: 30_000 });
  await expect.poll(async () => (await callsOf(shell, "browser_open")).length).toBeGreaterThan(0);
  await shell.locator(".rail").getByRole("button", { name: "対話" }).click();
  await pickScope(shell, article.title!);
  const redirected = `${url}#from-redirect`;
  for (const loading of [true, false]) {
    await shell.evaluate((p) => window.__e2e.emit("browser-page", p), { tab: "k1", url: redirected, loading, can_go_back: false, can_go_forward: false });
    await expect(shell.locator(".docbar .url-pill")).toHaveAttribute("title", redirected);
    await expect.poll(() => sent(shell)).toEqual({ focused: article.id, passage: null, open: [article.id] });
    await expect(chatScope(shell)).toHaveText(article.title!);
    await expect(shell.locator(".docbar .indexed")).toHaveCount(1);
  }
});

test("a saved page whose webview was evicted while hidden keeps its article through a redirect on the load that reopens it", async ({ shell }) => {
  await shell.addInitScript(() => void (window.__e2eHold = ["article_for_url"]));
  await shell.goto("/");
  await expect(list(shell).locator(".row").first()).toBeVisible({ timeout: 30_000 });
  const other = ARTICLES.find((a) => a.id !== article.id && a.title && a.fetch_status === "ok")!;
  await openPage(shell, article.title!);
  const { tab, url } = (await callsOf(shell, "browser_open")).at(-1) as { tab: string; url: string };
  await list(shell)
    .locator(".row", { hasText: other.title! })
    .click({ modifiers: ["Control"] });
  const tabs = shell.locator(".dpane").first().getByRole("tab");
  await tabs.nth(1).click();
  await shell.evaluate((k) => void (window.__e2eNoWebview = [k]), tab);
  const opens = (await callsOf(shell, "browser_open")).length;
  await tabs.first().click();
  await expect.poll(async () => (await callsOf(shell, "browser_open")).slice(opens)).toContainEqual(expect.objectContaining({ tab }));
  await shell.locator(".rail").getByRole("button", { name: "対話" }).click();
  await pickScope(shell, article.title!);
  const redirected = `${url}#from-redirect`;
  for (const loading of [true, false]) {
    await shell.evaluate((p) => window.__e2e.emit("browser-page", p), { tab, url: redirected, loading, can_go_back: false, can_go_forward: false });
    await expect(shell.locator(".docbar .url-pill")).toHaveAttribute("title", redirected);
    await expect.poll(() => sent(shell)).toMatchObject({ focused: article.id });
    await expect(chatScope(shell)).toHaveText(article.title!);
    await expect(shell.locator(".docbar .indexed")).toHaveCount(1);
  }
});
