// Questions from the phone page (design-review §32), against a stand-in for the PC: crates/lattice-server tests the real one.
import { INDEX } from "./phone.ts";
import { expect, test, type Page, type Route } from "@playwright/test";

const ROW = {
  id: 1,
  title: "First article",
  original_url: "https://example.com/1",
  kind: "feed_inbox",
  domain: "example.com",
  site_name: "Example",
  feed_title: null,
  tags: [],
  groups: [],
  saved_at: "2026-11-01T00:00:00Z",
  read_status: "unread",
  favorite: false,
};

const sticky = (id: number, kind: string, quote: string, messages: [number, string, string][]) => ({
  id,
  article_id: 1,
  block_id: 11,
  parent: null,
  origin: "text",
  kind,
  quote,
  quote_prefix: null,
  quote_suffix: null,
  messages: messages.map(([id, question, answer]) => ({ id, question, answer, citations: [] })),
});

const article = (stickies: unknown[] = []) => ({
  format: 2,
  article: ROW,
  target_language: "ja",
  summary: null,
  blocks: [{ id: 11, ordinal: 0, kind: "paragraph", text: "First sentence. Second sentence.", attrs: {}, translation: null }],
  stickies,
});

interface Ask {
  id: string;
  ask: Record<string, unknown>;
}

const coded = (code: string) => ({ error: JSON.stringify({ code, params: {} }) });

/** The PC: `post` answers a question sent, `get` one looked up by its id. Both can be replaced as a test goes on. */
async function start(
  page: Page,
  pc: { ai?: boolean; stickies?: unknown[]; post?: (route: Route, ask: Ask) => unknown; get?: (route: Route, id: string) => unknown },
) {
  const sent: Ask[] = [];
  await page.route("**/api/**", (route) => {
    const { pathname } = new URL(route.request().url());
    if (pathname.endsWith("/api/index")) {
      return route.fulfill({
        json: { format: 2, ...INDEX, generated_at: 1, ui_language: "ja", articles: [ROW], applied_ops: [], read_only: false, ai: pc.ai ?? true },
      });
    }
    if (pathname.endsWith("/api/icons")) {
      return route.fulfill({ json: { format: 2, icons: {} } });
    }
    if (pathname.endsWith("/api/articles/1")) {
      return route.fulfill({ json: article(pc.stickies) });
    }
    if (pathname.endsWith("/api/asks")) {
      const ask = route.request().postDataJSON() as Ask;
      sent.push(ask);
      return pc.post ? pc.post(route, ask) : route.fulfill({ status: 202, json: { status: "pending" } });
    }
    if (pathname.includes("/api/asks/")) {
      return pc.get ? pc.get(route, pathname.split("/").at(-1)!) : route.fulfill({ json: { status: "pending" } });
    }
    return pathname.endsWith("/api/ops") ? route.fulfill({ json: { status: "applied" } }) : route.fulfill({ status: 404, json: { error: "none" } });
  });
  await page.goto("/mobile.html#t=secret");
  await page.getByRole("link", { name: /First article/ }).click();
  await expect(page.locator(".blk").getByText("Second sentence.")).toBeVisible();
  return sent;
}

/** Selects `text` in the article's paragraph, as a long press and its handles do. */
const select = (page: Page, text: string) =>
  page.evaluate((text) => {
    const node = document.querySelector("[data-block='11'] .sent, [data-block='11'] p")!;
    const walk = document.createTreeWalker(document.querySelector("[data-block='11']")!, NodeFilter.SHOW_TEXT);
    for (let n = walk.nextNode() as Text | null; n; n = walk.nextNode() as Text | null) {
      const at = n.data.indexOf(text);
      if (at >= 0) {
        const range = document.createRange();
        range.setStart(n, at);
        range.setEnd(n, at + text.length);
        getSelection()!.removeAllRanges();
        getSelection()!.addRange(range);
        return;
      }
    }
    throw new Error(`no "${text}" under ${node.tagName}`);
  }, text);

const marks = (page: Page) => page.evaluate(() => CSS.highlights.get("sticky")?.size ?? 0);

test.use({ viewport: { width: 390, height: 844 }, locale: "ja-JP" });

test("詳しく on a selected passage is sent at once, waits in the sheet, and shows its sticky when the answer comes", async ({ page }) => {
  let answered = false;
  const sent = await start(page, {
    get: (route) =>
      route.fulfill({
        json: answered ? { status: "done", sticky: sticky(5, "detail", "Second sentence", [[50, "", "二文目の説明。"]]) } : { status: "pending" },
      }),
  });
  await select(page, "Second sentence");
  await page.getByRole("button", { name: "詳しく" }).click();
  const sheet = page.getByRole("dialog", { name: "付箋" });
  await expect(sheet.getByRole("status")).toHaveText("答えを待っています…");
  await expect(sheet.locator("blockquote")).toHaveText("Second sentence");
  expect(sent).toHaveLength(1);
  expect(sent[0].ask).toEqual({
    type: "passage",
    article_id: 1,
    block_id: 11,
    kind: "detail",
    quote: "Second sentence",
    quote_prefix: "First sentence.",
    quote_suffix: ".",
    question: "",
  });
  expect(await marks(page)).toBe(0);
  answered = true;
  await expect(sheet.getByText("二文目の説明。")).toBeVisible({ timeout: 10_000 });
  await expect(sheet.getByRole("status")).toHaveCount(0);
  await expect.poll(() => marks(page)).toBe(1);
  expect(sent, "the answer was looked up, not asked for again").toHaveLength(1);
  expect(await page.evaluate(() => localStorage.getItem("lattice.mobile.asks"))).toBe("[]");
});

test("質問 opens the sheet to write the question, and 続けて質問 asks on in the sticky", async ({ page }) => {
  const first = sticky(5, "question", "Second sentence", [[50, "なぜ二文目?", "二文目だから。"]]);
  const sent = await start(page, {
    get: (route, id) =>
      route.fulfill({
        json: {
          status: "done",
          sticky:
            id === sent[0]?.id ? first : { ...first, messages: [...first.messages, { id: 51, question: "ほかには?", answer: "ありません。", citations: [] }] },
        },
      }),
  });
  await select(page, "Second sentence");
  await page.getByRole("button", { name: "質問", exact: true }).click();
  const sheet = page.getByRole("dialog", { name: "付箋" });
  const send = sheet.getByRole("button", { name: "送信" });
  await expect(send, "an empty question is not sent").toBeDisabled();
  await sheet.getByRole("textbox", { name: "選んだ箇所への質問" }).fill("なぜ二文目?");
  await send.click();
  await expect(sheet.getByText("二文目だから。")).toBeVisible({ timeout: 10_000 });
  expect(sent[0].ask).toMatchObject({ type: "passage", kind: "question", quote: "Second sentence", question: "なぜ二文目?" });

  await sheet.getByRole("button", { name: "続けて質問" }).click();
  await sheet.getByRole("textbox", { name: "付箋への続きの質問" }).fill("ほかには?");
  await sheet.getByRole("button", { name: "送信" }).click();
  await expect(sheet.getByRole("button", { name: "続けて質問" }), "one question at a time on a sticky").toHaveCount(0);
  await expect(sheet.getByText("ありません。")).toBeVisible({ timeout: 10_000 });
  expect(sent[1].ask).toEqual({ type: "follow_up", sticky: 5, question: "ほかには?" });
  await expect(sheet.locator(".m-sticky")).toHaveCount(1);
  await expect(sheet.getByRole("button", { name: "続けて質問" })).toBeVisible();
});

test("a question the PC fails is never sent again by itself: the reader sends it again or discards it", async ({ page }) => {
  let full = true;
  const sent = await start(page, {
    post: (route) => (full ? route.fulfill({ status: 429, json: coded("mobile.asksFull") }) : route.fulfill({ status: 202, json: { status: "pending" } })),
    get: (route) => route.fulfill({ json: { status: "failed", error: JSON.stringify({ code: "stickies.articleGone", params: {} }) } }),
  });
  await select(page, "Second sentence");
  await page.getByRole("button", { name: "用語" }).click();
  const sheet = page.getByRole("dialog", { name: "付箋" });
  await expect(sheet.getByRole("alert")).toHaveText("前の質問の答えを待っています。答えが出てから送ってください");
  await page.waitForTimeout(2500);
  expect(sent).toHaveLength(1);

  full = false;
  await sheet.getByRole("button", { name: "もう一度送る" }).click();
  await expect(sheet.getByRole("alert")).toHaveText("答えを待つ間に、記事が削除されたか、ほかの記事に統合されました", { timeout: 10_000 });
  expect(sent).toHaveLength(2);
  expect(sent[1].id, "a new question to the PC, which keeps the failure under the old id").not.toBe(sent[0].id);
  expect(sent[1].ask).toEqual(sent[0].ask);

  await sheet.getByRole("button", { name: "破棄" }).click();
  await expect(sheet.locator(".m-sticky")).toHaveCount(0);
  expect(await page.evaluate(() => localStorage.getItem("lattice.mobile.asks"))).toBe("[]");
});

test("a question that never reached the PC says so", async ({ page }) => {
  await start(page, { post: (route) => route.fulfill({ status: 502, body: "<html>tunnel</html>" }) });
  await select(page, "Second sentence");
  await page.getByRole("button", { name: "詳しく" }).click();
  await expect(page.getByRole("dialog", { name: "付箋" }).getByRole("alert")).toHaveText("PCに届きませんでした");
});

test("a question asked before the page was closed is looked up again, and one the PC forgot can be sent again", async ({ page }) => {
  const sent = await start(page, {});
  await select(page, "Second sentence");
  await page.getByRole("button", { name: "詳しく" }).click();
  await expect(page.getByRole("dialog", { name: "付箋" }).getByRole("status")).toBeVisible();
  // The PC restarted while the page was closed.
  await page.unrouteAll({ behavior: "wait" });
  const looked: string[] = [];
  await start(page, {
    get: (route, id) => {
      looked.push(id);
      return route.fulfill({ status: 404, json: coded("mobile.askLost") });
    },
  });
  await page.getByRole("button", { name: "メニュー" }).click();
  await page.getByRole("menuitem", { name: "付箋を見る" }).click();
  const sheet = page.getByRole("dialog", { name: "付箋" });
  await expect(sheet.getByRole("alert")).toHaveText("答えを受け取れませんでした", { timeout: 10_000 });
  expect(looked[0]).toBe(sent[0].id);
  await expect(sheet.getByRole("button", { name: "もう一度送る" })).toBeVisible();
  await expect(sheet.getByRole("button", { name: "破棄" })).toBeVisible();
});

test("a question the PC forgot after it stored the sticky is no failure", async ({ page }) => {
  await start(page, {});
  await select(page, "Second sentence");
  await page.getByRole("button", { name: "詳しく" }).click();
  await expect(page.getByRole("dialog", { name: "付箋" }).getByRole("status")).toBeVisible();
  await page.unrouteAll({ behavior: "wait" });
  // The article is read with the sticky in it before the PC says the question is lost.
  const stickies = [sticky(5, "detail", "Second sentence", [[50, "", "二文目の説明。"]])];
  await start(page, { stickies, get: (route) => route.fulfill({ status: 404, json: coded("mobile.askLost") }) });
  await expect.poll(() => page.evaluate(() => localStorage.getItem("lattice.mobile.asks")), { timeout: 10_000 }).toBe("[]");
  await page.getByRole("button", { name: "メニュー" }).click();
  await page.getByRole("menuitem", { name: "付箋を見る" }).click();
  const sheet = page.getByRole("dialog", { name: "付箋" });
  await expect(sheet.getByText("二文目の説明。")).toBeVisible();
  await expect(sheet.getByRole("alert")).toHaveCount(0);
});

test("a passage longer than the PC takes offers no question", async ({ page }) => {
  await start(page, {});
  await page.evaluate(() => {
    const text = document.querySelector("[data-block='11']")!.querySelector(".sent, p")!.firstChild as Text;
    text.data = "x".repeat(2001);
    getSelection()!.selectAllChildren(text.parentElement!);
  });
  await expect(page.getByText("選んだ箇所が空か、2,000文字を超えています")).toBeVisible();
  await expect(page.getByRole("button", { name: "詳しく" })).toHaveCount(0);
});

for (const [name, index] of [
  ["a PC with AI from the phone off", { ai: false }],
  ["a list from before there were questions (a snapshot)", {}],
] as const) {
  test(`${name} offers no question, and still the word and the stickies`, async ({ page }) => {
    const sent: unknown[] = [];
    await page.route("**/api/**", (route) => {
      const { pathname } = new URL(route.request().url());
      if (pathname.endsWith("/api/index")) {
        return route.fulfill({
          json: { format: 2, ...INDEX, generated_at: 1, ui_language: "ja", articles: [ROW], applied_ops: [], read_only: false, ...index },
        });
      }
      if (pathname.endsWith("/api/articles/1")) {
        return route.fulfill({ json: article([sticky(5, "detail", "Second sentence", [[50, "", "二文目の説明。"]])]) });
      }
      if (pathname.includes("/api/asks")) {
        sent.push(pathname);
      }
      return route.fulfill({ json: pathname.endsWith("/api/ops") ? { status: "applied" } : { format: 2, icons: {} } });
    });
    await page.goto("/mobile.html#t=secret");
    await page.getByRole("link", { name: /First article/ }).click();
    await expect(page.locator(".blk").getByText("Second sentence.")).toBeVisible();
    await select(page, "Second");
    await expect(page.getByRole("button", { name: "単語を登録: Second" })).toBeVisible();
    for (const kind of ["質問", "詳しく", "用語"]) {
      await expect(page.getByRole("button", { name: kind, exact: true })).toHaveCount(0);
    }
    await page.evaluate(() => getSelection()!.removeAllRanges());
    await page.getByRole("button", { name: "メニュー" }).click();
    await page.getByRole("menuitem", { name: "付箋を見る" }).click();
    const sheet = page.getByRole("dialog", { name: "付箋" });
    await expect(sheet.getByText("二文目の説明。")).toBeVisible();
    await expect(sheet.getByRole("button", { name: "続けて質問" })).toHaveCount(0);
    expect(sent).toEqual([]);
  });
}

test("with a word selected, the questions and the word are offered side by side", async ({ page }) => {
  await start(page, {});
  await select(page, "Second");
  for (const name of ["質問", "詳しく", "用語", "単語を登録: Second"]) {
    await expect(page.getByRole("button", { name, exact: true })).toBeVisible();
  }
  const fits = await page.evaluate(() =>
    [...document.querySelectorAll(".m-word .btn")].every((b) => b.getBoundingClientRect().right <= innerWidth && b.getBoundingClientRect().left >= 0),
  );
  expect(fits).toBe(true);
});

test("changing a text selection does not rewrite CSS.highlights", async ({ page }) => {
  await start(page, { stickies: [sticky(5, "detail", "First sentence", [[50, "", "一文目の説明。"]])] });
  await expect.poll(() => marks(page)).toBe(1);
  await page.evaluate(() => {
    const w = window as unknown as { __hlMut: number };
    w.__hlMut = 0;
    const origSet = CSS.highlights.set.bind(CSS.highlights);
    const origDel = CSS.highlights.delete.bind(CSS.highlights);
    CSS.highlights.set = (...args) => {
      w.__hlMut++;
      return origSet(...args);
    };
    CSS.highlights.delete = (...args) => {
      w.__hlMut++;
      return origDel(...args);
    };
  });
  await select(page, "Second");
  await expect(page.getByRole("button", { name: "単語を登録: Second", exact: true })).toBeVisible();
  await select(page, "Second sentence");
  await expect(page.getByRole("button", { name: "単語を登録: Second sentence", exact: true })).toBeVisible();
  expect(await page.evaluate(() => (window as unknown as { __hlMut: number }).__hlMut)).toBe(0);
});
