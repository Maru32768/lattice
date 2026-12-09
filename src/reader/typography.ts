import { useEffect } from "react";
import { readPref, savePref, useSynced } from "../lib/prefs.ts";
import { THEMES, setDocumentTheme, type Theme, type ResolvedTheme } from "../lib/theme.ts";

export { THEMES, type Theme, type ResolvedTheme };
export const STEPS = ["narrow", "normal", "wide"] as const;
export type Step = (typeof STEPS)[number];

/** How the Reader's text looks, and the app's colors (`system` follows the OS between paper and dark). */
export interface Typography {
  theme: Theme;
  font: "serif" | "sans";
  size: number;
  lineHeight: Step;
  width: Step;
}

export const MIN_SIZE = 14;
export const MAX_SIZE = 22;
export const DEFAULT: Typography = { theme: "system", font: "serif", size: 17, lineHeight: "normal", width: "normal" };
const LINE_HEIGHTS: Record<Step, string> = { narrow: "1.55", normal: "1.78", wide: "2.0" };
const WIDTHS: Record<Step, string> = { narrow: "580px", normal: "680px", wide: "820px" };

const KEY = "lattice.typography";

const pick = <T extends string>(of: readonly T[], v: unknown, d: T): T => (of.includes(v as T) ? (v as T) : d);

/** The stored value, each part checked: one another version wrote, or none, falls back to the default. */
export function parseTypography(raw: string | null): Typography {
  let v: Partial<Record<keyof Typography, unknown>> = {};
  try {
    v = (JSON.parse(raw ?? "{}") as typeof v | null) ?? {};
  } catch {
    // A broken value is no value.
  }
  const size = typeof v.size === "number" && Number.isInteger(v.size) ? Math.min(MAX_SIZE, Math.max(MIN_SIZE, v.size)) : DEFAULT.size;
  return {
    theme: pick(THEMES, v.theme, DEFAULT.theme),
    font: pick(["serif", "sans"] as const, v.font, DEFAULT.font),
    size,
    lineHeight: pick(STEPS, v.lineHeight, DEFAULT.lineHeight),
    width: pick(STEPS, v.width, DEFAULT.width),
  };
}

/** Puts `t` on the document: resolved `data-theme` for tokens.css and prose variables for `.reader` and `.prose`. */
function apply(t: Typography) {
  setDocumentTheme(t.theme);
  const root = document.documentElement;
  root.style.setProperty("--prose-font", t.font === "sans" ? "var(--sans)" : "var(--serif)");
  root.style.setProperty("--prose-size", `${t.size}px`);
  root.style.setProperty("--prose-lh", LINE_HEIGHTS[t.lineHeight]);
  root.style.setProperty("--prose-w", WIDTHS[t.width]);
}

const load = () => parseTypography(readPref(KEY));

/** Applies the stored typography before React renders so `data-theme` is set before first paint. */
export function initTypography() {
  apply(load());
}

/** The typography as saved, kept on the document; the setter saves a change for every window and every Reader of this one. */
export function useTypography() {
  const [value, setValue] = useSynced(KEY, load);
  useEffect(() => apply(value), [value]);
  const set = (patch: Partial<Typography>) => {
    const t = { ...value, ...patch };
    setValue(t);
    apply(t);
    savePref(KEY, JSON.stringify(t));
    // The other Readers' Aa follow, as another window's do, so a change made there next starts from this one.
    window.dispatchEvent(new StorageEvent("storage", { key: KEY }));
  };
  return [value, set] as const;
}
