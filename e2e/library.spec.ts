import { test, expect, callsOf, navItem, list, listCount, toRoot, showUnread } from "./harness.ts";
import { ARTICLES } from "./fixtures.ts";
import type { ArticleRow } from "../src/api.ts";

const count = (f: (a: ArticleRow) => boolean) => ARTICLES.filter(f).length;
const all = ARTICLES.length;
const unread = count((a) => a.read_status === "unread");
const favorites = count((a) => a.favorite);

test("the drawer counts each list, and a list narrows to it", async ({ app }) => {
  await toRoot(app);
  await expect(navItem(app, "すべての記事").locator(".n")).toHaveText(String(all));
  await expect(navItem(app, "お気に入り").locator(".n")).toHaveText(String(favorites));
  await expect(navItem(app, "Library").locator(".n")).toHaveText(String(count((a) => a.kind === "library")));
  await expect(navItem(app, "アーカイブ").locator(".n")).toHaveText("0");

  await showUnread(app);
  await expect(list(app).getByRole("heading", { level: 1 })).toHaveText("すべての記事");
  // The list is virtualized: the count line, not the mounted rows, says how many it holds.
  await expect(listCount(app)).toHaveText(`${unread} / ${all}`);

  const manual = count((a) => a.feed_id == null);
  await toRoot(app);
  await navItem(app, "手動追加").click();
  await expect(list(app).getByRole("heading", { level: 1 })).toHaveText("手動追加");
  await expect(listCount(app)).toHaveText(`${manual} / ${manual}`);
});

test("the list's chips narrow together and clear", async ({ app }) => {
  const chip = (name: string) => list(app).locator(".chip.tog").filter({ hasText: name });
  await chip("未読").click();
  await chip("お気に入り").click();
  await expect(listCount(app)).toHaveText(`${count((a) => a.favorite && a.read_status === "unread")} / ${all}`);
  await chip("未読").click();
  await expect(listCount(app)).toHaveText(`${favorites} / ${all}`);
  await list(app)
    .getByRole("button", { name: /クリア/ })
    .click();
  await expect(chip("お気に入り")).toHaveAttribute("aria-pressed", "false");
  await expect(listCount(app)).toHaveText(`${all} / ${all}`);
});

test("a filter that leaves nothing says so", async ({ app }) => {
  await toRoot(app);
  await navItem(app, "お気に入り").click();
  await list(app).locator(".chip.tog").filter({ hasText: "要対応" }).click();
  await expect(list(app).locator(".list-body .empty")).toHaveText("この条件の記事はありません");
});

test("要対応 says what it holds in a tooltip", async ({ app }) => {
  await expect(list(app).locator(".chip.tog").filter({ hasText: "要対応" })).toHaveAttribute("title", "取得か本文の抽出に失敗した記事と、本文が短い記事");
});

test("すべて既読にする marks every unread article shown as read, after asking", async ({ app }) => {
  await toRoot(app);
  await navItem(app, "すべての記事").click();
  const menu = list(app).getByRole("button", { name: "一覧の操作" });
  const button = app.getByRole("menuitem", { name: "すべて既読にする", exact: true });
  await menu.click();
  await button.click();
  const dialog = app.getByRole("alertdialog", { name: `未読の${unread}件を既読にしますか？` });
  await dialog.getByRole("button", { name: "キャンセル" }).click();
  expect(await callsOf(app, "mark_read")).toEqual([]);

  await menu.click();
  await button.click();
  await dialog.getByRole("button", { name: "すべて既読にする" }).click();
  await expect(dialog).toHaveCount(0);
  expect((await callsOf(app, "mark_read"))[0]).toEqual({ ids: expect.arrayContaining(ARTICLES.filter((a) => a.read_status === "unread").map((a) => a.id)) });
  await menu.click();
  await expect(button).toBeDisabled();
});

test.describe("with reduced motion", () => {
  test.use({ reducedMotion: "reduce" });

  test("the wheel reaches the end of a long list", async ({ shell }) => {
    // A transition on every property (the old reduced-motion rule) delayed the virtual list's padding by a frame:
    // near the end the list came out a row short each time it swapped rows, and the scroll was pulled back a row.
    // The dev server serves from e2e/: the module is /fixtures.ts (a pattern with e2e/ in it never matched).
    await shell.route(/\/fixtures\.ts(\?|$)/, async (route) => {
      const res = await route.fetch();
      const more = "ARTICLES.push(...Array.from({ length: 150 }, (_, i) => ({ ...ARTICLES[0], id: 5000 + i, title: `Extra ${i}` })));";
      await route.fulfill({ response: res, body: `${await res.text()}\n${more}\n` });
    });
    await shell.goto("/");
    const body = list(shell).locator(".list-body");
    await expect(list(shell).locator(".row").first()).toBeVisible({ timeout: 30_000 });
    await expect(listCount(shell), "the extra rows came").toContainText(String(ARTICLES.length + 150));
    await body.evaluate((el) => void (el.scrollTop = el.scrollHeight - el.clientHeight - 1200));
    const box = (await body.boundingBox())!;
    await shell.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
    for (let i = 0; i < 20; i++) {
      await shell.mouse.wheel(0, 100);
      await shell.waitForTimeout(50);
    }
    await expect.poll(() => body.evaluate((el) => el.scrollHeight - el.clientHeight - el.scrollTop)).toBe(0);
  });
});
