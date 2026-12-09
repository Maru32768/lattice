import type { ActionId } from "../lib/keymap";

/** Actions with no meaning in the palette: cursor movement, palette itself, numeric tab jumps, or scroll steps. */
export const NOT_COMMANDS = new Set<ActionId>([
  "escape",
  "sendPrefix",
  "next",
  "prev",
  "open",
  "openPage",
  "moveUp",
  "moveDown",
  "palette",
  "command",
  "tabByNumber",
  "scrollDown",
  "scrollUp",
  "scrollLeft",
  "scrollRight",
  "halfDown",
  "halfUp",
  "pageDown",
  "pageUp",
]);

export const PALETTE_LIMIT = 5;

const URLISH = /^(https?:\/\/\S+|[\w-]+(\.[\w-]+)+(\/\S*)?)$/i;

export type PalettePrefix = "" | "#" | "@" | "t:" | ">" | "?";

export interface ParsedPaletteQuery {
  raw: string;
  url: string | null;
  prefix: PalettePrefix;
  text: string;
  lower: string;
  commandTerms: string[];
  commandNumber: number | null;
}

/** Parses raw palette input into normalized URL, mode prefix, search text, and command arguments. */
export function parsePaletteQuery(input: string): ParsedPaletteQuery {
  const raw = input.trim();
  const url = URLISH.test(raw) && !raw.startsWith("#") ? (/^https?:\/\//i.test(raw) ? raw : `https://${raw}`) : null;
  const prefix = (/^(#|@|t:|>|\?)/.exec(raw)?.[1] ?? "") as PalettePrefix;
  const text = raw.slice(prefix.length).trim();
  const lower = text.toLowerCase();
  const words = lower.split(/\s+/).filter(Boolean);
  const commandNumber = words.map(Number).find((n) => Number.isInteger(n) && n >= 0 && n <= 100) ?? null;
  const commandTerms = words.filter((w) => !/^\d+$/.test(w));
  return { raw, url, prefix, text, lower, commandTerms, commandNumber };
}

/** Matches and ranks palette commands, hiding per-entity commands until the query asks for them. */
export function matchPaletteCommands<C extends { label: string; keys: string }>(commands: readonly C[], query: ParsedPaletteQuery): C[] {
  const exactName = (c: C) => !!query.lower && c.keys.split(" ").includes(query.lower);
  const matched = commands
    .filter((c) =>
      query.commandTerms.length ? query.commandTerms.every((w) => `${c.label} ${c.keys}`.toLowerCase().includes(w)) : !/^(source|group|desk) /.test(c.keys),
    )
    .sort((a, b) => Number(exactName(b)) - Number(exactName(a)));
  return !query.prefix && query.text ? matched.slice(0, 3) : matched;
}

/** Finds a direct tag match for an unprefixed query (exact match first, then prefix match). */
export function findDirectTag(tagCounts: readonly (readonly [string, number])[], lower: string): readonly [string, number] | undefined {
  return tagCounts.find(([name]) => name.toLowerCase() === lower) ?? tagCounts.find(([name]) => name.toLowerCase().startsWith(lower));
}

/** Early-exits once `limit` title/URL matches are found so typing does not scan a large library. */
export function matchPaletteArticles<A extends { title: string | null; original_url: string }>(
  articles: readonly A[],
  lower: string,
  limit = PALETTE_LIMIT,
): A[] {
  const matched: A[] = [];
  for (const a of articles) {
    if (matched.length === limit) {
      break;
    }
    if ((a.title ?? a.original_url).toLowerCase().includes(lower)) {
      matched.push(a);
    }
  }
  return matched;
}
