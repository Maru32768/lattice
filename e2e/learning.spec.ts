// 学習 beside a document (design-review §43): concepts and words met again, earlier writing close to it, the one-question
// check and the hint ladder. Due ones are underlined in the Reader by a highlight; the Page view only lists them.
import type { Page } from "@playwright/test";
import { test, expect, callsOf, holdCommand, invoke, list, openPage, sidePanel } from "./harness.ts";
import { ARTICLES, SNAPSHOT_ID } from "./fixtures.ts";
import type { ArticleView } from "../src/api.ts";

const WRITE_SKEW_WORD = 2;

async function concept(app: Page, name: string, aliases: string[] = [], definition = "") {
  return (await invoke(app, "create_concept", { input: { name, aliases, definition, edge_cases: "", source_refs: [] } })) as number;
}

async function openSnapshot(app: Page) {
  await list(app).locator(".row").filter({ hasText: "Snapshot" }).first().click();
  await expect(app.locator(`#b-${SNAPSHOT_ID * 100 + 1}`)).toBeVisible();
}

/** The ranges the `encounter` highlight holds, as text. */
const underlined = (app: Page) => app.evaluate(() => [...(CSS.highlights.get("encounter")?.values() ?? [])].map((r) => (r as Range).toString()));

test("the Reader's 学習 shows what is due on the page once: recalled or forgotten in one click, then done", async ({ app }) => {
  const mvcc = await concept(app, "MVCC", ["multi-version concurrency control"], "Readers see a snapshot.");
  const known = await concept(app, "Snapshot isolation");
  await invoke(app, "record_concept_encounter", { id: known, recalled: true });
  await openSnapshot(app);
  await expect.poll(() => underlined(app), "the first place of each, under a highlight").toEqual(["multi-version concurrency control", "write skew"]);

  const pane = await sidePanel(app, "学習");
  const card = pane.getByLabel("multi-version concurrency controlを思い出す");
  await expect(card).not.toContainText("Readers see a snapshot.");
  await card.getByRole("button", { name: "答えを見る" }).click();
  await expect(card, "the answer once asked for").toContainText("Readers see a snapshot.");
  await card.getByRole("button", { name: "MVCCを思い出した" }).click();
  await expect(card).toHaveCount(0);
  await expect(pane.getByRole("status").filter({ hasText: "MVCC" })).toHaveText("MVCC: 思い出した");
  expect(await callsOf(app, "record_concept_encounter")).toEqual([
    { id: known, recalled: true },
    { id: mvcc, recalled: true },
  ]);

  await pane.getByLabel("Write skewを思い出す").getByRole("button", { name: "write skewを忘れた" }).click();
  expect(await callsOf(app, "vocab_record_encounter")).toEqual([{ id: WRITE_SKEW_WORD, recalled: false }]);
  await expect.poll(() => underlined(app), "answered: no longer underlined").toEqual([]);

  await pane.getByLabel("このページの既習Concept").getByRole("button", { name: "Snapshot isolation" }).click();
  await expect(app.getByRole("tab", { name: "知識" })).toHaveAttribute("aria-selected", "true");
  await expect(app.getByRole("searchbox", { name: "名前･別名･定義で検索" }), "the concept it opens").toHaveValue("Snapshot isolation");
  await expect(app.locator(".concept h3")).toHaveText(["Snapshot isolation"]);
});

test("a term both a concept and a word is underlined once, and one popup answers both", async ({ app }) => {
  const skew = await concept(app, "Write skew", [], "Two transactions each change what the other reads.");
  await openSnapshot(app);
  await expect.poll(() => underlined(app), "as the text shows it, translated in part").toEqual(["write skew"]);

  // Where the highlight is drawn: a click there opens the popup, and flips no sentence.
  const at = await app.evaluate(() => {
    const r = [...CSS.highlights.get("encounter")!.values()][0] as Range;
    const box = r.getClientRects()[0];
    return { x: box.left + box.width / 2, y: box.top + box.height / 2 };
  });
  await app.mouse.click(at.x, at.y);
  const pop = app.getByRole("dialog", { name: "思い出す" });
  await expect(pop.getByLabel("Write skewを思い出す")).toBeVisible();
  await pop.getByRole("button", { name: "Write skewを思い出した", exact: true }).click();
  await expect(pop, "the word is still to answer").toBeVisible();
  await pop.getByRole("button", { name: "write skewを思い出した", exact: true }).click();
  await expect(pop).toHaveCount(0);
  await expect.poll(() => underlined(app)).toEqual([]);
  expect(await callsOf(app, "record_concept_encounter")).toEqual([{ id: skew, recalled: true }]);
  expect(await callsOf(app, "vocab_record_encounter")).toEqual([{ id: WRITE_SKEW_WORD, recalled: true }]);
});

test("the mark follows the sentences Smart Mix shows in English", async ({ app }) => {
  await concept(app, "vacuumed");
  await openSnapshot(app);
  await app.getByRole("slider", { name: "混在の割合" }).fill("25");
  await expect.poll(() => underlined(app), "its sentence shows in Japanese").not.toContain("vacuumed");
  await app.locator(".mixbar").getByRole("checkbox", { name: "Smart Mix" }).uncheck();
  await expect.poll(() => underlined(app), "and in English without Smart Mix").toContain("vacuumed");
});

test("a link's words are never marked, and a click with a modifier on a mark opens no popup", async ({ app }) => {
  // The first "snapshot" in a link, as an article's inline link.
  await app.evaluate(
    (id) => {
      type Invoke = (cmd: string, args?: object, options?: unknown) => Promise<unknown>;
      const w = window as unknown as { __TAURI_INTERNALS__: { invoke: Invoke } };
      const invoke = w.__TAURI_INTERNALS__.invoke;
      w.__TAURI_INTERNALS__.invoke = async (c, args, options) => {
        const r = (await invoke(c, args, options)) as ArticleView | null;
        const b = c === "get_article" ? r?.blocks.find((b) => b.id === id) : undefined;
        if (b) {
          b.inlines = [
            { t: "text", v: "Every transaction reads from a " },
            { t: "link", v: "consistent snapshot", href: "https://example.com/snapshot" },
            { t: "text", v: " taken when it starts." },
          ];
        }
        return r;
      };
    },
    SNAPSHOT_ID * 100 + 2,
  );
  await concept(app, "snapshot");
  await openSnapshot(app);
  await expect(app.locator(`#b-${SNAPSHOT_ID * 100 + 2} a`)).toHaveText("consistent snapshot");
  const skew = app.locator(`#b-${SNAPSHOT_ID * 100 + 6}`);
  await skew.getByRole("button", { name: "このblockを原文に切り替え" }).click();
  await expect.poll(() => underlined(app)).toContain("snapshot");
  const where = await app.evaluate(() => {
    const r = [...CSS.highlights.get("encounter")!.values()].map((r) => r as Range).find((r) => r.toString() === "snapshot")!;
    const el = r.startContainer.parentElement!;
    const box = r.getClientRects()[0];
    return { link: !!el.closest("a"), block: el.closest(".blk")?.id, x: box.left + box.width / 2, y: box.top + box.height / 2 };
  });
  expect([where.link, where.block], "past the link, at the next place").toEqual([false, `b-${SNAPSHOT_ID * 100 + 6}`]);
  await app.keyboard.down("Control");
  await app.mouse.click(where.x, where.y);
  await app.keyboard.up("Control");
  await expect(app.getByRole("dialog", { name: "思い出す" })).toHaveCount(0);
  await app.mouse.click(where.x, where.y);
  await expect(app.getByRole("dialog", { name: "思い出す" })).toBeVisible();
});

test("the Page view lists them in 学習 and never marks the page", async ({ app }) => {
  await concept(app, "MVCC", ["multi-version concurrency control"]);
  await openPage(app, "Snapshot");
  const pane = await sidePanel(app, "学習");
  await expect(pane.getByLabel("multi-version concurrency controlを思い出す")).toBeVisible();
  await expect(pane.getByLabel("Write skewを思い出す")).toBeVisible();
  await expect(app.getByRole("tab", { name: /学習/ }), "a quiet count by the tab").toContainText("2");
  expect(await underlined(app), "nothing is marked in the app either").toEqual([]);
});

test("earlier writing close to the article shows by itself, and opens where it was written", async ({ app }) => {
  const elsewhere = ARTICLES.find((a) => a.id !== SNAPSHOT_ID && a.title && a.fetch_status === "ok")!;
  await invoke(app, "set_article_note", { id: elsewhere.id, body: "MVCCの版は長いトランザクションで溜まる", revision: 0 });
  await openSnapshot(app);
  const pane = await sidePanel(app, "学習");
  const hit = pane.getByRole("button", { name: /MVCCの版は長いトランザクションで溜まる/ });
  await expect(hit).toContainText("メモ");
  expect((await callsOf(app, "related_knowledge")).at(-1)).toEqual({ articleId: SNAPSHOT_ID });
  await hit.click();
  await expect(app.locator(".docbar").first()).toBeVisible();
  await expect(app.getByRole("tab", { name: elsewhere.title!, selected: true })).toBeVisible();
});

test("the one-question check: a question, the answer evaluated with what is beyond the article marked, kept in a concept in one click", async ({ app }) => {
  const mvcc = await concept(app, "MVCC", ["multi-version concurrency control"], "Readers see a snapshot.");
  await openSnapshot(app);
  const pane = await sidePanel(app, "学習");
  await pane.getByRole("checkbox", { name: "設計エッジケースの思考実験も出す" }).check();
  await pane.getByRole("button", { name: "1問チェックを試す" }).click();
  await expect(pane).toContainText("MVCCでは読み手がなぜ書き手を待たずに済むのか");
  await expect(pane).toContainText("長いトランザクションが古い版を持ち続けたら");
  expect(await callsOf(app, "comprehension_question")).toEqual([{ articleId: SNAPSHOT_ID, includeEdgeCase: true }]);

  await pane.getByRole("textbox", { name: "自分の言葉で説明" }).fill("読み手は開始時のスナップショットを読む");
  await pane.getByRole("button", { name: "評価する" }).click();
  await expect(pane).toContainText("スナップショットの考え方は合っています。");
  await expect(pane.getByRole("list", { name: "抜けていた点" })).toContainText("vacuum");
  await expect(pane.getByRole("note").filter({ hasText: "本文外の知識" })).toContainText("vacuumは記事には書かれていない一般知識です");
  expect((await callsOf(app, "comprehension_evaluate")).at(-1)).toEqual({
    articleId: SNAPSHOT_ID,
    question: "MVCCでは読み手がなぜ書き手を待たずに済むのか、自分の言葉で説明してください。",
    answer: "読み手は開始時のスナップショットを読む",
    edgeCasePrompt: "長いトランザクションが古い版を持ち続けたら、何が起きますか。",
  });

  await expect(pane.getByRole("combobox", { name: "残すConcept" }), "the concept the question was about").toHaveValue(String(mvcc));
  await pane.getByRole("button", { name: "Conceptに追記" }).click();
  await expect(pane.getByRole("status")).toHaveText("MVCCに残しました");
  expect(await callsOf(app, "append_concept_note")).toEqual([{ id: mvcc, text: "読み手はスナップショットを読む。古い版はvacuumで消える。" }]);
});

/** Through the check to its evaluation, in the 学習 tab it returns. */
async function evaluated(app: Page) {
  await openSnapshot(app);
  const pane = await sidePanel(app, "学習");
  await pane.getByRole("button", { name: "1問チェックを試す" }).click();
  await pane.getByRole("textbox", { name: "自分の言葉で説明" }).fill("読み手は開始時のスナップショットを読む");
  await pane.getByRole("button", { name: "評価する" }).click();
  await expect(pane).toContainText("スナップショットの考え方は合っています。");
  return pane;
}

test("a second click while the draft is being kept keeps it once", async ({ app }) => {
  const mvcc = await concept(app, "MVCC", ["multi-version concurrency control"]);
  const pane = await evaluated(app);
  const letGo = await holdCommand(app, "append_concept_note");
  const append = pane.getByRole("button", { name: "Conceptに追記" });
  await append.click();
  await expect(append).toBeDisabled();
  await append.click({ force: true });
  await letGo();
  await expect(pane.getByRole("status")).toHaveText("MVCCに残しました");
  expect(await callsOf(app, "append_concept_note")).toEqual([{ id: mvcc, text: "読み手はスナップショットを読む。古い版はvacuumで消える。" }]);
});

test("a concept the check names that is not kept yet is made anew, not mixed into another the article names", async ({ app }) => {
  await concept(app, "Write skew");
  const pane = await evaluated(app);
  await expect(pane.getByRole("combobox", { name: "残すConcept" })).toHaveValue("new");
  await expect(pane.getByRole("textbox", { name: "名前" })).toHaveValue("MVCC");
  await pane.getByRole("button", { name: "Conceptを作成" }).click();
  await expect(pane.getByRole("status")).toHaveText("MVCCに残しました");
  expect(await callsOf(app, "append_concept_note")).toEqual([]);
});

test("学習 loads again when the article's text changes, as when it is extracted after it opened", async ({ app }) => {
  // Only the first block, and nothing found in it, until the rest is extracted.
  await app.evaluate((id) => {
    type Invoke = (cmd: string, args?: object, options?: unknown) => Promise<unknown>;
    const w = window as unknown as { __TAURI_INTERNALS__: { invoke: Invoke }; __firstOnly?: boolean };
    const invoke = w.__TAURI_INTERNALS__.invoke;
    w.__firstOnly = true;
    w.__TAURI_INTERNALS__.invoke = async (c, args, options) => {
      if (c === "article_encounters" && w.__firstOnly) {
        return { concepts: [], vocab: [] };
      }
      const r = (await invoke(c, args, options)) as ArticleView | null;
      if (c === "get_article" && r?.article.id === id && w.__firstOnly) {
        r.blocks = r.blocks.slice(0, 1);
      }
      return r;
    };
  }, SNAPSHOT_ID);
  await concept(app, "Write skew");
  await openSnapshot(app);
  const pane = await sidePanel(app, "学習");
  await expect(pane.getByLabel("Write skewを思い出す")).toHaveCount(0);
  await app.evaluate((id) => {
    (window as unknown as { __firstOnly: boolean }).__firstOnly = false;
    return window.__e2e.emit("article-changed", id);
  }, SNAPSHOT_ID);
  await expect(app.locator(`#b-${SNAPSHOT_ID * 100 + 6}`)).toBeVisible();
  await expect(pane.getByLabel("Write skewを思い出す")).toBeVisible();
});

test("keeping the check's draft in a concept loads 学習 again", async ({ app }) => {
  const pane = await evaluated(app);
  const before = (await callsOf(app, "article_encounters")).length;
  await pane.getByRole("button", { name: "Conceptを作成" }).click();
  await expect(pane.getByRole("status")).toHaveText("MVCCに残しました");
  await expect.poll(async () => (await callsOf(app, "article_encounters")).length).toBe(before + 1);
  expect((await callsOf(app, "related_knowledge")).length).toBe(before + 1);
});

async function exerciseSite(app: Page, passthrough: boolean) {
  const url = ((await invoke(app, "get_article", { id: SNAPSHOT_ID })) as ArticleView).article.original_url;
  const profile = { passthrough_keys: passthrough, default_translate: "inherit", skip_translate: false, requires_login: false };
  await invoke(app, "create_study_site", { name: "Exercises", urlPrefix: `${new URL(url).origin}/posts/`, profile });
  await app.evaluate((id) => window.__e2e.emit("article-changed", id), SNAPSHOT_ID);
}

test("the hint ladder shows on a coding exercise site only", async ({ app }) => {
  await exerciseSite(app, false);
  await openSnapshot(app);
  const pane = await sidePanel(app, "学習");
  await expect(pane.getByText("区切りです。1問チェックで理解を確かめてみませんか。"), "a study site's page is a place to check").toBeVisible();
  await expect(pane.getByRole("region", { name: "ヒントの梯子" })).toHaveCount(0);
});

test("on a coding exercise, hints climb one level at a time, and a guess, what was measured and the next step go to the memo", async ({ app }) => {
  await exerciseSite(app, true);
  await openSnapshot(app);
  const pane = await sidePanel(app, "学習");
  const hints = pane.getByRole("region", { name: "ヒントの梯子" });
  await expect(hints.getByRole("button", { name: "疑似コード(Lv.3)" }), "a level at a time").toBeDisabled();
  await hints.getByRole("textbox", { name: "つまずいている点(任意)" }).fill("CASの使い方");
  await hints.getByRole("button", { name: "方向性(Lv.1)" }).click();
  await expect(hints).toContainText("まず不変条件を書き出す");
  await hints.getByRole("button", { name: "該当概念(Lv.2)" }).click();
  await expect(hints).toContainText("CASで先頭を差し替える");
  await hints.getByRole("button", { name: "疑似コード(Lv.3)" }).click();
  await expect(hints).toContainText("loop: read head; CAS(head, new)");
  expect(await callsOf(app, "exercise_hint")).toEqual([1, 2, 3].map((level) => ({ articleId: SNAPSHOT_ID, level, stuckNote: "CASの使い方" })));

  await hints.getByRole("textbox", { name: "予想" }).fill("2倍速い");
  await hints.getByRole("textbox", { name: "実測" }).fill("1.3倍");
  await hints.getByRole("textbox", { name: "次の一手" }).fill("競合を測る");
  await hints.getByRole("button", { name: "記事メモに追記" }).click();
  await expect(hints.getByRole("status")).toHaveText("記事メモに追記しました");
  expect(await callsOf(app, "append_article_note")).toEqual([{ id: SNAPSHOT_ID, text: "予想: 2倍速い\n実測: 1.3倍\n次の一手: 競合を測る" }]);
});
