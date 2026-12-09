// The built phone page as crates/lattice-server serves it, under its real CSP. The dev server's page
// (mobile.spec.ts) has no CSP and injects styles of its own, so it would not notice what the policy blocks.
import { readFileSync } from "node:fs";
import { INDEX } from "./phone.ts";
import { expect, test } from "@playwright/test";

const DIST = new URL("../crates/lattice-server/mobile-dist/", import.meta.url);
const SERVER = readFileSync(new URL("../crates/lattice-server/src/lib.rs", import.meta.url), "utf8");
const CSP = /const CSP: &str = "([^"]+)"/.exec(SERVER)![1];
const TYPES: Record<string, string> = { html: "text/html", js: "text/javascript", css: "text/css", webmanifest: "application/manifest+json", png: "image/png" };

const ARTICLE = {
  format: 2,
  article: {
    id: 1,
    title: "First article",
    original_url: "https://example.com/1",
    kind: "feed_inbox",
    domain: "example.com",
    read_status: "unread",
    favorite: false,
    tags: [],
    groups: [],
    saved_at: "2026-11-01T00:00:00Z",
  },
  target_language: "ja",
  summary: null,
  blocks: [
    { id: 10, ordinal: 0, kind: "list_item", text: "An indented item.", attrs: { depth: 2 }, translation: "字下げした項目。" },
    { id: 11, ordinal: 1, kind: "code", text: "<script>alert(1)</script>", attrs: {}, translation: null },
    { id: 12, ordinal: 2, kind: "image", text: "A figure", attrs: { src: "https://example.com/figure.png" }, translation: null },
  ],
};

test.use({ viewport: { width: 390, height: 844 }, locale: "ja-JP" });

test("the built page runs under the server's CSP", async ({ page }) => {
  const violations: string[] = [];
  page.on("console", (m) => {
    if (m.type() === "error") {
      violations.push(m.text());
    }
  });
  page.on("pageerror", (e) => violations.push(String(e)));
  await page.route("http://phone.test/**", (route) => {
    const path = new URL(route.request().url()).pathname.slice(1) || "index.html";
    if (path === "api/index") {
      return route.fulfill({ json: { format: 2, ...INDEX, generated_at: 1, ui_language: "ja", applied_ops: [], articles: [ARTICLE.article] } });
    }
    if (path === "api/icons") {
      return route.fulfill({ json: { format: 2, icons: {} } });
    }
    if (path === "api/ops") {
      return route.fulfill({ json: { status: "applied" } });
    }
    if (path === "api/articles/1") {
      return route.fulfill({ json: ARTICLE });
    }
    if (path === "api/images/12") {
      return route.fulfill({
        body: Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==", "base64"),
        headers: { "content-type": "image/png" },
      });
    }
    return route.fulfill({
      body: readFileSync(new URL(path, DIST)),
      headers: { "content-type": TYPES[path.split(".").pop()!], "content-security-policy": CSP },
    });
  });
  await page.goto("http://phone.test/#t=secret");
  await page.getByRole("link", { name: /First article/ }).click();
  await expect(page.getByText("字下げした項目。")).toBeVisible();
  await expect(page.locator(".li")).toHaveCSS("margin-left", /^[1-9]/);
  await expect(page.getByText("<script>alert(1)</script>")).toBeVisible();
  // The stored image comes as a blob: URL, which the CSP must let through.
  await expect.poll(() => page.getByRole("img", { name: "A figure" }).evaluate((img: HTMLImageElement) => img.naturalWidth)).toBe(1);
  expect(violations).toEqual([]);
});

test("dark-OS phone resolves dark theme before mobile.js finishes loading", async ({ page }) => {
  await page.emulateMedia({ colorScheme: "dark" });
  let releaseJs!: () => void;
  const holdJs = new Promise<void>((resolve) => {
    releaseJs = resolve;
  });
  await page.route("http://phone.test/**", async (route) => {
    const path = new URL(route.request().url()).pathname.slice(1) || "index.html";
    if (path === "mobile.js") {
      await holdJs;
    }
    return route.fulfill({
      body: readFileSync(new URL(path, DIST)),
      headers: { "content-type": TYPES[path.split(".").pop()!], "content-security-policy": CSP },
    });
  });

  await page.goto("http://phone.test/", { waitUntil: "commit" });
  await expect
    .poll(() =>
      page.evaluate(() => ({
        theme: document.documentElement.dataset.theme ?? null,
        bg: document.body ? getComputedStyle(document.body).backgroundColor : null,
      })),
    )
    .toEqual({ theme: "dark", bg: "rgb(28, 29, 31)" });
  releaseJs();
});
