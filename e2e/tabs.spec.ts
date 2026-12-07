import { test, expect, listRow, callsOf } from "./harness.ts";
import { ARTICLES } from "./fixtures.ts";

const tabs = (page: import("@playwright/test").Page, pane = 0) => page.locator(".dpane").nth(pane).getByRole("tab");
/** The tabs' titles (without the favicon's letter). */
const titles = (page: import("@playwright/test").Page, pane = 0) => tabs(page, pane).locator(".tab-t");
const [a, b, c] = ARTICLES;

test("Ctrl-click opens a second tab behind the first; Ctrl+Tab cycles; Ctrl+W closes back to one", async ({ app }) => {
  await (await listRow(app, a.title!)).click();
  await expect(titles(app)).toHaveText([a.title!]);
  await (await listRow(app, b.title!)).click({ modifiers: ["Control"] });
  await expect(titles(app)).toHaveText([a.title!, b.title!]);
  // As in a browser, the article being read stays in front.
  await expect(tabs(app).nth(0)).toHaveAttribute("aria-selected", "true");
  await expect(app.locator(".art-title")).toHaveText(a.title!);

  await app.keyboard.press("Control+Tab");
  await expect(app.locator(".art-title")).toHaveText(b.title!);
  await (await listRow(app, c.title!)).click();
  // A plain click replaces the active tab.
  await expect(titles(app)).toHaveText([a.title!, c.title!]);

  await app.keyboard.press("Control+w");
  await expect(titles(app)).toHaveText([a.title!]);
  await expect(app.locator(".art-title")).toHaveText(a.title!);
});

test("middle-clicked rows open behind the article being read, in the order they were clicked", async ({ app }) => {
  await (await listRow(app, a.title!)).click();
  await (await listRow(app, b.title!)).click({ button: "middle" });
  await (await listRow(app, c.title!)).click({ button: "middle" });
  await expect(titles(app)).toHaveText([a.title!, b.title!, c.title!]);
  await expect(tabs(app).nth(0)).toHaveAttribute("aria-selected", "true");
  await expect(app.locator(".art-title")).toHaveText(a.title!);
});

test("a tab reorders by drag; middle-click closes it", async ({ app }) => {
  await (await listRow(app, a.title!)).click();
  await (await listRow(app, b.title!)).click({ modifiers: ["Control"] });
  const first = (await tabs(app).nth(0).boundingBox())!;
  const second = (await tabs(app).nth(1).boundingBox())!;
  await app.mouse.move(second.x + second.width / 2, second.y + second.height / 2);
  await app.mouse.down();
  await app.mouse.move(first.x + 4, first.y + first.height / 2, { steps: 6 });
  await app.mouse.up();
  // The backend runs the drag (tabdrag.spec.ts): over this window's first slot, it says so on release.
  await app.evaluate(() => window.__e2e.emit("tab-drag-drop", { label: "main", pane: 1, index: 0 }));
  await expect(titles(app)).toHaveText([b.title!, a.title!]);

  await tabs(app).nth(0).click({ button: "middle" });
  await expect(titles(app)).toHaveText([a.title!]);
});

test("the tablist holds the tabs alone; arrows, Home and End move between them, Delete closes one; a middle press let go over another tab closes neither", async ({
  app,
}) => {
  await (await listRow(app, a.title!)).click();
  await (await listRow(app, b.title!)).click({ modifiers: ["Control"] });
  await (await listRow(app, c.title!)).click({ modifiers: ["Control"] });
  const list = app.locator(".dpane").nth(0).getByRole("tablist");
  await expect(list.locator(":scope > *")).toHaveCount(3);
  await expect(list.getByRole("button", { name: "新しいタブ" })).toHaveCount(0);

  await tabs(app).nth(0).focus();
  await app.keyboard.press("ArrowRight");
  await expect(tabs(app).nth(1)).toBeFocused();
  await expect(tabs(app).nth(1)).toHaveAttribute("aria-selected", "true");
  await expect(app.locator(".art-title")).toHaveText(b.title!);
  await app.keyboard.press("End");
  await expect(tabs(app).nth(2)).toBeFocused();
  await expect(app.locator(".art-title")).toHaveText(c.title!);
  await app.keyboard.press("Home");
  await expect(tabs(app).nth(0)).toBeFocused();
  await app.keyboard.press("ArrowLeft");
  await expect(tabs(app).nth(2), "it wraps around").toBeFocused();
  await expect(tabs(app).nth(2)).toHaveAttribute("aria-selected", "true");

  const from = (await tabs(app).nth(0).boundingBox())!;
  const to = (await tabs(app).nth(1).boundingBox())!;
  await app.mouse.move(from.x + from.width / 2, from.y + from.height / 2);
  await app.mouse.down({ button: "middle" });
  await app.mouse.move(to.x + to.width / 2, to.y + to.height / 2, { steps: 4 });
  await app.mouse.up({ button: "middle" });
  await expect(titles(app)).toHaveText([a.title!, b.title!, c.title!]);

  await tabs(app).nth(2).focus();
  await app.keyboard.press("Delete");
  await expect(titles(app)).toHaveText([a.title!, b.title!]);
  await expect(tabs(app).nth(1)).toBeFocused();
});

test("a pane's strip scrolls its active tab into view", async ({ app }) => {
  await app.setViewportSize({ width: 640, height: 800 });
  await (await listRow(app, a.title!)).click();
  for (const x of ARTICLES.slice(1, 8)) {
    await (await listRow(app, x.title!)).click({ modifiers: ["Control"] });
  }
  const strip = app.locator(".dpane .tabs").first();
  await expect.poll(() => strip.evaluate((el) => el.scrollWidth > el.clientWidth), "the tabs overflow the strip").toBe(true);
  await expect.poll(() => strip.evaluate((el) => el.scrollLeft)).toBe(0);
  // Cycling back from the first tab: the strip scrolls to the last, which has not the keyboard.
  await app.keyboard.press("Control+Shift+Tab");
  await expect(tabs(app).last()).toHaveAttribute("aria-selected", "true");
  await expect.poll(() => strip.evaluate((el) => el.scrollLeft)).toBeGreaterThan(0);
  const [box, inner] = [(await strip.boundingBox())!, (await tabs(app).last().boundingBox())!];
  expect(inner.x + inner.width).toBeLessThanOrEqual(box.x + box.width);
});

test("split right makes a focused empty pane; the next click opens there; closing it merges back", async ({ app }) => {
  await (await listRow(app, a.title!)).click();
  await app.keyboard.press("Control+\\");
  const panes = app.locator(".dpane");
  await expect(panes).toHaveCount(2);
  await expect(panes.nth(1)).toHaveClass(/focused/);
  await expect(panes.nth(1)).toContainText("記事を選んでください");

  await (await listRow(app, b.title!)).click();
  await expect(titles(app, 1)).toHaveText([b.title!]);
  await expect(titles(app, 0)).toHaveText([a.title!]);

  const handle = app.getByRole("separator", { name: "ペインの幅" });
  await expect(handle).toHaveAttribute("aria-valuenow", "50");
  await handle.focus();
  await app.keyboard.press("Shift+ArrowRight");
  await expect(handle).toHaveAttribute("aria-valuenow", "58");
  const [left, right] = await Promise.all([panes.nth(0).boundingBox(), panes.nth(1).boundingBox()]);
  expect(left!.width / (left!.width + right!.width)).toBeCloseTo(0.58, 1);

  await panes.nth(0).click();
  await expect(panes.nth(0)).toHaveClass(/focused/);
  await app.keyboard.press("Control+-");
  await expect(panes).toHaveCount(3);
  await expect(app.getByRole("separator", { name: "ペインの高さ" })).toBeVisible();

  await panes.nth(1).getByRole("button", { name: "ペインを閉じる" }).click();
  await expect(panes).toHaveCount(2);
  await panes.nth(1).getByRole("button", { name: "ペインを閉じる" }).click();
  await expect(panes).toHaveCount(1);
  await expect(titles(app)).toHaveText([a.title!]);
});

test("the layout with its tabs survives a reload", async ({ app }) => {
  await (await listRow(app, a.title!)).click();
  await (await listRow(app, b.title!)).click({ modifiers: ["Control"] });
  await app.keyboard.press("Control+-");
  await (await listRow(app, c.title!)).click();
  await app.reload();
  await expect(app.locator(".dpane")).toHaveCount(2);
  await expect(titles(app, 0)).toHaveText([a.title!, b.title!]);
  await expect(titles(app, 1)).toHaveText([c.title!]);
  await expect(app.locator(".dpane").nth(1)).toHaveClass(/focused/);
});

test("a Page tab gets its own webview, titled by its host until the page names itself", async ({ app }) => {
  const url = "https://example.com/new-post";
  await app.keyboard.press("Control+p");
  await app.keyboard.insertText(url);
  await app.keyboard.press("Enter");
  await expect(titles(app)).toHaveText(["example.com"]);
  const opens = (await callsOf(app, "browser_open")) as { tab: string; url: string }[];
  expect(opens).toHaveLength(1);
  expect(opens[0]).toMatchObject({ tab: expect.stringMatching(/^[0-9a-z]+$/), url });
  const first = opens[0].tab;
  await app.evaluate((tab) => window.__e2e.emit("browser-title", { tab, title: "The page's own title" }), first);
  await expect(titles(app)).toHaveText(["The page's own title"]);

  await app.keyboard.press("Control+t");
  await expect(titles(app)).toHaveText(["The page's own title", "duckduckgo.com"]);
  const keys = ((await callsOf(app, "browser_open")) as { tab: string }[]).map((o) => o.tab);
  expect(keys).toHaveLength(2);
  expect(keys[0]).toBe(first);
  expect(keys[1], "its own webview").not.toBe(first);
  await expect.poll(() => callsOf(app, "browser_hide"), "muted too").toContainEqual({ tab: first, covered: false });

  await app.keyboard.press("Control+w");
  await expect(titles(app)).toHaveText(["The page's own title"]);
  await expect.poll(() => callsOf(app, "browser_close")).toEqual([{ tab: keys[1] }]);
});

test("a Reader in place of a Page hides its webview, the Page comes back in it, and closing the tab closes it", async ({ app }) => {
  await (await listRow(app, a.title!)).click();
  await app.getByRole("button", { name: "Page", exact: true }).click();
  await expect.poll(async () => (await callsOf(app, "browser_open")).length).toBe(1);
  const [{ tab }] = (await callsOf(app, "browser_open")) as { tab: string }[];
  await app.getByRole("button", { name: "Reader", exact: true }).click();
  await expect(app.locator(".art-title")).toHaveText(a.title!);
  await expect.poll(() => callsOf(app, "browser_hide"), "muted too").toContainEqual({ tab, covered: false });
  await app.getByRole("button", { name: "Page", exact: true }).click();
  await expect
    .poll(async () => ((await callsOf(app, "browser_open")) as { tab: string; fromReader: boolean }[]).map((o) => [o.tab, o.fromReader]))
    .toEqual([
      [tab, false],
      [tab, true],
    ]);
  expect(await callsOf(app, "browser_close"), "hidden while the Reader showed, not closed").toEqual([]);

  await app.getByRole("button", { name: "Reader", exact: true }).click();
  await expect(app.locator(".art-title")).toHaveText(a.title!);
  await app.keyboard.press("Control+w");
  await expect.poll(() => callsOf(app, "browser_close")).toEqual([{ tab }]);
});

test("a chat citation and a palette article open in a new tab on Ctrl / middle click", async ({ app }) => {
  await (await listRow(app, a.title!)).click();
  await app.locator(".rail").getByRole("button", { name: "対話" }).click();
  await app.getByRole("button", { name: "会話を選ぶ" }).click();
  await app.getByRole("menuitemradio", { name: "MVCCとVACUUMの関係" }).click();
  // [1] cites the second article; a plain click would replace the active tab.
  await app
    .locator(".chat .answer > p .cite")
    .first()
    .click({ modifiers: ["Control"] });
  await expect(titles(app)).toHaveText([a.title!, b.title!]);
  await app.locator(".chat .source").first().click({ button: "middle" });
  await expect(titles(app)).toHaveText([a.title!, b.title!, b.title!]);
  await expect(tabs(app).nth(0), "citations open behind the article being read").toHaveAttribute("aria-selected", "true");

  // The palette is not a page being read: its new tab comes to the front, right after the active one of the focused pane.
  await app.keyboard.press("Control+p");
  await app.keyboard.insertText(c.title!);
  await app.locator(".pal .it-l").getByText(c.title!, { exact: true }).click({ button: "middle" });
  await expect(titles(app, 1)).toHaveText(["対話", c.title!]);
  await expect(app.locator(".dpane").nth(1).getByRole("tab").nth(1)).toHaveAttribute("aria-selected", "true");
});
