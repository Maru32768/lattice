/** Splits text into plain/marked segments for case-insensitive term highlighting. */
export function highlight(text: string, ts: string[]): { mark: boolean; v: string }[] {
  const pats = ts.map((t) => RegExp.escape(t));
  if (!pats.length) {
    return [{ mark: false, v: text }];
  }
  // A capturing split puts the matches at odd indices.
  return text
    .split(new RegExp(`(${pats.join("|")})`, "i"))
    .map((v, i) => ({ mark: i % 2 === 1, v }))
    .filter((s) => s.v !== "");
}
