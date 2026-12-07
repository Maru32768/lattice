import type { Page } from "@playwright/test";
import { test, expect, callsOf, drawer, invoke, list, openPage } from "./harness.ts";
import { ARTICLES, SNAPSHOT_ID, blocksOf } from "./fixtures.ts";

const SITE = "https://learn.example.dev/";
const INTRO = `${SITE}course/intro`;
const CH2 = `${SITE}course/ch2`;

const docbar = (app: Page) => app.locator(".docbar.pg");
const rail = (app: Page) => app.getByRole("navigation", { name: "アイコンレール" });

/** The Page tab's key, once a page is open. */
async function pageTab(app: Page) {
  await expect.poll(async () => (await callsOf(app, "browser_open")).length).toBeGreaterThan(0);
  return ((await callsOf(app, "browser_open")).at(-1) as { tab: string }).tab;
}

/** The tab's page goes on to `url` and finishes loading, as a link followed in it would. */
async function goTo(app: Page, tab: string, url: string) {
  await app.evaluate((p) => window.__e2e.emit("browser-page", p), { tab, url, loading: false, can_go_back: true, can_go_forward: false });
  await expect(docbar(app).locator(".url-pill")).toHaveAttribute("title", url);
}

const captured = (app: Page) => app.evaluate(() => window.__e2eCaptured ?? []);

/** Opens a page of the not yet registered site and registers it from the toolbar's ⋯. */
async function registerSite(app: Page) {
  await openPage(app);
  const tab = await pageTab(app);
  await goTo(app, tab, INTRO);
  await docbar(app).getByRole("button", { name: "その他(URLをコピー)" }).click();
  await app.getByRole("menuitem", { name: "このサイトをStudy Siteに登録" }).click();
  await expect
    .poll(() => callsOf(app, "create_study_site"))
    .toEqual([
      {
        name: "learn.example.dev",
        urlPrefix: SITE,
        profile: { passthrough_keys: false, default_translate: "inherit", skip_translate: false, requires_login: false },
      },
    ]);
  return tab;
}

test("a site registered from a page keeps that page at once, and each page read after it once", async ({ app }) => {
  const tab = await registerSite(app);
  await expect(docbar(app).locator(".site-badge")).toHaveText("learn.example.dev");
  await expect.poll(() => captured(app)).toEqual([INTRO]);
  await expect.poll(() => callsOf(app, "capture_site_page")).toEqual([{ tab, studySiteId: 1 }]);

  await goTo(app, tab, CH2);
  await expect.poll(() => captured(app)).toEqual([INTRO, CH2]);
  // A page shown again (a re-render, the sites list refreshed) is not kept again.
  await app.evaluate((p) => window.__e2e.emit("browser-page", p), { tab, url: CH2, loading: false, can_go_back: true, can_go_forward: false });
  await expect.poll(async () => (await callsOf(app, "capture_site_page")).length).toBe(2);

  // The pages kept are the site's own: the general lists leave them out.
  await expect(list(app).locator(".row", { hasText: CH2 })).toHaveCount(0);
});

test("continue is set on purpose and the last page read is kept apart, each opened from Study Sites", async ({ app }) => {
  const tab = await registerSite(app);
  const here = docbar(app).getByRole("button", { name: "ここを続きにする" });
  await expect(here).toBeEnabled();
  await here.click();
  await expect.poll(() => callsOf(app, "set_study_site_resume")).toEqual([{ id: 1, url: INTRO }]);
  await expect(here).toBeDisabled();

  await goTo(app, tab, CH2);
  await expect(here).toBeEnabled();
  await expect.poll(async () => (await invoke(app, "get_study_site", { id: 1 })) as object).toMatchObject({ resume_url: INTRO, last_visited_url: CH2 });

  await rail(app).getByRole("button", { name: "Study Sites" }).click();
  const sites = drawer(app).getByRole("region", { name: "Study Sites" });
  const site = sites.locator(".site", { hasText: "learn.example.dev" });
  await expect(site.getByRole("button", { name: "続きから" })).toHaveAttribute("title", INTRO);
  await expect(site.getByRole("button", { name: "最近見たページ" })).toHaveAttribute("title", CH2);
  await site.getByRole("button", { name: "続きから" }).click();
  await expect.poll(async () => ((await callsOf(app, "browser_open")).at(-1) as { url: string }).url).toBe(INTRO);
  await rail(app).getByRole("button", { name: "Study Sites" }).click();
  await site.getByRole("button", { name: "最近見たページ" }).click();
  await expect.poll(async () => ((await callsOf(app, "browser_open")).at(-1) as { url: string }).url).toBe(CH2);
});

test("a site's profile is edited in Study Sites, and its key guard toggled from the page", async ({ app }) => {
  await registerSite(app);
  const guard = docbar(app).getByRole("button", { name: "キー保護" });
  await expect(guard).toHaveAttribute("aria-pressed", "false");

  await rail(app).getByRole("button", { name: "Study Sites" }).click();
  const site = drawer(app).getByRole("region", { name: "Study Sites" }).locator(".site", { hasText: "learn.example.dev" });
  await site.getByRole("button", { name: "サイトの設定" }).click();
  const form = site.getByRole("form", { name: "サイトの設定" });
  await form.getByRole("textbox", { name: "サイト名" }).fill("Learn");
  await form.getByRole("checkbox", { name: "演習のキーを保護する" }).check();
  await form.getByRole("combobox", { name: "翻訳" }).selectOption("translated");
  await form.getByRole("checkbox", { name: "ログインが必要" }).check();
  await form.getByRole("button", { name: "保存" }).click();
  await expect
    .poll(async () => (await callsOf(app, "update_study_site")).at(-1))
    .toEqual({
      id: 1,
      update: {
        name: "Learn",
        url_prefix: SITE,
        profile: { passthrough_keys: true, default_translate: "translated", skip_translate: false, requires_login: true },
      },
    });
  await expect(form).toBeHidden();
  await expect(guard).toHaveAttribute("aria-pressed", "true");

  await guard.click();
  await expect.poll(async () => (await callsOf(app, "update_study_site")).at(-1)).toMatchObject({ id: 1, update: { profile: { passthrough_keys: false } } });
  await expect(guard).toHaveAttribute("aria-pressed", "false");

  // Deleting asks first; the pages kept stay.
  await rail(app).getByRole("button", { name: "Study Sites" }).click();
  await site.getByRole("button", { name: "サイトの設定" }).click();
  await site.getByRole("button", { name: "サイトを削除" }).click();
  await app.getByRole("alertdialog").getByRole("button", { name: "削除" }).click();
  await expect.poll(() => callsOf(app, "delete_study_site")).toEqual([{ id: 1 }]);
  await expect(docbar(app).locator(".site-badge")).toHaveCount(0);
});

test("the drawer's path lists a site's pages with what is read, shown and continued, and an article's outline and stickies", async ({ app }) => {
  const tab = await registerSite(app);
  await docbar(app).getByRole("button", { name: "ここを続きにする" }).click();
  await goTo(app, tab, CH2);
  await expect.poll(() => captured(app)).toEqual([INTRO, CH2]);

  await drawer(app).getByRole("button", { name: "道筋" }).click();
  const path = drawer(app).getByRole("region", { name: "道筋" });
  const rows = path.locator(".path-row");
  await expect(rows.locator(".path-mark")).toHaveText(["✓", "●"]);
  await expect(rows.nth(0)).toContainText("続き");
  await expect(rows.nth(1)).toHaveAttribute("aria-current", "page");
  await expect(rows.nth(1), "the page last read, kept, is marked on its row").toContainText("寄り道");
  await expect(path.locator(".path-detour")).toHaveCount(0);
  await rows.nth(0).click();
  await expect.poll(async () => ((await callsOf(app, "browser_open")).at(-1) as { url: string }).url).toBe(INTRO);

  // In the Reader, the path is the article's headings and the places its stickies are.
  const snapshot = ARTICLES.find((a) => a.id === SNAPSHOT_ID)!;
  const block = blocksOf(snapshot).find((b) => b.kind === "paragraph")!;
  await invoke(app, "sticky_ask", {
    articleId: SNAPSHOT_ID,
    blockId: block.id,
    parent: null,
    origin: "text",
    kind: "question",
    quote: "consistent snapshot",
    quotePrefix: null,
    quoteSuffix: null,
    question: "なぜ?",
  });
  await drawer(app).getByRole("button", { name: "一覧", exact: true }).click();
  await list(app).locator(".row", { hasText: snapshot.title! }).click();
  await app.locator(".docbar").getByRole("button", { name: "Reader" }).click();
  await expect(app.locator(".art-title")).toHaveText(snapshot.title!);
  await drawer(app).getByRole("button", { name: "道筋" }).click();
  await expect(path.getByRole("navigation", { name: "目次" }).getByRole("button")).toHaveText(["Snapshot isolation"]);
  await path.getByRole("region", { name: "付箋の箇所" }).getByRole("button", { name: "consistent snapshot" }).click();
  await expect(app.locator(`#b-${block.id}`)).toBeInViewport();
});
