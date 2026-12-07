import type { ArticleRow, ChatScope, GroupRow } from "../bindings";
import type { T } from "../i18n/index.ts";
import { scopeLabel } from "../library/library.ts";

/** Library-wide: the chat the list's menu opens outside a group. */
export const ALL: ChatScope = { kind: "filter", filter: { kind: "all" } };

/** The chat the list's menu opens: of the group on screen, or of the whole library. */
export const listChat = (scope: { kind: string; id?: number | null }): ChatScope =>
  scope.kind === "group" && scope.id != null ? { kind: "filter", filter: { kind: "group", id: scope.id } } : ALL;

/** What a chat asks over, for its title. A thread of the PC's can be of any of the PC's scopes. */
export function chatScopeLabel(scope: ChatScope, articles: ArticleRow[], groups: GroupRow[], t: T): string {
  switch (scope.kind) {
    case "article":
      return articles.find((a) => a.id === scope.id)?.title ?? t("chatPane.thisArticle");
    case "articles":
      return t("chatPane.allOpen", { n: scope.ids.length });
    case "filter":
      switch (scope.filter.kind) {
        case "tag":
          return scope.filter.name;
        // shortcut: no screen asks over an article kind or a study site yet; name them when the redesigned lists do.
        case "kind":
        case "study_site":
        case "everything":
          return t("common.allArticles");
        default:
          return scopeLabel(scope.filter, articles, groups, t);
      }
  }
}
