// Run with `npm test` (Node strips the types natively).
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  autoTranslates,
  blockPieces,
  dropsGap,
  flipCandidate,
  needsTranslation,
  nothingToTranslate,
  shownTranslation,
  splitBackticks,
  translatedSentences,
  translationProgress,
} from "./mixed.ts";

const piece = (start: number, end: number, translation: string | null) => ({ start, end, translation });

test("blockPieces cuts a block at its translated sentences", () => {
  const text = "One. Two three. Four.";
  const units = [
    { source: "One.", translation: "一。" },
    { source: "Two three.", translation: "二三。" },
    { source: "Four.", translation: "四。" },
  ];
  assert.deepEqual(blockPieces({ text, translation: "一。二三。四。", units }), [
    piece(0, 4, "一。"),
    piece(4, 5, null),
    piece(5, 15, "二三。"),
    piece(15, 16, null),
    piece(16, 21, "四。"),
  ]);
  assert.deepEqual(
    blockPieces({ text, translation: "全体", units: [{ source: "Other wording.", translation: "x" }] }),
    [piece(0, 21, "全体")],
    "units of other text: one sentence",
  );
  assert.deepEqual(blockPieces({ text, translation: null }), [piece(0, 21, null)]);
});

test("translatedSentences: modes, and mixed alternates within a block as the Page view does", () => {
  const text = Array.from({ length: 10 }, (_, i) => `S${i}.`).join(" ");
  const pieces = blockPieces({ text, translation: "t", units: Array.from({ length: 10 }, (_, i) => ({ source: `S${i}.`, translation: `訳${i}` })) });
  const blocks = [{ id: 7, text, pieces }];
  assert.equal(translatedSentences(blocks, "original", 70, "u").size, 0);
  assert.equal(translatedSentences(blocks, "translated", 0, "u").size, 10);
  const half = translatedSentences(blocks, "mixed", 50, "u");
  assert.equal(half.size, 5);
  const sentenceIdx = pieces.flatMap((p, i) => (p.translation == null ? [] : [i]));
  const shown = sentenceIdx.map((i) => half.has(`7:${i}`));
  assert.ok(
    shown.every((v, i) => i === 0 || v !== shown[i - 1]),
    "half and half alternates",
  );
  assert.equal(translatedSentences([{ id: 1, text: "x", pieces: [piece(0, 1, null)] }], "mixed", 100, "u").size, 0, "untranslated blocks never flip");
});

test("translatedSentences keeps sentences with a word being learnt in English, by whole word", () => {
  const units = ["The quorum agreed.", "Quorums differ.", "A plain line here.", "Another plain line."].map((source, i) => ({ source, translation: `訳${i}` }));
  const text = units.map((u) => u.source).join(" ");
  const pieces = blockPieces({ text, translation: "t", units });
  const blocks = [{ id: 3, text, pieces }];
  const shown = (set: Set<string>) => pieces.flatMap((p, i) => (p.translation == null ? [] : [set.has(`3:${i}`)]));
  const picks = shown(translatedSentences(blocks, "mixed", 75, "u", { smart: true, keepWords: ["quorum"] }));
  assert.deepEqual(picks, [false, true, true, true], '"Quorums" is another word: only the first stays');
  assert.deepEqual(shown(translatedSentences(blocks, "bilingual", 0, "u")), [true, true, true, true], "対訳 has every translation");
});

test("flipCandidate: the longest word of seven letters or more, not code or a plain word", () => {
  assert.equal(flipCandidate("The consensus protocol tolerates partitions."), "partitions");
  assert.equal(flipCandidate("Run `deserialization` because everything works."), null, "code and plain words");
  assert.equal(flipCandidate("It is a fine day."), null, "short words");
  assert.equal(flipCandidate("Call foo_barbazqux or config.settings first, then idempotent retries."), "idempotent", "identifiers are no words");
});

test("dropsGap leaves out spaces only between two sentences shown translated", () => {
  const text = "One. Two. Three.";
  const pieces = blockPieces({ text, translation: "t", units: ["One.", "Two.", "Three."].map((source) => ({ source, translation: "訳。" })) });
  const shown = (on: number[]) => (i: number) => on.includes(i);
  assert.equal(dropsGap(text, pieces, 1, shown([0, 2])), true);
  assert.equal(dropsGap(text, pieces, 1, shown([0])), false, "the next sentence is English");
  assert.equal(dropsGap(text, pieces, 0, shown([0, 2])), false, "a sentence is never dropped");
});

test("shownTranslation spaces Latin ends only", () => {
  assert.deepEqual(["Done.", "終わり。"].map(shownTranslation), ["Done. ", "終わり。"]);
});

test("splitBackticks", () => {
  assert.deepEqual(splitBackticks("ログ（`WAL`）は"), [
    { code: false, v: "ログ（" },
    { code: true, v: "WAL" },
    { code: false, v: "）は" },
  ]);
});

test("picking 混在 or 訳文 starts a translation only when prose is untranslated and no job is on it", () => {
  const fresh = [
    { kind: "heading", translation: null },
    { kind: "paragraph", translation: null },
    { kind: "code", translation: null },
  ];
  const done = fresh.map((b) => ({ ...b, translation: b.kind === "code" ? null : "訳" }));
  assert.equal(autoTranslates("translated", fresh, undefined), true);
  assert.equal(autoTranslates("mixed", fresh, undefined), true);
  assert.equal(autoTranslates("original", fresh, undefined), false, "原文 needs no translation");
  assert.equal(autoTranslates("translated", done, undefined), false, "code blocks are never translated");
  assert.equal(autoTranslates("translated", fresh, { status: "pending" }), false, "queued, or waiting to retry");
  assert.equal(autoTranslates("translated", fresh, { status: "running" }), false);
  assert.equal(autoTranslates("translated", fresh, { status: "succeeded" }), false, "what is left is already in the target language");
  assert.equal(autoTranslates("translated", fresh, { status: "failed" }), true, "gave up earlier: picking again retries");
  assert.equal(autoTranslates("translated", [], undefined), false, "nothing extracted");
});

test("needsTranslation excludes target-language prose, translated blocks and code", () => {
  const b = (kind: string, text: string, translation: string | null = null) => ({ kind, text, translation });
  assert.equal(needsTranslation(b("heading", "GitHub Actionsによる自動化"), "en"), true, "Japanese with English identifiers");
  assert.equal(needsTranslation(b("paragraph", "npm install lattice"), "en"), false, "already English: the job skips it");
  assert.equal(needsTranslation(b("paragraph", "スナップショット分離", "Snapshot isolation"), "en"), false, "translated");
  assert.equal(needsTranslation(b("code", "SELECT 1;"), "ja"), false, "code is never translated");
});

test("translationProgress counts translated and eligible prose blocks", () => {
  const b = (kind: string, text: string, translation: string | null = null) => ({ kind, text, translation });
  const blocks = [
    b("heading", "MVCC", "MVCC"),
    b("paragraph", "Readers never block writers."),
    b("paragraph", "多版本并发控制让读写互不阻塞。"),
    b("paragraph", "すでに日本語の段落"),
    b("code", "SELECT 1;"),
  ];
  assert.deepEqual(translationProgress(blocks, "ja"), { done: 1, total: 3 }, "Chinese is left to translate; Japanese and code are not");
  assert.deepEqual(translationProgress([b("code", "RFC 8446 ...")], "ja"), { done: 0, total: 0 });
});

test("an article with nothing to translate says why", () => {
  const b = (kind: string, text: string, translation: string | null = null) => ({ kind, text, translation });
  assert.equal(nothingToTranslate([b("code", "Network Working Group   RFC 8446")], "ja"), "reader.noProse", "only <pre>");
  assert.equal(nothingToTranslate([b("paragraph", "npm install lattice")], "en"), "reader.alreadyInTarget");
  assert.equal(nothingToTranslate([b("paragraph", "Readers never block writers.")], "ja"), null, "something to translate");
  assert.equal(nothingToTranslate([b("paragraph", "MVCC", "MVCC")], "ja"), null, "already translated");
  assert.equal(nothingToTranslate([], "ja"), null, "not extracted yet");
});
