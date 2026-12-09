import { test, expect, list, listRow, callsOf, invoke, sidePanel } from "./harness.ts";
import { ARTICLES, MARKDOWN_ID, SNAPSHOT_ID, blocksOf } from "./fixtures.ts";

const snapshot = ARTICLES.find((a) => a.id === SNAPSHOT_ID)!;
const blocks = blocksOf(snapshot);
// Blocks of one sentence: shown whole in one language. The paragraph with units mixes by sentence.
const translatable = blocks.filter((b) => b.translation != null && !b.units);
const sentences = blocks.find((b) => b.units)!;

async function open(page: import("@playwright/test").Page, title: string) {
  await (await listRow(page, title)).click();
  await expect(page.locator(".art-title")).toHaveText(title);
}

/** The language each translatable block shows: "ja" when its translation is on screen. */
const shown = (page: import("@playwright/test").Page) =>
  Promise.all(translatable.map(async (b) => ((await page.locator(`#b-${b.id}`).textContent())!.includes(b.translation!) ? "ja" : "en")));

test("the language segment switches every block; a block flips on its own", async ({ app }) => {
  await open(app, snapshot.title!);
  const seg = app.getByRole("group", { name: "表示言語" });
  // Mixed 70%: a one-sentence block shows its translation as the Page view would pick that sentence.
  await expect(seg.getByRole("button", { name: /混在/ })).toHaveAttribute("aria-pressed", "true");
  expect(await shown(app)).toEqual(["ja", "en", "en", "ja", "ja"]);

  await seg.getByRole("button", { name: "原文", exact: true }).click();
  expect(await shown(app)).toEqual(["en", "en", "en", "en", "en"]);
  await seg.getByRole("button", { name: "訳文", exact: true }).click();
  expect(await shown(app)).toEqual(["ja", "ja", "ja", "ja", "ja"]);
  await expect(app.locator(`#b-${blocks[4].id}`)).toHaveText(blocks[4].text);

  await app.locator(`#b-${translatable[1].id}`).getByRole("button", { name: "このblockを原文に切り替え" }).click();
  expect(await shown(app)).toEqual(["ja", "en", "ja", "ja", "ja"]);
  await app.locator(`#b-${translatable[1].id}`).getByRole("button", { name: "このblockを訳文に切り替え" }).click();
  expect(await shown(app)).toEqual(["ja", "ja", "ja", "ja", "ja"]);

  await seg.getByRole("button", { name: "日本語の割合を下げる(-)" }).click();
  await expect(seg.getByRole("button", { name: /混在/ })).toHaveText("混在 60%");
  await app.keyboard.press("=");
  await app.keyboard.press("=");
  await expect(seg.getByRole("button", { name: /混在/ })).toHaveText("混在 80%");
});

test("the summary expands, and imported Markdown has no Page view", async ({ app }) => {
  await open(app, snapshot.title!);
  await app.getByRole("region", { name: "要約" }).getByRole("button").click();
  await expect(app.locator(".summary-body")).toContainText("MVCCで実装する");

  const md = ARTICLES.find((a) => a.id === MARKDOWN_ID)!;
  await open(app, md.title!);
  await expect(app.getByRole("group", { name: "表示" }).getByRole("button", { name: /Page/ })).toBeDisabled();
  await expect(app.locator(".art-meta")).toContainText("ローカル");
  // A summary made before summaries had items shows as its plain text.
  await app.getByRole("region", { name: "要約" }).getByRole("button").click();
  await expect(app.locator(".summary-body")).toContainText("要約は平文のまま表示する");
  await expect(app.locator(".summary-body .cite")).toHaveCount(0);
});

test("a summary's sentences and points go to the blocks they cite, and a number the article lacks is marked", async ({ app }) => {
  // Short enough that going to the last cited block scrolls the text past where the summary would sit in it.
  await app.setViewportSize({ width: 1440, height: 600 });
  await open(app, snapshot.title!);
  const summary = app.getByRole("region", { name: "要約" });
  await summary.getByRole("button").click();
  // Numbered as first cited: 102 is 1, 103 is 2, 106 is 3; 199 is gone from the article.
  await expect(summary.locator(".cite")).toHaveText(["1", "2", "1", "3"]);
  await expect(summary.locator("mark.unverified")).toHaveText("9.1");
  await expect(summary.locator(".summary-unverified")).toHaveText("本文に見つからない数値: 9.1");
  await summary.getByRole("button", { name: "出典3へ" }).click();
  await expect(app.locator("#b-106")).toHaveAttribute("data-focus-tone", "cite");
  await expect(app.locator("#b-106 .blk-label")).toHaveText("要約の出典");
  // The side panel opens at the summary, so it stays in view beside the block it cites.
  const side = app.getByRole("tabpanel", { name: "要約･目次" });
  await expect(app.locator("#b-106")).toBeInViewport();
  await expect(side.getByRole("button", { name: "出典3へ" })).toBeInViewport();

  // The tab's Page view keeps the side panel at the summary; a citation there opens the Reader at its block.
  await app.keyboard.press("g");
  await app.keyboard.press("v");
  await expect(app.locator(".page-host")).toBeVisible();
  await side.getByRole("button", { name: "出典2へ" }).click();
  await expect(app.locator("#b-103")).toHaveAttribute("data-focus-tone", "cite");
  await expect(app.locator("#b-103 .blk-label")).toHaveText("要約の出典");
  await expect(side.locator(".summary-body")).toContainText("MVCCで実装する");
  // Not the place this tab's Reader kept at the jump before.
  await expect(app.locator("#b-103")).toBeInViewport({ ratio: 1 });
});

test("g y opens and closes the side panel's summary, in the Reader and the Page view", async ({ app }) => {
  const press = async (...keys: string[]) => {
    for (const k of keys) {
      await app.keyboard.press(k);
    }
  };
  const side = app.getByRole("tabpanel", { name: "要約･目次" });
  await open(app, snapshot.title!);
  await press("g", "y");
  await expect(side.locator(".summary-body")).toContainText("MVCCで実装する");
  await press("g", "y");
  await expect(side).toHaveCount(0);

  await press("g", "v");
  await expect(app.locator(".page-host")).toBeVisible();
  await expect(side).toHaveCount(0);
  await press("g", "y");
  await expect(side.locator(".summary-body")).toContainText("MVCCで実装する");
  await press("g", "y");
  await expect(side).toHaveCount(0);
});

const other = ARTICLES.find((a) => a.id !== SNAPSHOT_ID && a.fetch_status === "ok" && a.title)!;

/** Starts the app with every article read held until `release`d. */
async function holdingViews(shell: import("@playwright/test").Page) {
  await shell.addInitScript(() => {
    window.__e2eHold = ["get_article"];
  });
  await shell.goto("/");
  await expect(list(shell).locator(".row").first()).toBeVisible({ timeout: 30_000 });
  const requested = async (id: number) =>
    expect.poll(async () => ((await callsOf(shell, "get_article")) as { id: number }[]).some((c) => c.id === id)).toBe(true);
  return { requested, release: () => shell.evaluate(() => window.__e2e.release("get_article")) };
}

test("the Reader keeps the article before, toolbar and all, until the next one's view comes", async ({ shell }) => {
  const views = await holdingViews(shell);
  await (await listRow(shell, snapshot.title!)).click();
  await views.requested(snapshot.id);
  await views.release();
  await expect(shell.locator(".art-title")).toHaveText(snapshot.title!);

  await (await listRow(shell, other.title!)).click();
  await views.requested(other.id);
  await expect(shell.locator(".art-title")).toHaveText(snapshot.title!);
  await expect(shell.locator(".docbar")).toBeVisible();
  await views.release();
  await expect(shell.locator(".art-title")).toHaveText(other.title!);
});

test("the Page view keeps the side panel's summary until the next article's view comes", async ({ shell }) => {
  const views = await holdingViews(shell);
  await (await listRow(shell, snapshot.title!)).click();
  await views.release();
  await expect(shell.locator(".art-title")).toHaveText(snapshot.title!);
  await shell.keyboard.press("g");
  await shell.keyboard.press("v");
  await shell.keyboard.press("g");
  await shell.keyboard.press("y");
  const side = shell.getByRole("tabpanel", { name: "要約･目次" });
  await expect(side.locator(".summary-body")).toContainText("MVCCで実装する");

  await (await listRow(shell, other.title!)).click();
  await views.requested(other.id);
  await expect(side.locator(".summary-body"), "the article before's, beside its page").toContainText("MVCCで実装する");
  await views.release();
  await expect(side, "the next article's, which has no summary yet").not.toContainText("MVCCで実装する");
  await expect(side.getByRole("button", { name: "要約を作成" })).toBeVisible();
});

const untranslated = ARTICLES.find((a) => a.id % 3 === 0 && a.fetch_status === "ok" && a.title && a.language !== "ja")!;

test("a paragraph mixes sentence by sentence, and one sentence flips from its tooltip", async ({ app }) => {
  await open(app, snapshot.title!);
  const seg = app.getByRole("group", { name: "表示言語" });
  const para = app.locator(`#b-${sentences.id}`);
  /** The language each sentence of the paragraph shows. */
  const langs = () => para.locator(".sent").evaluateAll((els) => els.map((e) => (e.classList.contains("tr") ? "ja" : "en")));
  await app.keyboard.press("-");
  await app.keyboard.press("-");
  await expect(seg.getByRole("button", { name: /混在/ })).toHaveText("混在 50%");
  expect(await langs(), "Smart Mix: the two sentences with the most long words").toEqual(["ja", "ja", "en", "en"]);
  await app.locator(".mixbar").getByRole("checkbox", { name: "Smart Mix" }).uncheck();
  expect(await langs(), "half and half alternates within the paragraph").toEqual(expect.arrayContaining(["ja", "en"]));
  const half = await langs();
  expect(half.every((l, i) => i === 0 || l !== half[i - 1])).toBe(true);

  const first = para.locator(".sent").first();
  await first.hover();
  const tip = para.getByRole("tooltip");
  await expect(tip).toContainText(half[0] === "ja" ? sentences.units![0].source : sentences.units![0].translation);
  await tip.click();
  expect(await langs()).toEqual([half[0] === "ja" ? "en" : "ja", ...half.slice(1)]);

  await seg.getByRole("button", { name: "訳文", exact: true }).click();
  await expect(para).toContainText(sentences.units!.map((u) => u.translation).join(""));
});

test("picking 訳文 on an untranslated article starts its translation and shows the progress", async ({ app }) => {
  await open(app, untranslated.title!);
  const seg = app.getByRole("group", { name: "表示言語" });
  await seg.getByRole("button", { name: "訳文", exact: true }).click();
  // The Reader and the list row count the same blocks.
  await expect(app.locator(".tr-prog")).toHaveText("翻訳待ち 0 / 4ブロック");
  await expect(await listRow(app, untranslated.title!)).toContainText("翻訳待ち");
  await seg.getByRole("button", { name: /混在/ }).click();
  expect(await callsOf(app, "translate_article"), "queued once; the waiting job is not queued again").toEqual([{ id: untranslated.id }]);

  // A translated article is left alone.
  await open(app, snapshot.title!);
  await seg.getByRole("button", { name: "訳文", exact: true }).click();
  expect(await callsOf(app, "translate_article")).toHaveLength(1);
});

test("with 表示を切り替えたら自動で翻訳 off, switching the view translates nothing", async ({ app }) => {
  await app.locator(".rail").getByRole("button", { name: "設定" }).click();
  await app
    .getByRole("navigation", { name: "設定カテゴリ" })
    .locator(".ni")
    .filter({ has: app.locator(".label").getByText("翻訳", { exact: true }) })
    .click();
  const onSwitch = app.getByRole("switch", { name: "表示を切り替えたら自動で翻訳" });
  await expect(onSwitch).toBeChecked();
  await onSwitch.uncheck();
  const onSave = app.getByRole("switch", { name: "保存した記事を自動で翻訳" });
  const own = app.getByRole("switch", { name: "表示言語の記事も自動翻訳する" });
  await expect(onSave).not.toBeChecked();
  await expect(own, "only with automatic translation on").toBeDisabled();
  await onSave.check();
  expect(await callsOf(app, "set_auto_translate")).toEqual([{ on: true }]);
  await own.check();
  expect(await callsOf(app, "set_auto_translate_own_language")).toEqual([{ on: true }]);
  const parallel = app.getByRole("combobox", { name: "並列実行数" });
  await expect(parallel).toHaveValue("3");
  await parallel.selectOption("5");
  expect(await callsOf(app, "set_translate_parallel")).toEqual([{ n: 5 }]);

  await open(app, untranslated.title!);
  await app.getByRole("group", { name: "表示言語" }).getByRole("button", { name: "訳文", exact: true }).click();
  await expect(app.getByRole("button", { name: "翻訳する", exact: true })).toHaveAttribute("title", "日本語に訳します");
  expect(await callsOf(app, "translate_article")).toEqual([]);
});

test("automatic translation can be turned off per article in the ⋯ menu, and switching the view then translates nothing", async ({ app }) => {
  await open(app, untranslated.title!);
  const more = app.getByRole("button", { name: /^その他/ });
  await more.click();
  const off = app.getByRole("menuitem", { name: /自動翻訳をオフにする/ });
  await expect(off).toContainText("Page表示のスクロール");
  await off.click();
  expect(await callsOf(app, "set_translate_manual")).toEqual([{ id: untranslated.id, on: true }]);

  await more.click();
  await expect(app.getByRole("menuitem", { name: /自動翻訳をオフにする/ })).toHaveCount(0);
  await expect(app.getByRole("menuitem", { name: /自動翻訳をオンに戻す/ })).toBeVisible();
  await app.keyboard.press("Escape");
  await app.getByRole("group", { name: "表示言語" }).getByRole("button", { name: "訳文", exact: true }).click();
  await expect(app.getByRole("button", { name: "翻訳する", exact: true }), "asking for it is still there").toBeVisible();
  expect(await callsOf(app, "translate_article")).toEqual([]);

  await more.click();
  await app.getByRole("menuitem", { name: /自動翻訳をオンに戻す/ }).click();
  expect((await callsOf(app, "set_translate_manual")).at(-1)).toEqual({ id: untranslated.id, on: false });
  await more.click();
  await expect(app.getByRole("menuitem", { name: /自動翻訳をオフにする/ })).toBeVisible();
});

test("訳し直す is in the ⋯ menu, with what it does, as soon as an article has a translation", async ({ app }) => {
  await open(app, snapshot.title!);
  const more = app.getByRole("button", { name: /^その他/ });
  await more.click();
  const item = app.getByRole("menuitem", { name: /訳し直す/ });
  await expect(item).toBeEnabled();
  await expect(item).toContainText("今の設定で訳し直します");
  await item.click();
  // Snapshot isolation has 5 translated blocks, under the confirmation threshold: it goes straight away.
  expect(await callsOf(app, "translate_article")).toEqual([{ id: SNAPSHOT_ID, fresh: true }]);

  await open(app, untranslated.title!);
  await more.click();
  await expect(app.getByRole("menuitem", { name: /訳し直す/ }), "nothing to redo yet").toHaveCount(0);
});

test("the ratio slider and Smart Mix are offered with 混在, and 対訳 pairs each block by the pane's width", async ({ app }) => {
  await open(app, snapshot.title!);
  const seg = app.getByRole("group", { name: "表示言語" });
  const para = app.locator(`#b-${sentences.id}`);
  const langs = () => para.locator(".sent").evaluateAll((els) => els.map((e) => (e.classList.contains("tr") ? "ja" : "en")));
  await app.getByRole("slider", { name: "混在の割合" }).fill("25");
  await expect(seg.getByRole("button", { name: /混在/ })).toHaveText("混在 25%");
  expect(await langs(), "the hardest sentence first").toEqual(["en", "ja", "en", "en"]);
  await app.locator(".mixbar").getByRole("checkbox", { name: "Smart Mix" }).uncheck();
  await expect.poll(() => callsOf(app, "set_ui_prefs")).toContainEqual({ prefs: { "lattice.smartMix": "off" } });
  await app.locator(".mixbar").getByRole("checkbox", { name: "Smart Mix" }).check();

  await seg.getByRole("button", { name: "対訳", exact: true }).click();
  await expect(app.locator(".mixbar")).toHaveCount(0);
  const pair = app.locator(`#b-${translatable[0].id} .bi`);
  await expect(pair.locator(".bi-tr")).toHaveText(translatable[0].translation!);
  await expect(pair).toContainText(translatable[0].text);
  await expect(app.locator(`#b-${blocks[4].id} .bi`), "code stays one column").toHaveCount(0);
  await expect(pair).toHaveCSS("display", "grid");
  await sidePanel(app, "学習");
  await expect(pair, "the companion beside it narrows the text: one under the other").toHaveCSS("display", "flex");
  await app.getByRole("button", { name: "サイドパネルを閉じる" }).click();
  await expect(pair).toHaveCSS("display", "grid");
  await app.setViewportSize({ width: 640, height: 900 });
  await expect(pair, "a narrow pane: the translation under its original").toHaveCSS("display", "flex");
});

test("対訳 stacks each pair while the stickies' column narrows the text beside it", async ({ app }) => {
  await app.setViewportSize({ width: 1440, height: 900 });
  await invoke(app, "sticky_ask", {
    articleId: snapshot.id,
    blockId: blocks[1].id,
    parent: null,
    origin: "text",
    kind: "term",
    quote: "snapshot",
    question: "",
  });
  await open(app, snapshot.title!);
  await app.getByRole("group", { name: "表示言語" }).getByRole("button", { name: "対訳", exact: true }).click();
  await expect(app.locator(".stickies[data-beside]")).toHaveCount(1);
  await expect(app.locator(`#b-${translatable[0].id} .bi`)).toHaveCSS("display", "flex");
});

test("flipping English to the translation signals its word; reading on without a flip counts a clean read", async ({ app }) => {
  await app.setViewportSize({ width: 1440, height: 360 });
  await open(app, snapshot.title!);
  await app.getByRole("group", { name: "表示言語" }).getByRole("button", { name: "原文", exact: true }).click();
  const [plain, skew] = [translatable[1], blocks[5]];
  await app.locator(`#b-${plain.id}`).getByRole("button", { name: "このblockを訳文に切り替え" }).click();
  await expect
    .poll(() => callsOf(app, "vocab_record_flip_signal"), "no saved word: the longest long word")
    .toEqual([{ capture: { surface: "transaction", sentence: plain.text, article_id: snapshot.id, block_id: plain.id } }]);
  await app.locator(`#b-${plain.id}`).getByRole("button", { name: "このblockを原文に切り替え" }).click();
  await app.locator(`#b-${plain.id}`).getByRole("button", { name: "このblockを訳文に切り替え" }).click();
  expect(await callsOf(app, "vocab_record_flip_signal"), "once per sentence").toHaveLength(1);

  await app.locator(".doc-scroll").evaluate((el) => el.scrollTo(0, el.scrollHeight));
  await expect.poll(() => callsOf(app, "vocab_record_clean_reads"), "write skew was read in English").toEqual([{ ids: [2] }]);

  await app.locator(`#b-${skew.id}`).getByRole("button", { name: "このblockを訳文に切り替え" }).click();
  await expect
    .poll(() => callsOf(app, "vocab_record_flip_signal"))
    .toContainEqual({
      capture: { surface: "Write skew", sentence: skew.text, article_id: snapshot.id, block_id: skew.id },
    });
});

test("a whole paragraph turned to its translation signals one new word, and none beside a saved one", async ({ app }) => {
  await app.setViewportSize({ width: 1440, height: 360 });
  await open(app, snapshot.title!);
  await app.getByRole("group", { name: "表示言語" }).getByRole("button", { name: "原文", exact: true }).click();
  await app.locator(`#b-${sentences.id}`).getByRole("button", { name: "このblockを訳文に切り替え" }).click();
  await expect
    .poll(() => callsOf(app, "vocab_record_flip_signal"), "the longest long word of its four sentences")
    .toEqual([{ capture: { surface: "transactions", sentence: "Long transactions keep them alive.", article_id: snapshot.id, block_id: sentences.id } }]);
  await app.waitForTimeout(300);
  expect(await callsOf(app, "vocab_record_flip_signal")).toHaveLength(1);
});

test("a whole paragraph turned with a saved word in it signals that word, and no new one", async ({ app }) => {
  await app.setViewportSize({ width: 1440, height: 360 });
  await invoke(app, "vocab_add", { capture: { surface: "closely", sentence: "Monitor them closely.", article_id: snapshot.id, block_id: sentences.id } });
  await open(app, snapshot.title!);
  await app.getByRole("group", { name: "表示言語" }).getByRole("button", { name: "原文", exact: true }).click();
  await app.locator(`#b-${sentences.id}`).getByRole("button", { name: "このblockを訳文に切り替え" }).click();
  await expect
    .poll(() => callsOf(app, "vocab_record_flip_signal"))
    .toEqual([{ capture: { surface: "closely", sentence: "Monitor them closely.", article_id: snapshot.id, block_id: sentences.id } }]);
  await app.waitForTimeout(300);
  expect(await callsOf(app, "vocab_record_flip_signal")).toHaveLength(1);
});

const toEnd = (page: import("@playwright/test").Page) => page.locator(".doc-scroll").evaluate((el) => el.scrollTo(0, el.scrollHeight));

test("a clean read counts once a session: opening the article again and reading it again is no new read", async ({ app }) => {
  await app.setViewportSize({ width: 1440, height: 360 });
  await open(app, snapshot.title!);
  await app.getByRole("group", { name: "表示言語" }).getByRole("button", { name: "原文", exact: true }).click();
  await toEnd(app);
  await expect.poll(() => callsOf(app, "vocab_record_clean_reads")).toHaveLength(1);
  for (let i = 0; i < 2; i++) {
    await open(app, other.title!);
    await open(app, snapshot.title!);
    await app.locator(".doc-scroll").evaluate((el) => el.scrollTo(0, 0));
    await toEnd(app);
  }
  await app.waitForTimeout(300);
  expect(await callsOf(app, "vocab_record_clean_reads")).toHaveLength(1);
});

test("reaching the end in 訳文 and switching to 原文 there is no clean read, until the text is read through in English", async ({ app }) => {
  await app.setViewportSize({ width: 1440, height: 360 });
  await open(app, snapshot.title!);
  const seg = app.getByRole("group", { name: "表示言語" });
  await seg.getByRole("button", { name: "訳文", exact: true }).click();
  await toEnd(app);
  await seg.getByRole("button", { name: "原文", exact: true }).click();
  await toEnd(app);
  await app.locator(".doc-scroll").evaluate((el) => el.scrollBy(0, -1));
  await app.waitForTimeout(300);
  expect(await callsOf(app, "vocab_record_clean_reads")).toEqual([]);
  await app.locator(".doc-scroll").evaluate((el) => el.scrollTo(0, 0));
  await toEnd(app);
  await expect.poll(() => callsOf(app, "vocab_record_clean_reads")).toEqual([{ ids: [2] }]);
});

test("a text that fits the view is read once it shows: a clean read and the check offered, with no scroll", async ({ app }) => {
  await app.setViewportSize({ width: 1440, height: 3000 });
  await open(app, snapshot.title!);
  await expect(app.locator(".doc-scroll")).toHaveJSProperty("scrollTop", 0);
  expect(await app.locator(".doc-scroll").evaluate((el) => el.scrollHeight <= el.clientHeight + 2), "the whole text in view").toBe(true);
  await app.getByRole("group", { name: "表示言語" }).getByRole("button", { name: "原文", exact: true }).click();
  await expect.poll(() => callsOf(app, "vocab_record_clean_reads")).toEqual([{ ids: [2] }]);
  const pane = await sidePanel(app, "学習");
  await expect(pane.getByText("区切りです。1問チェックで理解を確かめてみませんか。")).toBeVisible();
});
