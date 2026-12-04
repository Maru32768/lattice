import { test, expect, list, listCount, callsOf } from "./harness.ts";
import { ARTICLES } from "./fixtures.ts";

test("deleting an article asks first; Esc keeps it, 削除 removes it", async ({ app }) => {
  const a = ARTICLES[1];
  const all = ARTICLES.length;
  await list(app).locator(".row", { hasText: a.title! }).click();
  await expect(app.locator(".art-title")).toHaveText(a.title!);

  const more = app.getByRole("button", { name: /^その他/ });
  const dialog = app.getByRole("alertdialog", { name: "記事を削除しますか？" });
  await more.click();
  await app.getByRole("menuitem", { name: "ライブラリから削除…" }).click();
  await expect(dialog).toBeVisible();
  await expect(dialog.getByRole("button", { name: "キャンセル" })).toBeFocused();
  await app.keyboard.press("Escape");
  await expect(dialog).toBeHidden();
  await expect(app.locator(".art-title")).toHaveText(a.title!);
  expect(await callsOf(app, "delete_articles")).toEqual([]);

  await more.click();
  await app.getByRole("menuitem", { name: "ライブラリから削除…" }).click();
  await dialog.getByRole("button", { name: "削除", exact: true }).click();
  await expect.poll(() => callsOf(app, "delete_articles")).toEqual([{ ids: [a.id] }]);
  await expect(app.getByText("記事を選んでください")).toBeVisible();
  await expect(listCount(app)).toHaveText(`${all - 1} / ${all - 1}`);
  await expect(list(app).locator(".row", { hasText: a.title! })).toHaveCount(0);
});

test("picking: select every shown article, then delete the picked ones after confirming", async ({ app }) => {
  const [a, b] = ARTICLES.filter((x) => x.title);
  const all = ARTICLES.length;
  await list(app).locator(".row", { hasText: a.title! }).click();
  await expect(app.locator(".art-title")).toHaveText(a.title!);
  await list(app)
    .locator(".row", { hasText: b.title! })
    .click({ modifiers: ["ControlOrMeta"] });
  await expect(app.locator(".dpane").first().getByRole("tab")).toHaveCount(2);

  const tools = list(app).getByRole("toolbar", { name: "選択した記事の操作" });
  await list(app).getByRole("button", { name: "選択" }).click();
  await expect(tools.getByRole("button", { name: "削除…" })).toBeDisabled();
  // With some picked it still picks all, rows scrolled out of view too.
  await list(app).locator(".row", { hasText: b.title! }).click();
  await tools.getByRole("button", { name: "すべて選択" }).click();
  await expect(tools).toContainText(`${all}件を選択`);
  await tools.getByRole("button", { name: "削除…" }).click();
  const everything = app.getByRole("alertdialog", { name: `${all}件の記事を削除しますか？` });
  await expect(everything.getByRole("listitem")).toHaveCount(6);
  await expect(everything.getByRole("listitem").last()).toHaveText(`ほか${all - 5}件`);
  await everything.getByRole("button", { name: "キャンセル" }).click();
  await tools.getByRole("button", { name: "選択を解除" }).click();
  await expect(tools).toContainText("0件を選択");

  await list(app).locator(".row", { hasText: a.title! }).click();
  await list(app).locator(".row", { hasText: b.title! }).click();
  await tools.getByRole("button", { name: "削除…" }).click();
  const dialog = app.getByRole("alertdialog", { name: "2件の記事を削除しますか？" });
  await expect(dialog.getByRole("listitem")).toHaveCount(2);
  await expect(dialog).toContainText(a.title!);
  await expect(dialog).toContainText(b.title!);
  await dialog.getByRole("button", { name: "キャンセル" }).click();
  expect(await callsOf(app, "delete_articles")).toEqual([]);

  await tools.getByRole("button", { name: "削除…" }).click();
  await dialog.getByRole("button", { name: "2件を削除" }).click();
  await expect
    .poll(async () => (await callsOf(app, "delete_articles")).map((c) => (c as { ids: number[] }).ids.toSorted((x, y) => x - y)))
    .toEqual([[a.id, b.id].toSorted((x, y) => x - y)]);
  await expect(listCount(app)).toHaveText(`${all - 2} / ${all - 2}`);
  await expect(tools).toContainText("0件を選択");
  await expect(app.getByText("記事を選んでください")).toBeVisible();
});

test("an article saved after picked ones were deleted is not picked, though it takes a deleted one's id", async ({ app }) => {
  const save = (url: string) =>
    app.evaluate(async (u) => {
      const { invoke } = (window as unknown as { __TAURI_INTERNALS__: { invoke: (cmd: string, args?: unknown) => Promise<number> } }).__TAURI_INTERNALS__;
      const id = await invoke("save_url", { url: u });
      await window.__e2e.emit("article-changed", id);
      return id;
    }, url);
  const row = (url: string) => list(app).locator(".row", { hasText: url });
  const first = await save("https://example.com/first");
  await save("https://example.com/second");
  const tools = list(app).getByRole("toolbar", { name: "選択した記事の操作" });
  await list(app).getByRole("button", { name: "選択" }).click();
  await row("https://example.com/first").click();
  await row("https://example.com/second").click();
  await tools.getByRole("button", { name: "削除…" }).click();
  await app.getByRole("alertdialog").getByRole("button", { name: "2件を削除" }).click();
  await expect(row("https://example.com/first")).toHaveCount(0);

  expect(await save("https://example.com/third")).toBe(first);
  await expect(row("https://example.com/third")).toHaveAttribute("aria-pressed", "false");
  await expect(tools).toContainText("0件を選択");
});
