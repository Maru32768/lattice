/** Drops the row's draft once saved, unless it was typed on since: that text is not saved yet. */
export const dropSaved = (drafts: Record<string, string>, id: string, sent: string) =>
  drafts[id]?.trim() === sent ? Object.fromEntries(Object.entries(drafts).filter(([k]) => k !== id)) : drafts;
