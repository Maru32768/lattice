export const UNITS = [
  ["quizSettings.days", 24 * 60],
  ["quizSettings.hours", 60],
  ["quizSettings.minutes", 1],
] as const;

/** The backend's bound on the shortest interval: 30 days. */
export const MIN_INTERVAL_MAX = 30 * 24 * 60;

/** The largest unit the minutes divide into evenly: 1440 → days, 90 → minutes. Anything else, a fraction included, is minutes. */
export const unitOf = (minutes: number): number => (UNITS.find(([, size]) => minutes % size === 0) ?? UNITS[2])[1];

/** A non-negative whole number as typed, or null: blank, a fraction, a sign or an exponent is not one. */
export function wholeNumber(text: string): number | null {
  if (!/^\d+$/.test(text)) {
    return null;
  }
  const n = Number(text);
  return Number.isSafeInteger(n) ? n : null;
}

/** The shortest interval in minutes for a count of `size`-minute units, or null when the input is not a whole number. */
export const minIntervalOf = (text: string, size: number): number | null => {
  const n = wholeNumber(text);
  return n == null ? null : n * size;
};
