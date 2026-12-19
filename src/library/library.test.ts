import { test } from "node:test";
import assert from "node:assert/strict";
import type { ArticleRow, FeedRow } from "../api.ts";
import { translatorFor } from "../i18n/index.ts";
import {
  NO_FACETS,
  NO_KEPT,
  countBy,
  facetBase,
  followThreshold,
  goneKeys,
  goneSince,
  inScope,
  isFacets,
  keep,
  listed,
  matches,
  placeGone,
  placeReady,
  scopeKey,
  scopeLabel,
  tagSections,
  toFilter,
  toggle,
  valueLabel,
  viewKey,
  withoutGone,
  type DrawerPlace,
  type Facets,
  type Scope,
} from "./library.ts";

const NOW = Date.parse("2026-10-17T12:00:00Z");
const row = (id: number, p: Partial<ArticleRow> = {}): ArticleRow => ({
  id,
  original_url: `https://x.dev/${id}`,
  canonical_url: null,
  domain: "x.dev",
  title: `T${id}`,
  author: null,
  site_name: null,
  published_at: null,
  language: null,
  saved_at: "2026-10-16T00:00:00.000Z",
  fetch_status: "ok",
  extraction_status: "ok",
  last_error: null,
  read_status: "unread",
  favorite: false,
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
  translate_manual: false,
  auto_title: null,
  kind: "library",
  study_site_id: null,
  ...p,
});
const all = [
  row(1, { tags: ["postgres", "mvcc"], feed_id: 7, feed_title: "Planet PostgreSQL", groups: [1, 2] }),
  row(2, { tags: ["postgres"], read_status: "read", favorite: true, saved_at: "2026-09-01T00:00:00.000Z", groups: [2] }),
  row(3, { tags: ["ebpf"], feed_id: 7, feed_title: "Planet PostgreSQL", thin: true }),
  row(4, { tags: ["mvcc"], extraction_status: "failed" }),
];
const ids = (rows: ArticleRow[]) => rows.map((a) => a.id);
const f = (p: Partial<Facets>): Facets => ({ ...NO_FACETS, ...p });

const [ja, en] = [translatorFor("ja"), translatorFor("en")];
const groups = [
  { id: 1, name: "卒論", created_at: "", count: 1, description: null },
  { id: 2, name: "Paper", created_at: "", count: 2, description: null },
  { id: 3, name: "Empty", created_at: "", count: 0, description: null },
];

test("scopes: recent is the last 7 days; feed null is 手動追加", () => {
  assert.deepEqual(ids(all.filter((a) => inScope(a, { kind: "recent" }, NOW))), [1, 3, 4]);
  assert.deepEqual(ids(all.filter((a) => inScope(a, { kind: "feed", id: null }, NOW))), [2, 4]);
  assert.deepEqual(ids(all.filter((a) => inScope(a, { kind: "favorites" }, NOW))), [2]);
  assert.deepEqual(ids(all.filter((a) => inScope(a, { kind: "group", id: 2 }, NOW))), [1, 2]);
  assert.deepEqual(ids(all.filter((a) => inScope(a, { kind: "group", id: 3 }, NOW))), []);
});

test("groups: a scope by id and a facet dimension (OR within, AND with the others), labelled by name", () => {
  assert.deepEqual(ids(all.filter((a) => matches(a, f({ groups: [1, 3] })))), [1]);
  assert.deepEqual(ids(all.filter((a) => matches(a, f({ groups: [2], state: ["read"] })))), [2]);
  assert.deepEqual(
    [...countBy(all, "groups")],
    [
      [1, 1],
      [2, 2],
    ],
  );
  assert.equal(scopeLabel({ kind: "group", id: 1 }, all, groups, ja), "卒論");
  assert.equal(scopeLabel({ kind: "group", id: 3 }, all, groups, en), "Empty", "an empty group still has its name");
  assert.equal(valueLabel("groups", 2, all, groups, en), "Paper");
  assert.deepEqual(toFilter({ kind: "group", id: 2 }), { kind: "group", id: 2 });
});

test("importance: 重要 keeps scores at or above its minimum, the facet has 未判定, and both reach the backend as is", () => {
  const rated = [row(1, { relevance: 5 }), row(2, { relevance: 4, relevance_stale: true }), row(3, { relevance: 3 }), row(4)];
  assert.deepEqual(ids(rated.filter((a) => inScope(a, { kind: "important", min: 4 }, NOW))), [1, 2], "stale scores still count");
  assert.deepEqual(ids(rated.filter((a) => inScope(a, { kind: "important", min: 5 }, NOW))), [1]);
  assert.deepEqual(ids(rated.filter((a) => matches(a, f({ relevance: [3, null] })))), [3, 4]);
  assert.deepEqual(toFilter({ kind: "important", min: 4 }), { kind: "important", min: 4 });
  assert.equal(valueLabel("relevance", 5, rated, [], ja), "必読");
  assert.equal(valueLabel("relevance", null, rated, [], en), "Not rated");
});

test("facets: AND across dimensions, OR within, tags by tagMode", () => {
  assert.deepEqual(ids(all.filter((a) => matches(a, f({ tags: ["postgres", "mvcc"] })))), [1]);
  assert.deepEqual(ids(all.filter((a) => matches(a, f({ tags: ["postgres", "mvcc"], tagMode: "any" })))), [1, 2, 4]);
  assert.deepEqual(ids(all.filter((a) => matches(a, f({ feeds: [7, null], state: ["unread"] })))), [1, 3, 4]);
  assert.deepEqual(ids(all.filter((a) => matches(a, f({ tags: ["postgres"], state: ["read"] })))), [2]);
  assert.deepEqual(ids(all.filter((a) => matches(a, f({ state: ["issue"] })))), [3, 4]);
  assert.deepEqual(toggle(toggle(NO_FACETS, "feeds", 7), "feeds", 7).feeds, []);
});

test("popover counts: own dimension removed, except tags in all mode", () => {
  const feeds = facetBase(all, f({ feeds: [7] }), "feeds");
  assert.deepEqual(
    [...countBy(feeds, "feeds")],
    [
      [7, 2],
      [null, 2],
    ],
  );
  const tags = countBy(facetBase(all, f({ tags: ["postgres"] }), "tags"), "tags");
  assert.deepEqual(
    [...tags],
    [
      ["postgres", 2],
      ["mvcc", 1],
    ],
  );
  const any = countBy(facetBase(all, f({ tags: ["postgres"], tagMode: "any" }), "tags"), "tags");
  assert.equal(any.get("ebpf"), 1);
});

test("the tag filter lists every tag in the set by count, and a search the tags in the set before those outside it", () => {
  const counts = new Map([
    ["rust", 3],
    ["rustls", 5],
    ["trust", 9],
    ["wal", 2],
    ["Rust-Async", 0],
    ["crust", 0],
  ]);
  const tags = [...counts.keys()];
  const shape = (q: string) => tagSections(tags, counts, q, ja).map((s) => [s.label, s.note, s.options.map((o) => o.key)]);
  assert.deepEqual(shape(""), [["この集合に含まれる", "件数", ["trust", "rustls", "rust", "wal"]]], "no tag left out, none outside the set");
  assert.deepEqual(
    shape("RUST"),
    [
      ["この集合に含まれる", "前方一致 → 部分一致", ["rustls", "rust", "trust"]],
      ["集合外(選ぶと0件)", "2", ["Rust-Async", "crust"]],
    ],
    "those starting so first, by count, then the rest",
  );
});

test("labels and backend filters", () => {
  assert.equal(valueLabel("feeds", 7, all, groups, ja), "Planet PostgreSQL");
  assert.equal(valueLabel("feeds", null, all, groups, ja), "手動追加");
  assert.equal(valueLabel("feeds", 99, all, groups, en), "Deleted feed", "a facet value left after its feed was deleted");
  const feed = { id: 99, url: "https://example.org/feed", title: "Example", custom_title: null };
  assert.equal(scopeLabel({ kind: "feed", id: 99 }, all, groups, en, [], [feed as FeedRow]), "Example", "a feed with no articles yet");
  assert.deepEqual(toFilter({ kind: "recent" }), { kind: "all" });
  assert.deepEqual(toFilter({ kind: "feed", id: null }), { kind: "feed", id: null });
});

test("kept: an article read while listed stays in that view only", () => {
  const unread = { kind: "unread" } as const;
  const state = f({ state: ["unread"] });
  const read1 = all.map((a): ArticleRow => (a.id === 1 ? { ...a, read_status: "read" } : a));
  assert.deepEqual(ids(listed(read1, unread, NO_FACETS, NOW, NO_KEPT).shown), [3, 4]);
  const k = keep(NO_KEPT, viewKey(unread, NO_FACETS), 1);
  assert.deepEqual(ids(listed(read1, unread, NO_FACETS, NOW, k).shown), [1, 3, 4]);
  assert.deepEqual(ids(listed(read1, unread, NO_FACETS, NOW, k).scoped), [1, 3, 4]);
  assert.deepEqual(ids(listed(read1, unread, f({ tags: ["ebpf"] }), NOW, k).shown), [3], "another facet drops it");
  assert.deepEqual(ids(listed(read1, { kind: "all" }, state, NOW, k).shown), [3, 4], "another scope drops it");
  const k2 = keep(NO_KEPT, viewKey({ kind: "all" }, state), 1);
  assert.deepEqual(ids(listed(read1, { kind: "all" }, state, NOW, k2).shown), [1, 3, 4], "状態=未読 keeps it too");
  assert.deepEqual([...keep(k, viewKey(unread, NO_FACETS), 3).ids], [1, 3]);
  assert.deepEqual([...keep(k, viewKey(unread, state), 3).ids], [3], "keeping in a new view starts over");
});

test("a feed folder scope holds its feeds' articles and is named after the folder", () => {
  const rows = [row(1, { feed_id: 7, folder_id: 3 }), row(2, { feed_id: 8, folder_id: null }), row(3)];
  assert.deepEqual(ids(rows.filter((a) => inScope(a, { kind: "folder", id: 3 }, NOW))), [1]);
  assert.equal(scopeLabel({ kind: "folder", id: 3 }, rows, [], ja, [{ id: 3, name: "TechFeed", feeds: 1 }]), "TechFeed");
  assert.equal(scopeLabel({ kind: "folder", id: 9 }, rows, [], en), "Folder", "a folder deleted meanwhile");
  assert.deepEqual(toFilter({ kind: "folder", id: 3 }), { kind: "folder", id: 3 });
});

test("each scope keeps its facets under a key of its own; 重要 under one whatever its minimum", () => {
  assert.equal(scopeKey({ kind: "important", min: 4 }), scopeKey({ kind: "important", min: 2 }));
  assert.notEqual(scopeKey({ kind: "feed", id: 1 }), scopeKey({ kind: "feed", id: 2 }));
});

test("stored facets: the shape of facets passes, anything else does not", () => {
  assert.ok(isFacets(JSON.parse(JSON.stringify(NO_FACETS))));
  assert.ok(isFacets(JSON.parse(JSON.stringify(f({ tags: ["rust"], tagMode: "any", feeds: [null] })))));
  const { state: _, ...noState } = NO_FACETS;
  for (const bad of [null, undefined, 3, "facets", [], {}, noState, f({ tags: "rust" as unknown as string[] }), { ...NO_FACETS, tagMode: "some" }]) {
    assert.equal(isFacets(bad), false, JSON.stringify(bad));
  }
});

test("goneSince reports only deletions within each list, even when ids overlap", () => {
  const before = { group: new Set([1, 2]), feed: new Set([1, 3]), folder: new Set([2]) };
  const now = { group: new Set([1, 3]), feed: new Set([2, 3]), folder: new Set([1]) };
  assert.deepEqual(goneSince(before, now), { group: new Set([2]), feed: new Set([1]), folder: new Set([2]) });
  assert.equal(goneSince(before, before), null);
  assert.equal(goneSince(before, { ...before, folder: new Set([2, 3]) }), null);
});

test("deleted groups and feeds leave the facets; 手動追加 and facets naming none stay as they are", () => {
  const gone = { group: new Set([2]), feed: new Set([5]), folder: new Set([7]) };
  assert.deepEqual(withoutGone(f({ groups: [1, 2], feeds: [5, null, 6], tags: ["rust"] }), gone), f({ groups: [1], feeds: [null, 6], tags: ["rust"] }));
  const untouched = f({ groups: [1], feeds: [null] });
  assert.equal(withoutGone(untouched, gone), untouched);
  assert.deepEqual(
    [...goneKeys(gone)].sort(),
    [scopeKey({ kind: "feed", id: 5 }), scopeKey({ kind: "folder", id: 7 }), scopeKey({ kind: "group", id: 2 })].sort(),
  );
});

test("the 重要 chip's range follows the threshold; other importance filters stay", () => {
  const chip = { ...NO_FACETS, relevance: [4, 5] };
  assert.deepEqual(followThreshold(chip, 5).relevance, [5]);
  assert.deepEqual(followThreshold(chip, 3).relevance, [3, 4, 5]);
  assert.equal(followThreshold(chip, 4), chip, "unchanged under its own threshold");
  const picked = { ...NO_FACETS, relevance: [2, null] };
  assert.equal(followThreshold(picked, 5), picked);
  assert.equal(followThreshold(chip, null), chip);
});

test("placeGone finds a place whose list or study site was deleted, and leaves the rest", () => {
  const live = { group: new Set([1]), feed: new Set([2]), folder: new Set([3]), site: new Set([4]) };
  const at = (scope: Scope, level: DrawerPlace["level"] = "items", site: number | null = null): DrawerPlace => ({ scope, level, site });
  assert.equal(placeGone(at({ kind: "all" }), live), false);
  assert.equal(placeGone(at({ kind: "kind", article_kind: "feed_inbox" }), live), false);
  assert.equal(placeGone(at({ kind: "feed", id: null }), live), false, "手動追加 is no feed row");
  assert.equal(placeGone(at({ kind: "group", id: 1 }), live), false);
  assert.equal(placeGone(at({ kind: "group", id: 9 }), live), true);
  assert.equal(placeGone(at({ kind: "feed", id: 9 }), live), true);
  assert.equal(placeGone(at({ kind: "folder", id: 9 }), live), true);
  assert.equal(placeGone(at({ kind: "study_site", id: 9 }), live), true);
  assert.equal(placeGone(at({ kind: "all" }, "sites", 4), live), false);
  assert.equal(placeGone(at({ kind: "all" }, "sites", 9), live), true);
  assert.equal(placeGone(at({ kind: "all" }, "sites"), live), false, "every site");
});

test("placeReady waits for the collection a saved place names, not the others", () => {
  const none = { group: false, feed: false, folder: false, site: false };
  const at = (scope: Scope, level: DrawerPlace["level"] = "items", site: number | null = null): DrawerPlace => ({ scope, level, site });
  assert.equal(placeReady(at({ kind: "all" }), none), true);
  assert.equal(placeReady(at({ kind: "feed", id: null }), none), true);
  assert.equal(placeReady(at({ kind: "group", id: 1 }), none), false);
  assert.equal(placeReady(at({ kind: "group", id: 1 }), { ...none, group: true }), true);
  assert.equal(placeReady(at({ kind: "all" }, "sites", 4), none), false);
  assert.equal(placeReady(at({ kind: "all" }, "sites", 4), { ...none, site: true }), true);
  assert.equal(placeReady(at({ kind: "study_site", id: 4 }), { ...none, feed: true }), false);
});
