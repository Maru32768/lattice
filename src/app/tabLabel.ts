import { isPdfPage, type ArticleRow, type WorkbenchRow } from "../api.ts";
import type { PlainKey, T } from "../i18n";
import type { TabLabel } from "../layout/TabStrip";
import type { Tab, ToolKind } from "../layout/layout";
import type { IconName } from "../ui/Icon";

/** What a tab of the app's own views is called, and its icon. */
const VIEW_LABEL = {
  research: "common.chat",
  knowledge: "knowledgeView.title",
  settings: "common.settings",
  feeds: "nav.manageFeeds",
  import: "common.bulkImport",
  organize: "organizeView.title",
  jobs: "common.jobs",
  pad: "deskHeader.pad",
} as const satisfies Record<ToolKind, PlainKey>;
const VIEW_ICON = {
  research: "chat",
  knowledge: "vocab",
  settings: "gear",
  feeds: "rss",
  import: "import",
  organize: "folder",
  jobs: "jobs",
  pad: "note",
} as const satisfies Record<ToolKind, IconName>;

interface LabelContext {
  articleOf: (id: number) => Pick<ArticleRow, "title" | "domain" | "original_url" | "feed_id"> | undefined;
  desks: WorkbenchRow[];
  deskName: (desk: WorkbenchRow) => string;
  siteOf: (url: string) => string;
  t: T;
}

export function tabLabel(tab: Tab, { articleOf, desks, deskName, siteOf, t }: LabelContext): TabLabel {
  if (tab.kind === "page") {
    // A saved PDF's address is not a site: its icon is the article's.
    const pdf = isPdfPage(tab.url);
    const article = pdf && tab.saved != null ? articleOf(tab.saved) : undefined;
    const domain = pdf ? (article?.domain ?? "") : siteOf(tab.url);
    return { title: article?.title || tab.title || domain || tab.url, domain };
  }
  if (tab.kind === "reader") {
    const a = articleOf(tab.articleId);
    return { title: a?.title ?? a?.original_url ?? "…", domain: a?.domain ?? "", feed: a?.feed_id };
  }
  if (tab.kind === "pad") {
    const d = desks.find((d) => d.id === tab.workbenchId);
    return { title: d ? t("padView.title", { name: deskName(d) }) : t("deskHeader.pad"), domain: "", icon: VIEW_ICON.pad };
  }
  return { title: t(VIEW_LABEL[tab.kind]), domain: "", icon: VIEW_ICON[tab.kind] };
}
