export const UNITS = [
  ["quizSettings.days", 24 * 60],
  ["quizSettings.hours", 60],
  ["quizSettings.minutes", 1],
] as const;

/** The backend's bound on the shortest interval: 30 days. */
export const MIN_INTERVAL_MAX = 30 * 24 * 60;

/** The largest unit the minutes divide into evenly: 1440 → days, 90 → minutes. Anything else, a fraction included, is minutes. */
export const unitOf = (minutes: number): number => (UNITS.find(([, size]) => minutes % size === 0) ?? UNITS[2])[1];

/** A whole number from lo to hi as typed, or null: blank, a fraction, a sign or an exponent is not one. */
export function wholeIn(text: string, lo: number, hi: number): number | null {
  if (!/^\d+$/.test(text)) {
    return null;
  }
  const n = Number(text);
  return n >= lo && n <= hi ? n : null;
}

/** The shortest interval in minutes for a count of `size`-minute units, or null when the backend would refuse it. */
export const minIntervalOf = (text: string, size: number): number | null => {
  const n = wholeIn(text, 1, Math.floor(MIN_INTERVAL_MAX / size));
  return n == null ? null : n * size;
};
