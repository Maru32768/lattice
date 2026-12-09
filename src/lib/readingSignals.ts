/**
 * Pure reading-completion and flip-signal decisions shared between desktop Reader and mobile
 * (design-review §44 D7).
 */
export interface KnownWordHit {
  id: number;
  surface: string;
}

export interface FlipSignal {
  surface: string;
  sentence: string;
}

/** True when the article fits in one viewport or has reached the 90% end-of-article check zone. */
export function hasReachedReadingEnd(scrollTop: number, clientHeight: number, scrollHeight: number): boolean {
  if (clientHeight <= 0) {
    return false;
  }
  const fits = scrollHeight <= clientHeight + 2;
  return fits || scrollTop + clientHeight >= scrollHeight * 0.9;
}

/**
 * True when an article that fits is shown, or the reader has scrolled through at least half of
 * the scrollable height and reached 85% of the document.
 */
export function hasReadThrough(scrollTop: number, readFrom: number, clientHeight: number, scrollHeight: number): boolean {
  if (clientHeight <= 0) {
    return false;
  }
  if (scrollHeight <= clientHeight + 2) {
    return true;
  }
  return scrollTop + clientHeight >= scrollHeight * 0.85 && scrollTop - readFrom >= (scrollHeight - clientHeight) / 2;
}

/**
 * Chooses which words to signal when English sentences are flipped to their translation:
 * every saved word in the flipped sentences is signalled; an unknown candidate is added only when
 * none is saved (and at most one longest candidate across a whole-block flip, skipped if the block
 * itself already contains a saved word).
 */
export function planFlipSignals({
  sentences,
  blockText,
  whole,
  findKnown,
  pickCandidate,
}: {
  sentences: readonly string[];
  blockText: string;
  whole: boolean;
  findKnown: (text: string) => KnownWordHit[];
  pickCandidate: (sentence: string) => string | null;
}): { signals: FlipSignal[]; knownWordIds: number[] } {
  const turned = sentences.map((sentence) => ({ sentence, known: findKnown(sentence) }));
  const knownWordIds = turned.flatMap((s) => s.known.map((k) => k.id));
  const signals: FlipSignal[] = turned.flatMap((s) => s.known.map((k) => ({ surface: k.surface, sentence: s.sentence })));

  if (signals.length === 0 && !(whole && findKnown(blockText).length > 0)) {
    let best: FlipSignal | null = null;
    for (const { sentence } of turned) {
      const surface = pickCandidate(sentence);
      if (surface != null && (best == null || surface.length > best.surface.length)) {
        best = { surface, sentence };
      }
    }
    if (best) {
      signals.push(best);
    }
  }

  return { signals, knownWordIds };
}

/**
 * Selects learning-stage vocab IDs that appeared in English and were never flipped during the session.
 */
export function selectCleanReadWordIds<E extends { id: number }>({
  english,
  mode,
  shownEnglishText,
  learningVocab,
  flippedWordIds,
  appearsIn,
}: {
  english: boolean;
  mode: "original" | "mixed" | "bilingual" | "translated";
  shownEnglishText: string;
  learningVocab: readonly E[];
  flippedWordIds: ReadonlySet<number>;
  appearsIn: (entry: E, text: string) => boolean;
}): number[] {
  if (!english || (mode !== "original" && mode !== "mixed")) {
    return [];
  }
  return learningVocab.filter((e) => !flippedWordIds.has(e.id) && appearsIn(e, shownEnglishText)).map((e) => e.id);
}
