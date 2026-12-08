import { test, expect, list, listCount, listTitle, callsOf, drawer, invoke, navItem, toRoot } from "./harness.ts";
import { ARTICLES } from "./fixtures.ts";

const rail = (page: import("@playwright/test").Page) => page.getByRole("navigation", { name: "アイコンレール" });
const inbox = ARTICLES.filter((a) => a.kind === "feed_inbox");

test("the drawer goes up with ← and h, down with l, and the mouse's back button goes up before the app's history", async ({ app }) => {
  await expect(listTitle(app)).toHaveText("すべての記事");
  await drawer(app).getByRole("button", { name: "上の階層へ" }).click();
  await expect(drawer(app).getByRole("navigation", { name: "ナビゲーション" })).toBeVisible();
  await expect(list(app)).toBeHidden();

  // l opens the list of the focused entry; h comes back up to it.
  await navItem(app, "ライブラリ").focus();
  await app.keyboard.press("l");
  await expect(listTitle(app)).toHaveText("ライブラリ");
  const library = ARTICLES.filter((a) => a.kind === "library").length;
  await expect(listCount(app)).toHaveText(`${library} / ${library}`);
  await list(app).locator(".row").first().focus();
  await app.keyboard.press("h");
  await expect(navItem(app, "ライブラリ")).toBeFocused();

  // An article opened from the list is a visit the history could go back from; over the drawer, XButton1 goes up instead.
  await navItem(app, "お気に入り").click();
  await list(app).locator(".row").first().click();
  await expect(app.locator(".art-title")).toBeVisible();
  await list(app).locator(".list-h").dispatchEvent("mouseup", { button: 3 });
  await expect(drawer(app).getByRole("navigation", { name: "ナビゲーション" })).toBeVisible();
  await expect(app.locator(".art-title")).toBeVisible();
});

test("unpinned, the drawer opens over the documents from the rail and closes on Esc, a click outside or an opened article", async ({ app }) => {
  await list(app).locator(".row").first().click();
  await drawer(app).getByRole("button", { name: "一覧ドロワーを固定" }).click();
  await expect(drawer(app)).toHaveClass(/overlay/);
  await app.locator(".art-title").click();
  await expect(drawer(app)).toBeHidden();

  const toggle = rail(app).getByRole("button", { name: "一覧ドロワーを開く" });
  await expect(toggle).toHaveAttribute("aria-expanded", "false");
  await toggle.click();
  await expect(drawer(app)).toBeVisible();
  await app.keyboard.press("Escape");
  await expect(drawer(app)).toBeHidden();

  await rail(app).getByRole("button", { name: "ライブラリ" }).click();
  await expect(listTitle(app)).toHaveText("ライブラリ");
  await list(app).locator(".row").nth(1).click();
  await expect(drawer(app)).toBeHidden();

  // The choice is the window's: it starts unpinned, with the documents the whole width.
  await app.reload();
  await expect(app.locator(".art-title")).toBeVisible();
  await expect(drawer(app)).toBeHidden();
  await rail(app).getByRole("button", { name: "一覧ドロワーを開く" }).click();
  await drawer(app).getByRole("button", { name: "一覧ドロワーを固定" }).click();
  await app.locator(".art-title").click();
  await expect(drawer(app)).toBeVisible();
  await expect(drawer(app)).not.toHaveClass(/overlay/);
});

test("unpinned, the keys after the drawer closes on an opened article or Ctrl+Shift+B reach the article, not the hidden list", async ({ app }) => {
  await app.setViewportSize({ width: 1000, height: 320 });
  const scrollTop = () => app.locator(".doc-scroll").evaluate((el) => el.scrollTop);
  const finding = () => app.locator("[data-lattice-ui]").count();
  await list(app).locator(".row").first().click();
  await drawer(app).getByRole("button", { name: "一覧ドロワーを固定" }).click();
  await expect(drawer(app)).toHaveClass(/overlay/);
  await list(app).locator(".row").nth(1).focus();
  await app.keyboard.press("Enter");
  await expect(drawer(app)).toBeHidden();
  await expect(app.locator(".doc-scroll")).toBeFocused();
  await app.keyboard.press("j");
  await expect.poll(scrollTop, "j scrolls the article").toBeGreaterThan(0);
  await app.keyboard.press("/");
  await expect.poll(finding, "/ finds in the article").toBeGreaterThan(0);
  await expect(drawer(app), "not the list's search").toBeHidden();
  await app.keyboard.press("Escape");
  await expect.poll(finding).toBe(0);

  await app.keyboard.press("Control+Shift+B");
  await expect(drawer(app)).toBeVisible();
  await list(app).locator(".row").first().focus();
  await app.keyboard.press("Control+Shift+B");
  await expect(drawer(app)).toBeHidden();
  await expect(app.locator(".doc-scroll")).toBeFocused();
  await app.keyboard.press("/");
  await expect.poll(finding, "/ finds in the article").toBeGreaterThan(0);
  await expect(drawer(app)).toBeHidden();
});

test("届いたもの takes its rows out to the library or the archive", async ({ app }) => {
  await rail(app)
    .getByRole("button", { name: /^届いたもの/ })
    .click();
  await expect(listTitle(app)).toHaveText("届いたもの");
  await expect(listCount(app)).toHaveText(`${inbox.length} / ${inbox.length}`);
  const [first, second] = inbox;
  const row = (a: (typeof inbox)[number]) =>
    list(app)
      .locator(".row-wrap")
      .filter({ has: app.locator(`.row[data-id='${a.id}']`) });

  await row(first).hover();
  await row(first).getByRole("button", { name: "ライブラリへ整理" }).click();
  await expect.poll(() => callsOf(app, "set_article_kind")).toEqual([{ id: first.id, kind: "library" }]);
  await expect(list(app).locator(`.row[data-id='${first.id}']`)).toHaveCount(0);

  await row(second).hover();
  await row(second).getByRole("button", { name: "アーカイブ" }).click();
  await expect(list(app).locator(`.row[data-id='${second.id}']`)).toHaveCount(0);
  await toRoot(app);
  await expect(navItem(app, "アーカイブ").locator(".n")).toHaveText("1");

  // The select mode, hidden until asked for, does the same for several rows.
  await navItem(app, "届いたもの").click();
  await list(app)
    .locator(".row")
    .nth(0)
    .click({ modifiers: ["Shift"] });
  await list(app).locator(".row").nth(1).click();
  const tools = list(app).getByRole("toolbar", { name: "選択した記事の操作" });
  await tools.getByRole("button", { name: "ライブラリへ整理" }).click();
  await expect.poll(async () => (await callsOf(app, "set_article_kind")).length).toBe(4);
  await expect(listCount(app)).toHaveText(`${inbox.length - 4} / ${inbox.length - 4}`);
});

test("the search box searches in place, by kind, and Esc goes back to the list", async ({ app }) => {
  const box = drawer(app).getByRole("textbox", { name: "検索語" });
  await box.fill("mvcc");
  await box.press("Enter");
  const results = drawer(app).getByRole("region", { name: "検索結果" });
  await expect(results.locator(".hit")).toHaveCount(4);
  await expect(list(app)).toBeHidden();
  expect((await callsOf(app, "search_knowledge")).at(-1)).toMatchObject({ query: "mvcc", kind: "all" });

  await results.getByRole("group", { name: "検索対象" }).getByRole("button", { name: "メモ" }).click();
  await expect.poll(async () => (await callsOf(app, "search_knowledge")).at(-1)).toMatchObject({ query: "mvcc", kind: "notes" });
  await expect(results.getByText("該当する箇所はありません。")).toBeVisible();

  await box.press("Escape");
  await expect(results).toBeHidden();
  await expect(list(app)).toBeVisible();
});

test("Study Sites lists the registered sites and registers another", async ({ app }) => {
  await rail(app).getByRole("button", { name: "学習サイト" }).click();
  const sites = drawer(app).getByRole("region", { name: "学習サイト" });
  await expect(sites.getByText("登録したサイトはまだありません。", { exact: false })).toBeVisible();
  await sites.getByRole("button", { name: "学習サイトを登録" }).click();
  await sites.getByRole("textbox", { name: "サイト名" }).fill("Kernel Internals");
  await sites.getByRole("textbox", { name: "URLプレフィックス" }).fill("https://kernel-internals.org/");
  await sites.getByRole("button", { name: "登録", exact: true }).click();
  await expect(sites.locator(".site .t")).toHaveText(["Kernel Internals"]);
  await expect(sites.locator(".site-prefix")).toHaveText("https://kernel-internals.org/");
});

test("the drawer's Study Sites section lists each site, which opens on its own, and + registers another", async ({ app }) => {
  await toRoot(app);
  const nav = drawer(app).locator("[data-pane='nav']");
  await expect(nav.getByRole("button", { name: "登録したサイト" }), "no row standing for the sites").toHaveCount(0);
  const empty = nav.locator(".ni", { hasText: "学習サイトを登録" });
  await expect(empty, "with none, the one row to register a site").toHaveCount(1);
  await nav.getByRole("button", { name: "学習サイトを登録" }).first().click();
  const sites = drawer(app).getByRole("region", { name: "学習サイト" });
  await sites.getByRole("textbox", { name: "サイト名" }).fill("Kernel Internals");
  await sites.getByRole("textbox", { name: "URLプレフィックス" }).fill("https://kernel-internals.org/");
  await sites.getByRole("button", { name: "登録", exact: true }).click();
  await expect(sites.locator(".site .t")).toHaveText(["Kernel Internals"]);

  await toRoot(app);
  await expect(empty).toHaveCount(0);
  await expect(nav.locator("[data-site]")).toHaveText([/^Kernel Internals\s*0$/]);
  await nav.getByRole("button", { name: /Kernel Internals/ }).click();
  await expect(sites.locator("h1")).toHaveText("Kernel Internals");
  await expect(sites.getByRole("button", { name: "続きから" })).toHaveAttribute("title", "https://kernel-internals.org/");
  await sites.getByRole("button", { name: "サイトの設定" }).click();
  await sites.getByRole("button", { name: "サイトを削除" }).click();
  await app.getByRole("alertdialog").getByRole("button", { name: "削除" }).click();
  await expect(nav, "deleting the site shown goes back up").toBeVisible();
  await expect(nav.locator("[data-site]")).toHaveCount(0);
});

test("the drawer opens where it was at the last start, and on all articles when what it showed is gone", async ({ app }) => {
  await expect(listTitle(app), "with nothing kept, all articles").toHaveText("すべての記事");
  await rail(app).getByRole("button", { name: "届いたもの" }).click();
  await expect(listTitle(app)).toHaveText("届いたもの");
  await app.reload();
  await expect(listTitle(app)).toHaveText("届いたもの");

  await toRoot(app);
  await drawer(app).getByRole("button", { name: "Rust勉強会" }).click();
  await app.reload();
  await expect(listTitle(app)).toHaveText("Rust勉強会");

  await toRoot(app);
  await app.reload();
  await expect(drawer(app).locator("[data-pane='nav']"), "the upper level too").toBeVisible();

  // The mock forgets what it was given at a reload, so the site registered here is gone at the next start.
  await drawer(app).locator("[data-pane='nav']").getByRole("button", { name: "学習サイトを登録" }).first().click();
  const sites = drawer(app).getByRole("region", { name: "学習サイト" });
  await sites.getByRole("textbox", { name: "サイト名" }).fill("Kernel Internals");
  await sites.getByRole("textbox", { name: "URLプレフィックス" }).fill("https://kernel-internals.org/");
  await sites.getByRole("button", { name: "登録", exact: true }).click();
  await toRoot(app);
  await drawer(app)
    .getByRole("button", { name: /Kernel Internals/ })
    .click();
  await expect(sites.locator("h1")).toHaveText("Kernel Internals");
  await app.reload();
  await expect(listTitle(app)).toHaveText("すべての記事");
  await expect(sites).toHaveCount(0);

  await app.evaluate(() => localStorage.setItem("lattice.drawer.place", JSON.stringify({ scope: { kind: "group", id: 999 }, level: "items", site: null })));
  await app.reload();
  await expect(listTitle(app), "a workspace deleted since").toHaveText("すべての記事");
});

test("the rail's jobs show a red dot only on failure, and retry them all from there", async ({ app }) => {
  const jobs = rail(app).getByRole("button", { name: "処理の失敗2件" });
  await jobs.click();
  await app.getByRole("menuitem", { name: "すべて再試行" }).click();
  await expect.poll(() => callsOf(app, "retry_failed_jobs")).toEqual([{ jobType: null }]);
  await jobs.click();
  await app.getByRole("menuitem", { name: "処理状況を開く" }).click();
  await expect(app.getByRole("tab", { name: /処理状況/ })).toBeVisible();
});

test("a workbench's list shows its description, and its pad saves in place", async ({ app }) => {
  await toRoot(app);
  await drawer(app).getByRole("button", { name: "通常" }).click();
  const head = list(app).getByRole("group", { name: "通常の説明とまとめメモ" });
  await head.getByRole("button", { name: "まとめメモ" }).click();
  await head.getByRole("textbox", { name: "まとめメモ" }).fill("今日の論点");
  await head.getByRole("button", { name: "保存" }).click();
  await expect.poll(async () => (await callsOf(app, "set_workbench_pad")).at(-1)).toMatchObject({ body: "今日の論点", revision: 1 });
  await expect(head.getByRole("textbox", { name: "まとめメモ" })).toBeHidden();
});

test("a pad saved elsewhere since it was opened is not saved over until the user picks which to keep", async ({ app }) => {
  await toRoot(app);
  await drawer(app).getByRole("button", { name: "通常" }).click();
  const head = list(app).getByRole("group", { name: "通常の説明とまとめメモ" });
  const pad = head.getByRole("textbox", { name: "まとめメモ" });
  await head.getByRole("button", { name: "まとめメモ" }).click();
  await pad.fill("mine");
  const id = ((await invoke(app, "list_workbenches", {})) as { id: number; is_scratch: boolean }[]).find((d) => d.is_scratch)!.id;
  await invoke(app, "set_workbench_pad", { id, body: "theirs", revision: 1 });
  await head.getByRole("button", { name: "保存", exact: true }).click();
  const banner = head.getByRole("alert");
  await expect(banner).toHaveText(/ほかの場所で保存されました/);
  await expect(pad, "what was typed stays").toHaveValue("mine");
  await expect(head.getByRole("button", { name: "保存", exact: true })).toBeDisabled();
  expect((await callsOf(app, "set_workbench_pad")).filter((c) => (c as { body: string }).body === "mine")).toEqual([{ id, body: "mine", revision: 1 }]);

  await banner.getByRole("button", { name: "保存されたまとめメモを読み込む" }).click();
  await expect(pad).toHaveValue("theirs");
  await expect(banner).toBeHidden();
  await pad.fill("mine again");
  await invoke(app, "set_workbench_pad", { id, body: "theirs again", revision: 2 });
  await head.getByRole("button", { name: "保存", exact: true }).click();
  await head.getByRole("alert").getByRole("button", { name: "ここでの入力で上書き" }).click();
  await expect(pad).toBeHidden();
  expect((await callsOf(app, "set_workbench_pad")).at(-1)).toEqual({ id, body: "mine again", revision: 3 });
});

test("unpinned, a pad being written stays through the drawer closing and opening again", async ({ app }) => {
  await list(app).locator(".row").first().click();
  await drawer(app).getByRole("button", { name: "一覧ドロワーを固定" }).click();
  await toRoot(app);
  await drawer(app).getByRole("button", { name: "通常" }).click();
  const head = list(app).getByRole("group", { name: "通常の説明とまとめメモ" });
  await head.getByRole("button", { name: "まとめメモ" }).click();
  await head.getByRole("textbox", { name: "まとめメモ" }).fill("書きかけ");
  await app.locator(".art-title").click();
  await expect(drawer(app)).toBeHidden();
  await rail(app).getByRole("button", { name: "一覧ドロワーを開く" }).click();
  await expect(head.getByRole("textbox", { name: "まとめメモ" })).toHaveValue("書きかけ");
});
