// Pop-out windows (G52) over the mock: each window is one page started as `?window=<label>`; what
// crosses windows (the window commands, `emit_to` requests, storage keys) is read from the calls.
import { test, expect, list, callsOf, chatScope, pickScope, scopeDialog } from "./harness.ts";
import { ARTICLES, CHAT_THREADS, NOW } from "./fixtures.ts";
import { NO_FACETS, scopeKey } from "../src/library/library.ts";
import type { Locator, Page } from "@playwright/test";

const [a, b] = ARTICLES;
const DOC = "lattice.window.doc-1";
const row = (page: Page, title: string) => list(page).locator(".row", { hasText: title });
const titles = (page: Page) => page.locator(".dpane").first().getByRole("tab").locator(".tab-t");
const stored = (page: Page, key: string) => page.evaluate((k) => localStorage.getItem(k), key);
const seed = (page: Page, entries: Record<string, string>) =>
  page.addInitScript((e) => {
    for (const [k, v] of Object.entries(e)) {
      localStorage.setItem(k, v);
    }
  }, entries);
/** `item` from the context menu of `tab`. */
async function tabMenu(page: Page, tab: Locator, item: string) {
  await tab.click({ button: "right" });
  await page.getByRole("menuitem", { name: item, exact: true }).click();
}
/** Simulates the newly created document window acknowledging receipt of its handoff. */
async function ackPopout(page: Page, label: string) {
  const key = `lattice.transfer.${label}`;
  await expect.poll(() => stored(page, key)).not.toBeNull();
  const handoff = JSON.parse((await stored(page, key))!) as { transferId: string };
  await page.evaluate((id) => window.__e2e.emit("tab-transfer-ack", { transferId: id, ok: true }), handoff.transferId);
}
/** The payloads of the `main-request` events this window sent to the main window. */
const requests = async (page: Page) =>
  ((await callsOf(page, "plugin:event|emit_to")) as { target: { label: string }; event: string; payload: unknown }[])
    .filter((c) => c.event === "main-request" && c.target.label === "main")
    .map((c) => c.payload);

test("別ウィンドウで開く moves the tab to a new document window whose layout waits in storage", async ({ app }) => {
  await row(app, a.title!).click();
  await row(app, b.title!).click({ modifiers: ["Control"] });
  await app.locator(".dpane").first().getByRole("tab").nth(1).click();
  await tabMenu(app, app.locator(".dpane").first().getByRole("tab").nth(1), "別ウィンドウで開く");
  await ackPopout(app, "doc-1");
  await expect(titles(app)).toHaveText([a.title!]);
  expect(await callsOf(app, "open_window")).toEqual([{ label: "doc-1" }]);
  expect(JSON.parse((await stored(app, DOC))!)).toMatchObject({ root: { kind: "pane", tabs: [{ kind: "reader", articleId: b.id }] } });

  await app.keyboard.press("Control+Shift+N");
  await ackPopout(app, "doc-2");
  await expect(app.locator(".dpane").first().getByRole("tab")).toHaveCount(0);
  expect((await callsOf(app, "open_window")).map((c) => (c as { label: string }).label)).toEqual(["doc-1", "doc-2"]);
});

test("a Reader moved to another window closes the webview it kept for the tab's Page", async ({ app }) => {
  await row(app, a.title!).click();
  await app.getByRole("button", { name: "Page", exact: true }).click();
  await expect.poll(async () => (await callsOf(app, "browser_open")).length).toBe(1);
  const [{ tab }] = (await callsOf(app, "browser_open")) as { tab: string }[];
  await app.getByRole("button", { name: "Reader", exact: true }).click();
  await expect(app.locator(".art-title")).toHaveText(a.title!);
  await tabMenu(app, app.getByRole("tab").first(), "別ウィンドウで開く");
  await ackPopout(app, "doc-1");
  // The new window opens the Reader alone; no window would ever show that webview again.
  expect(JSON.parse((await stored(app, DOC))!)).toMatchObject({ root: { kind: "pane", tabs: [{ kind: "reader", articleId: a.id }] } });
  await expect.poll(() => callsOf(app, "browser_close")).toEqual([{ tab }]);
});

test("a document window shows only its tabs, hands one back to the main window, and closes when empty", async ({ shell }) => {
  const layout = {
    root: {
      kind: "pane",
      id: 1,
      tabs: [
        { kind: "reader", id: 2, articleId: a.id },
        { kind: "page", id: 3, key: "k1", url: "https://example.com/p", title: "P" },
      ],
      active: 2,
    },
    focused: 1,
  };
  await seed(shell, { [DOC]: JSON.stringify(layout) });
  await shell.goto("/?window=doc-1");
  await expect(shell.locator(".art-title")).toHaveText(a.title!);
  await expect(shell.locator(".nav, [data-pane='list'], .chat")).toHaveCount(0);
  const reported = async () => (await requests(shell)).filter((r) => (r as { kind: string }).kind === "openDocs").at(-1);
  await expect
    .poll(reported, "its saved articles, for the chat; the page not in the library is left out")
    .toEqual({ kind: "openDocs", label: "doc-1", docs: [{ id: a.id, title: a.title }] });

  await shell.getByRole("tab").first().click({ button: "right" });
  await expect(shell.getByRole("menuitem", { name: "別ウィンドウで開く" })).toHaveCount(0);
  await shell.getByRole("menuitem", { name: "メインウィンドウに戻す" }).click();
  const openReqs = (await requests(shell)).filter((r) => !["pageLang", "openDocs", "docsWanted"].includes((r as { kind: string }).kind)) as {
    kind: string;
    docs: unknown[];
    transferId: string;
    from: string;
  }[];
  expect(openReqs).toEqual([
    expect.objectContaining({ kind: "open", docs: [{ kind: "reader", articleId: a.id }], from: "doc-1", transferId: expect.any(String) }),
  ]);
  // Source keeps the tab until the destination window acknowledges receipt.
  await expect(titles(shell)).toHaveText([a.title!, "P"]);
  await shell.evaluate((id) => window.__e2e.emit("tab-transfer-ack", { transferId: id, ok: true }), openReqs[0].transferId);
  await expect(titles(shell)).toHaveText(["P"]);
  // The page's webview is attached here, not reloaded: the window asked to open it by its key.
  // A tab restored from storage is no Reader's page: its webview, if still there, keeps its scroll.
  expect(await callsOf(shell, "browser_open")).toEqual([expect.objectContaining({ tab: "k1", url: "https://example.com/p", fromReader: false })]);

  await shell.keyboard.press("Control+w");
  await expect.poll(() => callsOf(shell, "close_window")).toHaveLength(1);
  expect(await stored(shell, DOC), "not restored at the next start").toBeNull();
  expect(await callsOf(shell, "browser_close"), "a closed tab's webview goes with it").toEqual([{ tab: "k1" }]);
  expect(await reported()).toEqual({ kind: "openDocs", label: "doc-1", docs: [] });
});

test("a document window writes none of the filters kept for each list", async ({ shell }) => {
  await seed(shell, { [DOC]: JSON.stringify({ root: { kind: "pane", id: 1, tabs: [{ kind: "reader", id: 2, articleId: a.id }], active: 2 }, focused: 1 }) });
  await shell.goto("/?window=doc-1");
  await expect(shell.locator(".art-title")).toHaveText(a.title!);
  expect(await stored(shell, "lattice.scopeFacets")).toBeNull();
});

test("a document window's palette narrows by none of the filters the main window keeps", async ({ shell }) => {
  const kept = { ...NO_FACETS, tags: ["postgres"] };
  await seed(shell, {
    [DOC]: JSON.stringify({
      root: {
        kind: "pane",
        id: 1,
        tabs: [
          { kind: "reader", id: 2, articleId: a.id },
          { kind: "reader", id: 3, articleId: b.id },
        ],
        active: 2,
      },
      focused: 1,
    }),
    "lattice.scopeFacets": JSON.stringify([[scopeKey({ kind: "all" }), kept]]),
  });
  await shell.goto("/?window=doc-1");
  await expect(shell.locator(".art-title")).toHaveText(a.title!);
  const where = shell.locator(".pal-where");
  await shell.keyboard.press("Control+p");
  await expect(where).toContainText("すべての記事");
  await expect(where).not.toContainText("postgres");
  await shell.keyboard.press("Escape");
  await titles(shell).nth(1).click();
  await expect(shell.locator(".art-title")).toHaveText(b.title!);
  await shell.keyboard.press("Alt+ArrowLeft");
  await expect(shell.locator(".art-title")).toHaveText(a.title!);
  await shell.keyboard.press("Control+p");
  await expect(where, "nor after going back").not.toContainText("postgres");
});

test("closing a document window closes its tabs with it: none go back to the main window", async ({ shell }) => {
  const tabs = [
    { kind: "reader", id: 2, articleId: a.id },
    { kind: "page", id: 3, key: "k1", url: "https://example.com/p", title: "P" },
  ];
  await seed(shell, { [DOC]: JSON.stringify({ root: { kind: "pane", id: 1, tabs, active: 2 }, focused: 1 }) });
  await shell.goto("/?window=doc-1");
  await expect(shell.locator(".art-title")).toHaveText(a.title!);

  await shell.evaluate(() => window.__e2e.emit("tauri://close-requested"));
  await expect.poll(() => callsOf(shell, "close_window")).toHaveLength(1);
  expect(await callsOf(shell, "browser_close"), "closed, not parked in main").toEqual([{ tab: "k1" }]);
  expect((await requests(shell)).filter((r) => (r as { kind: string }).kind === "open")).toEqual([]);
  expect(await stored(shell, DOC), "not restored at the next start").toBeNull();
});

test("closing a document window also closes the webview its Reader keeps for the tab's Page", async ({ shell }) => {
  await seed(shell, { [DOC]: JSON.stringify({ root: { kind: "pane", id: 1, tabs: [{ kind: "reader", id: 2, articleId: a.id }], active: 2 }, focused: 1 }) });
  await shell.goto("/?window=doc-1");
  await shell.getByRole("button", { name: "Page", exact: true }).click();
  await expect.poll(async () => (await callsOf(shell, "browser_open")).length).toBe(1);
  const [{ tab }] = (await callsOf(shell, "browser_open")) as { tab: string }[];
  await shell.getByRole("button", { name: "Reader", exact: true }).click();
  await expect.poll(() => callsOf(shell, "browser_hide"), "muted too").toContainEqual({ tab, covered: false });
  expect(await callsOf(shell, "browser_close")).toEqual([]);

  await shell.evaluate(() => window.__e2e.emit("tauri://close-requested"));
  await expect.poll(() => callsOf(shell, "close_window")).toHaveLength(1);
  expect(await callsOf(shell, "browser_close"), "closed, not parked in main").toEqual([{ tab }]);
});

test("the main window restores its document windows at startup, no window of the chat alone, and opens what comes back", async ({ shell }) => {
  await seed(shell, { [DOC]: JSON.stringify({ root: { kind: "pane", id: 1, tabs: [], active: null }, focused: 1 }), "lattice.window.chat": "1" });
  await shell.goto("/");
  await expect(list(shell).locator(".row").first()).toBeVisible({ timeout: 30_000 });
  // StrictMode runs the startup effect twice.
  expect(new Set((await callsOf(shell, "open_window")).map((c) => (c as { label: string }).label))).toEqual(new Set(["doc-1"]));

  await shell.evaluate((id) => window.__e2e.emit("main-request", { kind: "open", docs: [{ kind: "reader", articleId: id }] }), b.id);
  await expect(titles(shell)).toHaveText([b.title!]);
});

test("a conversation is a tab: it moves to a document window like any other, with its thread and scope", async ({ app }) => {
  await app.locator(".rail").getByRole("button", { name: "対話" }).click();
  await app.getByRole("button", { name: "会話を選ぶ" }).click();
  await app.getByRole("menuitemradio", { name: "MVCCとVACUUMの関係" }).click();
  await pickScope(app, "全記事");
  await tabMenu(app, app.getByRole("tab", { name: "対話" }), "別ウィンドウで開く");
  await ackPopout(app, "doc-1");
  await expect(app.locator(".chat")).toHaveCount(0);
  expect(await callsOf(app, "open_window")).toEqual([{ label: "doc-1" }]);
  const thread = CHAT_THREADS.find((t) => t.title === "MVCCとVACUUMの関係")!;
  expect(JSON.parse((await stored(app, DOC))!)).toMatchObject({
    root: { kind: "pane", tabs: [{ kind: "research", threadId: thread.id, scopeKey: "all" }] },
  });
});

test("a conversation takes its unsent question to the window it moves to, and back", async ({ app }) => {
  await app.locator(".rail").getByRole("button", { name: "対話" }).click();
  await app.getByLabel("質問", { exact: true }).fill("書きかけの質問");
  await tabMenu(app, app.getByRole("tab", { name: "対話" }), "別ウィンドウで開く");
  await ackPopout(app, "doc-1");
  const layout: unknown = JSON.parse((await stored(app, DOC))!);
  expect(layout).toMatchObject({ root: { kind: "pane", tabs: [{ kind: "research", draft: "書きかけの質問" }] } });

  const doc = await app.context().newPage();
  await doc.clock.setFixedTime(NOW);
  await doc.goto("/?window=doc-1");
  const input = doc.getByLabel("質問", { exact: true });
  await expect(input).toHaveValue("書きかけの質問");
  await input.fill("書き足した質問");
  await doc.getByRole("tab", { name: "対話" }).click({ button: "right" });
  await doc.getByRole("menuitem", { name: "メインウィンドウに戻す" }).click();
  const openReqs = (await requests(doc)).filter((r) => (r as { kind: string }).kind === "open") as {
    kind: string;
    docs: unknown[];
    transferId: string;
    from: string;
  }[];
  expect(openReqs).toEqual([
    expect.objectContaining({
      kind: "open",
      docs: [expect.objectContaining({ kind: "research", draft: "書き足した質問" })],
      from: "doc-1",
      transferId: expect.any(String),
    }),
  ]);
  await doc.evaluate((id) => window.__e2e.emit("tab-transfer-ack", { transferId: id, ok: true }), openReqs[0].transferId);
});

test("a conversation in a document window asks over its own articles and those of the other windows, and cites into its window", async ({ shell }) => {
  const layout = {
    root: {
      kind: "pane",
      id: 1,
      tabs: [
        { kind: "reader", id: 2, articleId: a.id },
        { kind: "research", id: 3, threadId: null },
      ],
      active: 3,
    },
    focused: 1,
  };
  await seed(shell, { [DOC]: JSON.stringify(layout) });
  await shell.goto("/?window=doc-1");
  await expect(shell.getByLabel("質問", { exact: true })).toBeVisible();
  await expect.poll(() => requests(shell), "asked main for every window's open articles").toContainEqual({ kind: "docsWanted" });
  await expect(chatScope(shell), "the article this window showed").toHaveText(`この記事(${a.title})`);
  await shell.evaluate(() =>
    window.__e2e.emit("open-docs", [
      { id: 901, title: "From main" },
      { id: 902, title: "From doc-2" },
    ]),
  );
  await chatScope(shell).click();
  await expect(scopeDialog(shell).getByRole("option")).toContainText(["開いている記事すべて(3件)", "全記事", a.title!, "From main", "From doc-2"]);
  await shell.keyboard.press("Escape");

  await shell.getByRole("button", { name: "会話を選ぶ" }).click();
  await shell.getByRole("menuitemradio", { name: "MVCCとVACUUMの関係" }).click();
  await shell.locator(".chat .answer > p .cite").first().click();
  await expect(shell.locator(".dpane"), "the citation opens beside the conversation, in this window").toHaveCount(2);
  expect((await requests(shell)).filter((r) => (r as { kind: string }).kind === "open")).toEqual([]);
});

test("only the main window sends the Page language to the pages; a pop-out takes main's choice instead of resetting it", async ({ shell }) => {
  const layout = { root: { kind: "pane", id: 1, tabs: [{ kind: "page", id: 3, key: "k1", url: "https://example.com/p", title: "P" }], active: 3 }, focused: 1 };
  await seed(shell, { [DOC]: JSON.stringify(layout) });
  await shell.goto("/?window=doc-1");
  const lang = shell.getByRole("group", { name: "このページを翻訳" });
  await expect(lang).toBeVisible();
  expect(
    new Set((await requests(shell)).filter((r) => !["openDocs", "docsWanted"].includes((r as { kind: string }).kind)).map((r) => JSON.stringify(r))),
    "asked main for its choice on start",
  ).toEqual(new Set(['{"kind":"pageLang"}']));
  // Main answers with its choice (訳文): the pop-out shows it and never turns the shared overlay off.
  await shell.evaluate(() => window.__e2e.emit("page-lang", { mode: "translated", percent: 70 }));
  await expect(lang.getByRole("button", { name: "訳文", exact: true })).toHaveAttribute("aria-pressed", "true");
  await lang.getByRole("button", { name: /混在/ }).click();
  expect(await callsOf(shell, "browser_set_translation"), "the pop-out leaves the overlay config to main").toEqual([]);
});

test("the main window sends the Page language to the pages, and a choice made in a pop-out", async ({ app }) => {
  await expect.poll(() => callsOf(app, "browser_set_translation")).toContainEqual(expect.objectContaining({ enabled: false }));
  await app.evaluate(() => window.__e2e.emit("page-lang", { mode: "translated", percent: 70 }));
  await expect.poll(async () => (await callsOf(app, "browser_set_translation")).at(-1)).toMatchObject({ enabled: true, percent: null });
});

test("a pre-warmed spare window loads its layout and handoff only after adoption, then acknowledges the transfer", async ({ shell }) => {
  await shell.addInitScript(() => {
    window.__e2eHold = ["window_adopted"];
  });
  await shell.goto("/?window=doc-1");
  await expect.poll(async () => (await callsOf(shell, "window_adopted")).length).toBe(1);

  // Opener writes the adopted layout and transfer handoff after the spare already imported App.
  const layout = { root: { kind: "pane", id: 1, tabs: [{ kind: "reader", id: 2, articleId: a.id }], active: 2 }, focused: 1 };
  const handoff = {
    transfer: { kind: "reader", articleId: a.id, companion: { open: true, tab: "summary" } },
    transferId: "spare-handoff-1",
    from: "main",
  };
  await shell.evaluate(
    ([l, h]) => {
      localStorage.setItem("lattice.window.doc-1", l);
      localStorage.setItem("lattice.transfer.doc-1", h);
      window.__e2e.release("window_adopted");
    },
    [JSON.stringify(layout), JSON.stringify(handoff)] as const,
  );

  await expect(shell.locator(".art-title")).toHaveText(a.title!);
  await expect(shell.getByRole("complementary", { name: "サイドパネル" })).toBeVisible();
  expect(await stored(shell, "lattice.transfer.doc-1")).toBeNull();
  await expect
    .poll(async () =>
      ((await callsOf(shell, "plugin:event|emit_to")) as { target: { label: string }; event: string; payload: unknown }[])
        .filter((c) => c.event === "tab-transfer-ack" && c.target.label === "main")
        .map((c) => c.payload),
    )
    .toContainEqual({ transferId: "spare-handoff-1", ok: true });
});
