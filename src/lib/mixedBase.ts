/**
 * Vocabulary-free mixed-translation base shared by overlay, Reader, and mobile (design-review §44 D6).
 *
 * Adapted from Mazelingo's content-logic (MIT License, Copyright (c) 2026 Yeq6X).
 */
const HTML_TAGS = /<[^>]*>/gu;
const ATOM = /⟦(\d+)⟧/gu;
const CJK = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]/u;
const ALNUM = /[\p{L}\p{N}]/u;
const KANA = /[ぁ-ゖァ-ヺ]/u;
const INLINE_CODE = /<code\b[^>]*>[\s\S]*?<\/code>|`[^`]*`/giu;
const CLAUSE_WORDS = /\b(?:although|because|whereas|which|whose|whom|unless|whether|though|while|since|wherein|whereby)\b/giu;

export type Target = "ja" | "en";

export function isCjkDominant(text: string): boolean {
  let cjk = 0,
    alnum = 0;
  for (const c of text) {
    if (CJK.test(c)) {
      cjk++;
    }
    if (ALNUM.test(c)) {
      alnum++;
    }
  }
  return cjk > 0 && cjk * 2 >= alnum;
}

/** Japanese pages translate into English, all others into Japanese: the declared `lang` decides, else the text. */
export function pageTarget(lang: string, sample: string): Target {
  const l = lang.trim().toLowerCase();
  // Kana tell Japanese from Chinese (as segments::is_japanese).
  const japanese = l ? l === "ja" || l.startsWith("ja-") || l.startsWith("ja_") : isCjkDominant(sample) && KANA.test(sample);
  return japanese ? "en" : "ja";
}

/**
 * Text already in the target language has nothing to translate (as `Target::is_written_in`). Errs
 * toward translating: any kana or kanji keeps text from counting as English ("GitHub Actionsによる自動化"),
 * and only kana make it Japanese, so Chinese (kanji without kana) is translated.
 */
export const isWrittenIn = (text: string, target: Target) => (target === "ja" ? KANA.test(text) : ![...text].some((c) => CJK.test(c)));

export function hashString(input: string): number {
  let h = 0;
  for (let i = 0; i < input.length; i++) {
    h = ((h << 5) - h + input.charCodeAt(i)) | 0;
  }
  return Math.abs(h);
}

/**
 * How hard a sentence is to read in the original, for Smart Mix: longer sentences, more long words and more clauses
 * score higher. Inline code and atoms are left out, and a sentence that is mostly not words (code, paths, numbers)
 * scores low, so it stays as it is rather than taking a translation. Deterministic, from the text alone.
 */
export function sentenceDifficulty(source: string): number {
  const prose = source.replace(INLINE_CODE, " ").replace(ATOM, " ").replace(HTML_TAGS, " ");
  if (isCjkDominant(prose)) {
    return Math.min([...prose.replace(/\s/gu, "")].length, 120) / 60 + Math.min(Math.max(0, (prose.match(/[、，]/gu) ?? []).length - 1), 5) * 0.3;
  }
  const tokens = prose.split(/\s+/u).filter(Boolean);
  const words = tokens.map((w) => w.replace(/^[^\p{L}]+|[^\p{L}]+$/gu, "")).filter((w) => /^\p{L}+(?:['’-]\p{L}+)*$/u.test(w));
  if (words.length < 3 || words.length * 2 < tokens.length) {
    return 0;
  }
  const long = words.filter((w) => w.length >= 8).length / words.length;
  const clauses = (prose.match(CLAUSE_WORDS) ?? []).length + (prose.match(/[;:—–]/gu) ?? []).length + Math.max(0, (prose.match(/,/gu) ?? []).length - 1);
  return Math.min(words.length, 40) / 40 + long * 2 + Math.min(clauses, 5) * 0.3;
}

/**
 * Which units of one block show their translation: n * percent / 100 of them (rounded either way),
 * spread evenly so the languages alternate instead of bunching (a shuffle left runs of five
 * sentences in one language). The phase comes from a seed, so a page keeps the same mix on revisit.
 */
export function assignTranslated(
  sources: string[],
  percent: number,
  seed: string,
  opts: { smart?: boolean; keepIndices?: ReadonlySet<number> } = {},
): boolean[] {
  const p = Math.max(0, Math.min(100, percent)) / 100;
  const phase = (hashString(`${seed}::${sources.join("|")}`) % 1000) / 1000;
  if (!opts.smart) {
    return sources.map((_, i) => Math.floor((i + 1) * p + phase) > Math.floor(i * p + phase));
  }
  // The same count as the even spread: a plain round would leave every one-sentence block of a 40 % mix in the original.
  const k = Math.floor(sources.length * p + phase);
  const keep = opts.keepIndices ?? new Set<number>();
  const order = sources
    .map((s, i) => ({ i, keep: keep.has(i), d: sentenceDifficulty(s), tie: hashString(`${seed}:${i}`) }))
    .sort((a, b) => Number(a.keep) - Number(b.keep) || b.d - a.d || a.tie - b.tie);
  const out = sources.map(() => false);
  for (const o of order.slice(0, k)) {
    out[o.i] = true;
  }
  return out;
}

/**
 * The share of units that show their translation, for a mixed `percent` that counts text in the
 * display language `lang`: the same setting reads 70 % Japanese on English and Japanese pages alike.
 * Without a display language (an overlay the UI has not configured yet) it counts the translation.
 * Null is 訳文: all of it, on a Japanese page too, where counting Japanese would show none.
 */
export const translatedShare = (percent: number | null, target: Target, lang: string) =>
  percent == null ? 100 : !lang || target === lang ? percent : 100 - percent;

/** Whether a space must follow `text` before more Latin-script text (as segments::joined_translation). */
export const endsSpaced = (text: string) => /[^\s\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\u3000-\u303f\uff00-\uffef]$/u.test(text);
