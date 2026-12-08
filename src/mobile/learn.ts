// The phone's encounter review (design-review §43), done without the PC: the list carries the notes and the words being
// learnt, and an answer goes back as an operation.
import type { ConceptRow, MobileVocab } from "../bindings";
import { findTerm } from "../reader/encounterMarks.ts";
import type { LocalOp } from "./client.ts";

const DAY = 86_400;

/** As `encounters::is_due`: never met, or met at least its interval ago. */
export const isDue = (lastSeenAt: number | null, intervalDays: number, now: number) => lastSeenAt == null || now - lastSeenAt >= intervalDays * DAY;

/** The notes and words as the encounters sent from this phone, not yet in a list, leave them: met at once. */
export function withEncounters(concepts: ConceptRow[], vocab: MobileVocab[], local: LocalOp[]): { concepts: ConceptRow[]; vocab: MobileVocab[] } {
  const met = new Map<string, number>();
  for (const { op, at } of local) {
    if (op.kind === "concept_encounter") {
      met.set(`c${op.concept_id}`, Math.floor(at / 1000));
    } else if (op.kind === "vocab_encounter") {
      met.set(`v${op.entry_id}`, Math.floor(at / 1000));
    }
  }
  const seen = <T extends { id: number; last_seen_at: number | null; encounters: number }>(row: T, key: string): T => {
    const at = met.get(key);
    return at == null ? row : { ...row, last_seen_at: at, encounters: row.encounters + 1 };
  };
  return { concepts: concepts.map((c) => seen(c, `c${c.id}`)), vocab: vocab.map((v) => seen(v, `v${v.id}`)) };
}

export interface MetConcept {
  concept: ConceptRow;
  /** The name or alias it was found by. */
  term: string;
  due: boolean;
}

export interface MetWord {
  entry: MobileVocab;
  term: string;
}

/** The first of `terms` in `text`, as the backend's `find_in_text` takes it. */
function firstOf(text: string, terms: string[]): { at: number; term: string } | null {
  let best: { at: number; term: string } | null = null;
  for (const term of terms) {
    const at = findTerm(text, term);
    if (at >= 0 && (best == null || at < best.at)) {
      best = { at, term };
    }
  }
  return best;
}

/**
 * The notes named in `text`, due or not, and the words due in it, each in the order it first appears, as
 * `learning::article_encounters` finds them on the PC. Two entries of one headword are one word to recall.
 */
export function metIn(text: string, concepts: ConceptRow[], vocab: MobileVocab[], now: number): { concepts: MetConcept[]; vocab: MetWord[] } {
  const found = concepts.flatMap((concept) => {
    const hit = firstOf(text, [concept.name, ...concept.aliases]);
    return hit ? [{ at: hit.at, m: { concept, term: hit.term, due: isDue(concept.last_seen_at, concept.interval_days, now) } }] : [];
  });
  const words = vocab
    .filter((v) => isDue(v.last_seen_at, v.interval_days, now))
    .flatMap((entry) => {
      const hit = firstOf(text, entry.forms);
      return hit ? [{ at: hit.at, m: { entry, term: hit.term } }] : [];
    })
    .sort((a, b) => a.at - b.at || a.m.entry.id - b.m.entry.id);
  const headwords = new Set<string>();
  const firstOfHeadword = (w: MetWord) => {
    const key = w.entry.headword.toLowerCase();
    if (headwords.has(key)) {
      return false;
    }
    headwords.add(key);
    return true;
  };
  return { concepts: found.sort((a, b) => a.at - b.at).map((f) => f.m), vocab: words.map((w) => w.m).filter(firstOfHeadword) };
}
