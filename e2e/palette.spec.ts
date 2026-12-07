import { test, expect, list, listCount, callsOf } from "./harness.ts";
import { ARTICLES } from "./fixtures.ts";

const palette = (page: import("@playwright/test").Page) => page.getByRole("dialog", { name: "コマンドパレット" });

test("keyboard actions are commands with their key on the right, and an Ex name finds its action first", async ({ app }) => {
  const panes = app.locator("[data-pane-id]");
  await expect(panes).toHaveCount(1);
  await app.keyboard.press(":");
  await app.keyboard.type("split");
  const first = palette(app).getByRole("option").first();
  await expect(first).toContainText("ペインを下に分割");
  await expect(first.locator(".r")).toHaveText("Ctrl -");
  await app.keyboard.press("Enter");
  await expect(palette(app)).toBeHidden();
  await expect(panes).toHaveCount(2);

  await app.keyboard.press(":");
  await app.keyboard.type("vsplit");
  await expect(palette(app).getByRole("option")).toHaveCount(1);
  await expect(palette(app).getByRole("option")).toContainText("ペインを右に分割");
  await app.keyboard.press("Escape");

  await app.keyboard.press(":");
  await app.keyboard.type("close");
  await expect(palette(app).getByRole("option").first()).toContainText("ペインを閉じる");
  await app.keyboard.press("Enter");
  await expect(panes).toHaveCount(1);

  await app.keyboard.press(":");
  for (const absent of ["下へスクロール", "次の項目へ", "番号のタブへ移動", "コマンドパレット", "プレフィックスを送る(Ctrl+Aなら全選択)"]) {
    await expect(palette(app).getByRole("option", { name: absent })).toHaveCount(0);
  }
  await expect(palette(app).getByRole("option", { name: "キー一覧" })).toHaveCount(1);
});

test("Ctrl+P toggles the palette; > lists commands only", async ({ app }) => {
  await app.keyboard.press("Control+p");
  await expect(palette(app).getByRole("combobox")).toBeFocused();
  await app.keyboard.press("Control+p");
  await expect(palette(app)).toBeHidden();

  await app.keyboard.press("Control+p");
  await app.keyboard.type(">未読");
  await expect(palette(app).getByRole("option")).toHaveText(["未読を表示", "既読 / 未読m"]);
  await app.keyboard.press("Enter");
  await expect(palette(app)).toBeHidden();
  await expect(list(app).getByRole("heading", { level: 1 })).toHaveText("未読");

  await app.keyboard.press("Control+p");
  await app.keyboard.type(">設定");
  await app.keyboard.press("Enter");
  await expect(app.getByRole("main").getByRole("heading", { level: 1 })).toHaveText("AIプロバイダ");
});

test("Tab stacks a tag as a facet and keeps the palette open", async ({ app }) => {
  await app.keyboard.press("Control+p");
  await app.keyboard.type("#kafka");
  await expect(palette(app).getByRole("option").first()).toHaveText(/#kafka/);
  await app.keyboard.press("Tab");
  await expect(palette(app).getByRole("combobox")).toHaveValue("");
  await app.keyboard.press("Escape");
  const kafka = ARTICLES.filter((a) => a.tags.includes("kafka")).length;
  await expect(listCount(app)).toHaveText(`${kafka} / ${ARTICLES.length}`);
});

test("Ctrl+Enter saves a pasted URL to the library", async ({ app }) => {
  const url = "https://example.com/new-post";
  await app.keyboard.press("Control+p");
  await app.keyboard.insertText(url);
  await expect(palette(app).getByRole("option")).toHaveText(["Pageで開くEnter", /ライブラリに保存/, "フィードを検出して登録"]);
  await app.evaluate(() => {
    type Invoke = (cmd: string, args?: unknown, options?: unknown) => Promise<unknown>;
    const w = window as unknown as { __TAURI_INTERNALS__: { invoke: Invoke }; finishSave: () => void };
    const invoke = w.__TAURI_INTERNALS__.invoke;
    w.__TAURI_INTERNALS__.invoke = (cmd, args, options) =>
      cmd === "save_url" ? new Promise((resolve) => (w.finishSave = () => resolve(invoke(cmd, args, options)))) : invoke(cmd, args, options);
  });
  await app.keyboard.press("Control+Enter");
  await expect(app.getByRole("status").filter({ hasText: "ライブラリに保存しています…" })).toBeVisible();
  await app.evaluate(() => (window as unknown as { finishSave: () => void }).finishSave());
  await expect.poll(() => callsOf(app, "save_url")).toEqual([{ url }]);
  await expect(app.locator(".art-title")).toHaveText(url);
  await expect(app.getByRole("status").filter({ hasText: "ライブラリに保存しています…" })).toHaveCount(0);
  // Not fetched yet: the Reader says so rather than show an empty page.
  await expect(app.locator(".reader .note.info")).toHaveText("ページを取得しています…");
});

test("a pasted URL of a saved article offers its Reader view first", async ({ app }) => {
  const saved = ARTICLES[1];
  await app.keyboard.press("Control+p");
  await app.keyboard.insertText(saved.original_url);
  await expect(palette(app).getByRole("option").first()).toContainText("Readerで開く");
  await app.keyboard.press("Enter");
  await expect(app.locator(".art-title")).toHaveText(saved.title!);
});

test("closing the palette gives the focus back without scrolling the article to it", async ({ app }) => {
  await app.setViewportSize({ width: 1440, height: 400 });
  await list(app).locator(".row", { hasText: ARTICLES[0].title! }).click();
  const add = app.locator(".art-chips").getByRole("button", { name: "＋ グループ" });
  await add.click();
  await app.keyboard.press("Escape");
  await expect(add).toBeFocused();
  const doc = app.locator(".doc-scroll").first();
  await doc.evaluate((e) => (e.scrollTop = e.scrollHeight / 2));
  await expect(add).not.toBeInViewport();
  const top = await doc.evaluate((e) => e.scrollTop);

  await app.keyboard.press("Control+p");
  await expect(palette(app)).toBeVisible();
  await app.keyboard.press("Escape");
  await expect(palette(app)).toBeHidden();
  await expect(add).toBeFocused();
  expect(await doc.evaluate((e) => e.scrollTop), "the article stays where it was read").toBe(top);
});
