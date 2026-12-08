// The phone's encounter review (design-review §43), done without the PC: the list carries the notes and the words being
// learnt, and an answer goes back as an operation.
import type { ConceptRow, MobileVocab } from "../bindings";
import type { LocalOp } from "./client.ts";

const DAY = 86_400;

/** As `encounters::is_due`: never met, or met at least its interval ago. */
export const isDue = (lastSeenAt: number | null, intervalDays: number, now: number) => lastSeenAt == null || now - lastSeenAt >= intervalDays * DAY;

/** As `encounters::LADDER`: days between encounters, step by step. */
const LADDER = [1, 3, 7, 14, 30, 60, 120, 365];

/** As `encounters::next_interval`: the next step up when recalled, else the first. */
export const nextInterval = (current: number, recalled: boolean) => (recalled ? (LADDER.find((d) => d > current) ?? LADDER[LADDER.length - 1]) : LADDER[0]);

/** The notes and words as the encounters sent from this phone, not yet in a list, leave them: met at once. */
export function withEncounters(concepts: ConceptRow[], vocab: MobileVocab[], local: LocalOp[]): { concepts: ConceptRow[]; vocab: MobileVocab[] } {
  const met = new Map<string, { at: number; recalled: boolean }[]>();
  const meet = (key: string, at: number, recalled: boolean) => met.set(key, [...(met.get(key) ?? []), { at: Math.floor(at / 1000), recalled }]);
  for (const { op, at } of local) {
    if (op.kind === "concept_encounter") {
      meet(`c${op.concept_id}`, at, op.recalled);
    } else if (op.kind === "vocab_encounter") {
      meet(`v${op.entry_id}`, at, op.recalled);
    }
  }
  const seen = <T extends { id: number; last_seen_at: number | null; interval_days: number; encounters: number }>(row: T, key: string): T =>
    (met.get(key) ?? []).reduce(
      (r, e) => ({ ...r, last_seen_at: e.at, interval_days: nextInterval(r.interval_days, e.recalled), encounters: r.encounters + 1 }),
      row,
    );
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

const isWordChar = (c: number) => (c >= 48 && c <= 57) || (c >= 65 && c <= 90) || (c >= 97 && c <= 122) || c === 95;

/** As `concepts::find_term`: where `term` stands alone in `lower` (already lowercased); an ASCII term not inside a longer word. */
export function findLowered(lower: string, term: string): number {
  const t = term.toLowerCase();
  if (!t) {
    return -1;
  }
  const ascii = [...t].every((c) => c.charCodeAt(0) < 128);
  for (let i = lower.indexOf(t); i >= 0; i = lower.indexOf(t, i + 1)) {
    if (!ascii || (!isWordChar(lower.charCodeAt(i - 1)) && !isWordChar(lower.charCodeAt(i + t.length)))) {
      return i;
    }
  }
  return -1;
}

interface Hit {
  at: number;
  /** The name, alias or form it was found by. */
  term: string;
}

/** Where an article's text names each note and word, by id: the costly part, which the encounters answered since leave alone. */
export interface TextMatches {
  concepts: Map<number, Hit>;
  vocab: Map<number, Hit>;
}

export function textMatches(text: string, concepts: ConceptRow[], vocab: MobileVocab[]): TextMatches {
  // Lowered once, as `find_in_text` does: lowering each candidate slice instead costs an allocation per character.
  const lower = text.toLowerCase();
  const firstOf = (terms: string[]) => {
    let best: Hit | null = null;
    for (const term of terms) {
      const at = findLowered(lower, term);
      if (at >= 0 && (best == null || at < best.at)) {
        best = { at, term };
      }
    }
    return best;
  };
  const hits = <T extends { id: number }>(rows: T[], terms: (r: T) => string[]) =>
    new Map(
      rows.flatMap((r) => {
        const hit = firstOf(terms(r));
        return hit ? [[r.id, hit] as const] : [];
      }),
    );
  return { concepts: hits(concepts, (c) => [c.name, ...c.aliases]), vocab: hits(vocab, (v) => v.forms) };
}

/**
 * The notes named in the text, due or not, and the words due in it, each in the order it first appears, as
 * `learning::article_encounters` finds them on the PC. Two entries of one headword are one word to recall.
 */
export function metIn(matches: TextMatches, concepts: ConceptRow[], vocab: MobileVocab[], now: number): { concepts: MetConcept[]; vocab: MetWord[] } {
  const found = concepts.flatMap((concept) => {
    const hit = matches.concepts.get(concept.id);
    return hit ? [{ at: hit.at, m: { concept, term: hit.term, due: isDue(concept.last_seen_at, concept.interval_days, now) } }] : [];
  });
  const words = vocab
    .filter((v) => isDue(v.last_seen_at, v.interval_days, now))
    .flatMap((entry) => {
      const hit = matches.vocab.get(entry.id);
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
