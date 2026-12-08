// The Knowledge tab (design-review §43): the user's concepts and the word book, in a tab like any other.
import { test, expect, callsOf, list } from "./harness.ts";

test("concepts are added, found, edited and deleted in the Knowledge tab", async ({ app }) => {
  await app.keyboard.press("Control+p");
  await app.keyboard.type(">単語帳");
  await app.keyboard.press("Enter");
  const tab = app.getByRole("tab", { name: "知識" });
  await expect(tab).toHaveAttribute("aria-selected", "true");
  await expect(app.locator("main.manage h1")).toHaveText("単語帳");
  await expect(list(app), "the library stays beside it").toBeVisible();

  await app.getByRole("group", { name: "知識" }).getByRole("button", { name: "概念" }).click();
  await expect(app.getByText("概念はまだありません。", { exact: false })).toBeVisible();
  await app.getByRole("button", { name: "概念を追加" }).click();
  const form = app.getByRole("form", { name: "概念を追加" });
  await form.getByLabel("名前").fill("MVCC");
  await form.getByLabel("別名(カンマ区切り)").fill("multi-version concurrency control, 多版型同時実行制御");
  await form.getByLabel("定義").fill("Readers see a snapshot; writers make new versions.");
  await form.getByRole("button", { name: "保存" }).click();
  await expect(form).toHaveCount(0);
  expect(await callsOf(app, "create_concept")).toEqual([
    {
      input: {
        name: "MVCC",
        aliases: ["multi-version concurrency control", "多版型同時実行制御"],
        definition: "Readers see a snapshot; writers make new versions.",
        edge_cases: "",
        source_refs: [],
      },
    },
  ]);
  const card = app.locator(".concept", { hasText: "MVCC" });
  await expect(card).toContainText("multi-version concurrency control, 多版型同時実行制御");

  await app.getByRole("button", { name: "概念を追加" }).click();
  await form.getByLabel("名前").fill("mvcc");
  await form.getByRole("button", { name: "保存" }).click();
  await expect(app.getByRole("alert"), "the backend refuses a second of the same name").toHaveText("概念「mvcc」はすでにあります");
  await form.getByLabel("名前").fill("Write skew");
  await form.getByRole("button", { name: "保存" }).click();
  await expect(app.locator(".concept h3")).toHaveText(["MVCC", "Write skew"]);

  const search = app.getByRole("searchbox", { name: "名前･別名･定義で検索" });
  await search.fill("snapshot");
  await expect(app.locator(".concept h3")).toHaveText(["MVCC"]);
  await search.fill("nothing like it");
  await expect(app.getByText("一致する概念はありません。")).toBeVisible();
  await search.fill("");

  await expect(app.locator(".concepts").getByRole("button", { name: /の操作$/ }), "no menu on the cards").toHaveCount(0);
  await card.click();
  const edit = app.getByRole("form", { name: "MVCCを編集" });
  await edit.getByLabel("エッジケース").fill("Long transactions hold old versions.");
  await edit.getByRole("button", { name: "保存" }).click();
  await expect(card).toContainText("Long transactions hold old versions.");
  expect((await callsOf(app, "update_concept")).at(-1)).toMatchObject({ input: { name: "MVCC", edge_cases: "Long transactions hold old versions." } });

  await app.getByRole("button", { name: "Write skewを編集" }).focus();
  await app.keyboard.press("Enter");
  const skew = app.getByRole("form", { name: "Write skewを編集" });
  await skew.getByRole("button", { name: "削除" }).click();
  await app.getByRole("alertdialog", { name: "概念「Write skew」を削除しますか？" }).getByRole("button", { name: "削除" }).click();
  await expect(app.locator(".concept h3")).toHaveText(["MVCC"]);
  await expect(skew, "the form closes with the concept").toHaveCount(0);
  expect(await callsOf(app, "delete_concept")).toHaveLength(1);

  await app.locator(".rail").getByRole("button", { name: "知識" }).click();
  await expect(app.getByRole("tab", { name: "知識" }), "the one Knowledge tab").toHaveCount(1);
  await expect(app.locator(".concept h3"), "on the part it showed").toHaveText(["MVCC"]);
});

test("the rail's Knowledge opens Concepts, and pressed again keeps the part shown and a concept being written", async ({ app }) => {
  const rail = app.locator(".rail").getByRole("button", { name: "知識" });
  await rail.click();
  await expect(app.getByRole("button", { name: "概念を追加" })).toBeVisible();
  await app.getByRole("button", { name: "概念を追加" }).click();
  const form = app.getByRole("form", { name: "概念を追加" });
  await form.getByLabel("名前").fill("MVCC");
  await rail.click();
  await expect(form.getByLabel("名前")).toHaveValue("MVCC");

  await app.keyboard.press("Control+p");
  await app.keyboard.type(">単語帳");
  await app.keyboard.press("Enter");
  await expect(app.locator("main.manage h1"), "the palette's 単語帳 still shows the word book").toHaveText("単語帳");
  await rail.click();
  await expect(app.locator("main.manage h1")).toHaveText("単語帳");
});

test("the app's views open as tabs beside the articles, and come back after a reload", async ({ app }) => {
  await list(app).locator(".row").first().click();
  await app.locator(".rail").getByRole("button", { name: "設定" }).click();
  await app.keyboard.press("Control+p");
  await app.keyboard.type(">フィードを管理");
  await app.keyboard.press("Enter");
  await app.locator(".dpane").getByRole("tab").first().click();
  await app.locator(".rail").getByRole("button", { name: "対話" }).click();
  await expect(app.locator(".dpane"), "from an article, the conversation in a pane of its own").toHaveCount(2);
  await expect(app.locator(".dpane").nth(1).locator(".tab-t")).toHaveText(["対話"]);
  await expect(app.locator(".dpane").first().locator(".tab-t")).toHaveText([/./, "設定", "フィードを管理"]);
  await expect(list(app), "the library stays beside them").toBeVisible();

  await app.reload();
  await expect(app.locator(".dpane").first().locator(".tab-t")).toHaveText([/./, "設定", "フィードを管理"]);
  await expect(app.locator("[id^=chat-q-]")).toBeVisible();
  await app.getByRole("tab", { name: "設定" }).click();
  await expect(app.locator(".stg main h1")).toHaveText("一般");
});

test("opening an article replaces a clean management tab in place, and asks when it has unsaved edits", async ({ app }) => {
  await app.locator(".rail").getByRole("button", { name: "設定" }).click();
  await expect(app.locator(".dpane .tab-t")).toHaveText(["設定"]);
  // Clean settings tab is replaced in place.
  await list(app).locator(".row").first().click();
  await expect(app.locator(".dpane .tab-t")).toHaveCount(1);
  await expect(app.locator(".dpane .tab-t")).not.toHaveText(["設定"]);

  // Dirty settings tab asks before replacing.
  await app.locator(".rail").getByRole("button", { name: "設定" }).click();
  await app.locator(".stg nav").getByRole("button", { name: "自分について" }).click();
  const profile = app.locator("#ci-profile");
  await profile.fill("distributed systems engineer");

  await list(app).locator(".row").first().click();
  const dlg = app.getByRole("alertdialog", { name: "未保存の変更があります" });
  await expect(dlg).toBeVisible();
  await dlg.getByRole("button", { name: "キャンセル" }).click();
  await expect(dlg).toHaveCount(0);
  await expect(profile).toHaveValue("distributed systems engineer");

  // "Open in background tab" opens the article behind without unmounting the dirty settings tab.
  await list(app).locator(".row").nth(1).click();
  await expect(dlg).toBeVisible();
  await dlg.getByRole("button", { name: "後ろのタブで開く" }).click();
  await expect(app.locator(".dpane .tab-t")).toHaveCount(3);
  await expect(profile).toHaveValue("distributed systems engineer");

  // "Discard and open" replaces the dirty settings tab in place.
  await list(app).locator(".row").first().click();
  await expect(dlg).toBeVisible();
  await dlg.getByRole("button", { name: "破棄して開く" }).click();
  await expect(app.getByRole("tab", { name: "設定" })).toHaveCount(0);
});
