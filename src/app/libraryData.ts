import type { Tab } from "../layout/layout.ts";

export interface LibraryUsage {
  isMain: boolean;
  palette: boolean;
  groupPick: boolean;
  tagPick: boolean;
}

// Pop-outs only fetch library-wide collections when a view or picker in that window actually needs them.
export function libraryNeeds(tabs: readonly Tab[], { isMain, palette, groupPick, tagPick }: LibraryUsage) {
  const kinds = new Set(tabs.map((tab) => tab.kind));
  const research = kinds.has("research");
  const articles = isMain || palette || research || kinds.has("feeds");
  return {
    articles,
    feeds: articles,
    folders: articles,
    tags: isMain || tagPick || research,
    groups: isMain || palette || groupPick || research || kinds.has("import") || kinds.has("organize") || kinds.has("reader"),
    desks: isMain || kinds.has("pad"),
    sites: isMain || kinds.has("reader") || kinds.has("page"),
    relevance: isMain,
  };
}

export interface QueryError {
  id: string;
  text: string;
}

type Dismissals = Record<string, string>;

export function liveDismissals(dismissed: Dismissals, errors: readonly QueryError[]): Dismissals {
  const active = new Map(errors.map((e) => [e.id, e.text]));
  const entries = Object.entries(dismissed);
  const live = entries.filter(([id, text]) => active.get(id) === text);
  return live.length === entries.length ? dismissed : Object.fromEntries(live);
}

export function firstUndismissed(errors: readonly QueryError[], dismissed: Dismissals): QueryError | null {
  return errors.find((e) => dismissed[e.id] !== e.text) ?? null;
}
