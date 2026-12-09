import { test } from "node:test";
import assert from "node:assert/strict";
import { hasReachedReadingEnd, hasReadThrough, planFlipSignals, selectCleanReadWordIds } from "./readingSignals.ts";

test("hasReachedReadingEnd and hasReadThrough handle fitting, partial, and scrolled-through documents", () => {
  assert.equal(hasReachedReadingEnd(0, 0, 1000), false);
  assert.equal(hasReadThrough(0, 0, 0, 1000), false);

  // Fits in one viewport
  assert.equal(hasReachedReadingEnd(0, 600, 602), true);
  assert.equal(hasReadThrough(0, 0, 600, 602), true);

  // Scrolled halfway only -> neither end nor readThrough
  assert.equal(hasReachedReadingEnd(400, 500, 2000), false);
  assert.equal(hasReadThrough(400, 0, 500, 2000), false);

  // Jumped directly to the end from a kept place near the end -> atEnd true, readThrough false
  assert.equal(hasReachedReadingEnd(1350, 500, 2000), true);
  assert.equal(hasReadThrough(1350, 1200, 500, 2000), false);

  // Read from top through at least half the scrollable range and past 85%
  assert.equal(hasReadThrough(1200, 0, 500, 2000), true);
});

test("planFlipSignals prefers saved words and picks at most one longest unknown candidate when none match", () => {
  const vocab = new Map([
    ["quorum", 1],
    ["linearizability", 2],
  ]);
  const findKnown = (text: string) => [...vocab.entries()].filter(([word]) => text.toLowerCase().includes(word)).map(([surface, id]) => ({ id, surface }));
  const pickCandidate = (sentence: string) => {
    const words = sentence.match(/[A-Za-z]{6,}/g) ?? [];
    return words.sort((a, b) => b.length - a.length)[0] ?? null;
  };

  // Saved words present -> signal all saved words, skip unknown candidates
  const knownRes = planFlipSignals({
    sentences: ["A quorum read ensures linearizability."],
    blockText: "A quorum read ensures linearizability.",
    whole: false,
    findKnown,
    pickCandidate,
  });
  assert.deepEqual(knownRes.knownWordIds, [1, 2]);
  assert.deepEqual(
    knownRes.signals.map((s) => s.surface),
    ["quorum", "linearizability"],
  );

  // No saved words across multiple sentences -> pick single longest unknown candidate
  const unknownRes = planFlipSignals({
    sentences: ["The replicas diverge quickly.", "Snapshots require compaction."],
    blockText: "The replicas diverge quickly. Snapshots require compaction.",
    whole: true,
    findKnown,
    pickCandidate,
  });
  assert.deepEqual(unknownRes.knownWordIds, []);
  assert.deepEqual(unknownRes.signals, [{ surface: "compaction", sentence: "Snapshots require compaction." }]);

  // Whole-block flip where another sentence in the block already holds a saved word -> do not add unknown candidate
  const guardedRes = planFlipSignals({
    sentences: ["Snapshots require compaction."],
    blockText: "A quorum read happens here. Snapshots require compaction.",
    whole: true,
    findKnown,
    pickCandidate,
  });
  assert.deepEqual(guardedRes.signals, []);
});

test("selectCleanReadWordIds returns only unflipped learning words shown in English under original/mixed modes", () => {
  const learningVocab = [
    { id: 1, form: "quorum" },
    { id: 2, form: "snapshot" },
    { id: 3, form: "absent" },
  ];
  const appearsIn = (e: { form: string }, text: string) => text.includes(e.form);

  assert.deepEqual(
    selectCleanReadWordIds({
      english: true,
      mode: "mixed",
      shownEnglishText: "quorum and snapshot",
      learningVocab,
      flippedWordIds: new Set([1]),
      appearsIn,
    }),
    [2],
  );

  assert.deepEqual(
    selectCleanReadWordIds({
      english: true,
      mode: "translated",
      shownEnglishText: "quorum and snapshot",
      learningVocab,
      flippedWordIds: new Set(),
      appearsIn,
    }),
    [],
  );

  assert.deepEqual(
    selectCleanReadWordIds({
      english: false,
      mode: "original",
      shownEnglishText: "quorum and snapshot",
      learningVocab,
      flippedWordIds: new Set(),
      appearsIn,
    }),
    [],
  );
});
