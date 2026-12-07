/** Drops the row's draft once saved, unless it was typed on since: that text is not saved yet. */
export const dropSaved = (drafts: Record<string, string>, id: string, sent: string) =>
  drafts[id]?.trim() === sent ? Object.fromEntries(Object.entries(drafts).filter(([k]) => k !== id)) : drafts;

/** Drops drafts for rows no longer present so recreating a row with the same key starts blank. */
export const pruneDrafts = (drafts: Record<string, string>, keys: ReadonlySet<string>) => {
  const entries = Object.entries(drafts);
  return entries.every(([k]) => keys.has(k)) ? drafts : Object.fromEntries(entries.filter(([k]) => keys.has(k)));
};
