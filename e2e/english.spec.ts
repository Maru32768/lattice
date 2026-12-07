// Runs in the "english" project (locale en-US): the display language follows the WebView's.
import { test, expect, callsOf, list, navItem, toRoot, listActions, openJobs, showList } from "./harness.ts";
import { ARTICLES } from "./fixtures.ts";

const JAPANESE = /[぀-ヿ一-鿿]/;

test("an English WebView starts in English and sends the language choice", async ({ app }) => {
  expect(await callsOf(app, "set_ui_language")).toContainEqual({ lang: "en" });
  await expect(app.locator("html")).toHaveAttribute("lang", "en");
  await toRoot(app);
  for (const label of ["Inbox", "Library", "Favorites", "All articles", "Archive", "Added by hand"]) {
    await expect(navItem(app, label)).toBeVisible();
  }
  await showList(app, "All articles");
  await expect(list(app).locator(".count")).toBeVisible();
  await listActions(app).click();
  await expect(app.getByRole("menuitemradio", { name: "Date added, newest first" })).toBeChecked();
  await app.keyboard.press("Escape");
});

test("the Reader, jobs, feeds, organize and vocabulary screens read in English", async ({ app }) => {
  await list(app).locator(".row").first().click();
  await expect(app.getByRole("button", { name: "Ask", exact: true })).toHaveAttribute("title", "Chat about this article");
  await app.locator(".docbar").getByRole("button", { name: "Side panel", exact: true }).click();
  await expect(app.getByRole("complementary", { name: "Side panel" }).getByRole("tab")).toHaveText(["Note", "Summary & outline", /^Learn\d*$/, "Details"]);
  await expect(app.getByRole("group", { name: "Language shown" })).toContainText("Original");

  await openJobs(app);
  await expect(app.locator("main.manage h1")).toHaveText("Jobs");
  await expect(app.locator("main.manage")).toContainText("usage limit reached", { useInnerText: true });
  await expect(app.getByRole("button", { name: "Retry all failed" })).toBeVisible();

  await toRoot(app);

  await app.locator(".nav").getByRole("button", { name: "Manage sources" }).click();
  await expect(app.locator("main.manage h1")).toHaveText("Manage feeds");
  await expect(app.locator("main.manage .sub")).toContainText(/6 feeds · last checked .* ago/);
  await expect(app.locator("main.manage")).toContainText("HTTP 503 Service Unavailable", { useInnerText: true });

  await toRoot(app);

  await app.locator(".nav").getByRole("button", { name: "Manage groups" }).click();
  await expect(app.locator("main.organize h1")).toHaveText("Organize");
  expect(await app.locator("main.organize").innerText(), "no Japanese on the Organize screen but the fixtures' names").not.toMatch(/分類|グループ|件/);

  await app.locator(".rail").getByRole("button", { name: "Knowledge" }).click();
  await app.getByRole("group", { name: "Knowledge" }).getByRole("button", { name: "Vocabulary" }).click();
  await expect(app.locator("main.manage h1")).toHaveText("Vocabulary");
});

test("every settings section has an English title, and a backend error is shown in English", async ({ app }) => {
  await app.locator(".rail").getByRole("button", { name: "Settings" }).click();
  const nav = app.getByRole("navigation", { name: "Settings categories" });
  expect(await nav.innerText(), "no Japanese left in the settings navigation").not.toMatch(JAPANESE);
  for (const title of [
    "AI providers",
    "About you",
    "Import & JS rendering",
    "Import filters",
    "Images",
    "Translation",
    "Summaries & chat",
    "Browser",
    "Auto-classification",
    "Importance",
    "Display language",
    "Shortcuts",
    "Startup & taskbar",
    "Updates",
    "Backup",
    "AI agents (MCP)",
    "Cloud backup (R2)",
    "Export",
    "Logs & storage",
  ]) {
    await nav
      .locator(".ni")
      .filter({ has: app.locator(".label").getByText(title, { exact: true }) })
      .click();
    await expect(app.locator(".stg main .stg-block > h2").getByText(title, { exact: true })).toBeInViewport();
  }
  await expect(nav.locator(".ni:not(.sub) .label")).toHaveText(["General", "AI & translation", "Collecting & sorting", "Keyboard", "Data & connections"]);
  await nav.getByRole("button", { name: "Translation", exact: true }).click();
  await app.getByRole("combobox", { name: "Translation engine" }).selectOption({ label: "Local translation server" });
  const url = app.getByRole("textbox", { name: "Translation server URL" });
  await url.fill("127.0.0.1:8077");
  await app.locator(".set.wide").filter({ has: url }).getByRole("button", { name: "Save" }).click();
  await expect(app.locator("#stg-translation").getByRole("alert")).toHaveText("The translation server URL is not valid (for example http://127.0.0.1:8077)", {
    useInnerText: true,
  });
});

test("the command palette matches English commands", async ({ app }) => {
  await app.keyboard.press("Control+p");
  const input = app.getByPlaceholder("Type a search, a command or a URL");
  await expect(input).toBeFocused();
  await input.fill(">unread");
  await expect(app.getByRole("option", { name: "Show unread" })).toBeVisible();
});

test("Vocabulary reads in English", async ({ app }) => {
  await app.locator(".rail").getByRole("button", { name: "Knowledge" }).click();
  await app.getByRole("group", { name: "Knowledge" }).getByRole("button", { name: "Vocabulary" }).click();
  const main = app.locator("main.manage");
  await expect(main.locator("h1")).toHaveText("Vocabulary");
  await expect(main.locator(".sub")).toHaveText("2 words");
  await expect(main.locator("tbody tr", { hasText: "bloat" })).toContainText("Lookup failed");
  expect((await main.innerText()).replace("書き込みスキュー", ""), "no Japanese but a word's meaning").not.toMatch(JAPANESE);
});

test("the empty library explains AI defaults and data sharing in English", async ({ app }) => {
  await app.evaluate(
    async (ids) => {
      await window.__e2e.deleteArticles(ids);
      await window.__e2e.emit("article-changed", 0);
    },
    ARTICLES.map((article) => article.id),
  );
  const firstRun = app.getByRole("region", { name: "Add your first article" });
  await expect(firstRun).toBeVisible();
  await expect(firstRun).toContainText("Saving, reading and full-text search work without configuring AI.");
  await expect(firstRun).toContainText("Install Claude CLI and sign in");
  await expect(firstRun).toContainText("AI features, including automatic classification, send article text to your configured AI providers.");
  await firstRun.getByRole("button", { name: "AI provider settings", exact: true }).click();
  await expect(app.locator(".stg main h1")).toHaveText("AI & translation");
  await expect(app.locator("#stg-provider")).toBeInViewport();
});

test("at its narrowest, the drawer keeps its search field wide and the English kinds inside the pane", async ({ shell: app }) => {
  await app.addInitScript(() => localStorage.setItem("lattice.paneWidths", JSON.stringify({ drawer: 240 })));
  await app.goto("/");
  await expect(list(app).locator(".row").first()).toBeVisible({ timeout: 30_000 });
  await app.keyboard.press("/");
  const pane = (await app.getByRole("region", { name: "Search results" }).boundingBox())!;
  const field = (await app.locator(".drawer").getByRole("textbox", { name: "Search terms" }).boundingBox())!;
  const kinds = (await app.getByRole("group", { name: "Search in" }).boundingBox())!;
  expect(field.width).toBeGreaterThan(150);
  expect(kinds.x + kinds.width).toBeLessThanOrEqual(pane.x + pane.width);
});
