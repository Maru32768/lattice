import { test } from "node:test";
import assert from "node:assert/strict";
import type { ArticleRow } from "../api.ts";
import { COMMAND_DEFS, createCommandRegistry } from "./commands.ts";

function article(id: number, favorite = false): ArticleRow {
  return {
    id,
    original_url: `https://example.com/${id}`,
    canonical_url: null,
    domain: "example.com",
    title: `Article ${id}`,
    author: null,
    site_name: null,
    published_at: null,
    language: "en",
    saved_at: "2026-01-01T00:00:00Z",
    fetch_status: "ok",
    extraction_status: "ok",
    last_error: null,
    read_status: "unread",
    favorite,
    tags: [],
    groups: [],
    feed_id: null,
    feed_title: null,
    folder_id: null,
    thin: false,
    from_feed: false,
    pdf: false,
    relevance: null,
    relevance_reason: null,
    relevance_stale: false,
    relevance_manual: false,
    relevance_ai: null,
    kind: "library",
    study_site_id: null,
    translate_manual: false,
    auto_title: null,
  };
}

test("CommandRegistry separates declarations from execution, targets unfocused/multi items, and validates live targets before running", () => {
  assert.equal(COMMAND_DEFS["article.favorite"].actionId, "favorite");
  assert.equal(COMMAND_DEFS["tab.toggleSummary"].targetKind, "tab");

  const reg = createCommandRegistry();
  const rows = new Map<number, ArticleRow>([
    [1, article(1, false)],
    [2, article(2, true)],
  ]);
  const tabs = new Map<number, { tab: { kind: "reader"; id: number; articleId: number }; paneId: number }>([
    [10, { tab: { kind: "reader", id: 10, articleId: 1 }, paneId: 1 }],
    [20, { tab: { kind: "reader", id: 20, articleId: 2 }, paneId: 2 }],
  ]);

  const log: string[] = [];
  const unsubResolver = reg.setResolver({
    resolveArticle: (id) => rows.get(id),
    focusedArticle: () => rows.get(1) ?? null,
    resolveTab: (tabId) => tabs.get(tabId) ?? null,
    focusedTab: () => tabs.get(10) ?? null,
  });

  // Unregistered handler cannot execute.
  assert.equal(reg.canExecute("article.favorite"), false);
  assert.equal(reg.execute("article.favorite"), false);

  const unsubHandlers = reg.register({
    "article.favorite": (resolved, args) => {
      log.push(`fav:${resolved.map((a) => a.id).join(",")}:${args?.on ?? "toggle"}`);
    },
    "tab.toggleSummary": (resolved) => {
      log.push(`summary:${resolved.tab.id}@pane${resolved.paneId}`);
    },
  });

  // Omitting target falls back to focused article / focused tab.
  assert.equal(reg.execute("article.favorite"), true);
  assert.equal(reg.execute("tab.toggleSummary"), true);
  assert.deepEqual(log, ["fav:1:toggle", "summary:10@pane1"]);

  // Explicit multi-article target deduplicates and skips deleted ids; unfocused tab target runs on pane 2.
  rows.delete(999);
  assert.equal(reg.execute("article.favorite", { kind: "articles", ids: [1, 2, 1, 999] }, { on: true }), true);
  assert.equal(reg.execute("tab.toggleSummary", { kind: "tab", tabId: 20 }), true);
  assert.deepEqual(log.slice(-2), ["fav:1,2:true", "summary:20@pane2"]);

  // Deleting target articles or closing target tab before execution skips cleanly without calling handler.
  rows.delete(2);
  tabs.delete(20);
  assert.equal(reg.canExecute("article.favorite", { kind: "articles", ids: [2] }), false);
  assert.equal(reg.execute("article.favorite", { kind: "articles", ids: [2] }), false);
  assert.equal(reg.execute("tab.toggleSummary", { kind: "tab", tabId: 20 }), false);
  assert.equal(log.length, 4);

  // Unregistering stops execution.
  unsubHandlers();
  assert.equal(reg.execute("article.favorite"), false);
  unsubResolver();
});

test("CommandRegistry rejects tab.toggleSummary on unsaved Page tabs and allows it on saved Pages", () => {
  const reg = createCommandRegistry();
  let toggled = 0;
  const unsavedPage = { kind: "page" as const, id: 30, key: "p1", url: "https://example.com", title: "P", saved: null, loading: false, seq: 0 };
  const savedPage = { kind: "page" as const, id: 31, key: "p2", url: "https://example.com/2", title: "P2", saved: 5, loading: false, seq: 0 };
  reg.setResolver({
    resolveArticle: () => undefined,
    focusedArticle: () => null,
    resolveTab: (id) => (id === 30 ? { tab: unsavedPage, paneId: 1 } : id === 31 ? { tab: savedPage, paneId: 1 } : null),
    focusedTab: () => ({ tab: unsavedPage, paneId: 1 }),
  });
  reg.register({
    "tab.toggleSummary": () => {
      toggled += 1;
    },
  });

  assert.equal(reg.canExecute("tab.toggleSummary", { kind: "tab", tabId: 30 }), false);
  assert.equal(reg.execute("tab.toggleSummary", { kind: "tab", tabId: 30 }), false);
  assert.equal(reg.canExecute("tab.toggleSummary", { kind: "tab", tabId: 31 }), true);
  assert.equal(reg.execute("tab.toggleSummary", { kind: "tab", tabId: 31 }), true);
  assert.equal(toggled, 1);
});
