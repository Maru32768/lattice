import assert from "node:assert/strict";
import { test } from "node:test";
import { pageUrl, type WorkbenchRow } from "../api.ts";
import { translatorFor } from "../i18n/index.ts";
import type { PageTab } from "../layout/layout.ts";
import { tabLabel } from "./tabLabel.ts";

const t = translatorFor("en");
const article = { id: 4, title: "Saved", domain: "source.test", original_url: "https://source.test/a", feed_id: 2, pdf: true };
const page: PageTab = { kind: "page", id: 1, url: "https://page.test/b", key: "k", saved: 4, title: "", loading: false, seq: 1 };
const ctx = {
  articleOf: (id: number) => (id === article.id ? article : undefined),
  desks: [],
  deskName: (d: WorkbenchRow) => (d.is_scratch ? t("drawer.scratch") : d.name),
  siteOf: (url: string) => new URL(url).hostname,
  t,
};

test("page labels follow the webview except for saved PDF originals", () => {
  assert.deepEqual(tabLabel(page, ctx), { title: "page.test", domain: "page.test" });
  assert.equal(tabLabel({ ...page, title: "Web" }, ctx).title, "Web");
  const pdf = { ...page, url: pageUrl(article), title: "Fallback" };
  assert.deepEqual(tabLabel(pdf, ctx), { title: "Saved", domain: "source.test" });
  assert.deepEqual(tabLabel({ ...pdf, saved: null }, ctx), { title: "Fallback", domain: "" });
});

test("reader labels include the feed and tolerate missing titles and loading articles", () => {
  const tab = { kind: "reader" as const, id: 2, articleId: 4 };
  assert.deepEqual(tabLabel(tab, ctx), { title: "Saved", domain: "source.test", feed: 2 });
  assert.equal(tabLabel(tab, { ...ctx, articleOf: () => ({ ...article, title: null }) }).title, article.original_url);
  assert.equal(tabLabel({ ...tab, articleId: 5 }, ctx).title, "…");
});

test("tool labels translate titles and use the desk's display name only when available", () => {
  assert.deepEqual(tabLabel({ kind: "settings", id: 3 }, ctx), { title: t("common.settings"), domain: "", icon: "gear" });
  const pad = { kind: "pad" as const, id: 4, workbenchId: 9 };
  const desk = {
    id: 9,
    name: "",
    is_scratch: true,
    color: null,
    description: null,
    layout_json: null,
    pad_body: "",
    pad_revision: 0,
    position: 0,
    created_at: "",
    updated_at: "",
    count: 0,
  };
  assert.deepEqual(tabLabel(pad, ctx), { title: t("deskHeader.pad"), domain: "", icon: "note" });
  assert.equal(tabLabel(pad, { ...ctx, desks: [desk] }).title, t("padView.title", { name: t("drawer.scratch") }));
});
