// The sidebar's groups, folders and feeds open the app's context menu, not the WebView's.
import { test, expect, navItem, list, listCount, callsOf, toRoot } from "./harness.ts";
import { ARTICLES, FEEDS, GROUPS } from "./fixtures.ts";
import type { Page } from "@playwright/test";

const clipboard = (page: Page) => page.evaluate(() => navigator.clipboard.readText());
const menu = (page: Page) => page.getByRole("menu");
const pg = FEEDS.find((f) => f.title === "Postgres Weekly")!;
const unreadOf = (feed: number) => ARTICLES.filter((a) => a.feed_id === feed && a.read_status === "unread").map((a) => a.id);

test.beforeEach(async ({ app }) => {
  await app.context().grantPermissions(["clipboard-read", "clipboard-write"]);
  await app.evaluate(() => navigator.clipboard.writeText(""));
});

test("a group's, a folder's and a feed's menus copy the reference an agent's scope reads", async ({ app }) => {
  const group = GROUPS[1];
  await toRoot(app);
  await navItem(app, group.name).click({ button: "right" });
  await expect(menu(app).getByRole("menuitem")).toHaveText(["名前を変更", "説明を編集", "エージェント用にコピー", "削除"]);
  await menu(app).getByRole("menuitem", { name: "エージェント用にコピー" }).click();
  await expect.poll(() => clipboard(app)).toBe(`lattice:workbench/${group.id}`);

  await toRoot(app);
  await navItem(app, "Postgres Weekly").click({ button: "right" });
  await expect(menu(app).getByRole("menuitem")).toHaveText(["名前を変更", "エージェント用にコピー", "すべて既読にする", "削除"]);
  await menu(app).getByRole("menuitem", { name: "エージェント用にコピー" }).click();
  await expect.poll(() => clipboard(app)).toBe(`lattice:feed/${pg.id}`);

  await toRoot(app);

  await app.locator(".nav").getByRole("button", { name: "ソースを管理" }).click();
  const folders = app.getByRole("region", { name: "フォルダ" });
  await folders.getByRole("textbox", { name: "フォルダ名" }).fill("News");
  await folders.getByRole("button", { name: "作成" }).click();
  await app.getByLabel("LWN.netのフォルダ").selectOption({ label: "News" });
  await expect(app.getByRole("status")).toHaveText("1件を「News」へ移動しました");
  const folder = ((await callsOf(app, "move_feeds_to_folder")).at(-1) as { folder: number }).folder;
  await toRoot(app);
  await navItem(app, "News").click({ button: "right" });
  await menu(app).getByRole("menuitem", { name: "エージェント用にコピー" }).click();
  await expect.poll(() => clipboard(app)).toBe(`lattice:folder/${folder}`);
});

test("named workbenches have a ⋯ button, folders none; the menu key opens a workbench's menu", async ({ app }) => {
  await toRoot(app);
  await expect(app.locator(".nav").getByRole("button", { name: /の操作$/ })).toHaveText(GROUPS.map(() => ""));
  await expect(app.locator(".nav").getByRole("button", { name: `${GROUPS[0].name}の操作` })).toBeVisible();
  await navItem(app, GROUPS[0].name).focus();
  await app.keyboard.press("Shift+F10");
  await expect(menu(app).getByRole("menuitem", { name: "エージェント用にコピー" })).toBeVisible();
});

test("a feed's menu renames it, back to its own title when blank, marks its articles read, and deletes it", async ({ app }) => {
  const name = app.locator(".nav").getByLabel("フィード名");
  await toRoot(app);
  await navItem(app, "Postgres Weekly").click({ button: "right" });
  await menu(app).getByRole("menuitem", { name: "名前を変更" }).click();
  await expect(name).toHaveValue("Postgres Weekly");
  await name.press("Enter");
  await toRoot(app);
  await expect(navItem(app, "Postgres Weekly")).toBeVisible();
  expect(await callsOf(app, "rename_feed"), "an unchanged name keeps following the feed's own title").toEqual([]);
  await toRoot(app);
  await navItem(app, "Postgres Weekly").click({ button: "right" });
  await menu(app).getByRole("menuitem", { name: "名前を変更" }).click();
  await name.fill("PG");
  await name.press("Enter");
  await toRoot(app);
  await expect(navItem(app, "PG")).toBeVisible();
  expect((await callsOf(app, "rename_feed")).at(-1)).toEqual({ id: pg.id, name: "PG" });

  await toRoot(app);
  await navItem(app, "PG").click({ button: "right" });
  await menu(app).getByRole("menuitem", { name: "名前を変更" }).click();
  await name.fill("PG2");
  await name.press("Escape");
  await toRoot(app);
  await expect(navItem(app, "PG")).toBeVisible();
  await toRoot(app);
  await navItem(app, "PG").click({ button: "right" });
  await menu(app).getByRole("menuitem", { name: "名前を変更" }).click();
  await name.fill(" ");
  await name.press("Enter");
  await toRoot(app);
  await expect(navItem(app, "Postgres Weekly")).toBeVisible();
  expect((await callsOf(app, "rename_feed")).at(-1)).toEqual({ id: pg.id, name: null });

  const read = ARTICLES.find((a) => a.feed_id === pg.id && a.read_status !== "unread")!;
  const unread = [...unreadOf(pg.id), read.id];
  await toRoot(app);
  await navItem(app, "Netflix TechBlog").click();
  await expect(list(app).locator("h1"), "marks the feed's unread, not the open list's").toHaveText("Netflix TechBlog");
  await toRoot(app);
  await navItem(app, "Postgres Weekly").click({ button: "right" });
  await app.evaluate(async (id) => {
    const { invoke } = (window as unknown as { __TAURI_INTERNALS__: { invoke: (cmd: string, args?: unknown) => Promise<unknown> } }).__TAURI_INTERNALS__;
    await invoke("set_read", { id, read: false });
    await window.__e2e.emit("article-changed", id);
  }, read.id);
  await toRoot(app);
  await expect(navItem(app, "Postgres Weekly"), "an article marked unread while the menu is open").toContainText(String(unread.length));
  await menu(app).getByRole("menuitem", { name: "すべて既読にする" }).click();
  const mark = app.getByRole("alertdialog", { name: `未読の${unread.length}件を既読にしますか？` });
  await expect(mark).toContainText("「Postgres Weekly」の未読の記事をすべて既読にします");
  await mark.getByRole("button", { name: "すべて既読にする" }).click();
  const byId = (a: number, b: number) => a - b;
  expect(((await callsOf(app, "mark_read")).at(-1) as { ids: number[] } | undefined)?.ids.toSorted(byId)).toEqual(unread.toSorted(byId));
  await toRoot(app);
  await navItem(app, "Postgres Weekly").click({ button: "right" });
  await expect(menu(app).getByRole("menuitem", { name: "すべて既読にする" })).toBeDisabled();
  await app.keyboard.press("Escape");

  const remove = async (feed: string) => {
    await toRoot(app);
    await navItem(app, feed).click({ button: "right" });
    await menu(app).getByRole("menuitem", { name: "削除" }).click();
    const dialog = app.getByRole("alertdialog", { name: `${feed}を削除しますか？` });
    await dialog.getByRole("button", { name: "削除", exact: true }).click();
  };
  await toRoot(app);
  await navItem(app, "Netflix TechBlog").click();
  await expect(list(app).locator("h1")).toHaveText("Netflix TechBlog");
  await toRoot(app);
  await navItem(app, "Postgres Weekly").click({ button: "right" });
  await menu(app).getByRole("menuitem", { name: "削除" }).click();
  await expect(app.getByRole("alertdialog", { name: "Postgres Weeklyを削除しますか？" })).toContainText(`記事${pg.article_count}件は削除されず`);
  await app.keyboard.press("Escape");
  await remove("Postgres Weekly");
  await expect(navItem(app, "Postgres Weekly")).toHaveCount(0);
  expect((await callsOf(app, "remove_feed")).at(-1)).toEqual({ id: pg.id });
  await expect(navItem(app, "Netflix TechBlog"), "deleting another feed keeps the open one").toHaveAttribute("aria-current", "page");
  await remove("Netflix TechBlog");
  await expect(list(app).locator("h1"), "deleting the open feed goes back to all articles").toHaveText("すべての記事");
  await expect(listCount(app)).toBeVisible();
});
