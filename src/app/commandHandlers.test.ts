import assert from "node:assert/strict";
import { test } from "node:test";
import type { ArticleRow } from "../api.ts";
import { activate, activeTab, focusedPane, open, single, split } from "../layout/layout.ts";
import { createCommandRegistry } from "../shell/commands.ts";
import { createCommandHandlers, createTargetResolver, type CommandContext } from "./commandHandlers.ts";

const article = (id: number) => ({ id, title: null, original_url: "https://example.test/" + String(id) }) as ArticleRow;
const unexpected = (): never => assert.fail("unexpected command side effect");

function setup(isMain = true) {
  let layout = open(single(), { kind: "reader", articleId: 1 });
  const first = activeTab(focusedPane(layout))!;
  const calls: unknown[] = [];
  const rows = new Map([
    [1, article(1)],
    [2, article(2)],
  ]);
  const ctx: CommandContext = {
    articleOf: (id) => rows.get(id),
    actOn: (ids) => {
      calls.push(ids);
      return Promise.resolve(true);
    },
    commitMutation: unexpected,
    toggleFavorite: (a) => {
      calls.push(a.id);
      return Promise.resolve(true);
    },
    toggleRead: unexpected,
    copyUrl: unexpected,
    moveKind: unexpected,
    openArticle: unexpected,
    openPage: (url, _focus, _a, where, pane) => calls.push([url, where, pane]),
    openReader: (id, _focus, where, pane) => calls.push([id, where, pane]),
    openChat: (key, quote) => calls.push([key, quote]),
    win: {
      popOutDoc: unexpected,
      popOutTab: (id) => {
        calls.push(["out", id]);
        return Promise.resolve();
      },
      returnTab: (id) => calls.push(["return", id]),
    },
    setDeleting: unexpected,
    setGroupPick: unexpected,
    setTagPick: unexpected,
    setTitleEdit: unexpected,
    setLastArticle: (last) => calls.push(last),
  };
  const reg = createCommandRegistry();
  const host = {
    layout: () => layout,
    setLayout: (step: (l: typeof layout) => typeof layout) => {
      layout = step(layout);
    },
    isMain,
  };
  const resolver = createTargetResolver(host.layout, (id) => ctx.articleOf(id));
  reg.setResolver(resolver);
  reg.register(createCommandHandlers(() => ctx, host));
  return { reg, resolver, host, first, rows, calls, ctx };
}

test("resolver follows the current tab, saved Page, and live article lookup", () => {
  const { resolver, host, first, rows } = setup();
  assert.equal(resolver.focusedArticle(), rows.get(1));
  host.setLayout((l) => open(l, { kind: "page", url: "b", saved: 2 }, "new"));
  assert.equal(resolver.focusedArticle(), rows.get(2));
  rows.delete(2);
  assert.equal(resolver.focusedArticle(), null);
  host.setLayout((l) => activate(l, first.id));
  assert.deepEqual(resolver.focusedTab(), resolver.resolveTab(first.id));
  assert.equal(resolver.focusedArticle(), rows.get(1));
});

test("explicit targets keep their pane and article when another pane has focus", () => {
  const { reg, host, first, calls, resolver } = setup();
  const target = { kind: "tab" as const, tabId: first.id };
  const pane = host.layout().focused;
  host.setLayout((l) => open(split(l, pane, "row"), { kind: "page", url: "b", saved: 2 }));
  const other = host.layout().focused;
  reg.execute("tab.ask", target, { quote: "A" });
  reg.execute("tab.ask", undefined, { quote: "B" });
  reg.execute("tab.toggleView", target);
  reg.execute("tab.toggleView");
  assert.deepEqual(calls, [
    { id: 1, title: article(1).original_url },
    ["open:1", "A"],
    ["article", "B"],
    [article(1).original_url, "active", pane],
    [2, "active", other],
  ]);
  reg.execute("tab.toggleFocusMode", target);
  assert.equal(host.layout().zoomed, pane);
  reg.execute("tab.close", target);
  assert.equal(resolver.resolveTab(first.id), null);
  assert.equal(reg.execute("tab.ask", target), false);
});

test("a missing article asks across the library and commands use the latest callbacks", () => {
  const { reg, host, ctx, calls } = setup();
  host.setLayout((l) => open(l, { kind: "page", url: "unsaved" }));
  reg.execute("tab.ask", undefined, { quote: "Q" });
  ctx.copyUrl = (url) => calls.push(url);
  const target = { kind: "articles" as const, ids: [2, 1, 2] };
  reg.execute("article.copyUrl", target);
  reg.execute("article.favorite", target);
  reg.execute("article.favorite", target, { on: false });
  assert.deepEqual(calls, [["all", "Q"], article(2).original_url, 2, 1, [2, 1]]);
});

test("popping out a tab from a document window returns it to main", () => {
  for (const isMain of [true, false]) {
    const { reg, calls, first } = setup(isMain);
    reg.execute("tab.popOut");
    assert.deepEqual(calls, [[isMain ? "out" : "return", first.id]]);
  }
});
