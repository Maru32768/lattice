import { test, expect, navItem, list, listCount, callsOf, toRoot } from "./harness.ts";
import type { Page } from "@playwright/test";
import { ARTICLES } from "./fixtures.ts";

const nav = (app: Page) => app.locator(".nav");
const unreadIn = (feeds: number[]) => ARTICLES.filter((a) => a.feed_id != null && feeds.includes(a.feed_id) && a.read_status === "unread").length;
const totalIn = (feeds: number[]) => ARTICLES.filter((a) => a.feed_id != null && feeds.includes(a.feed_id)).length;

async function openFeeds(app: Page) {
  await toRoot(app);
  await nav(app).getByRole("button", { name: "ソースを管理" }).click();
  await expect(app.locator("main.manage h1")).toHaveText("フィードを管理");
}

async function createFolder(app: Page, name: string) {
  const folders = app.getByRole("region", { name: "フォルダ" });
  await folders.getByRole("textbox", { name: "フォルダ名" }).fill(name);
  await folders.getByRole("button", { name: "作成" }).click();
  await expect(folders.getByRole("textbox", { name: `フォルダ「${name}」の名前` })).toHaveValue(name);
}

test("feeds move into a folder; the nav shows it as a scope over its feeds, with their unread summed", async ({ app }) => {
  await openFeeds(app);
  await createFolder(app, "TechFeed");
  await app.getByLabel("Postgres Weeklyのフォルダ").selectOption({ label: "TechFeed" });
  await expect(app.getByRole("status")).toHaveText("1件を「TechFeed」へ移動しました");

  await app.getByLabel("Netflix TechBlogを選択").check();
  await app.getByLabel("web.devを選択").check();
  await app.getByRole("group", { name: "2件を選択中" }).getByLabel("フォルダへ移動…").selectOption({ label: "TechFeed" });
  await expect(app.getByRole("status")).toHaveText("2件を「TechFeed」へ移動しました");
  await expect(app.getByLabel("web.devのフォルダ")).toHaveValue(/\d+/);
  await expect(app.getByRole("region", { name: "フォルダ" })).toContainText("3件のフィード");

  const folder = navItem(app, "TechFeed");
  await expect(folder.locator(".n")).toHaveText(String(unreadIn([1, 2, 3])));
  await expect(folder).toHaveAttribute("title", `未読${unreadIn([1, 2, 3])}件 / 全${totalIn([1, 2, 3])}件`);
  const inside = nav(app).locator(".nav-folder .nav-sub .label");
  await expect(inside).toHaveText(["Postgres Weekly", "Netflix TechBlog", "web.dev"]);
  await toRoot(app);
  await expect(navItem(app, "Zenn")).toBeVisible();
  await expect(nav(app).locator(".nav-folder", { has: navItem(app, "Zenn") })).toHaveCount(0);

  await folder.click();
  await expect(list(app).locator("h1")).toHaveText("TechFeed");
  await expect(listCount(app)).toHaveText(`${totalIn([1, 2, 3])} / ${totalIn([1, 2, 3])}`);

  await toRoot(app);
  const toggle = nav(app).getByRole("button", { name: "TechFeedを開閉" });
  await toggle.click();
  await expect(toggle).toHaveAttribute("aria-expanded", "false");
  await expect(inside).toHaveCount(0);
  expect(await app.evaluate(() => localStorage.getItem("lattice.feedFolders.collapsed"))).toMatch(/^\[\d+\]$/);
  await toggle.click();
  await expect(inside).toHaveCount(3);

  await openFeeds(app);
  await app.getByLabel("Netflix TechBlogのフォルダ").selectOption({ label: "フォルダなし" });
  await expect(app.getByRole("status")).toHaveText("1件をフォルダから出しました");
  await expect(inside).toHaveText(["Postgres Weekly", "web.dev"]);
});

test("several feed URLs, one per line, are subscribed into the chosen folder", async ({ app }) => {
  await openFeeds(app);
  await createFolder(app, "TechFeed");
  const urls = ["https://techfeed.io/feeds/categories/rust", "https://techfeed.io/feeds/categories/go", "https://techfeed.io/feeds/categories/db"];
  const field = app.getByLabel("サイトまたは記事のURLからフィードを検出");
  await field.fill(urls.join("\n") + "\nftp://techfeed.io/feeds\nnot a feed\n\n");
  await app.getByLabel("追加先のフォルダ").selectOption({ label: "TechFeed" });
  await app.getByRole("button", { name: "3件を登録" }).click();
  await expect(app.getByRole("status")).toHaveText("3件中3件を登録・1行はhttp(s)でないため無視・1行はURLがないため無視");
  await expect(field).toHaveValue("");
  const calls = await callsOf(app, "add_feed");
  expect(calls.map((c) => (c as { url: string }).url)).toEqual(urls);
  const folderId = (calls[0] as { folder: number }).folder;
  expect(calls.every((c) => (c as { folder: number }).folder === folderId)).toBe(true);
  await expect(app.getByRole("region", { name: "フォルダ" })).toContainText("3件のフィード");
  await expect(nav(app).locator(".nav-folder .nav-sub .ni")).toHaveCount(3);

  // One URL still finds the feeds of a page first.
  await field.fill("https://example.com/");
  await field.press("Enter");
  await app.getByRole("button", { name: "登録して最新20件を取り込む" }).click();
  await expect(app.getByRole("status")).toContainText("Discovered feed");
  expect((await callsOf(app, "add_feed")).at(-1)).toEqual({ url: "https://example.com/feed.xml", folder: folderId });
});

test("a nav folder's context menu renames it and deletes it, keeping its feeds", async ({ app }) => {
  await openFeeds(app);
  await createFolder(app, "News");
  await app.getByLabel("LWN.netのフォルダ").selectOption({ label: "News" });
  await expect(app.getByRole("status")).toHaveText("1件を「News」へ移動しました");
  await toRoot(app);
  await navItem(app, "News").click();

  await toRoot(app);
  await navItem(app, "News").click({ button: "right" });
  await app.getByRole("menuitem", { name: "名前を変更" }).click();
  const name = nav(app).getByLabel("フォルダ名");
  await name.fill("Linux");
  await name.press("Enter");
  await expect(navItem(app, "Linux"), "the keyboard is back on the renamed row").toBeFocused();
  await navItem(app, "Linux").click();
  await expect(list(app).locator("h1")).toHaveText("Linux");

  await toRoot(app);
  await navItem(app, "Linux").click({ button: "right" });
  await app.getByRole("menuitem", { name: "削除" }).click();
  const dialog = app.getByRole("alertdialog", { name: "フォルダ「Linux」を削除しますか？" });
  await expect(dialog).toContainText("中のフィードは残り、フォルダなしになります。");
  await dialog.getByRole("button", { name: "削除", exact: true }).click();
  await expect(list(app).locator("h1")).toHaveText("すべての記事");
  await toRoot(app);
  await expect(navItem(app, "Linux")).toHaveCount(0);
  await openFeeds(app);
  await expect(app.getByLabel("LWN.netのフォルダ")).toHaveValue("");
});

test("OPML outlines become folders on import; the palette finds folders", async ({ app }) => {
  await openFeeds(app);
  const opml = `<?xml version="1.0"?><opml version="2.0"><body>
    <outline text="TechFeed"><outline text="Rust" xmlUrl="https://techfeed.io/feeds/rust"/><outline text="Go" xmlUrl="https://techfeed.io/feeds/go"/></outline>
    <outline text="Loose" xmlUrl="https://loose.dev/feed"/></body></opml>`;
  await app
    .locator("label", { hasText: "OPMLを読み込む" })
    .locator("input")
    .setInputFiles({ name: "techfeed.opml", mimeType: "text/xml", buffer: Buffer.from(opml) });
  await expect(app.getByRole("status")).toHaveText("3件中3件を登録");
  const calls = await callsOf(app, "add_feed");
  expect(calls.map((c) => (c as { folder: number | null }).folder === null)).toEqual([false, false, true]);
  await toRoot(app);
  await expect(navItem(app, "TechFeed")).toBeVisible();

  await app.getByRole("button", { name: "OPMLに書き出す" }).click();
  await expect(app.getByRole("status")).toContainText("lattice-feeds-");

  await app.keyboard.press("Control+p");
  await app.keyboard.type("@Tech");
  const found = app.getByRole("dialog", { name: "コマンドパレット" }).getByRole("option", { name: /TechFeed/ });
  await expect(found.first()).toContainText("フォルダ");
  await found.first().click();
  await expect(list(app).locator("h1")).toHaveText("TechFeed");
});

test("a failed Find shows its error under the field, and editing the field clears it", async ({ app }) => {
  await openFeeds(app);
  const form = app.getByRole("form", { name: "フィードを追加" });
  const field = app.getByLabel("サイトまたは記事のURLからフィードを検出");
  await field.fill("not a site");
  await app.getByRole("button", { name: "検出", exact: true }).click();
  await expect(form.getByRole("alert")).toBeVisible();
  await field.fill("https://example.com");
  await expect(app.getByRole("alert")).toHaveCount(0);
});

test("Feeds opened again keeps what is typed in it and does not find the palette's URL again", async ({ app }) => {
  await app.keyboard.press("Control+p");
  await app.keyboard.insertText("https://found.test/post");
  await app.getByRole("dialog", { name: "コマンドパレット" }).getByRole("option", { name: "フィードを検出して登録" }).click();
  await expect(app.getByText("Discovered feed")).toBeVisible();
  const found = (await callsOf(app, "discover_feeds")).length;
  const field = app.getByLabel("サイトまたは記事のURLからフィードを検出");
  await field.fill("https://typed.test/");
  await openFeeds(app);
  await expect(field).toHaveValue("https://typed.test/");
  expect(await callsOf(app, "discover_feeds")).toHaveLength(found);
});
