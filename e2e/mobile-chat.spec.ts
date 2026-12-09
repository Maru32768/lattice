// The chat on the phone page (N4, design-review §32), against a stand-in for the PC: crates/lattice-server tests the real one.
import { INDEX } from "./phone.ts";
import { expect, test, type Page, type Route } from "@playwright/test";

const row = (id: number, title: string) => ({
  id,
  title,
  original_url: `https://example.com/${id}`,
  kind: "feed_inbox",
  domain: "example.com",
  site_name: "Example",
  feed_title: null,
  tags: [],
  groups: id === 1 ? [5] : [],
  saved_at: "2026-11-01T00:00:00Z",
  read_status: "unread",
  favorite: false,
});
const ROWS = [row(1, "First article"), row(2, "Second article")];
const GROUPS = [{ id: 5, name: "DB班", description: null, count: 1 }];
const ALL = { kind: "filter", filter: { kind: "all" } };
const NO_FACETS = { tags: [], tagMode: "all", feeds: [], groups: [], relevance: [], state: [] };

const article = {
  format: 2,
  article: ROWS[0],
  target_language: "ja",
  summary: null,
  blocks: [{ id: 11, ordinal: 0, kind: "paragraph", text: "First sentence.", attrs: {}, translation: null }],
  stickies: [],
};

interface Ask {
  id: string;
  ask: { type: string; question: string; scope?: unknown; thread_id?: number };
}

const coded = (code: string) => ({ error: JSON.stringify({ code, params: {} }) });

const citation = (n: number, article_id: number) => ({ n, block_id: 10 + n, article_id, url: "", title: "", heading: null, text: "" });

const message = (id: number, thread_id: number, question: string, answer: string, scope: unknown = ALL, citations: unknown[] = []) => ({
  id,
  thread_id,
  question,
  answer,
  citations,
  scope,
  mode: "full",
  provider: "fake",
  model: null,
  created_at: "2026-12-06T00:00:00Z",
});

/** The PC: `get` answers a question looked up by its id, `threads` and `messages` are its chats. */
async function start(
  page: Page,
  pc: { ai?: boolean; get?: (route: Route, id: string) => unknown; threads?: unknown[]; messages?: (thread: number) => unknown[] } = {},
) {
  const sent: Ask[] = [];
  await page.route("**/api/**", (route) => {
    const { pathname } = new URL(route.request().url());
    if (pathname.endsWith("/api/index")) {
      return route.fulfill({
        json: { format: 2, ...INDEX, generated_at: 1, ui_language: "ja", articles: ROWS, groups: GROUPS, applied_ops: [], read_only: false, ai: pc.ai ?? true },
      });
    }
    if (pathname.endsWith("/api/icons")) {
      return route.fulfill({ json: { format: 2, icons: {} } });
    }
    if (pathname.endsWith("/api/articles/1")) {
      return route.fulfill({ json: article });
    }
    if (pathname.endsWith("/api/asks")) {
      sent.push(route.request().postDataJSON() as Ask);
      return route.fulfill({ status: 202, json: { status: "pending" } });
    }
    if (pathname.includes("/api/asks/")) {
      return pc.get ? pc.get(route, pathname.split("/").at(-1)!) : route.fulfill({ json: { status: "pending" } });
    }
    if (pathname.endsWith("/api/chats")) {
      return route.fulfill({ json: pc.threads ?? [] });
    }
    if (pathname.includes("/api/chats/")) {
      return route.fulfill({ json: pc.messages?.(Number(pathname.split("/").at(-1))) ?? [] });
    }
    return route.fulfill({ json: { status: "applied" } });
  });
  return sent;
}

const openList = async (page: Page) => {
  await page.goto("/mobile.html#t=secret");
  await expect(page.getByRole("link", { name: /First article/ })).toBeVisible();
};

const fromMenu = async (page: Page, item: string) => {
  await page.getByRole("button", { name: "メニュー" }).click();
  await page.getByRole("menuitem", { name: item }).click();
};

const ask = async (page: Page, question: string) => {
  await page.getByRole("textbox", { name: "質問" }).fill(question);
  await page.getByRole("button", { name: "送信" }).click();
};

test.use({ viewport: { width: 390, height: 844 }, locale: "ja-JP" });

test("対話 from the list asks the whole library, shows the answer as text, and goes on in its thread", async ({ page }) => {
  let answered = 0;
  const answer = (n: number, question: string) =>
    message(100 + n, 7, question, n === 0 ? "<b>WAL</b>は先に書く [1]。ほかに [2]。" : "fsyncで永続化する。", ALL, [citation(1, 1), citation(2, 99)]);
  const sent: Ask[] = await start(page, {
    get: (route, id) => {
      const n = sent.findIndex((s) => s.id === id);
      return route.fulfill({
        json: n < answered ? { status: "done", chat: answer(n, sent[n].ask.question) } : { status: "pending" },
      });
    },
    // As the PC stores them: an answer is in its thread before the question is done.
    messages: () => sent.slice(0, answered).map((s, n) => answer(n, s.ask.question)),
  });
  await openList(page);
  await fromMenu(page, "対話");
  await expect(page).toHaveURL(/#\/chat$/);
  await expect(page.getByRole("heading", { name: "すべての記事" })).toBeVisible();
  await expect(page.getByRole("button", { name: "送信" }), "an empty question is not sent").toBeDisabled();
  await ask(page, "WALとは？");
  await expect(page.getByRole("status")).toHaveText("答えを待っています…");
  await expect(page.getByRole("textbox", { name: "質問" }), "one question at a time").toHaveCount(0);
  expect(sent[0].ask).toEqual({ type: "chat", scope: ALL, question: "WALとは？" });

  answered = 1;
  await expect(page.getByText("<b>WAL</b>は先に書く", { exact: false })).toBeVisible({ timeout: 10_000 });
  await expect(page.locator(".m-chat b")).toHaveCount(0);
  await expect(page.getByRole("link", { name: "[1]" })).toHaveAttribute("href", "#/a/1");
  await expect(page.getByRole("link", { name: "[2]" }), "its article is not on the phone").toHaveCount(0);
  await expect(page.getByText("ほかに [2]。", { exact: false })).toBeVisible();

  await ask(page, "fsyncは？");
  await expect.poll(() => sent.length).toBe(2);
  expect(sent[1].ask).toEqual({ type: "chat_on", thread_id: 7, question: "fsyncは？" });
  answered = 2;
  await expect(page.getByText("fsyncで永続化する。")).toBeVisible({ timeout: 10_000 });
  await expect(page.getByText("WALとは？")).toBeVisible();

  await page.getByRole("link", { name: "[1]" }).click();
  await expect(page.locator(".blk").getByText("First sentence.")).toBeVisible();
});

test("the chat asks over the group on screen, or the article it was opened from", async ({ page }) => {
  await page.addInitScript((NO_FACETS) => {
    if (!localStorage.getItem("lattice.mobile.view")) {
      localStorage.setItem(
        "lattice.mobile.view",
        JSON.stringify({ tab: "inbox", site: null, scope: { kind: "group", id: 5 }, facets: NO_FACETS, query: "", shown: 50 }),
      );
    }
  }, NO_FACETS);
  const sent = await start(page);
  await openList(page);
  await fromMenu(page, "対話");
  await expect(page.getByRole("heading", { name: "DB班" })).toBeVisible();
  await ask(page, "WALとは？");
  await expect.poll(() => sent[0]?.ask).toEqual({ type: "chat", scope: { kind: "filter", filter: { kind: "group", id: 5 } }, question: "WALとは？" });

  await page.getByRole("link", { name: "一覧" }).click();
  await page.getByRole("link", { name: /First article/ }).click();
  await fromMenu(page, "対話");
  await expect(page.getByRole("heading", { name: "First article" })).toBeVisible();
  await expect(page.getByRole("status"), "the question of the chat before is no longer watched here").toHaveCount(0);
  await ask(page, "要点は？");
  await expect.poll(() => sent[1]?.ask).toEqual({ type: "chat", scope: { kind: "article", id: 1 }, question: "要点は？" });
});

test("a conversation of the PC's goes on from the list of them", async ({ page }) => {
  const group = { kind: "filter", filter: { kind: "group", id: 5 } };
  const sent = await start(page, {
    threads: [
      { id: 7, title: "WALとは？", updated_at: "2026-12-05T00:00:00Z", llm: null },
      { id: 8, title: "MVCCとは？", updated_at: "2026-12-04T00:00:00Z", llm: null },
    ],
    messages: (thread) => (thread === 7 ? [message(70, 7, "WALとは？", "先に書くログ。", group)] : []),
  });
  await openList(page);
  await fromMenu(page, "対話");
  await fromMenu(page, "会話を選ぶ");
  const sheet = page.getByRole("dialog", { name: "会話を選ぶ" });
  await sheet.getByRole("button", { name: /WALとは？/ }).click();
  await expect(page.getByText("先に書くログ。")).toBeVisible();
  await expect(page.getByRole("heading", { name: "DB班" }), "the scope it was asked over").toBeVisible();
  await ask(page, "fsyncは？");
  await expect.poll(() => sent[0]?.ask).toEqual({ type: "chat_on", thread_id: 7, question: "fsyncは？" });
});

test("a tap above the sheet closes it, one in it does not, and 新しい会話 leaves the thread for a new one over its scope", async ({ page }) => {
  const group = { kind: "filter", filter: { kind: "group", id: 5 } };
  const sent = await start(page, {
    threads: [{ id: 7, title: "WALとは？", updated_at: "2026-12-05T00:00:00Z", llm: null }],
    messages: (thread) => (thread === 7 ? [message(70, 7, "WALとは？", "先に書くログ。", group)] : []),
  });
  await openList(page);
  await fromMenu(page, "対話");
  await fromMenu(page, "会話を選ぶ");
  const sheet = page.getByRole("dialog", { name: "会話を選ぶ" });
  const box = (await sheet.boundingBox())!;
  await page.mouse.click(box.x + box.width / 2, box.y + box.height - 20);
  await expect(sheet, "the sheet's own empty space").toBeVisible();
  await page.mouse.click(box.x + box.width / 2, box.y / 2);
  await expect(sheet).toBeHidden();

  await fromMenu(page, "会話を選ぶ");
  await sheet.getByRole("button", { name: /WALとは？/ }).click();
  await expect(page.getByText("先に書くログ。")).toBeVisible();
  await fromMenu(page, "新しい会話");
  await expect(page.getByText("先に書くログ。")).toHaveCount(0);
  await expect(page.getByRole("heading", { name: "DB班" })).toBeVisible();
  await ask(page, "fsyncは？");
  await expect.poll(() => sent[0]?.ask).toEqual({ type: "chat", scope: group, question: "fsyncは？" });
});

test("an operation the PC turns down is told on the chat too", async ({ page }) => {
  await start(page);
  let refuse = false;
  await page.route("**/api/ops", (route) => (refuse ? route.fulfill({ status: 422, json: coded("mobile.askLost") }) : route.fulfill({ status: 503 })));
  await openList(page);
  // Opening it reads it: an operation that waits while the PC does not answer.
  await page.getByRole("link", { name: /First article/ }).click();
  await fromMenu(page, "対話");
  await expect(page.getByRole("textbox", { name: "質問" })).toBeVisible();
  refuse = true;
  await page.evaluate(() => dispatchEvent(new Event("online")));
  await expect(page.getByRole("alert")).toContainText("反映できませんでした(set_read)");
});

test("a question asked before the page was closed is answered in its chat when it opens again", async ({ page }) => {
  const sent = await start(page);
  await openList(page);
  await fromMenu(page, "対話");
  await ask(page, "WALとは？");
  await expect(page.getByRole("status")).toBeVisible();
  await page.unrouteAll({ behavior: "wait" });
  await start(page, {
    get: (route) => route.fulfill({ json: { status: "done", chat: message(100, 7, "WALとは？", "先に書くログ。") } }),
    messages: (thread) => (thread === 7 ? [message(100, 7, "WALとは？", "先に書くログ。")] : []),
  });
  await page.reload();
  await expect(page.getByText("先に書くログ。")).toBeVisible({ timeout: 10_000 });
  await expect(page.getByRole("status")).toHaveCount(0);
  expect(sent).toHaveLength(1);
  expect(await page.evaluate(() => JSON.parse(localStorage.getItem("lattice.mobile.chat")!) as unknown)).toEqual({ thread: 7, scope: ALL });
});

test("a new chat's question the PC forgot points to the list; a failure is sent again only by hand", async ({ page }) => {
  let failing = true;
  const sent = await start(page, {
    get: (route) =>
      // A provider's failure is its own words, not a code.
      failing
        ? route.fulfill({ json: { status: "failed", error: "provider failed: HTTP 500" } })
        : route.fulfill({ status: 404, json: coded("mobile.askLost") }),
  });
  await openList(page);
  await fromMenu(page, "対話");
  await ask(page, "WALとは？");
  await expect(page.getByRole("alert")).toHaveText("provider failed: HTTP 500", { timeout: 10_000 });
  await page.waitForTimeout(2500);
  expect(sent).toHaveLength(1);

  failing = false;
  await page.getByRole("button", { name: "もう一度送る" }).click();
  await expect(page.getByRole("alert")).toHaveText("答えを受け取れませんでした。会話の一覧を確かめてください", { timeout: 10_000 });
  expect(sent).toHaveLength(2);
  expect(sent[1].id).not.toBe(sent[0].id);
  await page.getByRole("button", { name: "破棄" }).click();
  await expect(page.getByRole("textbox", { name: "質問" })).toBeVisible();
  expect(await page.evaluate(() => localStorage.getItem("lattice.mobile.asks"))).toBe("[]");
});

test("a PC with AI from the phone off offers no chat", async ({ page }) => {
  const sent = await start(page, { ai: false });
  await openList(page);
  await page.getByRole("button", { name: "メニュー" }).click();
  await expect(page.getByRole("menuitem", { name: "このスマホの接続を解除" })).toBeVisible();
  await expect(page.getByRole("menuitem", { name: "対話" })).toHaveCount(0);
  await page.keyboard.press("Escape");
  await page.getByRole("link", { name: /First article/ }).click();
  await page.getByRole("button", { name: "メニュー" }).click();
  await expect(page.getByRole("menuitem", { name: "対話" })).toHaveCount(0);
  // Left open on a phone whose PC has turned it off since.
  await page.goto("/mobile.html#/chat");
  await expect(page.getByRole("link", { name: /First article/ })).toBeVisible();
  await expect(page.getByRole("textbox", { name: "質問" })).toHaveCount(0);
  expect(sent).toEqual([]);
});

test("#/chat with AI off leaves the address, so 対話 opens the chat once AI is on again", async ({ page }) => {
  const pc = { ai: false };
  await start(page, pc);
  await page.goto("/mobile.html#t=secret");
  await expect(page.getByRole("link", { name: /First article/ })).toBeVisible();
  await page.goto("/mobile.html#/chat");
  await expect(page).toHaveURL(/#\/$/);
  pc.ai = true;
  await page.reload();
  await expect(page.getByRole("link", { name: /First article/ }), "the list stays where it was").toBeVisible();
  await fromMenu(page, "対話");
  await expect(page.getByRole("textbox", { name: "質問" })).toBeVisible();
});

test("an answer with nothing in scope is the PC's own message, in the display language", async ({ page }) => {
  const none = { ...message(100, 7, "WALとは？", JSON.stringify({ code: "chat.noSources", params: {} })), mode: "none" };
  await start(page, { get: (route) => route.fulfill({ json: { status: "done", chat: none } }), messages: () => [none] });
  await openList(page);
  await fromMenu(page, "対話");
  await ask(page, "WALとは？");
  await expect(page.getByText("この範囲の保存済み記事には、質問に関係する箇所が見つかりませんでした", { exact: false })).toBeVisible({ timeout: 10_000 });
  await expect(page.getByText("chat.noSources", { exact: false })).toHaveCount(0);
});

test("direct PC access whose /api/index reports its own origin as live_url still sends chat questions", async ({ page }) => {
  const sent: Ask[] = [];
  await page.route("**/api/**", (route) => {
    const url = new URL(route.request().url());
    const { pathname } = url;
    if (pathname.endsWith("/api/index")) {
      return route.fulfill({
        json: {
          format: 2,
          ...INDEX,
          generated_at: 1,
          ui_language: "ja",
          articles: ROWS,
          groups: GROUPS,
          applied_ops: [],
          read_only: false,
          ai: true,
          live_url: url.origin,
        },
      });
    }
    if (pathname.endsWith("/api/icons")) {
      return route.fulfill({ json: { format: 2, icons: {} } });
    }
    if (pathname.endsWith("/api/asks")) {
      sent.push(route.request().postDataJSON() as Ask);
      return route.fulfill({ status: 202, json: { status: "pending" } });
    }
    if (pathname.includes("/api/asks/")) {
      return route.fulfill({ json: { status: "done", chat: message(101, 9, "テスト質問", "届いた答え。") } });
    }
    if (pathname.includes("/api/chats/")) {
      return route.fulfill({ json: [message(101, 9, "テスト質問", "届いた答え。")] });
    }
    return route.fulfill({ json: { status: "applied" } });
  });
  await openList(page);
  await fromMenu(page, "対話");
  await ask(page, "テスト質問");
  await expect(page.getByText("届いた答え。")).toBeVisible({ timeout: 10_000 });
  await expect(page.getByText("PCに届きませんでした")).toHaveCount(0);
  expect(sent).toHaveLength(1);
});
