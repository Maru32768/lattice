import { test } from "node:test";
import assert from "node:assert/strict";
import { findTerm, groupDue } from "./encounterMarks.ts";
import type { EncounterConcept, EncounterVocab } from "../api.ts";

test("a term is found at its first place standing alone, ignoring case", () => {
  assert.equal(findTerm("walrus and the WAL, then wal", "wal"), 15);
  assert.equal(findTerm("draft_wal wal2 xwal", "WAL"), -1, "not inside a longer word");
  assert.equal(findTerm("RaftはWALを使う", "WAL"), 5, "Japanese does not extend an English word");
  assert.equal(findTerm("PostgreSQLはログ先行書き込みを使う", "ログ先行書き込み"), 11, "a Japanese term anywhere");
  assert.equal(findTerm("written in C++.", "c++"), 11);
  assert.equal(findTerm("anything", ""), -1);
});

test("a term's place is in the text as written, when lowering a letter before it lengthens the text", () => {
  const text = "İ WAL";
  const at = findTerm(text, "WAL");
  assert.deepEqual([at, at + "WAL".length], [2, 5]);
  assert.ok(at + "WAL".length <= text.length);
});

const concept = (id: number, term: string, due: boolean): EncounterConcept => ({
  id,
  name: `C${id}`,
  term,
  definition: "",
  edge_cases: "",
  interval_days: 1,
  due,
});
const word = (id: number, term: string): EncounterVocab => ({ id, headword: term.toLowerCase(), term, meaning: "", definition: "", ipa: "", interval_days: 1 });

test("due concepts and words under one spelling are one group, concepts first, without the answered or the not due", () => {
  const e = {
    concepts: [concept(1, "Write skew", true), concept(2, "MVCC", false), concept(3, "WAL", true)],
    vocab: [word(7, "write skew"), word(8, "snapshot")],
  };
  const groups = groupDue(e, new Set());
  assert.deepEqual(
    groups.map((g) => [g.term, g.concepts.map((c) => c.id), g.vocab.map((v) => v.id)]),
    [
      ["Write skew", [1], [7]],
      ["WAL", [3], []],
      ["snapshot", [], [8]],
    ],
  );
  const after = groupDue(e, new Set(["c1", "v8"]));
  assert.deepEqual(
    after.map((g) => [g.term, g.concepts.length, g.vocab.length]),
    [
      ["WAL", 1, 0],
      ["write skew", 0, 1],
    ],
    "the word stays when only its concept was answered; concepts come before words",
  );
  assert.deepEqual(groupDue(e, new Set(["c1", "c3", "v7", "v8"])), []);
});
