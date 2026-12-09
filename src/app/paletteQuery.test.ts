import { test } from "node:test";
import assert from "node:assert/strict";
import { findDirectTag, matchPaletteArticles, matchPaletteCommands, parsePaletteQuery } from "./paletteQuery.ts";

test("parsePaletteQuery normalizes bare domains to https and ignores #prefixed strings as URLs", () => {
  const bare = parsePaletteQuery("  example.com/docs ");
  assert.equal(bare.url, "https://example.com/docs");
  assert.equal(bare.prefix, "");

  const explicit = parsePaletteQuery("http://localhost.test/a");
  assert.equal(explicit.url, "http://localhost.test/a");

  const tag = parsePaletteQuery("#example.com");
  assert.equal(tag.url, null);
  assert.equal(tag.prefix, "#");
  assert.equal(tag.text, "example.com");
});

test("parsePaletteQuery extracts mode prefixes and 0..100 command numbers", () => {
  const q = parsePaletteQuery("> translate 70 ");
  assert.equal(q.prefix, ">");
  assert.equal(q.text, "translate 70");
  assert.deepEqual(q.commandTerms, ["translate"]);
  assert.equal(q.commandNumber, 70);

  const outOfRange = parsePaletteQuery("> translate 120");
  assert.equal(outOfRange.commandNumber, null);
  assert.deepEqual(outOfRange.commandTerms, ["translate"]);

  const tab = parsePaletteQuery("t: Reader");
  assert.equal(tab.prefix, "t:");
  assert.equal(tab.text, "Reader");
  assert.equal(tab.lower, "reader");
});

test("matchPaletteCommands hides per-entity commands on empty query and ranks exact key matches first", () => {
  const commands = [
    { label: "Source: Rust", keys: "source feed rust" },
    { label: "Group: Reading", keys: "group reading" },
    { label: "Desk: Main", keys: "desk main" },
    { label: "Show all", keys: "all" },
    { label: "Retranslate article", keys: "retranslate" },
    { label: "Translate article", keys: "translate" },
    { label: "Retry failed jobs", keys: "jobs failed retry" },
    { label: "Open settings", keys: "settings" },
  ];

  const empty = matchPaletteCommands(commands, parsePaletteQuery(">"));
  assert.deepEqual(
    empty.map((c) => c.label),
    ["Show all", "Retranslate article", "Translate article", "Retry failed jobs", "Open settings"],
  );

  const exact = matchPaletteCommands(commands, parsePaletteQuery("> translate"));
  assert.equal(exact[0]?.label, "Translate article");
  assert.equal(exact[1]?.label, "Retranslate article");

  // Unprefixed queries cap command hits at 3 so articles/tags stay visible.
  const capped = matchPaletteCommands(
    [
      { label: "A", keys: "foo" },
      { label: "B", keys: "foo" },
      { label: "C", keys: "foo" },
      { label: "D", keys: "foo" },
    ],
    parsePaletteQuery("foo"),
  );
  assert.equal(capped.length, 3);
});

test("findDirectTag prefers exact case-insensitive match over prefix match", () => {
  const tags: [string, number][] = [
    ["rust-async", 12],
    ["Rust", 3],
    ["ruby", 5],
  ];
  assert.deepEqual(findDirectTag(tags, "rust"), ["Rust", 3]);
  assert.deepEqual(findDirectTag(tags, "ru"), ["rust-async", 12]);
  assert.equal(findDirectTag(tags, "go"), undefined);
});

test("matchPaletteArticles matches title or fallback URL and stops at limit", () => {
  const articles = [
    { id: 1, title: "Intro to Rust", original_url: "https://a.test/1" },
    { id: 2, title: null, original_url: "https://rust-lang.org/guide" },
    { id: 3, title: "Rustonomicon", original_url: "https://a.test/3" },
  ];
  assert.deepEqual(
    matchPaletteArticles(articles, "rust", 2).map((a) => a.id),
    [1, 2],
  );
});
