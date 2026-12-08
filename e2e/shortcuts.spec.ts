import { test, expect, callsOf, list } from "./harness.ts";

async function openShortcuts(page: import("@playwright/test").Page) {
  await page.locator(".rail").getByRole("button", { name: "設定" }).click();
  await page.getByRole("navigation", { name: "設定カテゴリ" }).getByRole("button", { name: "ショートカット" }).click();
  await expect(page.locator(".stg main h1")).toHaveText("キーボード");
}

/** The ショートカット setting, apart from Vim's beside it in the same section. */
const keys = (page: import("@playwright/test").Page) => page.locator("#stg-shortcuts");

const row = (page: import("@playwright/test").Page, label: string) =>
  keys(page)
    .locator(".set")
    .filter({ has: page.locator(".h").getByText(label, { exact: true }) });

const tab = (page: import("@playwright/test").Page, name: string) => keys(page).getByRole("tab", { name: new RegExp(`^${name} \\d+`) });

/** Back to the library: the settings tab closes. */
/** Esc in the settings: the keyboard goes back to the list. */
async function closeSettings(page: import("@playwright/test").Page) {
  await page.keyboard.press("Escape");
  await expect(list(page)).toBeVisible();
}

test("a recorded key runs the action, survives a reload, and can be removed", async ({ app }) => {
  await openShortcuts(app);
  await tab(app, "一覧").click();
  const next = row(app, "次の項目へ");
  await next.getByRole("button", { name: "+ キーを追加" }).click();
  await expect(next.getByRole("button", { name: /キーを押してください/ })).toBeVisible();
  await app.keyboard.press("n");
  await expect(next.getByRole("button", { name: "n › 次のキー(Enterで確定 / Escで取消)" })).toBeVisible();
  await app.keyboard.press("Enter");
  await expect(next.locator(".kbd.key")).toHaveText(["j×", "↓×", "n×"]);

  await closeSettings(app);
  await app.keyboard.press("n");
  await expect(list(app).locator(".row.cur")).toHaveCount(1);

  await app.reload();
  await expect(list(app).locator(".row").first()).toBeVisible();
  await app.keyboard.press("n");
  await expect(list(app).locator(".row.cur")).toHaveCount(1);

  await openShortcuts(app);
  await tab(app, "一覧").click();
  await row(app, "次の項目へ").getByRole("button", { name: "次の項目へからnを外す" }).click();
  await expect(row(app, "次の項目へ").locator(".kbd.key")).toHaveText(["j×", "↓×"]);
  await expect(row(app, "次の項目へ").getByRole("button", { name: "既定に戻す" }), "nothing left to reset").toBeHidden();
});

test("a two-key binding starts from any key and runs only after both", async ({ app }) => {
  await openShortcuts(app);
  await tab(app, "一覧").click();
  const next = row(app, "次の項目へ");
  await next.getByRole("button", { name: "+ キーを追加" }).click();
  await app.keyboard.press("g");
  await app.keyboard.press("q");
  await expect(next.locator(".kbd.key")).toHaveText(["j×", "↓×", "g › q×"]);

  await closeSettings(app);
  const cursor = list(app).locator(".row.cur");
  await app.keyboard.press("q");
  await expect(cursor).toHaveCount(0);
  await app.keyboard.press("g");
  await expect(app.locator(".prefix-hint")).toContainText("次の項目へ");
  await expect(app.locator(".prefix-hint")).not.toContainText("ペイン");
  await app.keyboard.press("q");
  await expect(app.locator(".prefix-hint")).toBeHidden();
  await expect(cursor).toHaveCount(1);
});

/** `Space h` added to the key list's keys, back on the list. */
async function bindSpaceH(page: import("@playwright/test").Page) {
  await openShortcuts(page);
  const help = row(page, "キー一覧");
  await help.getByRole("button", { name: "+ キーを追加" }).click();
  await page.keyboard.press("Space");
  await page.keyboard.press("h");
  await expect(help.locator(".kbd.key")).toHaveText(["?×", "Ctrl A › ?×", "Space › h×"]);
  await closeSettings(page);
}

test("Space records as a first key, and its binding runs outside fields while a field still types the space", async ({ app }) => {
  await bindSpaceH(app);
  await app.keyboard.press("Space");
  await app.keyboard.press("h");
  const keyList = app.getByRole("dialog", { name: "キー一覧" });
  await expect(keyList).toBeVisible();
  await app.keyboard.press("Escape");
  await expect(keyList).toBeHidden();

  await app.keyboard.press("/");
  const input = app.locator(".drawer").getByRole("textbox", { name: "検索語" });
  await expect(input).toBeFocused();
  await app.keyboard.type("a h");
  await expect(input).toHaveValue("a h");
  await expect(keyList).toHaveCount(0);
});

test("a bound Space leaves the Reader where it is and waits for its second key", async ({ app }) => {
  await bindSpaceH(app);
  await list(app).locator(".row").first().click();
  await expect(app.locator(".art-title")).toBeVisible();
  await app.locator(".reader").evaluate((el) => void ((el as HTMLElement).style.minHeight = "6000px"));
  await app.keyboard.press("Control+l");
  const doc = app.locator(".doc-scroll");
  await expect(doc).toBeFocused();
  await app.keyboard.press("Space");
  await expect(app.locator(".prefix-hint")).toBeVisible();
  // A browser's own smooth scroll would still be under way.
  await app.waitForTimeout(300);
  expect(await doc.evaluate((el) => el.scrollTop)).toBe(0);
  await app.keyboard.press("h");
  await expect(app.getByRole("dialog", { name: "キー一覧" })).toBeVisible();
});

test("keys forwarded from a focused page start and complete a two-key binding", async ({ shell }) => {
  const LAYOUT = {
    root: { kind: "pane", id: 1, tabs: [{ kind: "page", id: 3, key: "k1", url: "https://example.com/p", title: "P" }], active: 3 },
    focused: 1,
  };
  await shell.addInitScript((l) => localStorage.setItem("lattice.layout", l), JSON.stringify(LAYOUT));
  await shell.goto("/");
  await expect(shell.locator(".page-host")).toBeVisible();
  await expect(list(shell)).toBeVisible();
  const fromPage = (key: string) => shell.evaluate((k) => window.__e2e.fromPage("browser-key", { tab: "k1", key: k, count: 1 }), key);
  const panes = shell.locator("[data-pane-id]");
  await expect(panes).toHaveCount(1);
  await fromPage("Ctrl+A");
  await expect(shell.locator(".prefix-hint")).toBeVisible();
  await fromPage('Ctrl+A "');
  await expect(shell.locator(".prefix-hint")).toBeHidden();
  await expect(panes).toHaveCount(2);
});

test("the default keys after Ctrl+A can be removed, and a single key under a first key is flagged", async ({ app }) => {
  await openShortcuts(app);
  await tab(app, "ペイン").click();
  const down = row(app, "ペインを下に分割");
  await expect(down.locator(".kbd.key")).toHaveText(["Ctrl -×", 'Ctrl A › "×']);
  await down.getByRole("button", { name: 'ペインを下に分割からCtrl A › "を外す' }).click();
  await expect(down.locator(".kbd.key")).toHaveText(["Ctrl -×"]);

  await tab(app, "記事").click();
  const fav = row(app, "お気に入り");
  await fav.getByRole("button", { name: "+ キーを追加" }).click();
  await app.keyboard.press("Control+a");
  await app.keyboard.press("Enter");
  await expect(fav.locator(".kbd.key")).toHaveText(["s×", "Ctrl A×"]);
  await expect(fav.getByRole("note")).toHaveText("Ctrl Aはプレフィックスなので、「お気に入り」は入力欄とWebページの外で2回続けて押すと働きます");

  await closeSettings(app);
  await app.keyboard.press("Control+a");
  await expect(app.locator(".prefix-hint")).toBeVisible();
  await expect(app.locator(".prefix-hint")).not.toContainText("ペインを下に分割");
  await expect(app.locator(".prefix-hint")).toContainText("ペインを右に分割");
});

test("the prefix is one key for every two-step key under it: a new one moves them, a plain key is refused, and Reset all brings back Ctrl+A", async ({
  app,
}) => {
  await openShortcuts(app);
  const prefix = row(app, "プレフィックス");
  await expect(prefix.locator(".kbd")).toHaveText("Ctrl A");
  await expect(prefix.getByRole("button", { name: "既定に戻す" })).toBeHidden();
  await prefix.getByRole("button", { name: "変更" }).click();
  await app.keyboard.press("j");
  await expect(prefix.getByRole("alert")).toHaveText("jはプレフィックスにできません。EnterとEsc以外のキーを、CtrlかAltと組み合わせて押してください");
  await expect(prefix.locator(".kbd"), "a key a field types would keep the pane keys from working there").toHaveText("Ctrl A");
  await app.keyboard.press("Control+Enter");
  await expect(prefix.getByRole("alert"), "Ctrl+Enter sends a field before the app reads it").toHaveText(/^Ctrl Enterはプレフィックスにできません/);
  await expect(prefix.locator(".kbd")).toHaveText("Ctrl A");
  await app.keyboard.press("Control+b");
  await expect(prefix.locator(".kbd")).toHaveText("Ctrl B");
  await expect(prefix.getByRole("alert")).toHaveCount(0);
  await expect(prefix.getByRole("note")).toHaveText(
    "Ctrl Bはプレフィックスなので、「一覧を1画面上へ」は入力欄とWebページの外で2回続けて押すと働きます。Ctrl Bはプレフィックスなので、「1画面上へスクロール」は入力欄とWebページの外で2回続けて押すと働きます",
  );
  await expect(prefix.getByRole("button", { name: "既定に戻す" })).toBeVisible();
  await expect(app.getByRole("button", { name: "書き出す", exact: true }), "a changed prefix is a change to export").toBeEnabled();
  await tab(app, "本文").click();
  await expect(row(app, "1画面上へスクロール").getByRole("note")).toHaveText(
    "Ctrl Bはプレフィックスなので、「1画面上へスクロール」は入力欄とWebページの外で2回続けて押すと働きます",
  );
  await tab(app, "ペイン").click();
  const down = row(app, "ペインを下に分割");
  await expect(down.locator(".kbd.key")).toHaveText(["Ctrl -×", 'Ctrl B › "×']);
  await expect(down.getByRole("button", { name: "既定に戻す" }), "the key moved with the prefix, it was not changed").toBeHidden();

  await closeSettings(app);
  const panes = app.locator(".dpane");
  await expect(panes).toHaveCount(1);
  await app.keyboard.press("Control+a");
  await app.keyboard.press('"');
  await app.keyboard.press("Control+b");
  await app.keyboard.press('"');
  await expect(panes, "Ctrl+B splits, and Ctrl+A before it did not").toHaveCount(2);

  await openShortcuts(app);
  await app.getByRole("button", { name: "すべて既定に戻す" }).click();
  await expect(row(app, "プレフィックス").locator(".kbd")).toHaveText("Ctrl A");
  await closeSettings(app);
  await app.keyboard.press("Control+a");
  await app.keyboard.press('"');
  await expect(panes).toHaveCount(3);
});

test("Esc stops recording a prefix and keeps it, Undo after Reset all brings it back, and the row's reset brings back Ctrl+A", async ({ app }) => {
  await openShortcuts(app);
  const prefix = row(app, "プレフィックス");
  const change = prefix.getByRole("button", { name: "変更" });
  await change.click();
  await app.keyboard.press("Control+b");
  await expect(prefix.locator(".kbd")).toHaveText("Ctrl B");

  await change.click();
  await expect(prefix.getByRole("button", { name: "キーを押してください(Escで取消)" })).toBeVisible();
  await app.keyboard.press("Escape");
  await expect(change, "no longer recording").toBeVisible();
  await expect(prefix.locator(".kbd")).toHaveText("Ctrl B");

  await app.getByRole("button", { name: "すべて既定に戻す" }).click();
  await expect(prefix.locator(".kbd")).toHaveText("Ctrl A");
  await app.getByRole("button", { name: "元に戻す", exact: true }).click();
  await expect(prefix.locator(".kbd")).toHaveText("Ctrl B");

  await prefix.getByRole("button", { name: "既定に戻す" }).click();
  await expect(prefix.locator(".kbd")).toHaveText("Ctrl A");
});

test("actions are in a tab each by what they are for, the row names where it runs, and the same key in two places is no conflict", async ({ app }) => {
  await openShortcuts(app);
  await expect(keys(app).getByRole("tab")).toHaveText(["全般 8", "一覧 15", "記事 11", "本文 22", "タブ 7", "ペイン 19"]);
  await expect(tab(app, "全般")).toHaveAttribute("aria-selected", "true");
  const panel = app.getByRole("tabpanel");
  await expect(panel).toHaveAccessibleName("全般 8");
  await expect(panel.locator(".set .h > span:first-child")).toHaveText([
    "コマンドパレット",
    "コマンドを実行",
    "キー一覧",
    "戻る・絞り込みを解除",
    "戻る(アプリ内の履歴)",
    "進む(アプリ内の履歴)",
    "全画面表示",
    "ワークスペースを切り替え",
  ]);
  await expect(app.locator("#stg-shortcuts").locator("h2"), "Vim has its own section").toHaveText(["ショートカット"]);

  await tab(app, "一覧").click();
  await expect(tab(app, "一覧")).toHaveAttribute("aria-selected", "true");
  await expect(row(app, "次の項目へ").locator(".scope")).toHaveText("一覧で");
  await expect(row(app, "フィードやフォルダを上へ移動(サイドバー)").locator(".scope"), "it runs everywhere").toHaveCount(0);
  await expect(row(app, "次の項目へ").locator(".kbd.key").first()).toHaveText("j×");
  await tab(app, "記事").click();
  await expect(row(app, "次の記事を開く").locator(".scope")).toHaveText("本文で");
  await tab(app, "本文").click();
  await expect(row(app, "下へスクロール").locator(".kbd.key").first()).toHaveText("j×");
  await expect(row(app, "下へスクロール").getByRole("note")).toHaveCount(0);
  await expect(keys(app).locator(".kbd.key.clash")).toHaveCount(0);
  await expect(keys(app).getByRole("tab").locator(".mark"), "nothing changed, nothing overlaps").toHaveCount(0);
  await expect(row(app, "下へスクロール").getByRole("button", { name: "既定に戻す" }), "nothing to reset").toBeHidden();
});

test("the arrow keys, Home and End move between the tabs, and Tab goes on into the one shown", async ({ app }) => {
  await openShortcuts(app);
  await tab(app, "全般").focus();
  await app.keyboard.press("ArrowRight");
  await expect(tab(app, "一覧")).toBeFocused();
  await expect(tab(app, "一覧")).toHaveAttribute("aria-selected", "true");
  await expect(row(app, "次の項目へ")).toBeVisible();
  await app.keyboard.press("ArrowLeft");
  await app.keyboard.press("ArrowLeft");
  await expect(tab(app, "ペイン"), "from the first it wraps to the last").toBeFocused();
  await expect(row(app, "ペインを下に分割")).toBeVisible();
  await app.keyboard.press("Home");
  await expect(tab(app, "全般")).toBeFocused();
  await app.keyboard.press("End");
  await expect(tab(app, "ペイン")).toBeFocused();
  await expect(keys(app).getByRole("tab").and(app.locator('[tabindex="0"]')), "one tab in the Tab order").toHaveCount(1);
  await app.keyboard.press("Tab");
  await expect.poll(() => app.evaluate(() => !!document.activeElement?.closest("[role='tabpanel']"))).toBe(true);
});

test("the search finds actions in every tab by name or key, under their tab's name, and Esc empties it", async ({ app }) => {
  await openShortcuts(app);
  await tab(app, "ペイン").click();
  const find = app.getByRole("textbox", { name: "操作の名前かキーで探す" });
  const names = keys(app).locator(".set .h > span:first-child");
  await find.fill("先頭");
  await expect(keys(app).getByRole("tablist"), "whatever the tab").toHaveCount(0);
  await expect(keys(app).locator("section h2")).toHaveText(["一覧", "本文"]);
  await expect(names).toHaveText(["一覧の先頭へ", "本文の先頭へ"]);
  await find.fill("shift g");
  await expect(names).toHaveText(["一覧の末尾へ", "本文の末尾へ"]);
  await find.fill("Ctrl+Shift+");
  await expect(names, "the key as it is stored also matches").toHaveText([
    "印刷",
    "前のタブ",
    "タブを別ウィンドウで開く / メインウィンドウに戻す",
    "一覧ドロワーを開閉",
  ]);
  await find.fill("みつからない");
  await expect(app.getByRole("status")).toHaveText("一致する操作はありません");

  await find.press("Escape");
  await expect(find).toHaveValue("");
  await expect(find).toBeFocused();
  await expect(tab(app, "ペイン")).toHaveAttribute("aria-selected", "true");
});

test("pressing a key finds the actions it runs; its keys do not run them", async ({ app }) => {
  await openShortcuts(app);
  await app.getByRole("button", { name: "キーを押して探す" }).click();
  const field = app.getByRole("textbox", { name: "キーを押して探す" });
  const names = keys(app).locator(".set .h > span:first-child");
  await expect(field).toBeFocused();
  await expect(field).toHaveAttribute("placeholder", "探すキーを押してください(Escで終了)");

  await app.keyboard.press("j");
  await expect(field, "a second key may follow").toHaveValue("j › 次のキー(Enterで確定 / Escで取消)");
  await expect(names).toHaveText(["次の項目へ", "下へスクロール"]);
  await app.keyboard.press("Enter");
  await expect(field).toHaveValue("j");
  await expect(names).toHaveText(["次の項目へ", "下へスクロール"]);

  await app.keyboard.press("Control+Tab");
  await expect(field, "Ctrl+Tab is a key to find, not a move to the next tab").toHaveValue("Ctrl Tab › 次のキー(Enterで確定 / Escで取消)");
  await app.keyboard.press("Enter");
  await expect(names).toHaveText(["次のタブ"]);
  await app.keyboard.press("Control+p");
  await expect(app.getByRole("dialog", { name: "コマンドパレット" }), "the key is looked up, not run").toHaveCount(0);
  await app.keyboard.press("Enter");
  await expect(field, "the field kept the keyboard for both keys").toHaveValue("Ctrl P");
  await expect(names).toHaveText(["コマンドパレット"]);

  await app.keyboard.press("Control+a");
  await expect(keys(app).locator("section h2"), "what starts with it").toHaveText(["全般", "本文", "タブ", "ペイン"]);
  await app.keyboard.press("z");
  await expect(field).toHaveValue("Ctrl A › z");
  await expect(names).toHaveText(["フォーカスモード"]);

  await app.keyboard.press("q");
  await app.keyboard.press("Enter");
  await expect(app.getByRole("status")).toHaveText("qを割り当てた操作はありません");

  await app.keyboard.press("j");
  await row(app, "次の項目へ").getByRole("button", { name: "+ キーを追加" }).click();
  await expect(
    row(app, "次の項目へ").getByRole("button", { name: /キーを押してください/ }),
    "what a waiting first key found stays to be clicked",
  ).toBeVisible();
  await app.keyboard.press("Escape");
  await field.focus();
  await expect(field, "coming back drops the first key left waiting, so the field shows what the next key does").toHaveValue("");
  await app.keyboard.press("g");
  await app.keyboard.press("t");
  await expect(field).toHaveValue("g › t");
  await expect(names).toHaveText(["次のタブ"]);

  await app.keyboard.press("Escape");
  await expect(field).toHaveValue("");
  await expect(keys(app).getByRole("tablist")).toBeVisible();
  await app.keyboard.press("Escape");
  await expect(app.getByRole("textbox", { name: "操作の名前かキーで探す" }), "back to finding by name").toBeFocused();
  await expect(app.getByRole("button", { name: "キーを押して探す" })).toHaveAttribute("aria-pressed", "false");
});

test("a key bound to two actions is flagged on the rows and their tabs, and Esc cancels recording", async ({ app }) => {
  await openShortcuts(app);
  await tab(app, "記事").click();
  const fav = row(app, "お気に入り");
  await fav.getByRole("button", { name: "+ キーを追加" }).click();
  await app.keyboard.press("Escape");
  await expect(fav.getByRole("button", { name: "+ キーを追加" })).toBeVisible();
  await expect(fav.locator(".kbd.key")).toHaveText(["s×"]);

  const add = fav.getByRole("button", { name: "+ キーを追加" });
  const before = await add.boundingBox();
  await add.click();
  await app.keyboard.press("j");
  await app.keyboard.press("Enter");
  await expect(fav.getByRole("note")).toHaveText("jは「次の項目へ」にも割り当てられています。jは「下へスクロール」にも割り当てられています");
  await expect(fav.getByRole("button", { name: "既定に戻す" })).toBeVisible();
  expect((await add.boundingBox())?.x, "the reset that shows up does not move the add button").toBe(before?.x);
  await tab(app, "一覧").click();
  await expect(row(app, "次の項目へ").getByRole("note"), "the row that loses the key says which action runs").toHaveText(
    "jは「お気に入り」にも割り当てられていて、そちらが働きます",
  );
  await tab(app, "記事").click();
  await expect(tab(app, "記事")).toHaveAccessibleName("記事 11 変更あり 重なりあり");
  await expect(tab(app, "一覧")).toHaveAccessibleName("一覧 15 重なりあり");
  await expect(tab(app, "本文")).toHaveAccessibleName("本文 22 重なりあり");
  await expect(tab(app, "全般")).toHaveAccessibleName("全般 8");
  await app.getByRole("button", { name: "すべて既定に戻す" }).click();
  await expect(fav.locator(".kbd.key")).toHaveText(["s×"]);
  await expect(keys(app).getByRole("tab").locator(".mark")).toHaveCount(0);
});

test("a key two list actions share is no conflict for the document's action with the same key", async ({ page }) => {
  await page.addInitScript(() => localStorage.setItem("lattice.shortcuts", JSON.stringify({ search: ["/", "J"], version: 4 })));
  await page.goto("/");
  await openShortcuts(page);
  await expect(tab(page, "一覧")).toHaveAccessibleName("一覧 15 変更あり 重なりあり");
  await expect(tab(page, "本文")).toHaveAccessibleName("本文 22");
  await tab(page, "本文").click();
  await expect(row(page, "下へスクロール").locator(".kbd.key.clash")).toHaveCount(0);
  await tab(page, "一覧").click();
  await expect(row(page, "次の項目へ").locator(".kbd.key.clash")).toHaveText(["j×"]);
});

test("the keyboard stays in the row when the × or reset it pressed goes away, and in the search field when the row goes", async ({ app }) => {
  await openShortcuts(app);
  await tab(app, "記事").click();
  const fav = row(app, "お気に入り");
  const add = fav.getByRole("button", { name: "+ キーを追加" });
  const recordJ = async () => {
    await add.click();
    await app.keyboard.press("j");
    await app.keyboard.press("Enter");
    await expect(fav.locator(".kbd.key")).toHaveText(["s×", "j×"]);
  };
  await recordJ();
  await fav.getByRole("button", { name: "お気に入りからjを外す" }).focus();
  await app.keyboard.press("Enter");
  await expect(fav.locator(".kbd.key")).toHaveText(["s×"]);
  await expect(add).toBeFocused();
  await recordJ();
  await fav.getByRole("button", { name: "既定に戻す" }).focus();
  await app.keyboard.press("Enter");
  await expect(fav.locator(".kbd.key")).toHaveText(["s×"]);
  await expect(add).toBeFocused();

  await app.getByRole("button", { name: "キーを押して探す" }).click();
  await app.keyboard.press("s");
  await app.keyboard.press("Enter");
  await fav.getByRole("button", { name: "お気に入りからsを外す" }).focus();
  await app.keyboard.press("Enter");
  await expect(app.getByRole("status")).toHaveText("sを割り当てた操作はありません");
  const field = app.getByRole("textbox", { name: "キーを押して探す" });
  await expect(field).toBeFocused();

  await app.keyboard.press("g");
  await app.getByRole("button", { name: "要約を開く / 閉じるからg › yを外す" }).click();
  await expect(field).toBeFocused();
  await expect(field, "the app moving the keyboard back keeps the first key waiting").toHaveValue("g › 次のキー(Enterで確定 / Escで取消)");
  await expect(row(app, "次のタブ"), "and what it found").toBeVisible();
});

test("a note names the action that runs instead only when the key runs it, as the keyboard reads keys", async ({ page }) => {
  await page.addInitScript(() =>
    localStorage.setItem(
      "lattice.shortcuts",
      JSON.stringify({ prefix: "Ctrl+B", favorite: ["S", "G", "Ctrl+B"], read: ["M", "G"], search: ["/", "J"], prev: ["K", "ArrowUp", "J"], version: 4 }),
    ),
  );
  await page.goto("/");
  await openShortcuts(page);
  await tab(page, "記事").click();
  await expect(row(page, "既読 / 未読").getByRole("note"), "g waits for a second key, so neither runs").toHaveText(
    "gは「お気に入り」にも割り当てられています。gは「次のタブ」の2段階キーの1打目なので、単独では働きません",
  );
  await tab(page, "一覧").click();
  await expect(row(page, "前の項目へ").getByRole("note"), "of three on j only the first runs").toHaveText(
    "jは「検索」にも割り当てられていて、そちらが働きます。jは「次の項目へ」にも割り当てられています",
  );
  await expect(row(page, "一覧を1画面上へ").getByRole("note"), "the prefix twice runs the first action bound to it, not this one").toHaveText(
    "Ctrl Bは「お気に入り」にも割り当てられていて、そちらが働きます",
  );
  await expect(row(page, "プレフィックス").getByRole("note"), "and only that one is promised").toHaveText(
    "Ctrl Bはプレフィックスなので、「お気に入り」は入力欄とWebページの外で2回続けて押すと働きます",
  );
});

test("the Reader's buttons name the key as it is bound now", async ({ page }) => {
  await page.addInitScript(() => localStorage.setItem("lattice.shortcuts", JSON.stringify({ less: ["["], favorite: [], version: 4 })));
  await page.goto("/");
  await list(page).locator(".row").first().click();
  await expect(page.getByRole("button", { name: "日本語の割合を下げる([)" })).toHaveAttribute("title", "日本語の割合を下げる([)");
  await expect(page.locator(".docbar").getByRole("button", { name: "お気に入り", exact: true }), "with no key it names none").toBeVisible();
});

async function addKey(page: import("@playwright/test").Page, label: string, key: string) {
  await row(page, label).getByRole("button", { name: "+ キーを追加" }).click();
  await page.keyboard.press(key);
  await page.keyboard.press("Enter");
}

const loadFile = (page: import("@playwright/test").Page, value: unknown) =>
  keys(page)
    .getByLabel("ファイルから読み込む")
    .setInputFiles({ name: "lattice-shortcuts.json", mimeType: "application/json", buffer: Buffer.from(JSON.stringify(value)) });

test("resetting every key can be undone from the same button, until a key changes", async ({ app }) => {
  await openShortcuts(app);
  await tab(app, "記事").click();
  const fav = row(app, "お気に入り");
  await addKey(app, "お気に入り", "x");
  await expect(fav.locator(".kbd.key")).toHaveText(["s×", "x×"]);

  const reset = app.getByRole("button", { name: "すべて既定に戻す" });
  const undo = app.getByRole("button", { name: "元に戻す", exact: true });
  const box = await reset.boundingBox();
  await reset.focus();
  await app.keyboard.press("Enter");
  await expect(fav.locator(".kbd.key")).toHaveText(["s×"]);
  await expect(app.getByRole("status")).toHaveText("すべて既定に戻しました");
  await expect(undo, "the keyboard is on the undo").toBeFocused();
  expect(await undo.boundingBox(), "and so is the pointer").toEqual(box);
  await app.keyboard.press("Enter");
  await expect(fav.locator(".kbd.key")).toHaveText(["s×", "x×"]);
  await expect(reset).toBeFocused();
  await expect(app.getByRole("status")).toBeHidden();

  await reset.click();
  await expect(undo).toBeVisible();
  await addKey(app, "お気に入り", "y");
  await expect(fav.locator(".kbd.key")).toHaveText(["s×", "y×"]);
  await expect(undo, "undoing would throw away the key just added").toBeHidden();
  await expect(reset).toBeEnabled();
});

test("a change from another window hides the undo, and a later undo keeps that change", async ({ app }) => {
  await openShortcuts(app);
  await tab(app, "記事").click();
  await addKey(app, "お気に入り", "x");
  await app.getByRole("button", { name: "すべて既定に戻す" }).click();
  const undo = app.getByRole("button", { name: "元に戻す", exact: true });
  await expect(undo).toBeVisible();
  // A change another window made, as the storage event brings it here. Only the main window edits shortcuts today.
  await app.evaluate(() => {
    localStorage.setItem("lattice.shortcuts", JSON.stringify({ read: ["Q"], version: 4 }));
    window.dispatchEvent(new StorageEvent("storage", { key: "lattice.shortcuts" }));
  });
  await expect(row(app, "既読 / 未読").locator(".kbd.key")).toHaveText(["q×"]);
  await expect(undo, "undoing would throw away the other window's change").toBeHidden();
  await expect(app.getByRole("status")).toBeHidden();
  await app.getByRole("button", { name: "すべて既定に戻す" }).click();
  await undo.click();
  await expect(row(app, "既読 / 未読").locator(".kbd.key"), "the undo brings back the other window's keys").toHaveText(["q×"]);
});

test("loading a file replaces the keys, and undo brings back the earlier ones", async ({ app }) => {
  await openShortcuts(app);
  await tab(app, "記事").click();
  const [fav, read] = [row(app, "お気に入り"), row(app, "既読 / 未読")];
  await addKey(app, "お気に入り", "x");
  await loadFile(app, { format: "lattice.shortcuts", version: 4, read: ["Q", "Q", ""] });
  await expect(app.getByRole("status")).toHaveText("読み込みました");
  await expect(fav.locator(".kbd.key"), "what the file leaves out is at its default").toHaveText(["s×"]);
  await expect(read.locator(".kbd.key")).toHaveText(["q×"]);
  await app.getByRole("button", { name: "書き出す", exact: true }).click();
  await expect(app.getByRole("status"), "an export while undo shows still says where").toHaveText(
    "書き出しました: C:\\Users\\e2e\\AppData\\Roaming\\Lattice\\exports\\lattice-shortcuts-20261020T030000Z.json",
  );
  const undo = app.getByRole("button", { name: "元に戻す", exact: true });
  await undo.click();
  await expect(fav.locator(".kbd.key")).toHaveText(["s×", "x×"]);
  await expect(read.locator(".kbd.key")).toHaveText(["m×"]);

  await app.getByRole("button", { name: "すべて既定に戻す" }).click();
  await loadFile(app, { format: "lattice.shortcuts", version: 4, read: ["Q"] });
  await expect(app.getByRole("status"), "the undo is now the load's, not the reset's").toHaveText("読み込みました");
  await undo.focus();
  await app.keyboard.press("Enter");
  await expect(read.locator(".kbd.key")).toHaveText(["m×"]);
  await expect(app.getByRole("button", { name: "すべて既定に戻す" })).toBeDisabled();
  await expect(keys(app).getByLabel("ファイルから読み込む"), "with nothing left to reset, the keyboard goes on to the load button").toBeFocused();
});

test("a file that is not a shortcuts file, not text or too large is refused and changes nothing", async ({ app }) => {
  await openShortcuts(app);
  await tab(app, "記事").click();
  await addKey(app, "お気に入り", "x");
  await loadFile(app, { read: ["Q"], version: 4 });
  await expect(app.getByRole("alert")).toHaveText("このファイルは使えません");
  await keys(app)
    .getByLabel("ファイルから読み込む")
    .setInputFiles({ name: "binary", mimeType: "", buffer: Buffer.from([0xff, 0xfe, 0x00]) });
  await expect(app.getByRole("alert")).toHaveText("UTF-8のテキストファイルではありません");
  const big = JSON.stringify({ format: "lattice.shortcuts", version: 4, read: ["Q"] }) + " ".repeat(1024 * 1024);
  await keys(app)
    .getByLabel("ファイルから読み込む")
    .setInputFiles({ name: "big.json", mimeType: "application/json", buffer: Buffer.from(big) });
  await expect(app.getByRole("alert"), "a shortcuts file over the limit").toHaveText("ファイルが大きすぎます(1 MBまで)");
  await expect(row(app, "お気に入り").locator(".kbd.key")).toHaveText(["s×", "x×"]);
  await expect(row(app, "既読 / 未読").locator(".kbd.key")).toHaveText(["m×"]);
  await expect(app.getByRole("button", { name: "元に戻す", exact: true })).toBeHidden();

  await loadFile(app, { format: "lattice.shortcuts", version: 4, read: ["Q"] });
  await expect(app.getByRole("status")).toHaveText("読み込みました");
  await expect(app.getByRole("alert"), "a load that worked clears the last one's error").toBeHidden();
});

test("export writes the changed keys, shows where, and the file loads them back", async ({ app }) => {
  await openShortcuts(app);
  const exportButton = app.getByRole("button", { name: "書き出す", exact: true });
  await expect(exportButton, "nothing changed to export").toBeDisabled();
  await tab(app, "記事").click();
  await addKey(app, "お気に入り", "x");
  await exportButton.click();
  await expect(app.getByRole("status")).toHaveText(
    "書き出しました: C:\\Users\\e2e\\AppData\\Roaming\\Lattice\\exports\\lattice-shortcuts-20261020T030000Z.json",
  );
  const calls = (await callsOf(app, "export_shortcuts")) as { json: string }[];
  expect(calls.map((c) => JSON.parse(c.json) as unknown)).toEqual([{ format: "lattice.shortcuts", version: 4, favorite: ["S", "X"] }]);

  await app.getByRole("button", { name: "すべて既定に戻す" }).click();
  await expect(row(app, "お気に入り").locator(".kbd.key")).toHaveText(["s×"]);
  await expect(app.getByRole("status"), "the reset replaces the export's message").toHaveText("すべて既定に戻しました");
  await keys(app)
    .getByLabel("ファイルから読み込む")
    .setInputFiles({ name: "lattice-shortcuts.json", mimeType: "application/json", buffer: Buffer.from(calls[0].json) });
  await expect(row(app, "お気に入り").locator(".kbd.key")).toHaveText(["s×", "x×"]);
});

test("an export that fails says why and does not claim a file", async ({ app }) => {
  await openShortcuts(app);
  await tab(app, "記事").click();
  await addKey(app, "お気に入り", "x");
  await app.evaluate(() => {
    type Invoke = (cmd: string, args?: unknown, options?: unknown) => Promise<unknown>;
    const w = window as unknown as { __TAURI_INTERNALS__: { invoke: Invoke } };
    const invoke = w.__TAURI_INTERNALS__.invoke;
    w.__TAURI_INTERNALS__.invoke = (cmd, args, options) =>
      // oxlint-disable-next-line typescript/prefer-promise-reject-errors -- Tauri's invoke rejects with the error string, as the mock does
      cmd === "export_shortcuts" ? Promise.reject("Access is denied. (os error 5)") : invoke(cmd, args, options);
  });
  await app.getByRole("button", { name: "書き出す", exact: true }).click();
  await expect(app.getByRole("alert")).toHaveText("Access is denied. (os error 5)");
  await expect(app.getByRole("status")).toBeHidden();
  await expect(row(app, "お気に入り").locator(".kbd.key")).toHaveText(["s×", "x×"]);
});
