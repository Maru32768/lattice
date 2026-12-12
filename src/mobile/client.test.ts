import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import type { ArticleRow, ChatMessage, GroupRow, Sticky, StickyKind } from "../bindings";
import {
  type LocalOp,
  adoptToken,
  answeredIn,
  answeredInChat,
  askStateOf,
  disconnect,
  fragmentOf,
  inboxWaits,
  loadIndex,
  localAsks,
  newOpId,
  resultOf,
  retryAsk,
  settled,
  settledByPc,
  skipAskOnOrigin,
  submitAsk,
  withOps,
} from "./client.ts";
import { savableUrl } from "./urls.ts";
import { FIRST_VIEW, type ListView, importantUnread, isOldList, options, visibleArticles } from "./list.ts";
import { findLowered, isDue, metIn, nextInterval, textMatches, withEncounters } from "./learn.ts";
import type { ConceptRow, MobileVocab } from "../bindings";
import { NO_FACETS, NO_KEPT, keep, viewKey, type Facets } from "../library/library.ts";
import { articleInHash } from "./route.ts";
import { ALL, chatScopeLabel, listChat } from "./chatScope.ts";
import { translatorFor } from "../i18n/index.ts";

test("the token and the library come from the QR code's fragment only", () => {
  assert.deepEqual(fragmentOf("#t=abc&l=lib"), { token: "abc", library: "lib" });
  assert.deepEqual(fragmentOf("#t=abc"), { token: "abc", library: null });
  assert.equal(fragmentOf("#t="), null);
  assert.equal(fragmentOf(""), null);
  assert.equal(fragmentOf("#/a/12"), null);
});

test("an article's address is the article's id and nothing else", () => {
  assert.equal(articleInHash("#/a/12"), 12);
  for (const hash of ["", "#/", "#/a/", "#/a/12/x", "#/a/x", "#t=abc"]) {
    assert.equal(articleInHash(hash), null, hash);
  }
});

const row = (id: number, title: string | null, more: Partial<ArticleRow> = {}) =>
  ({
    id,
    title,
    original_url: `https://example.com/${id}`,
    domain: "example.com",
    read_status: "unread",
    favorite: false,
    tags: [],
    groups: [],
    feed_id: null,
    relevance: null,
    kind: "feed_inbox",
    study_site_id: null,
    saved_at: "2026-11-01T00:00:00Z",
    ...more,
  }) as ArticleRow;

test("a view lists by scope and by title or site, without regard to case", () => {
  const articles = [
    row(1, "Rust Notes"),
    row(2, "Go Notes", { read_status: "read" }),
    row(3, "Zig", { read_status: "read", favorite: true }),
    row(4, null, { domain: "other.org" }),
  ];
  const ids = (kind: "unread" | "all" | "favorites", query = "") => visibleArticles(articles, { ...FIRST_VIEW, scope: { kind }, query }).rows.map((a) => a.id);
  assert.deepEqual(ids("unread"), [1, 4]);
  assert.deepEqual(ids("all"), [1, 2, 3, 4]);
  assert.deepEqual(ids("favorites"), [3]);
  assert.deepEqual(ids("all", " NOTES "), [1, 2]);
  assert.deepEqual(ids("all", "other.org"), [4]);
  assert.deepEqual(ids("all", "example.com/3"), [], "a titled article is not found by its address");
  assert.deepEqual(ids("all", "example.com/4"), [4], "an untitled one shows its address, so it is");
  const named = [row(5, "Post", { feed_title: "Rust Blog" }), row(6, "Post", { site_name: "はてなブログ" })];
  const find = (q: string) => visibleArticles(named, { ...FIRST_VIEW, scope: { kind: "all" }, query: q }).rows.map((a) => a.id);
  assert.deepEqual(find("rust blog"), [5], "the site as the row names it");
  assert.deepEqual(find("はてな"), [6]);
});

test("the filter narrows as the PC's does, and counts what each choice would leave", () => {
  const articles = [
    row(1, "A", { feed_id: 1, tags: ["sql", "mvcc"] }),
    row(2, "B", { feed_id: 1, tags: ["sql"], read_status: "read" }),
    row(3, "C", { feed_id: 2, tags: ["css"], relevance: 2 }),
  ];
  const view = (facets: Partial<Facets>, kept = NO_KEPT): ListView => ({ ...FIRST_VIEW, scope: { kind: "all" }, facets: { ...NO_FACETS, ...facets }, kept });
  const ids = (v: ListView) => visibleArticles(articles, v).rows.map((a) => a.id);
  assert.deepEqual(ids(view({ feeds: [1] })), [1, 2]);
  assert.deepEqual(ids(view({ feeds: [1], tags: ["sql", "mvcc"] })), [1], "tags: all of them");
  assert.deepEqual(ids(view({ tags: ["mvcc", "css"], tagMode: "any" })), [1, 3]);
  assert.deepEqual(ids(view({ relevance: [null] })), [1, 2], "未判定 is a value of its own");
  const feeds = options("feeds", visibleArticles(articles, view({ feeds: [2] })).base, articles, view({ feeds: [2] }).facets);
  assert.deepEqual(
    feeds,
    [
      { v: 1, count: 2 },
      { v: 2, count: 1 },
    ],
    "a dimension's own choice does not narrow its counts",
  );
  const opened = { ...FIRST_VIEW, kept: keep(NO_KEPT, viewKey(FIRST_VIEW.scope, FIRST_VIEW.facets), 1) };
  const read = articles.map((a) => (a.id === 1 ? { ...a, read_status: "read" as const } : a));
  assert.deepEqual(
    visibleArticles(read, opened).rows.map((a) => a.id),
    [1, 3],
    "an article read from 未読 stays in it",
  );
});

const op = (id: string, kind: LocalOp["op"], at = 0, sent = true): LocalOp => ({ id, op: kind, at, sent });

test("a row shows this phone's operations in the order they were done", () => {
  const a = row(1, "A");
  const ops = [
    op("1", { kind: "set_read", article_id: 1, read: true }),
    op("2", { kind: "set_favorite", article_id: 1, favorite: true }),
    op("3", { kind: "set_read", article_id: 1, read: false }),
    op("4", { kind: "set_read", article_id: 2, read: true }),
    op("5", { kind: "save_url", url: "https://example.com/" }),
  ];
  assert.equal(withOps(a, ops.slice(0, 1)).read_status, "read");
  assert.equal(withOps(a, ops).read_status, "unread");
  assert.equal(withOps(a, ops).favorite, true);
  assert.equal(withOps(a, []), a, "nothing to do leaves the same object");
});

test("an operation leaves the phone once a list shows it, or when it has waited too long", () => {
  const day = 24 * 60 * 60 * 1000;
  const ids = (local: LocalOp[], applied: string[], now: number) => settled(local, applied, now).map((o) => o.id);
  const read = { kind: "set_read", article_id: 1, read: true } as const;
  const [shown, waiting, unsent] = [op("shown", read), op("waiting", read, 1000), op("unsent", read, 1000, false)];
  assert.deepEqual(ids([shown, waiting, unsent], ["shown"], 2000), ["waiting", "unsent"]);
  assert.deepEqual(ids([waiting, unsent], [], 59 * day), ["waiting", "unsent"]);
  assert.deepEqual(ids([waiting, unsent], [], 61 * day), [], "sent later, one could undo what changed on the PC since it applied");
});

test("the phone gives up on an operation before the PC forgets it applied it", () => {
  const core = readFileSync(new URL("../../crates/lattice-core/src/mobile.rs", import.meta.url), "utf8");
  const client = readFileSync(new URL("./client.ts", import.meta.url), "utf8");
  const pc = /KEEP_APPLIED_SECS: i64 = (\d+) \* 24/.exec(core);
  const phone = /KEEP_OPS_MS = (\d+) \* 24/.exec(client);
  assert.ok(pc && phone);
  assert.ok(Number(phone[1]) < Number(pc[1]));
});

test("only Lattice's own answer settles an operation", () => {
  const coded = '{"code":"mobile.badUrl","params":{}}';
  assert.deepEqual(resultOf(200, { status: "applied" }), { status: "done", queued: false });
  assert.deepEqual(resultOf(202, { status: "queued" }), { status: "done", queued: true });
  assert.deepEqual(resultOf(422, { error: coded }), { status: "rejected", error: coded });
  assert.deepEqual(resultOf(400, { error: coded }), { status: "rejected", error: coded });
  const waits: [number, unknown, string][] = [
    [200, null, "a captive portal's page"],
    [200, { status: "other" }, "not ours"],
    [403, { error: '{"code":"mobile.readOnly","params":{}}' }, "may be restarted with writes on"],
    [403, null, "a proxy's refusal"],
    [401, { error: "unauthorized" }, "the token may be replaced"],
    [413, null, "a proxy's limit"],
    [400, null, "a proxy's error page"],
    [422, { error: "plain text" }, "not in Lattice's form"],
    [500, { error: "internal error" }, "may pass"],
    [502, null, "the tunnel's PC is off"],
  ];
  for (const [status, body, why] of waits) {
    assert.deepEqual(resultOf(status, body), { status: "wait" }, why);
  }
});

test("an address must be one the PC can fetch, before it leaves the box", () => {
  for (const good of ["https://example.com/a", "http://example.com"]) {
    assert.ok(savableUrl(good), good);
  }
  for (const bad of ["example.com/a", "ftp://example.com", "javascript:alert(1)", "https://a b", "https://", `https://${"x".repeat(2048)}`]) {
    assert.ok(!savableUrl(bad), bad);
  }
});

test("an operation's id is what the server takes, without a secure context", () => {
  assert.match(newOpId(), /^[0-9a-f]{32}$/);
  assert.notEqual(newOpId(), newOpId());
});

test("a list says how old it is only when that matters", () => {
  assert.equal(isOldList(1000, 1_100_000), false);
  assert.equal(isOldList(1000, 1_121_000), true);
});

test("while one waits in the inbox, the next must follow it there", () => {
  const read = { kind: "set_read", article_id: 1, read: true } as const;
  const direct = op("direct", read);
  const queued = { ...op("queued", read), queued: true };
  assert.equal(inboxWaits([direct], new Set()), false);
  assert.equal(inboxWaits([direct, queued], new Set()), true);
  assert.equal(inboxWaits([direct, queued], new Set(["queued"])), false, "the PC has it: nothing to overtake");
});

test("the page and the server agree on the documents' format", () => {
  const core = readFileSync(new URL("../../crates/lattice-core/src/mobile.rs", import.meta.url), "utf8");
  const client = readFileSync(new URL("./client.ts", import.meta.url), "utf8");
  assert.equal(/pub const FORMAT: u32 = (\d+);/.exec(core)?.[1], /const FORMAT = (\d+);/.exec(client)?.[1]);
});

test("the PC's list settles only what the snapshot, made since, shows too", () => {
  const read = { kind: "set_read", article_id: 1, read: true } as const;
  const minute = 60 * 1000;
  const at = 1_000 * minute;
  const local = [op("shown", read, at), op("not shown", read, at)];
  const ids = (snapshotAt: number | null) => settledByPc(local, ["shown"], snapshotAt).map((o) => o.id);
  assert.deepEqual(ids(null), ["shown", "not shown"], "no snapshot at all");
  assert.deepEqual(ids((at - minute) / 1000), ["shown", "not shown"], "made before the operation");
  assert.deepEqual(ids((at + 3 * minute) / 1000), ["shown", "not shown"], "within the clocks' difference");
  assert.deepEqual(ids((at + 10 * minute) / 1000), ["not shown"]);
  const madeOffline = [{ ...op("shown", read, at), sentAt: at + 60 * minute }];
  assert.deepEqual(
    settledByPc(madeOffline, ["shown"], (at + 30 * minute) / 1000).map((o) => o.id),
    ["shown"],
    "made offline, sent after that snapshot: it is not in it",
  );
});

test("only Lattice's own word says how far a question has come", () => {
  const sticky = { id: 5 };
  assert.deepEqual(askStateOf(202, { status: "pending" }), { status: "pending" });
  assert.deepEqual(askStateOf(200, { status: "done", sticky }), { status: "done", sticky });
  assert.deepEqual(askStateOf(200, { status: "failed", error: "e" }), { status: "failed", error: "e" });
  const coded = JSON.stringify({ code: "mobile.asksFull", params: {} });
  for (const status of [400, 403, 404, 429]) {
    assert.deepEqual(askStateOf(status, { error: coded }), { status: "failed", error: coded }, String(status));
  }
  // A captive portal's page, a tunnel with the PC off, a proxy's refusal, the Worker's own 404.
  const notLattice: [number, unknown][] = [
    [200, null],
    [200, { status: "applied" }],
    [502, null],
    [403, { error: "forbidden" }],
    [404, { error: "not found" }],
    [200, { error: coded }],
  ];
  for (const [status, body] of notLattice) {
    assert.equal(askStateOf(status, body), null, `${status} ${JSON.stringify(body)}`);
  }
});

test("a sticky answers the question it was made by, and no other", () => {
  const sticky = (more: Partial<Sticky>): Sticky => ({
    id: 5,
    article_id: 1,
    block_id: 11,
    parent: null,
    origin: "text",
    kind: "detail",
    quote: "MVCC",
    quote_prefix: null,
    quote_suffix: null,
    messages: [{ id: 50, question: "", answer: "a", citations: [] }],
    ...more,
  });
  const passage = (kind: StickyKind = "detail", question = "") => ({
    error: "",
    ask: { type: "passage" as const, article_id: 1, block_id: 11, kind, quote: " MVCC ", quote_prefix: null, quote_suffix: null, question },
  });
  assert.equal(answeredIn([sticky({})], passage()), true, "the PC trims the passage");
  assert.equal(answeredIn([sticky({ kind: "term" })], passage()), false);
  assert.equal(answeredIn([sticky({ quote: "WAL" })], passage()), false);
  assert.equal(answeredIn([sticky({ origin: "answer" })], passage()), false);
  assert.equal(answeredIn([sticky({})], passage("question", "why?")), false);
  const asked = sticky({ kind: "question", messages: [{ id: 50, question: "why?", answer: "a", citations: [] }] });
  assert.equal(answeredIn([asked], passage("question", "why? ")), true);
  const lost = JSON.stringify({ code: "mobile.askLost" });
  const followUp = (sticky: number, question: string) => ({ error: lost, ask: { type: "follow_up" as const, sticky, question } });
  assert.equal(answeredIn([asked], followUp(5, "why?")), true);
  assert.equal(answeredIn([asked], followUp(5, "and then?")), false);
  assert.equal(answeredIn([asked], followUp(6, "why?")), false);
  const refused = JSON.stringify({ code: "llm.failed" });
  assert.equal(answeredIn([sticky({})], { ...passage(), error: refused }), false, "the PC's own failure stored nothing: an older sticky is not its answer");
  assert.equal(answeredIn([sticky({})], { ...passage(), error: undefined }), false, "still waiting");
  assert.equal(answeredIn([sticky({})], { ...passage(), error: "provider unavailable: down" }), false, "a provider's own words, not a code");
});

test("a chat question the PC forgot is answered when its thread has it", () => {
  const message = (thread_id: number, question: string) => ({ thread_id, question }) as ChatMessage;
  const lost = JSON.stringify({ code: "mobile.askLost" });
  const on = (question: string, error: string | undefined = lost) => ({ error, ask: { type: "chat_on" as const, thread_id: 3, question } });
  const thread = [message(3, "WALとは？"), message(3, "fsyncは？")];
  assert.equal(answeredInChat(thread, on("fsyncは？ ")), true);
  assert.equal(answeredInChat(thread, on("fsyncは？", "")), true, "never heard back: the PC may have it");
  assert.equal(answeredInChat(thread, on("MVCCは？")), false);
  assert.equal(answeredInChat([message(4, "fsyncは？")], on("fsyncは？")), false, "another thread's");
  assert.equal(answeredInChat(thread, on("fsyncは？", JSON.stringify({ code: "llm.failed" }))), false, "the PC's own failure stored nothing");
  assert.equal(answeredInChat(thread, { ...on("fsyncは？"), error: undefined }), false, "still waiting");
  assert.equal(answeredInChat(thread, on("fsyncは？", "provider failed: HTTP 500")), false, "a provider's own words, not a code");
  const first = { error: lost, ask: { type: "chat" as const, scope: ALL, question: "WALとは？" } };
  assert.equal(answeredInChat(thread, first), false, "a new chat's first question has no thread to look in");
});

test("a chat is titled by what it asks over", () => {
  const t = translatorFor("ja");
  const articles = [{ id: 1, title: "WALの話" }] as ArticleRow[];
  const groups = [{ id: 5, name: "DB班" }] as GroupRow[];
  assert.deepEqual(listChat({ kind: "group", id: 5 }), { kind: "filter", filter: { kind: "group", id: 5 } });
  assert.deepEqual(listChat({ kind: "unread" }), ALL, "a list that is no group asks the whole library");
  assert.equal(chatScopeLabel({ kind: "article", id: 1 }, articles, groups, t), "WALの話");
  assert.equal(chatScopeLabel({ kind: "article", id: 2 }, articles, groups, t), t("chatPane.thisArticle"));
  assert.equal(chatScopeLabel(listChat({ kind: "group", id: 5 }), articles, groups, t), "DB班");
  assert.equal(chatScopeLabel(ALL, articles, groups, t), t("common.allArticles"));
  assert.equal(chatScopeLabel({ kind: "filter", filter: { kind: "tag", name: "rust" } }, articles, groups, t), "rust");
  assert.equal(chatScopeLabel({ kind: "articles", ids: [1, 2] }, articles, groups, t), t("chatPane.allOpen", { n: 2 }));
});

test("the bottom bar's lists are what arrived, the library, and a study site's pages", () => {
  const articles = [
    row(1, "Arrived", { relevance: 5 }),
    row(2, "Kept", { kind: "library" }),
    row(3, "Old", { kind: "archived" }),
    row(4, "Chapter 1", { kind: "site_page", study_site_id: 9 }),
    row(5, "Elsewhere", { kind: "site_page", study_site_id: 8 }),
    row(6, "Unsited", { kind: "site_page", study_site_id: null }),
  ];
  const ids = (v: Partial<ListView>) => visibleArticles(articles, { ...FIRST_VIEW, scope: { kind: "all" }, ...v }).rows.map((a) => a.id);
  assert.deepEqual(ids({ tab: "inbox" }), [1]);
  assert.deepEqual(ids({ tab: "library" }), [2]);
  assert.deepEqual(ids({ tab: "sites", site: null }), [], "the sites themselves are listed, not pages");
  assert.deepEqual(
    ids({ tab: "sites", site: 9, scope: { kind: "unread" }, facets: { ...NO_FACETS, tags: ["x"] } }),
    [4],
    "a site's pages, whatever the library's filters",
  );
  assert.equal(importantUnread(articles, 4), 1);
  assert.equal(importantUnread(articles, 6), 0);
});

test("a row pulled into the library or the archive leaves its list at once", () => {
  const a = row(1, "Arrived");
  const op = (id: string, article_kind: "library" | "archived", at = 0): LocalOp => ({
    id,
    op: { kind: "set_kind", article_id: 1, article_kind },
    at,
    sent: false,
  });
  assert.equal(withOps(a, [op("a", "library")]).kind, "library");
  assert.equal(withOps(a, [op("a", "library"), op("b", "archived")]).kind, "archived", "the last one done wins");
  const view = { ...FIRST_VIEW, scope: { kind: "all" as const } };
  assert.deepEqual(visibleArticles([withOps(a, [op("a", "archived")])], view).rows, []);
});

const concept = (id: number, name: string, more: Partial<ConceptRow> = {}): ConceptRow => ({
  id,
  name,
  aliases: [],
  definition: `${name} is…`,
  edge_cases: "",
  source_refs: [],
  last_seen_at: null,
  interval_days: 1,
  encounters: 0,
  created_at: "",
  updated_at: "",
  ...more,
});
const word = (id: number, headword: string, forms: string[] = [], more: Partial<MobileVocab> = {}): MobileVocab => ({
  id,
  headword,
  forms: [headword, ...forms],
  meaning: "意味",
  definition: "",
  last_seen_at: null,
  interval_days: 1,
  encounters: 0,
  ...more,
});

test("the phone finds the notes and the due words an article names, as the PC does", () => {
  const now = 10 * 86_400;
  const text = "Raft elects a leader. The WAL keeps a quorum; Rafting is not Raft's word. Quorums again.";
  const concepts = [
    concept(1, "quorum"),
    concept(2, "Raft", { last_seen_at: now - 3600 }),
    concept(3, "Paxos"),
    concept(4, "Write-ahead log", { aliases: ["WAL"] }),
  ];
  const vocab = [word(10, "elect", ["elects"]), word(11, "keep", ["keeps"], { last_seen_at: now - 3600 }), word(12, "Elect", ["elected"])];
  const met = metIn(textMatches(text, concepts, vocab), concepts, vocab, now);
  assert.deepEqual(
    met.concepts.map((c) => [c.concept.id, c.term, c.due]),
    [
      [2, "Raft", false],
      [4, "WAL", true],
      [1, "quorum", true],
    ],
    "in the order they come, by a whole word, due or not",
  );
  assert.deepEqual(
    met.vocab.map((v) => [v.entry.id, v.term]),
    [[10, "elects"]],
    "only the due words, one per headword",
  );
  assert.ok(isDue(null, 365, 0));
  assert.ok(!isDue(0, 1, 86_399));
});

test("an encounter answered on the phone is no longer due before the list says so", () => {
  const ops: LocalOp[] = [
    { id: "a", op: { kind: "concept_encounter", concept_id: 1, recalled: true }, at: 5_000_000, sent: false },
    { id: "b", op: { kind: "vocab_encounter", entry_id: 10, recalled: false }, at: 6_000_000, sent: true },
  ];
  const got = withEncounters([concept(1, "Raft"), concept(2, "WAL")], [word(10, "elect")], ops);
  assert.deepEqual(
    got.concepts.map((c) => [c.last_seen_at, c.encounters]),
    [
      [5000, 1],
      [null, 0],
    ],
  );
  assert.equal(got.vocab[0].last_seen_at, 6000);
  assert.ok(!isDue(got.concepts[0].last_seen_at, 1, 5000));
});

test("an encounter answered on the phone moves the interval on as the PC will", () => {
  assert.deepEqual(
    [nextInterval(1, true), nextInterval(10, true), nextInterval(365, true), nextInterval(120, false), nextInterval(0, true)],
    [3, 14, 365, 1, 1],
  );
  const day = 86_400;
  const ops: LocalOp[] = [
    { id: "a", op: { kind: "vocab_encounter", entry_id: 10, recalled: true }, at: 0, sent: false },
    { id: "b", op: { kind: "vocab_encounter", entry_id: 10, recalled: true }, at: 3 * day * 1000, sent: false },
    { id: "c", op: { kind: "concept_encounter", concept_id: 1, recalled: false }, at: 0, sent: false },
  ];
  const got = withEncounters([concept(1, "Raft", { last_seen_at: -100 * day, interval_days: 60 })], [word(10, "elect")], ops);
  assert.deepEqual([got.vocab[0].interval_days, got.vocab[0].encounters], [7, 2]);
  assert.ok(!isDue(got.vocab[0].last_seen_at, got.vocab[0].interval_days, 4 * day), "recalled offline, not asked again the next day");
  assert.equal(got.concepts[0].interval_days, 1);
  assert.ok(isDue(got.concepts[0].last_seen_at, got.concepts[0].interval_days, day), "forgotten offline, asked again the next day");
});

test("a term is found in the lowered text as the PC finds it: an ASCII term as a whole word, Japanese anywhere", () => {
  const lower = "raftはwalを使う。rafting, _raft, raft2 and (raft).";
  assert.equal(findLowered(lower, "Raft"), 0);
  assert.equal(findLowered(lower, "WAL"), lower.indexOf("wal"));
  assert.equal(findLowered("rafting raft_ x-raft", "raft"), "rafting raft_ x-".length);
  assert.equal(findLowered("rafting", "raft"), -1);
  assert.equal(findLowered("分散合意の話", "合意"), 2);
  assert.equal(findLowered("anything", ""), -1);
});

test("the text is searched once; the encounters answered since only change what is due", () => {
  const now = 10 * 86_400;
  const concepts = [concept(1, "Raft")];
  const vocab = [word(10, "elect", ["elects"])];
  const matches = textMatches("Raft elects a leader.", concepts, vocab);
  assert.deepEqual([...matches.concepts.keys(), ...matches.vocab.keys()], [1, 10]);
  const ops: LocalOp[] = [{ id: "a", op: { kind: "vocab_encounter", entry_id: 10, recalled: true }, at: now * 1000, sent: false }];
  const after = withEncounters(concepts, vocab, ops);
  assert.equal(metIn(matches, concepts, vocab, now).vocab.length, 1);
  assert.equal(metIn(matches, after.concepts, after.vocab, now).vocab.length, 0, "answered on the phone: no longer due");
});

test("skipAskOnOrigin skips only a snapshot Worker whose remote PC is unreachable, never a direct PC origin", () => {
  assert.equal(skipAskOnOrigin({ remoteLive: false, originServesAi: false, liveReachable: false }), false, "same-origin direct PC");
  assert.equal(skipAskOnOrigin({ remoteLive: true, originServesAi: true, liveReachable: false }), false, "LAN PC with unreachable public_url");
  assert.equal(skipAskOnOrigin({ remoteLive: true, originServesAi: null, liveReachable: false }), false, "origin capability not yet observed");
  assert.equal(skipAskOnOrigin({ remoteLive: true, originServesAi: false, liveReachable: true }), false, "snapshot Worker with live PC reachable");
  assert.equal(skipAskOnOrigin({ remoteLive: true, originServesAi: false, liveReachable: false }), true, "snapshot Worker with PC offline");
});

function withMobileGlobals(origin: string, fn: (env: { storage: Map<string, string>; setFetch: (f: typeof fetch) => void }) => Promise<void>) {
  return async () => {
    const storage = new Map<string, string>();
    const prevStorage = globalThis.localStorage;
    const prevLocation = globalThis.location;
    const prevFetch = globalThis.fetch;
    Object.defineProperty(globalThis, "localStorage", {
      configurable: true,
      value: {
        getItem: (k: string) => storage.get(k) ?? null,
        setItem: (k: string, v: string) => void storage.set(k, v),
        removeItem: (k: string) => void storage.delete(k),
        clear: () => storage.clear(),
      },
    });
    Object.defineProperty(globalThis, "location", {
      configurable: true,
      value: { origin, href: `${origin}/`, pathname: "/", search: "", hash: "" },
    });
    const setFetch = (f: typeof fetch) => {
      globalThis.fetch = f;
    };
    try {
      await disconnect();
      await fn({ storage, setFetch });
    } finally {
      await disconnect();
      globalThis.fetch = prevFetch;
      if (prevLocation === undefined) {
        Reflect.deleteProperty(globalThis, "location");
      } else {
        Object.defineProperty(globalThis, "location", { configurable: true, value: prevLocation });
      }
      if (prevStorage === undefined) {
        Reflect.deleteProperty(globalThis, "localStorage");
      } else {
        Object.defineProperty(globalThis, "localStorage", { configurable: true, value: prevStorage });
      }
    }
  };
}

const sampleIndex = (overrides: Record<string, unknown> = {}) => ({
  format: 2,
  generated_at: 1,
  snapshot_at: null,
  ui_language: "ja",
  articles: [],
  groups: [],
  applied_ops: [],
  read_only: false,
  ai: true,
  live_url: null,
  ...overrides,
});

const flush = () => new Promise<void>((resolve) => setTimeout(resolve, 10));
const urlOf = (input: RequestInfo | URL) => (typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
const passageAsk = (quote: string, question: string) => ({
  type: "passage" as const,
  article_id: 1,
  block_id: 1,
  kind: "question" as const,
  quote,
  quote_prefix: null,
  quote_suffix: null,
  question,
});

test(
  "switching libraries while a probe is in flight never sends the old question with the new token",
  withMobileGlobals("https://worker.example", async ({ setFetch }) => {
    let releasePing!: () => void;
    const pingHeld = new Promise<void>((resolve) => {
      releasePing = resolve;
    });
    const posts: { url: string; auth: string | null }[] = [];
    let failFirstPing = true;
    setFetch(async (input, init) => {
      const url = urlOf(input);
      if (url.endsWith("/api/ping")) {
        if (failFirstPing) {
          failFirstPing = false;
          return new Response(null, { status: 503 });
        }
        await pingHeld;
        return new Response("ok", { status: 200 });
      }
      if (url === "api/index") {
        return Response.json(sampleIndex({ ai: false, live_url: "https://tunnel.example" }));
      }
      if (url.endsWith("api/asks")) {
        posts.push({ url, auth: new Headers(init?.headers).get("Authorization") });
        return Response.json({ status: "done", chat: { id: 1, thread_id: 1, question: "q", answer: "a", sources: [], mode: "full", created_at: "" } });
      }
      return new Response(null, { status: 404 });
    });

    adoptToken("https://worker.example/#t=tok-old&l=lib-old");
    await loadIndex();
    submitAsk(1, passageAsk("old quote", "old?"));
    await flush();
    // Switch to another library before the probe resolves.
    adoptToken("https://worker.example/#t=tok-new&l=lib-new");
    releasePing();
    await flush();

    assert.deepEqual(posts, [], "old ask must not POST after library switch");
    assert.deepEqual(localAsks(), []);
  }),
);

test(
  "a failed tunnel POST invalidates cached reachability so manual retry immediately re-probes",
  withMobileGlobals("https://worker.example", async ({ setFetch }) => {
    let pings = 0;
    let tunnelPosts = 0;
    setFetch((input) => {
      const url = urlOf(input);
      if (url === "https://tunnel.example/api/ping") {
        pings += 1;
        return Promise.resolve(new Response(null, { status: 200 }));
      }
      if (url === "api/index" || url === "https://tunnel.example/api/index") {
        return Promise.resolve(Response.json(sampleIndex({ ai: url.startsWith("https://tunnel"), live_url: "https://tunnel.example" })));
      }
      if (url === "https://tunnel.example/api/asks") {
        tunnelPosts += 1;
        if (tunnelPosts === 1) {
          return Promise.reject(new TypeError("network down"));
        }
        return Promise.resolve(
          Response.json({ status: "done", sticky: { id: 1, article_id: 1, block_id: 1, origin: "text", kind: "question", quote: "q", messages: [] } }),
        );
      }
      return Promise.resolve(new Response(null, { status: 404 }));
    });

    adoptToken("https://worker.example/#t=tok&l=lib1");
    await loadIndex();
    const pingsBeforeAsk = pings;

    const id = submitAsk(1, passageAsk("q", "q?"));
    await flush();
    assert.equal(localAsks()[0]?.error, "", "network error records failure without PC reply");

    retryAsk(id);
    await flush();
    assert.equal(pings, pingsBeforeAsk + 1, "manual retry must re-probe immediately after tunnel failure");
    assert.equal(tunnelPosts, 2);
    assert.deepEqual(localAsks(), [], "retried ask settles once tunnel responds");
  }),
);

test(
  "direct LAN access falls back to own origin when the saved tunnel drops, even after a tunnel-served reload",
  withMobileGlobals("http://192.168.1.5:4173", async ({ setFetch }) => {
    let tunnelUp = true;
    const lanPosts: string[] = [];
    setFetch((input) => {
      const url = urlOf(input);
      if (url === "https://tunnel.example/api/ping") {
        return Promise.resolve(new Response(null, { status: tunnelUp ? 200 : 503 }));
      }
      if (url === "api/index" || url === "https://tunnel.example/api/index") {
        return Promise.resolve(Response.json(sampleIndex({ ai: true, live_url: "https://tunnel.example" })));
      }
      if (url === "https://tunnel.example/api/asks") {
        return Promise.reject(new TypeError("tunnel down"));
      }
      if (url === "api/asks") {
        lanPosts.push(url);
        return Promise.resolve(
          Response.json({ status: "done", sticky: { id: 1, article_id: 1, block_id: 1, origin: "text", kind: "question", quote: "q", messages: [] } }),
        );
      }
      return Promise.resolve(new Response(null, { status: 404 }));
    });

    adoptToken("http://192.168.1.5:4173/#t=tok&l=lib1");
    await loadIndex();
    // Simulate a second load whose index comes from the tunnel (fromLive = true).
    await loadIndex();
    // Tunnel now drops; sending an ask must still reach the direct LAN origin.
    tunnelUp = false;
    submitAsk(1, passageAsk("q", "LAN?"));
    await flush();

    assert.deepEqual(lanPosts, ["api/asks"]);
    assert.deepEqual(localAsks(), []);
  }),
);

test(
  "loadIndex clears a previously saved tunnel URL once the origin index stops advertising a remote live_url",
  withMobileGlobals("http://192.168.1.5:4173", async ({ storage, setFetch }) => {
    let advertiseRemote = true;
    let tunnelPings = 0;
    setFetch((input) => {
      const url = urlOf(input);
      if (url === "https://tunnel.example/api/ping") {
        tunnelPings += 1;
        return Promise.resolve(new Response(null, { status: 503 }));
      }
      if (url === "api/index") {
        return Promise.resolve(Response.json(sampleIndex({ ai: true, live_url: advertiseRemote ? "https://tunnel.example" : "http://192.168.1.5:4173" })));
      }
      if (url === "api/asks") {
        return Promise.resolve(
          Response.json({ status: "done", sticky: { id: 1, article_id: 1, block_id: 1, origin: "text", kind: "question", quote: "q", messages: [] } }),
        );
      }
      return Promise.resolve(new Response(null, { status: 404 }));
    });

    adoptToken("http://192.168.1.5:4173/#t=tok&l=lib1");
    await loadIndex();
    assert.equal(storage.get("lattice.mobile.live"), "https://tunnel.example");

    advertiseRemote = false;
    await loadIndex();
    assert.equal(storage.get("lattice.mobile.live"), undefined, "withdrawn remote live_url must be removed from storage");

    const pingsAfterClear = tunnelPings;
    submitAsk(1, passageAsk("q", "local?"));
    await flush();
    assert.equal(tunnelPings, pingsAfterClear, "must not ping cleared tunnel URL on subsequent asks");
  }),
);
