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
  width: number;
}

export const MIN_SIZE = 14;
export const MAX_SIZE = 22;
export const MIN_WIDTH = 1;
export const MAX_WIDTH = 10;
export const DEFAULT: Typography = { theme: "system", font: "serif", size: 17, lineHeight: "normal", width: 4 };
const LINE_HEIGHTS: Record<Step, string> = { narrow: "1.55", normal: "1.78", wide: "2.0" };
// Steps 1–9 run 540px–1340px in 100px increments (default 4 = 840px); step 10 fills the pane.
const WIDTH_BASE_PX = 540;
const WIDTH_STEP_PX = 100;
const LEGACY_WIDTH: Record<string, number> = { narrow: 2, normal: 4, wide: 6, full: MAX_WIDTH };

function widthVars(step: number): { prose: string; track: string; biTrack: string } {
  if (step >= MAX_WIDTH) {
    return { prose: "100%", track: "1fr", biTrack: "1fr" };
  }
  const px = WIDTH_BASE_PX + (step - MIN_WIDTH) * WIDTH_STEP_PX;
  // `.reader` has 20px narrower right padding beside stickies (28px vs 48px), so track is 20px narrower than prose.
  return { prose: `${px}px`, track: `${px - 20}px`, biTrack: `${Math.max(px, 1200) - 20}px` };
}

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
  const width =
    typeof v.width === "number" && Number.isInteger(v.width)
      ? Math.min(MAX_WIDTH, Math.max(MIN_WIDTH, v.width))
      : typeof v.width === "string" && Object.hasOwn(LEGACY_WIDTH, v.width)
        ? LEGACY_WIDTH[v.width]!
        : DEFAULT.width;
  return {
    theme: pick(THEMES, v.theme, DEFAULT.theme),
    font: pick(["serif", "sans"] as const, v.font, DEFAULT.font),
    size,
    lineHeight: pick(STEPS, v.lineHeight, DEFAULT.lineHeight),
    width,
  };
}

/** Puts `t` on the document: resolved `data-theme` for tokens.css and prose variables for `.reader` and `.prose`. */
function apply(t: Typography) {
  setDocumentTheme(t.theme);
  const root = document.documentElement;
  root.style.setProperty("--prose-font", t.font === "sans" ? "var(--sans)" : "var(--serif)");
  root.style.setProperty("--prose-size", `${t.size}px`);
  root.style.setProperty("--prose-lh", LINE_HEIGHTS[t.lineHeight]);
  const { prose, track, biTrack } = widthVars(t.width);
  root.style.setProperty("--prose-w", prose);
  root.style.setProperty("--prose-track", track);
  root.style.setProperty("--prose-bi-track", biTrack);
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
