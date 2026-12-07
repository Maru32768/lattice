import type { ArticleFilter, FeedRow, FolderRow, GroupRow, TagCount } from "../api";
import { feedName } from "./groups.ts";
import type { T } from "../i18n/index.ts";
import type { PickSection } from "../ui/pickRows.ts";

export type FilterGroup = PickSection;

/** Scope option keys for filters; `parseFilterKey` gives the filter back. */
export const filterKey = (f: ArticleFilter) => JSON.stringify(f);
export const parseFilterKey = (k: string) => JSON.parse(k) as ArticleFilter;

/** Group / feed (and feed folder) / tag filters as sections of the search and chat scope pickers. */
export function filterGroups(groups: GroupRow[], feeds: FeedRow[], tags: TagCount[], t: T, folders: FolderRow[] = []): FilterGroup[] {
  const opt = (f: ArticleFilter, label: string) => ({ key: filterKey(f), label });
  return [
    { label: t("common.group"), options: groups.map((g) => opt({ kind: "group", id: g.id }, t("scopes.option", { name: g.name, count: g.count }))) },
    {
      label: t("common.source"),
      options: [
        opt({ kind: "feed", id: null }, t("common.manual")),
        ...folders.map((f) => opt({ kind: "folder", id: f.id }, t("scopes.folderOption", { name: f.name }))),
        ...feeds.map((f) => opt({ kind: "feed", id: f.id }, t("scopes.option", { name: feedName(f), count: f.article_count }))),
      ],
    },
    {
      label: t("common.tag"),
      options: tags.map((tag) => opt({ kind: "tag", name: tag.name }, t("scopes.option", { name: `#${tag.name}`, count: tag.count }))),
    },
  ].filter((g) => g.options.length > 0);
}
