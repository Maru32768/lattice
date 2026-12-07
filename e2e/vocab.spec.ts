import { test, expect, list, callsOf, navItem, selectWord, toRoot } from "./harness.ts";
import { ARTICLES, SNAPSHOT_ID, VOCAB } from "./fixtures.ts";
import type { Page } from "@playwright/test";

async function openSnapshot(page: Page) {
  const title = ARTICLES.find((a) => a.id === SNAPSHOT_ID)!.title!;
  await list(page).locator(".row", { hasText: title }).click();
  await expect(page.locator(".art-title")).toHaveText(title);
  // The English text, where words are selected and marked.
  await page.locator(".docbar").getByRole("button", { name: "原文", exact: true }).click();
}

test("単語を登録: select a word in the Reader, save it with its sentence, and see it marked", async ({ app }) => {
  await openSnapshot(app);
  // A saved word is underlined, its meaning on hover.
  await expect(app.locator("#b-106 .vw")).toHaveText("Write skew");
  await expect(app.locator("#b-106 .vw")).toHaveAttribute("title", "書き込みスキュー");

  await selectWord(app, 102, "consistent");
  await app.getByRole("button", { name: /単語を登録/ }).click();
  await expect(app.locator(".vw-cap")).toHaveText("「consistent」を単語帳に登録しました");
  expect(await callsOf(app, "vocab_add")).toEqual([
    {
      capture: {
        surface: "consistent",
        sentence: "Every transaction reads from a consistent snapshot taken when it starts.",
        article_id: SNAPSHOT_ID,
        block_id: 102,
        url: ARTICLES[0].original_url,
      },
    },
  ]);
  await expect(app.locator("#b-102 .vw")).toHaveText("consistent");

  // The shortcut saves the selection too; a form already in the book gains the sentence.
  await selectWord(app, 103, "multi-version");
  await expect(app.getByRole("button", { name: /単語を登録/ })).toBeVisible();
  await app.keyboard.press("w");
  await expect(app.locator(".vw-cap")).toHaveText("「multi-version」を単語帳に登録しました");
  await selectWord(app, 106, "snapshot isolation");
  await app.keyboard.press("w");
  await expect.poll(async () => (await callsOf(app, "vocab_add")).length).toBe(3);

  // Japanese text offers nothing.
  await app.locator(".docbar").getByRole("button", { name: "訳文", exact: true }).click();
  await selectWord(app, 102, "スナップショット");
  await expect(app.getByRole("button", { name: /単語を登録/ })).toBeHidden();
});

test("単語帳: search, edit a meaning, suspend, export and delete", async ({ app }) => {
  await app.locator(".rail").getByRole("button", { name: "知識" }).click();
  await app.getByRole("group", { name: "知識" }).getByRole("button", { name: "単語帳" }).click();
  const main = app.locator(".vocab");
  await expect(main.getByRole("heading", { level: 1 })).toHaveText("単語帳");
  await expect(main.locator(".sub")).toHaveText(`${VOCAB.length}語`);
  const row = (word: string) => main.locator("tbody tr", { hasText: word });
  await expect(row("write skew").locator(".ctx b")).toHaveText("Write skew");
  await expect(row("bloat")).toContainText("取得に失敗");

  await main.getByRole("searchbox", { name: "単語・意味で検索" }).fill("スキュー");
  await expect(main.locator("tbody tr")).toHaveCount(1);
  await main.getByRole("searchbox", { name: "単語・意味で検索" }).fill("");

  await row("bloat").getByRole("button", { name: "bloatの操作" }).click();
  await app.getByRole("menuitem", { name: "意味を編集" }).click();
  await main.getByRole("textbox", { name: "bloatの意味" }).fill("肥大化");
  await main.getByRole("button", { name: "保存" }).click();
  expect(await callsOf(app, "vocab_set_meaning")).toEqual([{ id: 1, meaning: "肥大化" }]);
  await expect(row("bloat")).toContainText("肥大化");

  // A ready word can be asked again (an entry from before the learner's-dictionary prompt).
  await row("write skew").getByRole("button", { name: "write skewの操作" }).click();
  await app.getByRole("menuitem", { name: /意味と例文を再生成/ }).click();
  expect(await callsOf(app, "vocab_retry")).toEqual([{ id: 2 }]);

  await row("write skew").getByRole("button", { name: "write skewの操作" }).click();
  await app.getByRole("menuitem", { name: "復習を停止" }).click();
  await expect(row("write skew")).toContainText("停止中");
  expect(await callsOf(app, "vocab_suspend")).toEqual([{ id: 2, suspended: true }]);

  await main.getByRole("button", { name: "CSVに書き出す" }).click();
  await expect(main.getByRole("status")).toContainText("lattice-vocab-20261020T030000Z.csv");

  await row("bloat").getByRole("button", { name: "bloatの操作" }).click();
  await app.getByRole("menuitem", { name: "削除" }).click();
  await app.getByRole("alertdialog", { name: "「bloat」を削除しますか？" }).getByRole("button", { name: "削除" }).click();
  await expect(row("bloat")).toHaveCount(0);
  expect(await callsOf(app, "vocab_delete")).toEqual([{ id: 1 }]);

  // Marking is a setting of the book.
  await main.getByRole("switch", { name: "記事中の登録語に下線を引く" }).uncheck();
  await toRoot(app);
  await navItem(app, "すべての記事").click();
  await openSnapshot(app);
  await expect(app.locator("#b-106 .vw")).toHaveCount(0);
});

test("in the right pane of a split, the bar over a selection stays inside its pane", async ({ shell: app }) => {
  const layout = {
    root: {
      kind: "split",
      id: 90,
      dir: "row",
      sizes: [0.5, 0.5],
      children: [
        { kind: "pane", id: 1, tabs: [], active: null },
        { kind: "pane", id: 3, tabs: [{ kind: "reader", id: 4, articleId: SNAPSHOT_ID }], active: 4 },
      ],
    },
    focused: 3,
  };
  await app.addInitScript((l) => localStorage.setItem("lattice.layout", l), JSON.stringify(layout));
  await app.goto("/");
  const pane = app.locator(".dpane").nth(1);
  await pane.locator(".docbar").getByRole("button", { name: "原文", exact: true }).click();
  await selectWord(app, 102, "consistent");
  const bar = app.locator(".vw-cap");
  await expect(bar.getByRole("button", { name: /単語を登録/ })).toBeVisible();
  const view = (await pane.locator(".doc-scroll").boundingBox())!;
  const box = (await bar.boundingBox())!;
  expect(box.x).toBeGreaterThanOrEqual(view.x);
  expect(box.x + box.width).toBeLessThanOrEqual(view.x + view.width);
});
