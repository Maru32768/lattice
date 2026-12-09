// The title bar, the toolbars and the Reader / Page parity (H8–H14).
import { test, expect, list, callsOf, navItem, openPage, toRoot, sidePanel } from "./harness.ts";
import { ARTICLES, SNAPSHOT_ID } from "./fixtures.ts";
import type { Page } from "@playwright/test";

const snapshot = ARTICLES.find((a) => a.id === SNAPSHOT_ID)!;

const more = (page: Page) => page.locator(".docbar [aria-haspopup=menu]").last();

/** Serialized into the page: check the actual face and glyph subsets, without loading them from the test. */
function firstMenuFonts(): Promise<boolean> {
  return new Promise((done) => {
    const frame = () => {
      const buttons = [...document.querySelectorAll(".menu button")];
      if (!buttons.length) {
        requestAnimationFrame(frame);
        return;
      }
      done(
        buttons.every((button) => {
          const style = getComputedStyle(button);
          const family = style.fontFamily.split(",")[0].trim().replaceAll('"', "");
          const loadedFace = [...document.fonts].some((face) => face.family.replaceAll('"', "") === family && face.status === "loaded");
          return loadedFace && document.fonts.check(`${style.fontWeight} ${style.fontSize} "${family}"`, button.textContent ?? "");
        }),
      );
    };
    requestAnimationFrame(frame);
  });
}

test("the ⋯ menu draws its text in the frame it first appears (H8)", async ({ app }) => {
  await list(app).locator(".row").first().click();
  // The UI's font subsets are fetched while idle after startup.
  await app.evaluate(async () => {
    await new Promise<void>((done) => requestIdleCallback(() => done()));
    await document.fonts.ready;
  });
  const first = app.evaluate(firstMenuFonts);
  await more(app).click();
  expect(await first, "the menu's glyphs were loaded when it was first drawn").toBe(true);
});

test("the menu font check rejects delayed font files on a cold page (H8)", async ({ shell }) => {
  let release = () => {};
  const gate = new Promise<void>((done) => {
    release = done;
  });
  let requests = 0;
  await shell.route(/\.(woff2?|ttf)(\?|$)/, async (route) => {
    requests++;
    await gate;
    await route.continue();
  });
  try {
    await shell.goto("/", { waitUntil: "domcontentloaded" });
    await expect.poll(() => requests).toBeGreaterThan(0);
    await list(shell).locator(".row").first().click();
    const first = shell.evaluate(firstMenuFonts);
    await more(shell).click();
    expect(await first, "the actual font is still unavailable").toBe(false);
  } finally {
    release();
    await shell.unrouteAll({ behavior: "wait" });
    await shell.evaluate(() => document.fonts.ready);
  }
});

test("on Page, a still captured when the pointer reaches ⋯ lets the menu hide the webview without a new capture (H8)", async ({ app }) => {
  await openPage(app);
  await more(app).hover();
  await expect.poll(async () => (await callsOf(app, "browser_capture")).length).toBe(1);
  await more(app).click();
  await expect(app.getByRole("menu")).toBeVisible();
  await expect.poll(async () => (await callsOf(app, "browser_hide")).length).toBeGreaterThan(0);
  expect(await callsOf(app, "browser_capture")).toHaveLength(1);
  await expect(app.locator(".page-still")).toBeVisible();
});

const commandCenter = (page: Page) => page.getByRole("banner").getByRole("button", { name: "検索・コマンド・URL" });
const palette = (page: Page) => page.getByRole("dialog", { name: "コマンドパレット" });

const rail = (page: Page) => page.getByRole("navigation", { name: "アイコンレール" });

test("the search and command box sits in the title bar, not in the drawer (H9)", async ({ app }) => {
  await expect(app.locator(".drawer").getByText("検索・コマンド・URL")).toHaveCount(0);
  await commandCenter(app).click();
  await expect(palette(app).getByRole("combobox")).toBeFocused();
  await app.keyboard.press("Escape");
  await expect(palette(app)).toBeHidden();

  // The box is centered on the window.
  const box = (await commandCenter(app).boundingBox())!;
  expect(Math.abs(box.x + box.width / 2 - 720)).toBeLessThan(2);
});

test("the rail's ＋ holds the empty library's ways in, with PDF; the palette keeps them too", async ({ app }) => {
  const add = rail(app).getByRole("button", { name: "記事を追加" });
  const menu = app.getByRole("menu", { name: "記事を追加" });
  await add.click();
  await expect(menu.getByRole("menuitem")).toHaveText([/^URLを貼る/, /^フィードを登録/, /^一括インポート/, /^Markdownを取り込む/, /^PDF･EPUBを取り込む/]);
  await menu.getByRole("menuitem", { name: /^URLを貼る/ }).click();
  await expect(palette(app)).toBeVisible();
  await app.keyboard.press("Escape");
  await add.click();
  await menu.getByRole("menuitem", { name: /^フィードを登録/ }).click();
  await expect(app.getByRole("heading", { name: "フィードを管理" })).toBeVisible();
  await add.click();
  await menu.getByRole("menuitem", { name: /^PDF/ }).click();
  await expect(app.getByRole("group", { name: "インポートの種類" }).getByRole("button", { name: "PDF" })).toHaveAttribute("aria-pressed", "true");
  await add.click();
  await menu.getByRole("menuitem", { name: /^一括インポート/ }).click();
  await expect(app.getByRole("group", { name: "インポートの種類" }).getByRole("button", { name: "URL一覧" })).toHaveAttribute("aria-pressed", "true");
  await commandCenter(app).click();
  await app.keyboard.type(">");
  for (const name of ["一括インポート", "Markdownを取り込む", "フィードを管理"]) {
    await expect(palette(app).getByRole("option", { name })).toHaveCount(1);
  }
});

test("the rail holds the drawer's toggle, its lists, the views and the settings; closed, the documents take the width", async ({ app }) => {
  await expect(rail(app).getByRole("button")).toHaveCount(10);
  const toggle = rail(app).getByRole("button", { name: "一覧ドロワーを閉じる" });
  await expect(toggle).toHaveAttribute("aria-expanded", "true");
  const width = (await app.locator(".doc-area-wrap").boundingBox())!.width;
  await toggle.click();
  await expect(app.locator(".drawer")).toBeHidden();
  expect((await app.locator(".doc-area-wrap").boundingBox())!.width).toBeGreaterThan(width + 200);
  await app.keyboard.press("Control+Shift+B");
  await expect(app.locator(".drawer")).toBeVisible();
  await rail(app).getByRole("button", { name: "設定" }).click();
  await expect(app.locator(".stg")).toBeVisible();
  await expect(rail(app).getByRole("button", { name: "設定" })).toHaveAttribute("aria-current", "page");
});

test("only the drawer's lists scroll: the rail keeps its buttons in view", async ({ app }) => {
  await toRoot(app);
  const nav = app.locator(".drawer .nav");
  await app.setViewportSize({ width: 1440, height: 480 });
  expect(await nav.evaluate((e) => e.scrollHeight > e.clientHeight)).toBe(true);
  await expect(rail(app).getByRole("button", { name: "設定" })).toBeInViewport();
  await expect(rail(app).getByRole("button", { name: "記事を追加" })).toBeInViewport();
  const heights = await nav.locator(":scope > .ni, :scope > .ni-row").evaluateAll((es) => es.map((e) => e.getBoundingClientRect().height));
  expect(new Set(heights), "a scrolling list keeps its rows' height").toEqual(new Set([28]));
  await nav.evaluate((e) => e.scrollTo(0, e.scrollHeight));
  await expect(rail(app).getByRole("button", { name: "記事を追加" })).toBeInViewport();
});

test("the drawer's feed tree stays closed after a reload", async ({ app }) => {
  await toRoot(app);
  const feeds = navItem(app, "フィード");
  await expect(feeds).toHaveAttribute("aria-expanded", "true");
  await feeds.click();
  await expect(feeds).toHaveAttribute("aria-expanded", "false");
  await app.reload();
  await toRoot(app);
  await expect(navItem(app, "フィード")).toHaveAttribute("aria-expanded", "false");
  await toRoot(app);
  await expect(navItem(app, "Zenn")).toHaveCount(0);
});

test("with the drawer closed, j / k reach the article, not the list out of view", async ({ app }) => {
  await app.setViewportSize({ width: 1000, height: 320 });
  await list(app).locator(".row").first().click();
  await rail(app).getByRole("button", { name: "一覧ドロワーを閉じる" }).click();
  await app.keyboard.press("j");
  await expect.poll(() => app.locator(".doc-scroll").evaluate((el) => el.scrollTop)).toBeGreaterThan(0);
  await rail(app).getByRole("button", { name: "一覧ドロワーを開く" }).click();
  await expect(list(app).locator(".row").first(), "the list's cursor stayed").toHaveClass(/(^| )cur( |$)/);
});

test("the tab strip's ＋ opens the search engine's start page in a new tab (H12)", async ({ app }) => {
  await list(app).locator(".row").first().click();
  await app.locator(".dpane").getByRole("button", { name: "新しいタブ" }).click();
  await expect(app.locator(".dpane").getByRole("tab")).toHaveCount(2);
  await expect(palette(app)).toBeHidden();
  await expect.poll(async () => ((await callsOf(app, "browser_open")).at(-1) as { url: string } | undefined)?.url).toBe("https://duckduckgo.com/");
  // The URL bar has the keyboard with its URL selected: a pasted URL replaces it.
  const bar = app.locator("input.url-pill");
  await expect(bar).toBeFocused();
  await expect.poll(() => bar.evaluate((el: HTMLInputElement) => [el.selectionStart, el.selectionEnd])).toEqual([0, "https://duckduckgo.com/".length]);
});

test("Ctrl+T opens the search engine's start page in a new tab, as the tab strip's ＋ does", async ({ app }) => {
  await list(app).locator(".row").first().click();
  await app.keyboard.press("Control+t");
  await expect(app.locator(".dpane").getByRole("tab")).toHaveCount(2);
  await expect(palette(app)).toBeHidden();
  await expect.poll(async () => ((await callsOf(app, "browser_open")).at(-1) as { url: string } | undefined)?.url).toBe("https://duckduckgo.com/");
  await expect(app.locator("input.url-pill")).toBeFocused();
});

test("a saved article's summary shows in the side panel beside its page; it can be generated there (H13)", async ({ app }) => {
  await openPage(app, snapshot.title!);
  const toggle = app.locator(".docbar").getByRole("button", { name: "サイドパネル", exact: true });
  const side = await sidePanel(app, "要約･目次");
  await expect(toggle).toHaveAttribute("aria-pressed", "true");
  await expect(side).toContainText("write skewは防げない");
  // The panel sits beside the placeholder the webview follows, which gives way to it.
  const host = (await app.locator(".page-host").boundingBox())!;
  expect((await side.boundingBox())!.x).toBeGreaterThanOrEqual(host.x + host.width - 1);

  await openPage(app, ARTICLES.find((a) => a.id !== SNAPSHOT_ID && a.fetch_status === "ok" && !a.original_url.startsWith("local:"))!.title!);
  await expect(toggle).toHaveAttribute("aria-pressed", "true");
  await side.getByRole("button", { name: "要約を作成" }).click();
  await expect.poll(async () => (await callsOf(app, "summarize_article")).length).toBe(1);
});

test("an unsaved page has no summary (H13)", async ({ app }) => {
  await app.evaluate(() => window.__e2e.emit("main-request", { kind: "open", docs: [{ kind: "page", url: "https://example.com/unsaved" }] }));
  await expect(app.locator(".docbar").getByRole("button", { name: "オフライン用に保存" })).toBeVisible();
  await expect(app.locator(".docbar").getByRole("button", { name: "サイドパネル", exact: true })).toHaveCount(0);
});

/** The right end of the toolbar, and the ⋯ menu's items, by name. */
async function tools(app: Page) {
  const bar = app.locator(".docbar .docbar-r");
  const buttons = await bar.getByRole("button").evaluateAll((els) => els.map((e) => e.getAttribute("aria-label") ?? e.textContent));
  await more(app).click();
  const items = await app.getByRole("menu").getByRole("menuitem").allTextContents();
  await app.keyboard.press("Escape");
  return { buttons, items };
}

test("the Reader and the Page toolbars carry the same article actions in the same order (H14)", async ({ app }) => {
  await list(app).locator(".row", { hasText: snapshot.title! }).click();
  await expect(app.locator(".docbar .docbar-r").getByRole("button", { name: "未読に戻す(m)" })).toBeVisible();
  const reader = await tools(app);
  await openPage(app, snapshot.title!);
  const page = await tools(app);
  expect(reader.buttons).toEqual(["お気に入り(s)", "未読に戻す(m)", "サイドパネル", "フォーカスモード(Ctrl A › z)", expect.stringMatching(/^その他/)]);
  expect(page.buttons).toEqual(reader.buttons);
  expect(reader.items[1]).toBe("描画して取り込み直す");
  expect(page.items[1]).toBe("表示中のページで取り込み直す");
  expect(page.items.toSpliced(1, 1)).toEqual(reader.items.toSpliced(1, 1));
  expect(reader.items.slice(-3)).toEqual(["URLをコピー", "エージェント用にコピー", "ライブラリから削除…"]);

  // The memo opens beside the page, as it does beside the Reader.
  await app.locator(".docbar").getByRole("button", { name: "サイドパネル", exact: true }).click();
  await expect(app.locator(".qz-panel")).toBeVisible();
  const host = (await app.locator(".page-host").boundingBox())!,
    panel = (await app.locator(".qz-panel").boundingBox())!;
  expect(host.x + host.width).toBeLessThanOrEqual(panel.x);
});

test("an unsaved page's ⋯ copies its URL (H14) and registers its site as a Study Site", async ({ app }) => {
  await app.context().grantPermissions(["clipboard-read", "clipboard-write"]);
  await app.evaluate(() => window.__e2e.emit("main-request", { kind: "open", docs: [{ kind: "page", url: "https://example.com/unsaved" }] }));
  await more(app).click();
  await expect(app.getByRole("menu").getByRole("menuitem")).toHaveText(["URLをコピー", "このサイトを学習サイトに登録"]);
  await app.getByRole("menuitem", { name: "URLをコピー" }).click();
  await expect.poll(() => app.evaluate(() => navigator.clipboard.readText())).toBe("https://example.com/unsaved");
});

test("a document window's tab strips are its title bar: they drag it, and the top-right one holds the window controls (H19)", async ({ shell }) => {
  const tabs = [{ kind: "page", id: 3, key: "k1", url: "https://example.com/p", title: "P" }];
  await shell.addInitScript(
    (l) => localStorage.setItem("lattice.window.doc-1", l),
    JSON.stringify({ root: { kind: "pane", id: 1, tabs, active: 3 }, focused: 1 }),
  );
  await shell.goto("/?window=doc-1");
  const strips = shell.locator(".dpane .tabs");
  await expect(strips).toHaveCount(1);
  await expect(shell.locator(".titlebar")).toHaveCount(0);
  await expect(shell.getByText("Lattice", { exact: true })).toHaveCount(0);
  const close = strips.getByRole("button", { name: "閉じる", exact: true });
  await expect(close).toBeVisible();
  // The controls sit at the window's top-right corner.
  const box = (await close.boundingBox())!;
  expect(box.y).toBe(0);
  expect(box.x + box.width).toBe(1440);

  const drags = async () => (await callsOf(shell, "plugin:window|start_dragging")).length;
  const maximizes = async () => (await callsOf(shell, "plugin:window|toggle_maximize")).length;
  const empty = strips.locator(".grow");
  await empty.click();
  expect(await drags()).toBe(1);
  await empty.dblclick();
  await expect.poll(maximizes).toBe(1);
  // A press on a tab is the tab's (activate, drag the tab), not the window's.
  const before = await drags();
  await strips.getByRole("tab").first().click();
  expect(await drags()).toBe(before);

  // Split side by side: both strips drag the window, and the controls move to the right one.
  await shell.keyboard.press("Control+\\");
  await expect(strips).toHaveCount(2);
  await expect(strips.nth(0).getByRole("button", { name: "閉じる", exact: true })).toHaveCount(0);
  await expect(strips.nth(1).getByRole("button", { name: "閉じる", exact: true })).toBeVisible();
  await strips.nth(0).locator(".grow").click();
  expect(await drags()).toBe(before + 1);
});

test("the main window keeps its title bar and its strips do not drag the window (H19)", async ({ app }) => {
  expect(await callsOf(app, "window_ready"), "main is not waiting for a ready command").toEqual([]);
  await list(app).locator(".row").first().click();
  await expect(app.locator(".titlebar")).toHaveCount(1);
  await expect(app.locator(".dpane .tabs .caps")).toHaveCount(0);
  await app.locator(".dpane .tabs .grow").click();
  expect(await callsOf(app, "plugin:window|start_dragging")).toHaveLength(0);
});

test("clicking the active rail entry toggles the drawer closed, a facet keeps the tag chip on the left, and an open ⋯ trigger shows active styling", async ({
  app,
}) => {
  await list(app).locator(".row", { hasText: snapshot.title! }).click();
  const inbox = rail(app).getByRole("button", { name: /^届いたもの/ });
  await inbox.click();
  await expect(app.locator(".drawer")).toBeVisible();
  await expect(inbox).toHaveAttribute("aria-current", "page");

  // Selecting a state facet keeps the tag chip aligned on the left while クリア aligns on the right.
  const tagChip = list(app).getByRole("button", { name: "タグ" });
  const before = (await tagChip.boundingBox())!;
  await list(app).getByRole("button", { name: "未読", exact: true }).click();
  const after = (await tagChip.boundingBox())!;
  const clearBox = (await list(app)
    .getByRole("button", { name: /クリア/ })
    .boundingBox())!;
  expect(Math.abs(after.x - before.x)).toBeLessThan(2);
  expect(clearBox.x).toBeGreaterThan(after.x + after.width);

  // Clicking the already-active rail icon closes the drawer.
  await inbox.click();
  await expect(app.locator(".drawer")).toHaveCount(0);

  // Opening the toolbar ⋯ menu marks the trigger open with a visible active background.
  const trigger = more(app);
  const bgClosed = await trigger.evaluate((e) => getComputedStyle(e).backgroundColor);
  await trigger.click();
  await expect(trigger).toHaveAttribute("data-state", "open");
  const bgOpen = await trigger.evaluate((e) => getComputedStyle(e).backgroundColor);
  expect(bgOpen).not.toBe(bgClosed);
  expect(bgOpen).not.toBe("rgba(0, 0, 0, 0)");
  await app.keyboard.press("Escape");
});

test("the right companion panel can be resized by drag, keyboard, and double-click reset, and persists across reload", async ({ app }) => {
  await list(app).locator(".row", { hasText: snapshot.title! }).click();
  await app.locator(".docbar").getByRole("button", { name: "サイドパネル", exact: true }).click();
  const panel = app.locator(".qz-panel");
  const handle = app.getByRole("separator", { name: "サイドパネルの幅" });
  await expect(panel).toBeVisible();
  await expect(handle).toBeVisible();

  const initialWidth = Math.round((await panel.boundingBox())!.width);
  const box = (await handle.boundingBox())!;
  // Dragging the left edge of the right panel leftward widens it.
  await app.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
  await app.mouse.down();
  await app.mouse.move(box.x + box.width / 2 - 120, box.y + box.height / 2);
  await app.mouse.up();
  await expect.poll(async () => Math.round((await panel.boundingBox())!.width)).toBe(initialWidth + 120);

  // Keyboard ArrowLeft widens the right panel by 16px, and the width persists across a real reload.
  await handle.focus();
  await app.keyboard.press("ArrowLeft");
  await expect.poll(async () => Math.round((await panel.boundingBox())!.width)).toBe(initialWidth + 136);
  const stored = await app.evaluate(() => JSON.parse(localStorage.getItem("lattice.paneWidths") ?? "{}") as { companion?: number });
  expect(stored.companion).toBe(initialWidth + 136);

  await app.reload();
  await list(app).locator(".row", { hasText: snapshot.title! }).click();
  await app.locator(".docbar").getByRole("button", { name: "サイドパネル", exact: true }).click();
  await expect(panel).toBeVisible();
  await expect.poll(async () => Math.round((await panel.boundingBox())!.width)).toBe(initialWidth + 136);

  // In a narrow pane where CSS clamps the panel below its stored width, ArrowRight shrinks immediately from the drawn width.
  await app.setViewportSize({ width: 740, height: 800 });
  await app.locator(".rail button").first().click();
  const clamped = Math.round((await panel.boundingBox())!.width);
  expect(clamped).toBeLessThan(initialWidth + 136);
  await expect(handle).toHaveAttribute("aria-valuenow", String(clamped));
  await handle.focus();
  await app.keyboard.press("ArrowRight");
  await expect.poll(async () => Math.round((await panel.boundingBox())!.width)).toBe(clamped - 16);

  // Double-clicking the handle resets to the default width (380px).
  await app.setViewportSize({ width: 1280, height: 800 });
  const boxAfter = (await handle.boundingBox())!;
  await app.mouse.dblclick(boxAfter.x + boxAfter.width / 2, boxAfter.y + boxAfter.height / 2);
  await expect.poll(async () => Math.round((await panel.boundingBox())!.width)).toBe(380);
});
