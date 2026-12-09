// The phone page against a stand-in for its API (the server has its own tests in crates/lattice-server).
import { INDEX, expectInMenu, pickInMenu, showScope } from "./phone.ts";
import { expect, test, type Page } from "@playwright/test";

const row = (id: number, title: string, more: Record<string, unknown> = {}) => ({
  id,
  title,
  original_url: `https://example.com/${id}`,
  kind: "feed_inbox",
  domain: "example.com",
  site_name: "Example",
  feed_title: null,
  tags: [],
  groups: [],
  saved_at: "2026-11-01T00:00:00Z",
  read_status: "unread",
  favorite: false,
  ...more,
});

const ARTICLE = {
  format: 2,
  article: row(1, "First article"),
  target_language: "ja",
  summary: { text: "A short summary.", created_at: "2026-11-01T00:00:00Z", stale: false },
  blocks: [
    {
      id: 10,
      ordinal: 0,
      kind: "heading",
      text: "A heading",
      attrs: { level: 2 },
      translation: "見出し",
      units: [{ source: "A heading", translation: "見出し" }],
    },
    {
      id: 11,
      ordinal: 1,
      kind: "paragraph",
      text: "First sentence. Second sentence.",
      attrs: {},
      translation: "一文目。二文目。",
      units: [
        { source: "First sentence.", translation: "一文目。" },
        { source: "Second sentence.", translation: "二文目。" },
      ],
    },
    { id: 12, ordinal: 2, kind: "image", text: "A figure", attrs: { src: "https://example.com/figure.png" }, translation: null },
    {
      id: 13,
      ordinal: 3,
      kind: "paragraph",
      text: "See the link.",
      inlines: [{ t: "link", v: "See the link.", href: "https://example.com/more" }],
      attrs: {},
      translation: null,
    },
  ],
};

interface Op {
  id: string;
  op: { kind: string; [key: string]: unknown };
}

/** The operations the page sent. */
const sentOps = (seen: { path: string; body?: Op }[]) => seen.filter((r) => r.path.endsWith("/api/ops")).map((r) => r.body!);

async function start(page: Page, opts: { token?: boolean; index?: unknown; icons?: Record<string, string> } = {}) {
  const seen: { path: string; auth: string | null; body?: Op }[] = [];
  await page.route("**/api/**", (route) => {
    const url = new URL(route.request().url());
    const auth = route.request().headers()["authorization"] ?? null;
    seen.push({ path: url.pathname, auth, body: route.request().postDataJSON() as Op | undefined });
    if (auth !== "Bearer secret") {
      return route.fulfill({ status: 401, json: { error: "unauthorized" } });
    }
    if (url.pathname.endsWith("/api/ops")) {
      return route.fulfill({ json: { status: "applied" } });
    }
    if (url.pathname.endsWith("/api/index")) {
      return route.fulfill({
        json: opts.index ?? {
          format: 2,
          ...INDEX,
          generated_at: 1,
          ui_language: "ja",
          articles: [
            row(1, "First article"),
            row(2, "Read article", { read_status: "read" }),
            row(3, "Liked article", { read_status: "read", favorite: true }),
          ],
        },
      });
    }
    if (url.pathname.endsWith("/api/icons")) {
      return route.fulfill({ json: { format: 2, icons: opts.icons ?? {} } });
    }
    if (url.pathname.endsWith("/api/articles/1")) {
      return route.fulfill({ json: ARTICLE });
    }
    return route.fulfill({ status: 404, json: { error: "no such article" } });
  });
  await page.goto(opts.token === false ? "/mobile.html" : "/mobile.html#t=secret");
  return seen;
}

test.use({ viewport: { width: 390, height: 844 }, locale: "ja-JP" });

test("the token from the QR code leaves the address and stays for the next visit", async ({ page }) => {
  const seen = await start(page);
  await expect(page.getByText("First article")).toBeVisible();
  expect(page.url()).not.toContain("secret");
  await page.reload();
  await expect(page.getByText("First article")).toBeVisible();
  expect(seen.every((r) => r.auth === "Bearer secret")).toBe(true);
});

test("without a token the page says where to get one, and asks the server nothing", async ({ page }) => {
  const seen = await start(page, { token: false });
  await expect(page.getByText("QRコードを読み取ってください")).toBeVisible();
  expect(seen).toEqual([]);
});

test("a token the server no longer takes sends the reader back to the QR code", async ({ page }) => {
  await start(page);
  await page.getByText("First article").waitFor();
  await page.unroute("**/api/**");
  await page.route("**/api/**", (route) => route.fulfill({ status: 401, json: { error: "unauthorized" } }));
  await page.getByRole("button", { name: "更新" }).click();
  await expect(page.getByText("QRコードを読み取ってください")).toBeVisible();
  await page.reload();
  await expect(page.getByText("QRコードを読み取ってください")).toBeVisible();
});

test("a token the server turns away stays stored: it may have been another server on the port", async ({ page }) => {
  await start(page);
  await page.getByText("First article").waitFor();
  await page.unroute("**/api/**");
  await page.route("**/api/**", (route) => route.fulfill({ status: 401, json: {} }));
  await page.reload();
  await expect(page.getByText("QRコードを読み取ってください")).toBeVisible();
  await page.unroute("**/api/**");
  await start(page, { token: false });
  await expect(page.getByText("First article")).toBeVisible();
});

test("a new QR code opened in the same tab is taken without a reload", async ({ page }) => {
  await start(page, { token: false });
  await expect(page.getByText("QRコードを読み取ってください")).toBeVisible();
  await page.evaluate(() => (location.hash = "#t=secret"));
  await expect(page.getByText("First article")).toBeVisible();
  expect(page.url()).not.toContain("secret");
});

test("a failed refresh leaves the list on screen", async ({ page }) => {
  await start(page);
  await page.getByText("First article").waitFor();
  await page.unroute("**/api/**");
  await page.route("**/api/**", (route) => route.abort());
  await page.getByRole("button", { name: "更新" }).click();
  await expect(page.getByRole("alert")).toHaveText("接続できないので、保存した内容を表示しています");
  await expect(page.getByRole("alert")).toBeInViewport();
  await expect(page.getByText("First article")).toBeVisible();
});

test("the list filters by state and title", async ({ page }) => {
  await start(page);
  await expect(page.getByRole("link")).toHaveCount(1);
  await showScope(page, "すべての記事");
  await expect(page.getByRole("link")).toHaveCount(3);
  await showScope(page, "お気に入り");
  await expect(page.getByRole("link", { name: /Liked article/ })).toBeVisible();
  await expect(page.getByRole("link")).toHaveCount(1);
  await showScope(page, "すべての記事");
  await page.getByRole("searchbox").fill("read");
  await expect(page.getByRole("link")).toHaveCount(1);
  await page.getByRole("link", { name: /Read article/ }).waitFor();
});

test("the filter sheet narrows the list as the PC's filters do, and the bar says what is on", async ({ page }) => {
  await start(page, {
    index: {
      format: 2,
      ...INDEX,
      generated_at: 1,
      ui_language: "ja",
      applied_ops: [],
      groups: [{ id: 7, name: "あとで読む", created_at: "2026-11-01T00:00:00Z", count: 1 }],
      articles: [
        row(1, "Postgres MVCC", { feed_id: 1, feed_title: "DB Weekly", tags: ["postgres", "mvcc"], groups: [7] }),
        row(2, "SQLite WAL", { feed_id: 1, feed_title: "DB Weekly", tags: ["sqlite"] }),
        row(3, "CSS grid", { feed_id: 2, feed_title: "CSS Weekly", tags: ["css"], read_status: "read" }),
      ],
    },
  });
  await expect(page.getByRole("link")).toHaveCount(2);
  await page.getByRole("button", { name: "絞り込み", exact: true }).click();
  const sheet = page.getByRole("dialog", { name: "絞り込み" });
  await sheet.getByRole("region", { name: "表示" }).getByRole("button", { name: "すべての記事", exact: true }).click();
  await sheet
    .getByRole("region", { name: "ソース" })
    .getByRole("button", { name: /DB Weekly/ })
    .click();
  await expect(sheet.getByRole("button", { name: "2件を表示" })).toBeVisible();
  await expect(
    sheet.getByRole("region", { name: "ソース" }).getByRole("button", { name: /CSS Weekly/ }),
    "its own choice does not hide the others",
  ).toContainText("1");
  await sheet.getByRole("region", { name: "表示" }).getByRole("button", { name: "あとで読む", exact: true }).click();
  await sheet.getByRole("button", { name: "1件を表示" }).click();
  await expect(sheet).toBeHidden();
  await expect(page.getByRole("link")).toHaveCount(1);
  await expect(page.getByRole("link", { name: /Postgres MVCC/ })).toBeVisible();
  await expect(page.getByRole("banner")).toContainText("あとで読む · DB Weekly · 1件");
  await page.getByRole("button", { name: "絞り込み", exact: true }).click();
  await sheet.getByRole("button", { name: "絞り込みを解除" }).click();
  await sheet.getByRole("button", { name: "閉じる" }).click();
  await expect(page.getByRole("banner"), "the group is the scope, which the filters leave").toContainText("あとで読む · 1件");
  await showScope(page, "すべての記事");
  await expect(page.getByRole("link")).toHaveCount(3);
});

test("a group of read articles is a scope to show, as in the PC's sidebar", async ({ page }) => {
  const ddia = { id: 7, name: "DDIA", created_at: "2026-11-01T00:00:00Z", count: 1 };
  const index = {
    format: 2,
    ...INDEX,
    generated_at: 1,
    ui_language: "ja",
    applied_ops: [],
    groups: [ddia],
    articles: [row(1, "Replication", { groups: [7], read_status: "read" }), row(2, "Unread article")],
  };
  await start(page, { index });
  await expect(page.getByRole("link")).toHaveCount(1);
  await showScope(page, "DDIA");
  await expect(page.getByRole("link")).toHaveCount(1);
  await expect(page.getByRole("link", { name: /Replication/ })).toBeVisible();
  await page.reload();
  await expect(page.getByRole("link", { name: /Replication/ }), "the phone opens the group again").toBeVisible();

  // An older snapshot, made before the group, is what the phone reads while the PC is off.
  index.groups = [];
  await page.getByRole("button", { name: "更新" }).click();
  await expect(page.getByRole("banner")).toContainText("すべての記事 · 2件");
  index.groups = [ddia];
  await page.getByRole("button", { name: "更新" }).click();
  await expect(page.getByRole("banner"), "the PC's list has the group, so the phone shows it again").toContainText("DDIA · 1件");
});

test("an article read from 未読 stays in the list until the view changes", async ({ page }) => {
  await start(page);
  await page.getByRole("link", { name: /First article/ }).click();
  await page.getByRole("link", { name: "一覧" }).click();
  await expect(page.getByRole("link", { name: /First article/ })).toBeVisible();
  await showScope(page, "すべての記事");
  await showScope(page, "未読");
  await expect(page.getByRole("link", { name: /First article/ })).toHaveCount(0);
});

/** The QR code of https://lattice.example.ts.net/#t=secret&l=lib, as the settings screen draws it (the qrcode crate). */
const QR = [
  "111111100000111011111001001111111",
  "100000100000111111000100001000001",
  "101110101101110111100110101011101",
  "101110101001001110001011101011101",
  "101110101101000101100101001011101",
  "100000101011001110001000101000001",
  "111111101010101010101010101111111",
  "000000001111000100100110000000000",
  "101111100110110101001011101111100",
  "001000001100100010111101001101111",
  "110000100110100100101000110010100",
  "110000010100001010001100010011100",
  "100100101011100000110100110111010",
  "011110011010011110001101011001011",
  "001010110011011000010110011111110",
  "110101010010010010011110011101100",
  "100101110010101001110001010111001",
  "010100000011001011111001001101111",
  "011001110000011101001010110110110",
  "110011011101111011100000000111111",
  "111100110001010010001110000011000",
  "111100001100110101100001101000101",
  "100000101001000111001010111011010",
  "100000010011010100100100000101101",
  "100110110110110101000011111110011",
  "000000001001010000011101100010101",
  "111111100110111110100101101010100",
  "100000101111101000000111100011111",
  "101110101011111100110100111111011",
  "101110101001000110001111110011101",
  "101110101011011000010110101101100",
  "100000100110000010111110010011100",
  "111111101010010011011011101100010",
];

test("the page that asks for the QR code reads it with the camera: on iOS the home screen's page cannot be opened by it", async ({ page }) => {
  await page.addInitScript((rows: string[]) => {
    const canvas = document.createElement("canvas");
    const size = 8;
    canvas.width = canvas.height = (rows.length + 8) * size;
    const ctx = canvas.getContext("2d")!;
    const draw = () => {
      ctx.fillStyle = "#fff";
      ctx.fillRect(0, 0, canvas.width, canvas.height);
      ctx.fillStyle = "#000";
      rows.forEach((row, y) => [...row].forEach((c, x) => c === "1" && ctx.fillRect((x + 4) * size, (y + 4) * size, size, size)));
    };
    draw();
    // A canvas stream sends a frame only when the canvas is drawn.
    setInterval(draw, 100);
    Object.defineProperty(navigator, "mediaDevices", { value: { getUserMedia: () => Promise.resolve(canvas.captureStream(10)) } });
  }, QR);
  await start(page, { token: false });
  await page.getByRole("button", { name: "QRコードを読み取る" }).click();
  await expect(page.getByText("First article")).toBeVisible();
  expect(page.url()).not.toContain("secret");
});

test("without a camera the page that asks for the QR code offers the pasted link alone", async ({ page }) => {
  await page.addInitScript(() => Object.defineProperty(navigator, "mediaDevices", { value: undefined }));
  await start(page, { token: false });
  await expect(page.getByRole("textbox", { name: "接続用のリンク" })).toBeVisible();
  await expect(page.getByRole("button", { name: "QRコードを読み取る" })).toHaveCount(0);
});

test("a link pasted where the QR code is asked for connects, and one without a token says so", async ({ page }) => {
  await start(page, { token: false });
  const field = page.getByRole("textbox", { name: "接続用のリンク" });
  await field.fill("https://example.com/");
  await page.getByRole("button", { name: "接続" }).click();
  await expect(page.getByRole("alert")).toHaveText("このリンクには接続用のトークンがありません。");
  await field.fill("#t=secret&l=lib");
  await page.getByRole("button", { name: "接続" }).click();
  await expect(page.getByText("First article"), "a bare fragment is no URL, and is taken too").toBeVisible();
});

test("a row shows its site's icon, from one document of them all", async ({ page }) => {
  const dot = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";
  await start(page, { icons: { "example.com": dot } });
  const icon = page.getByRole("link", { name: /First article/ }).locator("img");
  await expect(icon).toHaveAttribute("src", dot);
  await expect.poll(() => icon.evaluate((img: HTMLImageElement) => img.naturalWidth)).toBe(1);
});

test("a row shows what the PC's row shows", async ({ page }) => {
  await start(page, {
    index: {
      format: 2,
      ...INDEX,
      generated_at: Math.floor(Date.now() / 1000),
      ui_language: "ja",
      applied_ops: [],
      articles: [row(1, "First article", { feed_title: "Rust Blog", relevance: 5, favorite: true, tags: ["rust", "async"], fetch_status: "failed" })],
    },
  });
  const link = page.getByRole("link", { name: /First article/ });
  await expect(link).toContainText("Rust Blog");
  await expect(link).toContainText("11/01");
  await expect(link).toContainText("重要5");
  await expect(link).toContainText("★");
  await expect(link).toContainText("取得失敗");
  await expect(link).toContainText("rust · async");
});

test("a dimension with many values can be searched in the sheet, prefix matches first", async ({ page }) => {
  const tags = Array.from({ length: 40 }, (_, i) => `tag${i}`).concat(["postgres", "mypostgres"]);
  await start(page, {
    index: {
      format: 2,
      ...INDEX,
      generated_at: 1,
      ui_language: "ja",
      applied_ops: [],
      articles: [row(1, "First article", { tags }), row(2, "Second", { tags: ["postgres"] })],
    },
  });
  await page.getByRole("button", { name: "絞り込み", exact: true }).click();
  const region = page.getByRole("dialog").getByRole("region", { name: "タグ" });
  await expect(region.getByRole("button", { name: /^tag\d+/ })).not.toHaveCount(40);
  await region.getByRole("searchbox", { name: "タグで絞り込む" }).fill("postgres");
  await expect(region.locator(".m-chip")).toHaveText([/^postgres/, /^mypostgres/]);
  await region.getByRole("button", { name: /^postgres/ }).click();
  await region.getByRole("searchbox", { name: "タグで絞り込む" }).fill("tag1");
  await expect(region.getByRole("button", { name: /^postgres/ }), "the chosen one stays in view").toHaveAttribute("aria-pressed", "true");
  await region.getByRole("searchbox", { name: "タグで絞り込む" }).fill("mypostgres");
  await region.getByRole("button", { name: /^mypostgres/ }).click();
  await region.getByRole("searchbox", { name: "タグで絞り込む" }).fill("");
  await expect(region.getByRole("button", { name: /^mypostgres/ }), "chosen beyond the first values, it stays in view").toHaveAttribute("aria-pressed", "true");
});

test("an image the PC stored shows in the text, fetched with the token; one it has not stays a link", async ({ page }) => {
  const asked: (string | undefined)[] = [];
  await start(page);
  await page.route("**/api/images/12", (route) => {
    asked.push(route.request().headers()["authorization"]);
    return route.fulfill({
      body: Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==", "base64"),
      headers: { "content-type": "image/png" },
    });
  });
  await page.getByRole("link", { name: /First article/ }).click();
  const img = page.getByRole("img", { name: "A figure" });
  await expect(img).toHaveAttribute("src", /^blob:/);
  expect(asked).toEqual(["Bearer secret"]);
  await page.unroute("**/api/images/12");
  await page.route("**/api/images/12", (route) => route.fulfill({ status: 200, body: "<html>login</html>", headers: { "content-type": "text/html" } }));
  await page.reload();
  await expect(page.getByRole("link", { name: "画像: A figure" }), "a tunnel's page in place of the image").toBeVisible();
  await page.unroute("**/api/images/12");
  await page.route("**/api/images/12", (route) => route.fulfill({ body: "not an image", headers: { "content-type": "image/png" } }));
  await page.reload();
  await expect(page.getByRole("link", { name: "画像: A figure" }), "an image that does not render").toBeVisible();
});

test("a PDF figure the PC has not stored is named without its internal src", async ({ page }) => {
  await start(page);
  const figure = { id: 14, ordinal: 0, kind: "image", text: "", attrs: { src: "pdf-figure:0123456789abcdef/12.0" }, translation: null };
  const captioned = { ...figure, id: 15, ordinal: 1, text: "Figure 6-13", attrs: { src: "pdf-figure:0123456789abcdef/13.0" } };
  await page.route("**/api/articles/1", (route) => route.fulfill({ json: { ...ARTICLE, blocks: [figure, captioned] } }));
  await page.getByRole("link", { name: /First article/ }).click();
  await expect(page.getByText("画像: PDFの図")).toBeVisible();
  await expect(page.getByText("画像: Figure 6-13"), "one before its caption keeps the caption's label").toBeVisible();
  await expect(page.getByText(/pdf-figure:/)).toHaveCount(0);
});

test("an EPUB image the PC has not stored is named by its file name", async ({ page }) => {
  await start(page);
  const image = { id: 14, ordinal: 0, kind: "image", text: "", attrs: { src: "epub:/OEBPS/Images/fig%201.svg" }, translation: null };
  // A `%` the book left unencoded is kept by the URL parser and does not decode.
  const raw = { ...image, id: 15, ordinal: 1, attrs: { src: "epub:/OEBPS/Images/100%.png" } };
  await page.route("**/api/articles/1", (route) => route.fulfill({ json: { ...ARTICLE, blocks: [image, raw] } }));
  await page.getByRole("link", { name: /First article/ }).click();
  await expect(page.getByText("画像: fig 1.svg")).toBeVisible();
  await expect(page.getByText("画像: 100%.png")).toBeVisible();
  await expect(page.getByText(/epub:/)).toHaveCount(0);
});

test("the icons are fetched once a page, and a refresh while they come keeps them", async ({ page }) => {
  const dot = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";
  let asked = 0;
  // The first page's own ask is answered first: only the reloaded page's are counted.
  const first = page.waitForResponse("**/api/icons");
  await start(page);
  await first;
  await page.route("**/api/icons", async (route) => {
    asked++;
    await new Promise((r) => setTimeout(r, 1500));
    await route.fulfill({ json: { format: 2, icons: { "example.com": dot } } });
  });
  await page.reload();
  await page.getByText("First article").waitFor();
  await page.getByRole("button", { name: "更新" }).click();
  await expect(page.getByRole("link", { name: /First article/ }).locator("img")).toHaveAttribute("src", dot);
  // The icons would be asked for after the list: once it has come, an ask would have gone out.
  const list = page.waitForResponse("**/api/index");
  await page.getByRole("button", { name: "更新" }).click();
  await list;
  await expect(page.getByRole("button", { name: "更新" })).toBeEnabled();
  expect(asked).toBe(1);
});

test("a new token of the same library keeps the view; another library's starts over", async ({ page }) => {
  await start(page);
  await page.evaluate(() => (location.hash = "#t=secret&l=lib"));
  await page.getByText("First article").waitFor();
  await showScope(page, "すべての記事");
  await expect(page.getByRole("link")).toHaveCount(3);
  // A fragment that differs, of the same library: a regenerated token.
  await page.evaluate(() => (location.hash = "#t=secret&l=lib&again=1"));
  await expect(page.getByText("すべての記事 · 3件")).toBeVisible();
  await expect(page.getByRole("link")).toHaveCount(3);
  await page.evaluate(() => (location.hash = "#t=secret&l=other"));
  await expect(page.getByText("未読 · 1件"), "another library starts from 未読").toBeVisible();
});

test("a link without l= opened again is of the same library", async ({ page }) => {
  await start(page);
  await showScope(page, "すべての記事");
  await page.evaluate(() => (location.hash = "#t=secret&again=1"));
  await expect(page.getByText("すべての記事 · 3件")).toBeVisible();
  await expect(page.getByRole("link")).toHaveCount(3);
});

const LONG = {
  format: 2,
  ...INDEX,
  generated_at: 1,
  ui_language: "ja",
  applied_ops: [],
  articles: Array.from({ length: 150 }, (_, i) => (i === 60 ? row(1, "First article") : row(i + 100, `Article ${i}`))),
};

test("going back from an article returns to the same place, and adds nothing to history", async ({ page }) => {
  await start(page, { index: LONG });
  await showScope(page, "すべての記事");
  await page.getByRole("link", { name: /First article/ }).scrollIntoViewIfNeeded();
  const place = await page.evaluate(() => scrollY);
  expect(place).toBeGreaterThan(500);
  const before = await page.evaluate(() => history.length);
  await page.getByRole("link", { name: /First article/ }).click();
  await expect(page.getByRole("heading", { name: "First article" })).toBeVisible();
  await expect.poll(() => page.evaluate(() => scrollY)).toBe(0);
  await page.getByRole("link", { name: "一覧" }).click();
  await expect(page.getByRole("link", { name: /First article/ })).toBeVisible();
  await expect.poll(() => page.evaluate(() => scrollY)).toBe(place);
  expect(await page.evaluate(() => history.length), "the article is the only new entry").toBe(before + 1);
  await page.goBack();
  await expect(page.getByRole("link", { name: /First article/ })).toHaveCount(0);
});

test("the phone's back button also returns to the same place", async ({ page }) => {
  await start(page, { index: LONG });
  await showScope(page, "すべての記事");
  await page.getByRole("link", { name: /First article/ }).scrollIntoViewIfNeeded();
  const place = await page.evaluate(() => scrollY);
  await page.getByRole("link", { name: /First article/ }).click();
  await expect(page.getByRole("heading", { name: "First article" })).toBeVisible();
  await page.goBack();
  await expect.poll(() => page.evaluate(() => scrollY)).toBe(place);
});

test("a different list starts at its top", async ({ page }) => {
  await start(page, { index: LONG });
  await page.getByRole("link", { name: /First article/ }).scrollIntoViewIfNeeded();
  await showScope(page, "すべての記事");
  await expect.poll(() => page.evaluate(() => scrollY)).toBe(0);
});

/** How far down the screen the row of `name` is. */
const rowTop = (page: Page, name: RegExp) => page.getByRole("link", { name }).evaluate((el) => Math.round(el.getBoundingClientRect().top));

test("the page loaded again (the phone dropped it in the background) shows the same list where it was left", async ({ page }) => {
  await start(page, { index: LONG });
  await showScope(page, "すべての記事");
  await page.getByRole("link", { name: /First article/ }).evaluate((el) => {
    el.scrollIntoView({ block: "start" });
    scrollBy(0, -123);
  });
  const left = await rowTop(page, /First article/);
  await expect.poll(() => page.evaluate(() => localStorage.getItem("lattice.mobile.listPlace") ?? "")).toContain('"id":1');
  await page.reload();
  await expect(page.getByRole("button", { name: "絞り込み", exact: true })).toBeVisible();
  await expect.poll(() => rowTop(page, /First article/)).toBe(left);
  await expect(page.getByText("すべての記事 · 150件"), "the list it showed, not 未読").toBeVisible();
});

test("an article opens where it was left on this phone, after going back and after a reload", async ({ page }) => {
  await start(page);
  const blocks = Array.from({ length: 60 }, (_, i) => ({
    id: 100 + i,
    ordinal: i,
    kind: "paragraph",
    text: `Phone paragraph ${i}.`,
    attrs: {},
    translation: null,
  }));
  await page.route("**/api/articles/1", (route) => route.fulfill({ json: { ...ARTICLE, blocks } }));
  const blockTop = () =>
    page.evaluate(() => [...document.querySelectorAll<HTMLElement>("[data-block]")].find((b) => b.getBoundingClientRect().bottom > 0)?.textContent);
  await page.getByRole("link", { name: /First article/ }).click();
  await page.getByText("Phone paragraph 30.").evaluate((el) => el.scrollIntoView({ block: "start" }));
  await expect.poll(() => page.evaluate(() => localStorage.getItem("lattice.readingPlaces") ?? "")).toContain("Phone paragraph 30.");
  // The scrolled bar hides while scrolling down; tapping the top band brings it back without moving the reading place.
  await page.mouse.click(195, 20);
  await page.getByRole("link", { name: "一覧" }).click();
  await page.getByRole("link", { name: /First article/ }).click();
  await expect.poll(blockTop).toBe("Phone paragraph 30.");
  await expect(page.locator("header.m-bar"), "restoring the reading place keeps the bar visible").not.toHaveClass(/m-bar-hidden/);
  await page.reload();
  await expect.poll(blockTop).toBe("Phone paragraph 30.");
  await expect(page.locator("header.m-bar"), "reloading at a saved reading place keeps the bar visible").not.toHaveClass(/m-bar-hidden/);
});

test("the answer to the latest request wins, whatever order they come back in", async ({ page }) => {
  await start(page);
  await page.getByText("First article").waitFor();
  let release = () => {};
  const held = new Promise<void>((resolve) => (release = resolve));
  let calls = 0;
  await page.unroute("**/api/**");
  await page.route("**/api/index", async (route) => {
    calls++;
    if (calls === 1) {
      await held;
      return route.fulfill({ status: 401, json: {} });
    }
    return route.fulfill({ json: { format: 2, ...INDEX, generated_at: 2, ui_language: "ja", applied_ops: [], articles: [row(9, "Newer article")] } });
  });
  await page.getByRole("button", { name: "更新" }).click();
  await expect.poll(() => calls).toBe(1);
  await page.evaluate(() => (location.hash = "#t=secret"));
  await expect(page.getByText("Newer article")).toBeVisible();
  release();
  await page.waitForTimeout(100);
  await expect(page.getByText("Newer article")).toBeVisible();
  await expect(page.getByText("QRコードを読み取ってください")).toHaveCount(0);
});

test("a summary made before the article changed says so", async ({ page }) => {
  await start(page);
  await page.route("**/api/articles/1", (route) => route.fulfill({ json: { ...ARTICLE, summary: { ...ARTICLE.summary, stale: true } } }));
  await page.getByRole("link", { name: /First article/ }).click();
  await page.getByRole("button", { name: "要約", exact: true }).click();
  const sheet = page.getByRole("dialog", { name: "要約" });
  await expect(sheet.getByText("A short summary.")).toBeVisible();
  await expect(sheet.locator(".m-note")).toBeVisible();
});

test("a long list draws a page at a time", async ({ page }) => {
  const articles = Array.from({ length: 150 }, (_, i) => row(i + 1, `Article ${i + 1}`));
  await start(page, { index: { format: 2, ...INDEX, generated_at: 1, ui_language: "ja", applied_ops: [], articles } });
  await expect(page.getByRole("link")).toHaveCount(100);
  await page.getByRole("button", { name: "もっと見る(残り50件)" }).click();
  await expect(page.getByRole("link")).toHaveCount(150);
});

test("the article shows original, translated and mixed text, and remembers the choice", async ({ page }) => {
  await start(page);
  await page.getByRole("link", { name: /First article/ }).click();
  await expect(page.getByText("一文目。")).toBeVisible();
  await expect(page.getByRole("heading", { name: "見出し" })).toBeVisible();
  await page.getByRole("button", { name: "原文" }).click();
  await expect(page.getByText("First sentence.")).toBeVisible();
  await expect(page.getByText("一文目。")).toHaveCount(0);
  await page.getByRole("button", { name: "混在" }).click();
  await expect(page.getByText("50%")).toBeVisible();
  await page.getByRole("button", { name: "日本語の割合を上げる" }).click();
  await expect(page.getByText("60%")).toBeVisible();
  await page.reload();
  await expect(page.getByText("60%")).toBeVisible();
});

test("tapping a sentence shows its other language, and a selection leaves it alone", async ({ page }) => {
  await start(page);
  await page.getByRole("link", { name: /First article/ }).click();
  await page.getByText("一文目。").click();
  await expect(page.getByText("First sentence.")).toBeVisible();
  await expect(page.getByText("二文目。")).toBeVisible();
  await page.getByRole("button", { name: "原文" }).click();
  await expect(page.getByText("一文目。")).toHaveCount(0);
  await expect(page.getByText("First sentence.")).toBeVisible();
  await page.getByRole("button", { name: "訳文" }).click();
  await expect(page.getByText("一文目。")).toBeVisible();
  await page.evaluate(() => {
    const el = [...document.querySelectorAll(".sent")].find((e) => e.textContent === "一文目。")!;
    getSelection()!.selectAllChildren(el);
  });
  await page.getByText("一文目。").dispatchEvent("click");
  await expect(page.getByText("一文目。")).toBeVisible();
});

test("an article with nothing to translate says so, not that it waits for a translation", async ({ page }) => {
  await start(page);
  await page.route("**/api/articles/1", (route) =>
    route.fulfill({ json: { ...ARTICLE, blocks: [{ id: 20, ordinal: 0, kind: "code", text: "let x = 1;", attrs: {}, translation: null }] } }),
  );
  await page.getByRole("link", { name: /First article/ }).click();
  await expect(page.getByText("let x = 1;")).toBeVisible();
  await expect(page.getByText("まだ翻訳されていません")).toHaveCount(0);
});

test("article content cannot run or load anything", async ({ page }) => {
  const remote: string[] = [];
  page.on("request", (r) => {
    if (!r.url().includes("localhost")) {
      remote.push(r.url());
    }
  });
  await start(page);
  await page.getByRole("link", { name: /First article/ }).click();
  await expect(page.getByRole("link", { name: "画像: A figure" })).toBeVisible();
  expect(remote).toEqual([]);
  await expect(page.locator("img")).toHaveCount(0);
});

test("the page fits the phone's width", async ({ page }) => {
  await start(page);
  await page.getByRole("link", { name: /First article/ }).click();
  await expect(page.getByText("一文目。")).toBeVisible();
  const overflow = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
  expect(overflow).toBeLessThanOrEqual(0);
});

test("every button can be tapped over its whole height", async ({ page }) => {
  await start(page);
  await page.getByText("First article").waitFor();
  const small = async () =>
    page.evaluate(() =>
      // Not those in the closed filter sheet.
      [...document.querySelectorAll("button")]
        .filter((b) => b.checkVisibility())
        .flatMap((b) => {
          const r = b.getBoundingClientRect();
          const hit = (y: number) => document.elementFromPoint(r.left + r.width / 2, y) === b;
          return r.height >= 40 && hit(r.top + 1) && hit(r.bottom - 1) ? [] : [b.textContent];
        }),
    );
  expect(await small()).toEqual([]);
  await page.getByRole("link", { name: /First article/ }).click();
  await page.getByRole("button", { name: "混在" }).click();
  expect(await small()).toEqual([]);
});

test("opening an article marks it read, here at once and on the PC by an operation", async ({ page }) => {
  const seen = await start(page);
  await page.getByRole("link", { name: /First article/ }).click();
  await expectInMenu(page, "未読に戻す");
  await expect.poll(() => sentOps(seen).map((o) => o.op)).toEqual([{ kind: "set_read", article_id: 1, read: true }]);
  await page.getByRole("link", { name: "一覧" }).click();
  await expect(page.getByRole("link", { name: /First article/ }), "kept where it was read, as on the PC").toBeVisible();
});

test("an article already read is not marked again", async ({ page }) => {
  const seen = await start(page);
  await page.route("**/api/articles/2", (route) => route.fulfill({ json: { ...ARTICLE, article: row(2, "Read article", { read_status: "read" }) } }));
  await showScope(page, "すべての記事");
  await page.getByRole("link", { name: /Read article/ }).click();
  await expectInMenu(page, "未読に戻す");
  expect(sentOps(seen)).toEqual([]);
});

test("favorites and read state can be changed from the article", async ({ page }) => {
  const seen = await start(page);
  await page.getByRole("link", { name: /First article/ }).click();
  await pickInMenu(page, "お気に入りに追加");
  await expectInMenu(page, "お気に入りから外す");
  await pickInMenu(page, "未読に戻す");
  await expectInMenu(page, "既読にする");
  await expect
    .poll(() => sentOps(seen).map((o) => o.op))
    .toEqual([
      { kind: "set_read", article_id: 1, read: true },
      { kind: "set_favorite", article_id: 1, favorite: true },
      { kind: "set_read", article_id: 1, read: false },
    ]);
  expect(new Set(sentOps(seen).map((o) => o.id)).size).toBe(3);
});

test("what cannot be sent waits on the phone, across a reload, and goes when it can", async ({ page }) => {
  const seen = await start(page);
  await page.getByText("First article").waitFor();
  await page.route("**/api/ops", (route) => route.abort());
  await page.getByRole("link", { name: /First article/ }).click();
  await expectInMenu(page, "未読に戻す");
  await page.getByRole("link", { name: "一覧" }).click();
  await expect(page.getByText("未送信1件")).toBeVisible();
  await page.reload();
  await expect(page.getByText("未送信1件")).toBeVisible();
  await expect(page.getByRole("link", { name: /First article/ }), "still shown as read").toHaveCount(0);
  await page.unroute("**/api/ops");
  await page.getByRole("button", { name: "更新" }).click();
  await expect(page.getByText("未送信1件")).toHaveCount(0);
  expect(sentOps(seen).at(-1)?.op).toEqual({ kind: "set_read", article_id: 1, read: true });
});

test("an operation the list reflects stops being kept, and sending it never happens twice", async ({ page }) => {
  const seen = await start(page);
  await page.getByText("First article").waitFor();
  await showScope(page, "すべての記事");
  await page.getByRole("link", { name: /First article/ }).click();
  await expectInMenu(page, "未読に戻す");
  await expect.poll(() => sentOps(seen).length).toBe(1);
  const id = sentOps(seen)[0].id;
  await page.getByRole("link", { name: "一覧" }).click();
  await page.route("**/api/index", (route) =>
    route.fulfill({ json: { format: 2, ...INDEX, generated_at: 2, ui_language: "ja", applied_ops: [id], articles: [row(1, "First article")] } }),
  );
  await page.getByRole("button", { name: "更新" }).click();
  await expect(page.locator("a.unread"), "the server's word now counts: it says unread").toHaveCount(1);
  await page.reload();
  await expect(page.locator("a.unread")).toHaveCount(1);
  expect(sentOps(seen).length).toBe(1);
});

test("an operation the server refuses is dropped, and the reader is told which and why", async ({ page }) => {
  await start(page);
  await page.getByText("First article").waitFor();
  await page.route("**/api/ops", (route) => route.fulfill({ status: 422, json: { error: '{"code":"mobile.badUrl","params":{}}' } }));
  await page.getByLabel("URLを保存").fill("https://example.com/one");
  await page.getByRole("button", { name: "URLを保存" }).click();
  await page.getByLabel("URLを保存").fill("https://example.com/two");
  await page.getByRole("button", { name: "URLを保存" }).click();
  await expect(page.getByRole("alert")).toContainText("https://example.com/one");
  await expect(page.getByRole("alert")).toContainText("https://example.com/two");
  await expect(page.getByRole("alert")).toContainText("http://かhttps://");
  await expect(page.getByText("未送信")).toHaveCount(0);
});

for (const [name, answer] of [
  ["a proxy's 403 page", { status: 403, contentType: "text/html", body: "<h1>Forbidden</h1>" }],
  ["a captive portal's 200 page", { status: 200, contentType: "text/html", body: "<h1>Sign in to this Wi-Fi</h1>" }],
  ["a read-only server", { status: 403, json: { error: '{"code":"mobile.readOnly","params":{}}' } }],
  ["a tunnel with the PC off", { status: 502, contentType: "text/html", body: "Bad gateway" }],
] as const) {
  test(`an operation answered by ${name} is kept and goes later`, async ({ page }) => {
    const seen = await start(page);
    await page.getByText("First article").waitFor();
    await page.route("**/api/ops", (route) => route.fulfill(answer));
    await page.getByLabel("URLを保存").fill("https://example.com/kept");
    await page.getByRole("button", { name: "URLを保存" }).click();
    await expect(page.getByText("未送信1件")).toBeVisible();
    await page.unroute("**/api/ops");
    await page.reload();
    await expect(page.getByText("未送信1件")).toHaveCount(0);
    expect(sentOps(seen).at(-1)?.op).toEqual({ kind: "save_url", url: "https://example.com/kept" });
  });
}

test("what can never get through can be discarded", async ({ page }) => {
  const seen = await start(page);
  await page.getByText("First article").waitFor();
  await page.route("**/api/ops", (route) => route.abort());
  await page.getByLabel("URLを保存").fill("https://example.com/stuck");
  await page.getByRole("button", { name: "URLを保存" }).click();
  await expect(page.getByText("未送信1件")).toBeVisible();
  page.on("dialog", (d) => void d.accept());
  await page.getByRole("button", { name: "破棄" }).click();
  await expect(page.getByText("未送信")).toHaveCount(0);
  await page.unroute("**/api/ops");
  await page.reload();
  await page.getByText("First article").waitFor();
  expect(sentOps(seen)).toEqual([]);
});

test("two tabs share what waits: one does not erase the other's", async ({ page, context }) => {
  await start(page);
  await page.getByText("First article").waitFor();
  await page.route("**/api/ops", (route) => route.abort());
  const other = await context.newPage();
  await start(other, { token: false });
  await other.route("**/api/ops", (route) => route.abort());
  await other.getByText("First article").waitFor();
  await other.getByLabel("URLを保存").fill("https://example.com/other");
  await other.getByRole("button", { name: "URLを保存" }).click();
  await expect(other.getByText("未送信1件")).toBeVisible();
  await expect(page.getByText("未送信1件"), "the first tab sees it too").toBeVisible();
  await other.close();
  await page.getByLabel("URLを保存").fill("https://example.com/first");
  await page.getByRole("button", { name: "URLを保存" }).click();
  await expect(page.getByText("未送信2件")).toBeVisible();
  await page.reload();
  await expect(page.getByText("未送信2件")).toBeVisible();
});

test("what waits goes when the reader comes back to the page", async ({ page }) => {
  const seen = await start(page);
  await page.getByText("First article").waitFor();
  await page.route("**/api/ops", (route) => route.abort());
  await page.getByLabel("URLを保存").fill("https://example.com/later");
  await page.getByRole("button", { name: "URLを保存" }).click();
  await expect(page.getByText("未送信1件")).toBeVisible();
  await page.unroute("**/api/ops");
  await page.evaluate(() => document.dispatchEvent(new Event("visibilitychange")));
  await expect(page.getByText("未送信1件")).toHaveCount(0);
  expect(sentOps(seen).at(-1)?.op).toEqual({ kind: "save_url", url: "https://example.com/later" });
});

test("the article's menu copies its URL and says so", async ({ page }) => {
  await start(page);
  await page.evaluate(() => {
    navigator.clipboard.writeText = (text) => {
      (window as unknown as { copied: string }).copied = text;
      return Promise.resolve();
    };
  });
  await page.getByRole("link", { name: /First article/ }).click();
  await pickInMenu(page, "URLをコピー");
  await expect(page.getByRole("status")).toHaveText("URLをコピーしました");
  expect(await page.evaluate(() => (window as unknown as { copied: string }).copied)).toBe("https://example.com/1");

  // Served as plain http on the home network, the page has no navigator.clipboard.
  await page.evaluate(() => {
    Object.defineProperty(window, "isSecureContext", { value: false });
    (window as unknown as { copied: string }).copied = "";
    document.addEventListener("copy", (e) => {
      (window as unknown as { copied: string }).copied = (e.target as HTMLTextAreaElement).value;
    });
  });
  await pickInMenu(page, "URLをコピー");
  await expect(page.getByRole("status")).toHaveText("URLをコピーしました");
  expect(await page.evaluate(() => (window as unknown as { copied: string }).copied)).toBe("https://example.com/1");
  await expect(page.locator("textarea")).toHaveCount(0);
});

test("the article's translation can be asked of the PC, from the menu or where it says there is none", async ({ page }) => {
  const seen = await start(page);
  await page.getByRole("link", { name: /First article/ }).click();
  await pickInMenu(page, "残りを翻訳");
  await expect(page.getByRole("status")).toHaveText(/PCに翻訳を頼みました/);

  const untranslated = ARTICLE.blocks.map((b) => ({ ...b, translation: null, units: undefined }));
  await page.route("**/api/articles/1", (route) => route.fulfill({ json: { ...ARTICLE, blocks: untranslated } }));
  await page.reload();
  await page.getByRole("button", { name: "訳文" }).click();
  await expect(page.getByText("まだ翻訳されていません")).toBeVisible();
  await page.getByRole("button", { name: "翻訳する" }).click();
  await expect
    .poll(() =>
      sentOps(seen)
        .filter((o) => o.op.kind === "translate")
        .map((o) => o.op),
    )
    .toEqual([
      { kind: "translate", article_id: 1 },
      { kind: "translate", article_id: 1 },
    ]);

  const done = ARTICLE.blocks.filter((b) => b.translation != null);
  await page.route("**/api/articles/1", (route) => route.fulfill({ json: { ...ARTICLE, blocks: done } }));
  await page.reload();
  await page.getByRole("button", { name: "メニュー" }).click();
  await expect(page.getByRole("menuitem", { name: "URLをコピー" })).toBeVisible();
  await expect(page.getByRole("menuitem", { name: /翻訳/ }), "nothing is left to translate").toHaveCount(0);
});

test("a read-only server offers no operations and marks nothing", async ({ page }) => {
  const seen = await start(page, {
    index: { format: 2, ...INDEX, generated_at: 1, ui_language: "ja", applied_ops: [], read_only: true, articles: [row(1, "First article")] },
  });
  await expect(page.getByLabel("URLを保存")).toHaveCount(0);
  await page.getByRole("link", { name: /First article/ }).click();
  await page.getByRole("heading", { name: "First article" }).waitFor();
  await page.getByRole("button", { name: "メニュー" }).click();
  await expect(page.getByRole("menuitem", { name: /お気に入り|未読|既読|翻訳/ })).toHaveCount(0);
  await expect(page.getByRole("menuitem", { name: "URLをコピー" }), "copying changes nothing").toBeVisible();
  await page.keyboard.press("Escape");
  await page.getByRole("button", { name: "原文" }).click();
  await page.evaluate(() => {
    const text = [...document.querySelectorAll(".sent")].find((e) => e.textContent === "Second sentence.")!.firstChild!;
    const range = document.createRange();
    range.setStart(text, 0);
    range.setEnd(text, "Second".length);
    getSelection()!.addRange(range);
  });
  await page.waitForTimeout(100);
  await expect(page.getByRole("button", { name: /単語を登録/ })).toHaveCount(0);
  expect(sentOps(seen)).toEqual([]);
  await expect(page.getByRole("alert")).toHaveCount(0);
});

test("reloading on an article does not undo marking it unread", async ({ page }) => {
  const seen = await start(page);
  await page.getByRole("link", { name: /First article/ }).click();
  await pickInMenu(page, "未読に戻す");
  await expectInMenu(page, "既読にする");
  await expect.poll(() => sentOps(seen).length).toBe(2);
  await page.reload();
  await expectInMenu(page, "既読にする");
  expect(sentOps(seen).length).toBe(2);
});

test("the open article follows the list once the list has settled what was done", async ({ page }) => {
  const seen = await start(page);
  await showScope(page, "すべての記事");
  await page.getByRole("link", { name: /First article/ }).click();
  await expectInMenu(page, "未読に戻す");
  await expect.poll(() => sentOps(seen).length).toBe(1);
  await page.route("**/api/index", (route) =>
    route.fulfill({
      json: {
        format: 2,
        ...INDEX,
        generated_at: 2,
        ui_language: "ja",
        applied_ops: [sentOps(seen)[0].id],
        articles: [row(1, "First article", { read_status: "read" })],
      },
    }),
  );
  await page.reload();
  await expectInMenu(page, "未読に戻す", "its own copy still says unread; the list knows better");
});

test("another library's QR code clears what waits; a new token of this one keeps it", async ({ page }) => {
  const seen = await start(page, { token: false });
  await page.goto("/mobile.html#t=secret&l=first");
  await page.getByText("First article").waitFor();
  await page.route("**/api/ops", (route) => route.abort());
  await page.getByLabel("URLを保存").fill("https://example.com/waiting");
  await page.getByRole("button", { name: "URLを保存" }).click();
  await expect(page.getByText("未送信1件")).toBeVisible();
  await page.evaluate(() => (location.hash = "#t=secret&l=first"));
  await expect(page.getByText("未送信1件")).toBeVisible();
  await page.evaluate(() => (location.hash = "#t=secret&l=another"));
  await expect(page.getByText("未送信")).toHaveCount(0);
  await page.unroute("**/api/ops");
  await page.reload();
  await page.getByText("First article").waitFor();
  expect(sentOps(seen)).toEqual([]);
});

test("a URL can be saved from the list, by the button or the keyboard's Go", async ({ page }) => {
  const seen = await start(page);
  await page.getByText("First article").waitFor();
  const box = page.getByLabel("URLを保存");
  const button = page.getByRole("button", { name: "URLを保存" });
  await expect(button).toBeDisabled();
  await box.fill("example.com/no-scheme");
  await expect(button, "refused while the text is there to correct").toBeDisabled();
  await box.press("Enter");
  await expect(box).toHaveValue("example.com/no-scheme");
  await box.fill(" https://example.com/new ");
  await button.click();
  await expect(box).toHaveValue("");
  await expect(page.getByRole("status")).toContainText("受け付けました");
  await box.fill("https://example.com/go");
  await box.press("Enter");
  await expect(box).toHaveValue("");
  await expect
    .poll(() => sentOps(seen).map((o) => o.op))
    .toEqual([
      { kind: "save_url", url: "https://example.com/new" },
      { kind: "save_url", url: "https://example.com/go" },
    ]);
});

test("a selected word can be saved with its sentence and source", async ({ page }) => {
  const seen = await start(page);
  await page.getByRole("link", { name: /First article/ }).click();
  await page.getByRole("button", { name: "原文" }).click();
  await expect(page.locator(".sent").getByText("Second sentence.", { exact: true })).toBeVisible();
  await page.evaluate(() => {
    const el = [...document.querySelectorAll(".sent")].find((e) => e.textContent === "Second sentence.")!;
    const text = el.firstChild!;
    const range = document.createRange();
    range.setStart(text, 0);
    range.setEnd(text, "Second".length);
    getSelection()!.removeAllRanges();
    getSelection()!.addRange(range);
  });
  await page.getByRole("button", { name: "単語を登録: Second" }).click();
  await expect(page.getByRole("status")).toHaveText("単語を受け付けました");
  await expect(page.getByRole("button", { name: /単語を登録/ }), "the selection does not offer it again").toHaveCount(0);
  await expect
    .poll(() => sentOps(seen).at(-1)?.op)
    .toEqual({
      kind: "vocab_add",
      capture: { surface: "Second", sentence: "Second sentence.", article_id: 1, block_id: 11, url: "https://example.com/1" },
    });
});

test("Japanese or a long selection offers no word", async ({ page }) => {
  await start(page);
  await page.getByRole("link", { name: /First article/ }).click();
  await expect(page.locator(".sent").getByText("一文目。", { exact: true })).toBeVisible();
  await page.evaluate(() => getSelection()!.selectAllChildren([...document.querySelectorAll(".sent")].find((e) => e.textContent === "一文目。")!));
  await page.waitForTimeout(100);
  await expect(page.getByRole("button", { name: /単語を登録/ })).toHaveCount(0);
});

test("a tap that collapses the selection first still saves the word", async ({ page }) => {
  const seen = await start(page);
  await page.getByRole("link", { name: /First article/ }).click();
  await page.getByRole("button", { name: "原文" }).click();
  await expect(page.locator(".sent").getByText("Second sentence.", { exact: true })).toBeVisible();
  await page.evaluate(() => {
    const text = [...document.querySelectorAll(".sent")].find((e) => e.textContent === "Second sentence.")!.firstChild!;
    const range = document.createRange();
    range.setStart(text, 0);
    range.setEnd(text, "Second".length);
    getSelection()!.addRange(range);
  });
  const button = page.getByRole("button", { name: "単語を登録: Second" });
  await button.waitFor();
  await page.evaluate(() => getSelection()!.removeAllRanges());
  await button.click();
  await expect.poll(() => sentOps(seen).at(-1)?.op.kind).toBe("vocab_add");
  await page.waitForTimeout(600);
  await expect(page.getByRole("button", { name: /単語を登録/ })).toHaveCount(0);
});

test("a selection given up on takes its button with it", async ({ page }) => {
  await start(page);
  await page.getByRole("link", { name: /First article/ }).click();
  await page.getByRole("button", { name: "原文" }).click();
  await expect(page.locator(".sent").getByText("Second sentence.", { exact: true })).toBeVisible();
  await page.evaluate(() => {
    const text = [...document.querySelectorAll(".sent")].find((e) => e.textContent === "Second sentence.")!.firstChild!;
    const range = document.createRange();
    range.setStart(text, 0);
    range.setEnd(text, "Second".length);
    getSelection()!.addRange(range);
  });
  await page.getByRole("button", { name: "単語を登録: Second" }).waitFor();
  await page.evaluate(() => getSelection()!.removeAllRanges());
  await expect(page.getByRole("button", { name: /単語を登録/ })).toHaveCount(0);
});

test("a document of another format asks for a reload instead of going blank", async ({ page }) => {
  await start(page, { index: { format: 3, ...INDEX, generated_at: 1, ui_language: "ja", applied_ops: [], articles: "not what this page knows" } });
  await expect(page.getByRole("alert")).toContainText("読み込み直してください");
  await expect(page.getByRole("button", { name: "読み込み直す" })).toBeVisible();
});

test("something the page cannot draw asks for a reload instead of going blank", async ({ page }) => {
  await start(page, { index: { format: 2, ...INDEX, generated_at: 1, ui_language: "ja", applied_ops: [], articles: "not a list" } });
  await expect(page.getByRole("alert")).toContainText("読み込み直してください");
});

test("a login page answered in place of the list is not taken for it", async ({ page }) => {
  await start(page, { token: true });
  await page.getByText("First article").waitFor();
  await page.route("**/api/index", (route) => route.fulfill({ status: 200, contentType: "text/html", body: "<h1>Sign in</h1>" }));
  await page.getByRole("button", { name: "更新" }).click();
  await expect(page.getByRole("alert")).toBeVisible();
  await expect(page.getByText("First article")).toBeVisible();
});

test("an operation past its time is never sent", async ({ page }) => {
  await page.addInitScript(() => {
    if (!localStorage.getItem("seeded")) {
      localStorage.setItem("seeded", "1");
      const old = Date.now() - 61 * 24 * 60 * 60 * 1000;
      localStorage.setItem("lattice.mobile.ops", JSON.stringify([{ id: "old", op: { kind: "set_read", article_id: 1, read: true }, at: old, sent: false }]));
    }
  });
  const seen = await start(page);
  await page.getByText("First article").waitFor();
  await page.waitForTimeout(200);
  expect(sentOps(seen)).toEqual([]);
});

test("a token the server turns away can be tried again without a new QR code", async ({ page }) => {
  await start(page);
  await page.getByText("First article").waitFor();
  await page.route("**/api/index", (route) => route.fulfill({ status: 401, json: { error: "unauthorized" } }));
  await page.getByRole("button", { name: "更新" }).click();
  await expect(page.getByText("QRコードを読み取ってください")).toBeVisible();
  await page.unroute("**/api/index");
  await page.getByRole("button", { name: "もう一度" }).click();
  await expect(page.getByText("First article")).toBeVisible();
});

// ---- reading a page at a time ----

/** `n` paragraphs, each one sentence: the English runs over four lines, the Japanese over two. */
const longArticle = (n: number) => ({
  ...ARTICLE,
  blocks: Array.from({ length: n }, (_, i) => {
    const source = `Paragraph ${i} has a sentence that runs on for a while, long enough to fill four lines of the phone's screen when it is read in English.`;
    const translation = `段落${i}の文は、スマホの画面で2行にわたるほど長く続きます。` as string | null;
    return { id: 100 + i, ordinal: i, kind: "paragraph", text: source, attrs: {}, translation, units: [{ source, translation }] };
  }),
});

async function openPaged(page: Page, article: unknown = longArticle(60)) {
  await start(page);
  await page.route("**/api/articles/1", (route) => route.fulfill({ json: article }));
  await page.getByRole("link", { name: /First article/ }).click();
  await pickInMenu(page, "ページ送りで読む");
}

/** Which page is shown: 1.5 while halfway through a turn. */
const shownPage = (page: Page) =>
  page.evaluate(() => {
    const m = document.querySelector("main")!;
    return m.scrollLeft / m.clientWidth;
  });

/** The first block with a part on the page shown. */
const firstOnPage = (page: Page) =>
  page.evaluate(() => {
    const m = document.querySelector("main")!;
    return [...m.querySelectorAll<HTMLElement>("[data-block]")].find((b) => [...b.getClientRects()].some((r) => r.left >= 0 && r.left < m.clientWidth))?.dataset
      .block;
  });

/** Whether a part of the block is on the page shown. */
const showsBlock = (page: Page, id: string | undefined) =>
  page.evaluate((id) => {
    const m = document.querySelector("main")!;
    return [...m.querySelector(`[data-block='${id}']`)!.getClientRects()].some((r) => r.right > 0 && r.left < m.clientWidth);
  }, id);

const tapEdge = (page: Page, side: "left" | "right") => page.mouse.click(side === "left" ? 20 : 370, 500);
const tapTop = (page: Page) => page.mouse.click(195, 30);

/** Gives the first block of the page shown, once it is the place kept. */
async function placeKept(page: Page) {
  const first = await firstOnPage(page);
  await expect.poll(() => page.evaluate(() => localStorage.getItem("lattice.readingPlaces") ?? "")).toContain(`"block":${first}`);
  return first;
}

/** Turns `n` pages on from the first and gives the first block of the page shown, once it is the place kept. */
async function turnOn(page: Page, n: number) {
  for (let k = 1; k <= n; k++) {
    await tapEdge(page, "right");
    await expect.poll(() => shownPage(page)).toBe(k);
  }
  return placeKept(page);
}

test("an article can be read a page at a time, which this phone keeps, and scrolled again", async ({ page }) => {
  await openPaged(page);
  await expect(page.getByRole("link", { name: "一覧" }), "the bar is out of the way").toBeHidden();
  const layout = () =>
    page.evaluate(() => ({
      pagesSideBySide: document.querySelector("main")!.scrollWidth > innerWidth,
      scrolls: document.documentElement.scrollHeight > innerHeight,
    }));
  expect(await layout()).toEqual({ pagesSideBySide: true, scrolls: false });
  const first = await turnOn(page, 3);
  expect(await showsBlock(page, "145"), "scrolled to below, on a later page").toBe(false);
  await tapTop(page);
  await pickInMenu(page, "スクロールで読む");
  await expect(page.getByRole("link", { name: "一覧" })).toBeVisible();
  await expect.poll(layout).toEqual({ pagesSideBySide: false, scrolls: true });
  const onScreen = (id: string | undefined) =>
    page.evaluate((id) => {
      const r = document.querySelector(`[data-block='${id}']`)!.getBoundingClientRect();
      return r.bottom > 0 && r.top < innerHeight;
    }, id);
  expect(await onScreen(first), "the place goes along").toBe(true);

  await page.getByText("段落45の文は", { exact: false }).evaluate((el) => el.scrollIntoView({ block: "start" }));
  await expect.poll(() => page.evaluate(() => localStorage.getItem("lattice.readingPlaces") ?? "")).toContain(`"block":145`);
  await page.mouse.click(195, 20);
  await pickInMenu(page, "ページ送りで読む");
  await expect.poll(() => showsBlock(page, "145")).toBe(true);
});

test("a tap at the right or left edge turns one page on or back, and none past the first or last", async ({ page }) => {
  await openPaged(page);
  await tapEdge(page, "left");
  await tapEdge(page, "right");
  await expect.poll(() => shownPage(page)).toBe(1);
  await tapEdge(page, "right");
  await expect.poll(() => shownPage(page)).toBe(2);
  await tapEdge(page, "left");
  await expect.poll(() => shownPage(page)).toBe(1);
  await tapEdge(page, "left");
  await expect.poll(() => shownPage(page)).toBe(0);
  await tapEdge(page, "left");
  await page.waitForTimeout(500);
  expect(await shownPage(page)).toBe(0);
  await page.mouse.click(390 * 0.8, 500);
  await expect.poll(() => shownPage(page), "a quarter of the width").toBe(1);
  for (const x of [0.7, 0.3]) {
    await page.mouse.click(390 * x, 500);
    await page.waitForTimeout(500);
    expect(await shownPage(page), `no more than a quarter: ${x}`).toBe(1);
  }
  await page.mouse.click(390 * 0.2, 500);
  await expect.poll(() => shownPage(page)).toBe(0);

  await page.evaluate(() => {
    const m = document.querySelector("main")!;
    m.scrollLeft = m.scrollWidth;
  });
  await expect.poll(() => shownPage(page)).toBeGreaterThan(2);
  const last = await shownPage(page);
  expect(Number.isInteger(last), "the last page is a whole page").toBe(true);
  await tapEdge(page, "right");
  await page.waitForTimeout(500);
  expect(await shownPage(page)).toBe(last);
});

test("a short article is one page, which a tap does not move", async ({ page }) => {
  await openPaged(page, ARTICLE);
  await expect(page.getByText("一文目。")).toBeVisible();
  await tapEdge(page, "right");
  await page.waitForTimeout(500);
  expect(await page.evaluate(() => [document.querySelector("main")!.scrollLeft, document.querySelector("main")!.scrollWidth])).toEqual([0, 390]);
});

test("paged, a tap in the middle of a sentence still shows its other language, while one at the edge turns", async ({ page }) => {
  await openPaged(page);
  /** The middle of the sentence's first line, and its end. */
  const lineOf = (text: string) =>
    page.getByText(text).evaluate((e) => {
      const r = e.getClientRects()[0];
      return { y: r.top + r.height / 2, end: r.right - 4 };
    });
  await page.mouse.click(195, (await lineOf("段落3の文は、スマホの画面で2行にわたるほど長く続きます。")).y);
  await expect(page.getByText(/^Paragraph 3 has a sentence/)).toBeVisible();
  const line = await lineOf("段落4の文は、スマホの画面で2行にわたるほど長く続きます。");
  expect(line.end, "in the right quarter").toBeGreaterThan(390 * 0.75);
  await page.mouse.click(line.end, line.y);
  await expect.poll(() => shownPage(page)).toBe(1);
  await expect(page.getByText(/^Paragraph 4 has a sentence/), "turned instead").toHaveCount(0);
});

test("paged, a tap at the top shows the bar over the page, and a second tap or a turn hides it", async ({ page }) => {
  await openPaged(page);
  const bar = page.getByRole("link", { name: "一覧" });
  const before = await firstOnPage(page);
  const text = () =>
    page.evaluate(() => ({ top: document.querySelector("main")!.getBoundingClientRect().top, scrolls: document.documentElement.scrollHeight > innerHeight }));
  expect(await text()).toEqual({ top: 0, scrolls: false });
  await tapTop(page);
  await expect(bar).toBeVisible();
  expect(await firstOnPage(page), "the page does not move under it").toBe(before);
  expect(await text(), "nor down").toEqual({ top: 0, scrolls: false });
  expect(await page.locator("header").evaluate((e) => Math.round(e.getBoundingClientRect().top)), "at the top").toBe(0);
  const below = await page.locator("header").evaluate((e) => e.getBoundingClientRect().bottom + 10);
  expect(below, "still in the top band").toBeLessThan(844 / 8);
  await page.mouse.click(195, below);
  await expect(bar).toBeHidden();
  await tapTop(page);
  await page.locator("header").dispatchEvent("click");
  await expect(bar, "a tap on the bar that is no button").toBeHidden();
  await tapTop(page);
  await expect(bar).toBeVisible();
  await tapEdge(page, "right");
  await expect(bar).toBeHidden();
  await expect.poll(() => shownPage(page)).toBe(1);
});

/** A one-finger touch on `selector` that starts at `from` and ends at `to`, with no move between. */
const touchOn = (page: Page, from: [number, number], to: [number, number], selector = "main") =>
  page.evaluate(
    ([from, to, selector]) => {
      const el = document.querySelector(selector)!;
      const at = ([x, y]: [number, number]) => new Touch({ identifier: 1, target: el, clientX: x, clientY: y });
      el.dispatchEvent(new TouchEvent("touchstart", { bubbles: true, touches: [at(from)], changedTouches: [at(from)] }));
      el.dispatchEvent(new TouchEvent("touchend", { bubbles: true, touches: [], changedTouches: [at(to)] }));
    },
    [from, to, selector] as const,
  );

test("paged, the bottom says which page of how many, a tap on it shows the bars, and the slider turns to any page", async ({ page }) => {
  await openPaged(page);
  const folio = page.getByRole("button", { name: "バーを出す" });
  const pages = await page.evaluate(() => {
    const m = document.querySelector("main")!;
    return Math.round(m.scrollWidth / m.clientWidth);
  });
  expect(pages).toBeGreaterThan(5);
  await expect(folio).toHaveText(`1 / ${pages}`);
  await tapEdge(page, "right");
  await expect(folio).toHaveText(`2 / ${pages}`);
  const box = await folio.boundingBox();
  expect(box!.y + box!.height, "at the bottom of the screen").toBe(844);
  expect(box!.height, "in the padding under the text, not over its last line").toBe(24);

  await folio.click();
  const bar = page.getByRole("link", { name: "一覧" });
  const slider = page.getByRole("slider", { name: "ページ" });
  await expect(bar).toBeVisible();
  await expect(slider).toHaveValue("2");
  await slider.fill("5");
  await expect.poll(() => shownPage(page)).toBe(4);
  await expect(page.locator(".m-seek")).toContainText(`5 / ${pages}`);
  await expect(bar, "the bars stay for the next move").toBeVisible();
  await slider.fill(String(pages));
  await expect.poll(() => shownPage(page)).toBe(pages - 1);
  await expect(slider).toHaveValue(String(pages));
  await expect(bar).toBeVisible();
  await tapEdge(page, "left");
  await expect(bar, "a turn of the reader's still hides them").toBeHidden();
  await expect(folio).toHaveText(`${pages - 1} / ${pages}`);

  await tapTop(page);
  await pickInMenu(page, "スクロールで読む");
  await expect(page.getByRole("link", { name: "一覧" })).toBeVisible();
  await expect(folio, "scrolling has no pages").toHaveCount(0);
  await expect(slider).toHaveCount(0);
});

test("paged, a tap where no sentence can show another language shows the bars, and with them out a tap only hides them", async ({ page }) => {
  const article = longArticle(60);
  article.blocks[1] = { ...article.blocks[1], translation: null, units: [] };
  await openPaged(page, article);
  const bar = page.getByRole("link", { name: "一覧" });
  const rectOf = (id: string) => page.locator(`[data-block='${id}']`).evaluate((e) => e.getBoundingClientRect().toJSON() as DOMRect);
  const [a, b] = [await rectOf("100"), await rectOf("101")];
  expect(b.top - a.bottom, "a gap between the paragraphs").toBeGreaterThan(4);
  await page.mouse.click(195, (a.bottom + b.top) / 2);
  await expect(bar).toBeVisible();

  const third = page.getByText("段落2の文は、スマホの画面で2行にわたるほど長く続きます。");
  await third.click();
  await expect(bar).toBeHidden();
  await expect(page.getByText(/^Paragraph 2 has a sentence/), "the tap that hid them shows no other language").toHaveCount(0);
  await third.click();
  await expect(page.getByText(/^Paragraph 2 has a sentence/), "with them hidden, a sentence's tap is its own").toBeVisible();
  await expect(bar).toBeHidden();

  await page.getByText(/^Paragraph 1 has a sentence/).click();
  await expect(bar, "a sentence with no translation has no other language to show").toBeVisible();
});

test("paged, a flick up anywhere shows the bars and one down hides them, but not one across, nor one in a table", async ({ page }) => {
  const rows = Array.from({ length: 30 }, (_, r) => Array.from({ length: 3 }, (_, c) => `r${r}c${c}`));
  await openPaged(page, {
    ...ARTICLE,
    blocks: [
      { id: 31, ordinal: 0, kind: "table", text: "A table", attrs: { rows }, translation: null },
      ...longArticle(10).blocks.map((b, i) => ({ ...b, ordinal: 1 + i })),
    ],
  });
  const bar = page.getByRole("link", { name: "一覧" });
  await expect(page.locator(".table-wrap")).toBeVisible();
  await touchOn(page, [195, 600], [195, 520], ".table-wrap");
  await touchOn(page, [100, 600], [300, 520]);
  await touchOn(page, [195, 600], [195, 570]);
  await page.waitForTimeout(300);
  await expect(bar).toBeHidden();
  await touchOn(page, [195, 600], [215, 520]);
  await expect(bar).toBeVisible();

  await touchOn(page, [195, 520], [195, 600], ".table-wrap");
  await touchOn(page, [300, 520], [100, 600]);
  await touchOn(page, [195, 570], [195, 600]);
  await page.waitForTimeout(300);
  await expect(bar).toBeVisible();
  await touchOn(page, [195, 520], [215, 600]);
  await expect(bar).toBeHidden();
  expect(await page.evaluate(() => getComputedStyle(document.documentElement).overscrollBehaviorY), "a flick down reloads no page in Chrome on Android").toBe(
    "none",
  );
});

test("paged, an article opens on the page where it was left, after going back and after a reload", async ({ page }) => {
  await openPaged(page);
  await turnOn(page, 2);
  await tapTop(page);
  await page.getByRole("link", { name: "一覧" }).click();
  await page.getByRole("link", { name: /First article/ }).click();
  await expect.poll(() => shownPage(page)).toBe(2);
  await page.reload();
  await expect.poll(() => shownPage(page)).toBe(2);
});

test("paged, another language keeps the block that began the page on the page shown", async ({ page }) => {
  await openPaged(page);
  const first = await turnOn(page, 4);
  await tapTop(page);
  await page.getByRole("button", { name: "原文" }).click();
  await expect(page.getByText(`Paragraph ${Number(first) - 100} has a sentence`)).toBeAttached();
  await expect.poll(() => showsBlock(page, first)).toBe(true);
  expect(await shownPage(page), "on a later page: the English is longer").toBeGreaterThan(4);
  await page.getByRole("button", { name: "訳文" }).click();
  await expect.poll(() => showsBlock(page, first)).toBe(true);
  expect(await shownPage(page)).toBe(4);
});

test("paged, no picture or code is wider or taller than a page, and a wide table scrolls inside itself", async ({ page }) => {
  const tall = `<svg xmlns="http://www.w3.org/2000/svg" width="400" height="1600"><rect width="400" height="1600" fill="#8ab"/></svg>`;
  const code = Array.from({ length: 70 }, (_, i) => `const line${i} = someFunctionWithAVeryLongName(argumentNumberOne, argumentNumberTwo, ${i});`).join("\n");
  const rows = Array.from({ length: 50 }, (_, r) => Array.from({ length: 9 }, (_, c) => `r${r}c${c} value`));
  await openPaged(page, {
    ...ARTICLE,
    blocks: [
      ARTICLE.blocks[2],
      { id: 30, ordinal: 1, kind: "code", text: code, attrs: {}, translation: null },
      { id: 31, ordinal: 2, kind: "table", text: "A table", attrs: { rows }, translation: null },
      ...longArticle(10).blocks.map((b, i) => ({ ...b, ordinal: 3 + i })),
    ],
  });
  // After start's own routes, which would answer first.
  await page.route("**/api/images/12", (route) => route.fulfill({ body: tall, headers: { "content-type": "image/svg+xml" } }));
  await page.reload();
  await expect(page.getByRole("img", { name: "A figure" })).toHaveJSProperty("complete", true);
  const tooBig = await page.evaluate(() => {
    const m = document.querySelector("main")!;
    const s = getComputedStyle(m);
    const width = m.clientWidth - parseFloat(s.paddingLeft) - parseFloat(s.paddingRight);
    const height = m.clientHeight - parseFloat(s.paddingTop) - parseFloat(s.paddingBottom);
    return [...m.querySelectorAll<HTMLElement>("img, .code, .table-wrap")].flatMap((e) =>
      [...e.getClientRects()].some((r) => r.width > width + 0.5 || r.height > height + 0.5) ||
      e.scrollWidth > e.clientWidth + (e.matches(".table-wrap") ? 1e9 : 0)
        ? [e.className || e.tagName]
        : [],
    );
  });
  expect(tooBig).toEqual([]);
  const wrap = page.locator(".table-wrap");
  await wrap.evaluate((e) => {
    const m = document.querySelector("main")!;
    m.scrollLeft = Math.floor((e.getBoundingClientRect().left + m.scrollLeft) / m.clientWidth) * m.clientWidth;
  });
  const onPage = await shownPage(page);
  expect(await wrap.evaluate((e) => e.scrollWidth > e.clientWidth), "wider than the page").toBe(true);
  await wrap.hover();
  await page.mouse.wheel(200, 0);
  await expect.poll(() => wrap.evaluate((e) => e.scrollLeft)).toBeGreaterThan(0);
  expect(await shownPage(page)).toBe(onPage);
});

test("paged, a picture that loads keeps the block that began the page in view", async ({ page }) => {
  await openPaged(page, { ...ARTICLE, blocks: [ARTICLE.blocks[2], ...longArticle(60).blocks] });
  const tall = `<svg xmlns="http://www.w3.org/2000/svg" width="400" height="1600"><rect width="400" height="1600" fill="#8ab"/></svg>`;
  let release = () => {};
  const loaded = new Promise<void>((resolve) => (release = resolve));
  await page.route("**/api/images/12", async (route) => {
    await loaded;
    await route.fulfill({ body: tall, headers: { "content-type": "image/svg+xml" } });
  });
  await page.reload();
  await expect(page.getByText("段落0の文は", { exact: false })).toBeVisible();
  const first = await turnOn(page, 2);
  release();
  await expect(page.getByRole("img", { name: "A figure" })).toHaveJSProperty("complete", true);
  await expect.poll(() => showsBlock(page, first)).toBe(true);
  expect(await shownPage(page), "the picture took a page of its own").toBe(3);
});

test("paged, a layout change while the reader turns leaves the turn alone, and the page it ends on is kept", async ({ page }) => {
  await openPaged(page);
  const first = await turnOn(page, 2);
  // Headless Chromium turns at once and snaps any scroll to a page: without snapping, a scroll part-way is a turn held there.
  await page.addStyleTag({ content: ".m-paged { scroll-snap-type: none }" });
  const left = await page.evaluate(async () => {
    const m = document.querySelector("main")!;
    const frame = () => new Promise((resolve) => requestAnimationFrame(resolve));
    m.scrollLeft += 150;
    await frame();
    (document.querySelector(".m-article h1") as HTMLElement).style.marginBottom = "180px";
    await frame();
    await frame();
    return m.scrollLeft;
  });
  expect(left, "still where the reader is").toBe(390 * 2 + 150);
  await page.evaluate(() => (document.querySelector("main")!.scrollLeft = 390 * 3));
  expect(await placeKept(page), "the place of the page the turn ended on").not.toBe(first);
  expect(await shownPage(page)).toBe(3);
});

test("paged, text that grows without resizing the screen keeps the block that began the page in view, and every page can be reached", async ({ page }) => {
  await openPaged(page);
  const first = await turnOn(page, 3);
  const pages = () =>
    page.evaluate(() => {
      const m = document.querySelector("main")!;
      return Math.ceil(m.scrollWidth / m.clientWidth);
    });
  const before = await pages();
  await page.addStyleTag({ content: ".m-article { font-size: 26px }" });
  await expect.poll(pages).toBeGreaterThan(before);
  const after = await pages();
  await expect.poll(() => showsBlock(page, first)).toBe(true);
  for (let n = Math.round(await shownPage(page)) + 1; n < after; n++) {
    await tapEdge(page, "right");
    await expect.poll(() => shownPage(page)).toBe(n);
  }
});

/** `n` paragraphs of five sentences, each English sentence about four lines long and its Japanese a few characters. */
const sentencesArticle = (n: number) => ({
  ...ARTICLE,
  blocks: Array.from({ length: n }, (_, i) => {
    const units = Array.from({ length: 5 }, (_, s) => ({
      source: `Block ${i} sentence ${s} is an English sentence that goes on and on for quite a long while, long enough to take about four lines of the phone's narrow screen.`,
      translation: `ブロック${i}の文${s}。`,
    }));
    return {
      id: 100 + i,
      ordinal: i,
      kind: "paragraph",
      text: units.map((u) => u.source).join(" "),
      attrs: {},
      translation: units.map((u) => u.translation).join(""),
      units,
    };
  }),
});

for (const reopened of [false, true]) {
  test(`paged, a sentence shown in its other language leaves the page as it is, in a block that began on the page before${reopened ? ", right after reopening" : ""}`, async ({
    page,
  }) => {
    await openPaged(page, sentencesArticle(30));
    await tapTop(page);
    await page.getByRole("button", { name: "原文" }).click();
    await page.locator("header").dispatchEvent("click");
    /** The second line of a sentence that begins on the page shown, in a block that began on an earlier page. */
    const sentence = () =>
      page.evaluate(() => {
        const m = document.querySelector("main")!;
        const block = [...m.querySelectorAll<HTMLElement>("[data-block]")].find((b) =>
          [...b.getClientRects()].some((r) => r.left >= 0 && r.left < m.clientWidth),
        );
        const s = [...block!.querySelectorAll(".sent")].find((s) => {
          const [first, second] = s.getClientRects();
          return first.left >= 0 && second?.left >= 0 && second.right <= m.clientWidth && second.top > innerHeight / 8;
        });
        const r = s?.getClientRects()[1];
        return block!.getClientRects()[0].left < 0 && r ? { x: 195, y: r.top + r.height / 2, text: s.textContent } : null;
      });
    let found: Awaited<ReturnType<typeof sentence>> = null;
    for (let k = 1; k <= 8 && !found; k++) {
      await tapEdge(page, "right");
      await expect.poll(() => shownPage(page)).toBe(k);
      found = await sentence();
    }
    if (!found) {
      throw new Error("no page whose first block began on the page before");
    }
    await placeKept(page);
    const on = await shownPage(page);
    if (reopened) {
      await page.reload();
      await expect.poll(() => shownPage(page), "reopened on its page").toBe(on);
      expect((await sentence())?.text).toBe(found.text);
    }
    await page.mouse.click(found.x, found.y);
    const [, block, n] = /^Block (\d+) sentence (\d+)/.exec(found.text)!;
    await expect(page.getByText(`ブロック${block}の文${n}。`)).toBeVisible();
    await page.waitForTimeout(500);
    expect(await shownPage(page)).toBe(on);
  });
}

/** `n` paragraphs of three sentences, each English sentence about nine lines long and its Japanese about four. */
const longSentencesArticle = (n: number) => ({
  ...ARTICLE,
  blocks: Array.from({ length: n }, (_, i) => {
    const units = Array.from({ length: 3 }, (_, s) => ({
      source: `Block ${i} sentence ${s} is an English sentence that goes on and on for quite a long while, long enough to take about nine lines of the phone's narrow screen, because it keeps adding clause after clause, and then some more words, and yet more words after those, and then it adds a few more clauses that say nothing new at all, just to be longer than the others, until it finally runs out of things to say about itself and stops.`,
      translation: `ブロック${i}の文${s}は、スマホの狭い画面で4行ほどになる長さの日本語の文で、節を次々に足していき、さらに言葉を重ねて、ようやく言うことがなくなって止まります。`,
    }));
    return {
      id: 100 + i,
      ordinal: i,
      kind: "paragraph",
      text: units.map((u) => u.source).join(" "),
      attrs: {},
      translation: units.map((u) => u.translation).join(""),
      units,
    };
  }),
});

/** A line, not its last, of the sentence at the top of the page shown, when it began up to three lines before the page. */
const restOfSentence = (page: Page) =>
  page.evaluate(() => {
    const m = document.querySelector("main")!;
    const s = [...m.querySelectorAll(".sent")].find((s) => [...s.getClientRects()].some((r) => r.right > 0 && r.left < m.clientWidth));
    const rects = s ? [...s.getClientRects()] : [];
    const before = rects.filter((r) => r.right <= 0).length;
    const r = rects
      .filter((r) => r.left >= 0 && r.left < m.clientWidth)
      .slice(0, -1)
      .find((r) => r.top > innerHeight / 8 + 10 && r.right > 195);
    return before > 0 && before <= 3 && r ? { x: 195, y: r.top + r.height / 2, text: s!.textContent } : null;
  });

test("paged, the rest of a sentence from the page before shown in its other language leaves the page as it is", async ({ page }) => {
  await openPaged(page, longSentencesArticle(20));
  await tapTop(page);
  await page.getByRole("button", { name: "原文" }).click();
  await page.locator("header").dispatchEvent("click");
  let found: Awaited<ReturnType<typeof restOfSentence>> = null;
  for (let k = 1; k <= 14 && !found; k++) {
    await tapEdge(page, "right");
    await expect.poll(() => shownPage(page)).toBe(k);
    found = await restOfSentence(page);
  }
  if (!found) {
    throw new Error("no page that begins inside a sentence");
  }
  await placeKept(page);
  const on = await shownPage(page);
  await page.mouse.click(found.x, found.y);
  const [, block, n] = /^Block (\d+) sentence (\d+)/.exec(found.text)!;
  await expect(page.getByText(`ブロック${block}の文${n}は`)).toBeVisible();
  await page.waitForTimeout(500);
  expect(await shownPage(page)).toBe(on);
});

test("paged, the rest of a sentence from the page before shown in its other language right after another language leaves the page as it is", async ({
  page,
}) => {
  // On a screen this high, switching to English lands on a page beginning inside a sentence.
  await page.setViewportSize({ width: 390, height: 740 });
  await openPaged(page, longSentencesArticle(60));
  let found: Awaited<ReturnType<typeof restOfSentence>> = null;
  for (let startPage = 10; startPage <= 32; startPage++) {
    await page.evaluate((p) => {
      const m = document.querySelector("main")!;
      m.scrollLeft = p * m.clientWidth;
    }, startPage);
    await expect.poll(() => shownPage(page)).toBe(startPage);
    await placeKept(page);
    await tapTop(page);
    await page.getByRole("button", { name: "原文" }).click();
    await page.locator("header").dispatchEvent("click");
    await expect(page.getByText("ブロック", { exact: false })).toHaveCount(0);
    found = await restOfSentence(page);
    if (found) {
      break;
    }
    await tapTop(page);
    await page.getByRole("button", { name: "訳文" }).click();
    await page.locator("header").dispatchEvent("click");
  }
  if (!found) {
    throw new Error("no page that begins inside a sentence");
  }
  const on = await shownPage(page);
  await page.mouse.click(found.x, found.y);
  const [, block, n] = /^Block (\d+) sentence (\d+)/.exec(found.text)!;
  await expect(page.getByText(`ブロック${block}の文${n}は`)).toBeVisible();
  await page.waitForTimeout(500);
  expect(await shownPage(page)).toBe(on);
});

test("paged, another language keeps the sentence at the top of the page in view, and going back returns to the page", async ({ page }) => {
  await openPaged(page, sentencesArticle(30));
  const language = async (name: string) => {
    await tapTop(page);
    await page.getByRole("button", { name }).click();
    await page.locator("header").dispatchEvent("click");
  };
  await language("混在");
  /** The block and place among its sentences of the first sentence with a part on the page shown. */
  const top = () =>
    page.evaluate(() => {
      const m = document.querySelector("main")!;
      const s = [...m.querySelectorAll(".sent")].find((s) => [...s.getClientRects()].some((r) => r.right > 0 && r.left < m.clientWidth))!;
      const block = s.closest<HTMLElement>("[data-block]")!;
      return { block: block.dataset.block!, n: [...block.querySelectorAll(".sent")].indexOf(s) };
    });
  const shows = (sentence: { block: string; n: number }) =>
    page.evaluate(({ block, n }) => {
      const m = document.querySelector("main")!;
      const s = document.querySelectorAll(`[data-block='${block}'] .sent`)[n];
      return [...s.getClientRects()].some((r) => r.right > 0 && r.left < m.clientWidth);
    }, sentence);
  for (let k = 1; k <= 6; k++) {
    await tapEdge(page, "right");
    await expect.poll(() => shownPage(page)).toBe(k);
    await placeKept(page);
    const sentence = await top();
    await language("原文");
    await expect(page.getByText("ブロック", { exact: false })).toHaveCount(0);
    await expect.poll(() => shows(sentence), `page ${k}: ${JSON.stringify(sentence)}`).toBe(true);
    await language("混在");
    await expect.poll(() => shownPage(page)).toBe(k);
  }
});

test("paged, after another language the article opens again on the page shown", async ({ page }) => {
  await openPaged(page, sentencesArticle(30));
  await tapTop(page);
  await page.getByRole("button", { name: "混在" }).click();
  await page.locator("header").dispatchEvent("click");
  await turnOn(page, 4);
  await tapTop(page);
  await page.getByRole("button", { name: "原文" }).click();
  await expect(page.getByText("ブロック", { exact: false })).toHaveCount(0);
  await page.waitForTimeout(500);
  const on = await shownPage(page);
  await page.reload();
  await expect(page.getByText("Block 0 sentence 0", { exact: false })).toBeAttached();
  await page.waitForTimeout(500);
  expect(await shownPage(page)).toBe(on);
});

/**
 * Opens `longArticle(total)` with `count` pictures without alt text (12, 13, …) after its first `n` paragraphs, each as high
 * as a page once it loads, which they do when the returned function is called.
 */
async function openWithPicture(page: Page, n: number, total: number, count = 1) {
  const body = longArticle(total).blocks;
  const pictures = Array.from({ length: count }, (_, k) => ({
    id: 12 + k,
    ordinal: n + k,
    kind: "image",
    text: "",
    attrs: { src: `https://example.com/figure${k}.png` },
    translation: null,
  }));
  await openPaged(page, { ...ARTICLE, blocks: [...body.slice(0, n), ...pictures, ...body.slice(n).map((b, i) => ({ ...b, ordinal: n + count + i }))] });
  const tall = `<svg xmlns="http://www.w3.org/2000/svg" width="400" height="1600"><rect width="400" height="1600" fill="#8ab"/></svg>`;
  let release = () => {};
  const loaded = new Promise<void>((resolve) => (release = resolve));
  // After start's own routes, which would answer first.
  await page.route("**/api/images/*", async (route) => {
    await loaded;
    await route.fulfill({ body: tall, headers: { "content-type": "image/svg+xml" } });
  });
  await page.reload();
  await expect(page.getByText("段落0の文は", { exact: false })).toBeVisible();
  return release;
}

/** Waits until a turn has kept a place. */
const placeTaken = (page: Page) => expect.poll(() => page.evaluate(() => localStorage.getItem("lattice.readingPlaces") ?? "")).toContain(`"block":`);

test("paged, a page that a picture without alt text begins opens again on that page", async ({ page }) => {
  const release = await openWithPicture(page, 6, 12);
  release();
  await expect(page.locator("[data-block='12'] img")).toHaveJSProperty("complete", true);
  await tapEdge(page, "right");
  await expect.poll(() => shownPage(page)).toBe(1);
  expect(await firstOnPage(page), "the picture begins the page").toBe("12");
  await placeTaken(page);
  await page.reload();
  await expect(page.locator("[data-block='12'] img")).toHaveJSProperty("complete", true);
  await page.waitForTimeout(500);
  expect(await shownPage(page)).toBe(1);
});

test("paged, a page that a picture without alt text begins opens again on that page when the picture is the article's first block", async ({ page }) => {
  const release = await openWithPicture(page, 0, 12);
  release();
  await expect(page.locator("[data-block='12'] img")).toHaveJSProperty("complete", true);
  await page.waitForTimeout(500);
  await tapEdge(page, "right");
  await expect.poll(() => shownPage(page)).toBe(1);
  expect(await firstOnPage(page), "the picture begins the page").toBe("12");
  expect(await showsBlock(page, "100"), "the text begins on a later page").toBe(false);
  await placeTaken(page);
  await page.reload();
  await expect(page.locator("[data-block='12'] img")).toHaveJSProperty("complete", true);
  await page.waitForTimeout(500);
  expect(await shownPage(page)).toBe(1);
});

test("paged, a page that the second of two pictures without alt text begins opens again on that page", async ({ page }) => {
  const release = await openWithPicture(page, 6, 12, 2);
  release();
  await expect(page.locator("[data-block='13'] img")).toHaveJSProperty("complete", true);
  let on = 0;
  for (let k = 1; k <= 4 && on === 0; k++) {
    await tapEdge(page, "right");
    await expect.poll(() => shownPage(page)).toBe(k);
    await page.waitForTimeout(300);
    if ((await firstOnPage(page)) === "13") {
      on = k;
    }
  }
  expect(on, "a page that the second picture begins").toBeGreaterThan(0);
  await placeTaken(page);
  await page.reload();
  await expect(page.locator("[data-block='13'] img")).toHaveJSProperty("complete", true);
  await page.waitForTimeout(500);
  expect(await shownPage(page)).toBe(on);
});

test("paged, a page that a picture without alt text begins is the place in scroll mode, and back", async ({ page }) => {
  const release = await openWithPicture(page, 6, 12);
  release();
  await expect(page.locator("[data-block='12'] img")).toHaveJSProperty("complete", true);
  await tapEdge(page, "right");
  await expect.poll(() => shownPage(page)).toBe(1);
  expect(await firstOnPage(page), "the picture begins the page").toBe("12");
  await placeTaken(page);
  await tapTop(page);
  await pickInMenu(page, "スクロールで読む");
  await expect(page.getByRole("link", { name: "一覧" })).toBeVisible();
  // Long enough for scroll mode to keep the place it opened at.
  await page.waitForTimeout(600);
  const top = await page.locator("[data-block='12']").evaluate((el) => el.getBoundingClientRect().top);
  expect(Math.abs(top), "scroll mode opens at the picture").toBeLessThan(2);
  await pickInMenu(page, "ページ送りで読む");
  await expect(page.locator("[data-block='12'] img")).toHaveJSProperty("complete", true);
  await expect.poll(() => shownPage(page)).toBe(1);
  expect(await firstOnPage(page)).toBe("12");
});

test("paged, a page that a picture without alt text begins is kept while the article is open without the picture", async ({ page }) => {
  const release = await openWithPicture(page, 6, 12);
  release();
  await expect(page.locator("[data-block='12'] img")).toHaveJSProperty("complete", true);
  await tapEdge(page, "right");
  await expect.poll(() => shownPage(page)).toBe(1);
  expect(await firstOnPage(page), "the picture begins the page").toBe("12");
  await placeTaken(page);
  // As when the PC is off: the link in its place fits on the page before.
  await page.unroute("**/api/images/*");
  await page.route("**/api/images/*", (route) => route.abort());
  await page.reload();
  await expect(page.locator("[data-block='12'] a")).toBeAttached();
  await page.waitForTimeout(500);
  expect(await shownPage(page), "the link fits on the first page").toBe(0);
  await page.unroute("**/api/images/*");
  const tall = `<svg xmlns="http://www.w3.org/2000/svg" width="400" height="1600"><rect width="400" height="1600" fill="#8ab"/></svg>`;
  await page.route("**/api/images/*", (route) => route.fulfill({ body: tall, headers: { "content-type": "image/svg+xml" } }));
  await page.reload();
  await expect(page.locator("[data-block='12'] img")).toHaveJSProperty("complete", true);
  await page.waitForTimeout(500);
  expect(await shownPage(page)).toBe(1);
});

test("paged, a picture without alt text that begins the page keeps it when it loads after the turn", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 800 });
  const release = await openWithPicture(page, 9, 20);
  await tapEdge(page, "right");
  await expect.poll(() => shownPage(page)).toBe(1);
  expect(await firstOnPage(page), "the picture's link begins the page").toBe("12");
  await placeTaken(page);
  release();
  await expect(page.locator("[data-block='12'] img")).toHaveJSProperty("complete", true);
  await page.waitForTimeout(500);
  expect(await shownPage(page)).toBe(1);
});

test("paged, a picture that loads below the rest of a sentence from the page before leaves that sentence at the top of the page", async ({ page }) => {
  const words = Array.from({ length: 160 }, (_, i) => `word${i}`).join(" ");
  const long = {
    id: 99,
    ordinal: 1,
    kind: "paragraph",
    text: `Long ${words}.`,
    attrs: {},
    translation: `長い ${words}。`,
    units: [{ source: `Long ${words}.`, translation: `長い ${words}。` }],
  };
  const body = longArticle(12).blocks;
  const picture = { id: 12, ordinal: 2, kind: "image", text: "", attrs: { src: "https://example.com/figure.png" }, translation: null };
  await openPaged(page, { ...ARTICLE, blocks: [body[0], long, picture, ...body.slice(1).map((b, i) => ({ ...b, ordinal: 3 + i }))] });
  const tall = `<svg xmlns="http://www.w3.org/2000/svg" width="400" height="1600"><rect width="400" height="1600" fill="#8ab"/></svg>`;
  let release = () => {};
  const loaded = new Promise<void>((resolve) => (release = resolve));
  await page.route("**/api/images/12", async (route) => {
    await loaded;
    await route.fulfill({ body: tall, headers: { "content-type": "image/svg+xml" } });
  });
  await page.reload();
  await expect(page.getByText("段落0の文は", { exact: false })).toBeVisible();
  await tapEdge(page, "right");
  await expect.poll(() => shownPage(page)).toBe(1);
  /** The pages that the long sentence and the picture have parts on. */
  const pages = () =>
    page.evaluate(() => {
      const m = document.querySelector("main")!;
      const on = (id: string) => [
        ...new Set([...m.querySelector(`[data-block='${id}']`)!.getClientRects()].map((r) => Math.floor((r.left + m.scrollLeft) / m.clientWidth))),
      ];
      return { sentence: on("99"), picture: on("12") };
    });
  expect(await pages(), "the sentence ends on this page, and the picture's link follows it").toEqual({ sentence: [0, 1], picture: [1] });
  await placeTaken(page);
  release();
  await expect(page.locator("[data-block='12'] img")).toHaveJSProperty("complete", true);
  await expect.poll(async () => (await pages()).picture, "the picture moved on").toEqual([2]);
  await page.waitForTimeout(500);
  expect(await shownPage(page)).toBe(1);
});

for (const [from, to, shows] of [
  ["訳文", "原文", "Paragraph 0 has a sentence"],
  ["原文", "訳文", "段落0の文は"],
]) {
  test(`paged, a page inside a long code block keeps the line that began it in view when the text above it changes from ${from} to ${to}`, async ({ page }) => {
    const code = Array.from({ length: 70 }, (_, i) => `const line${i} = someFunctionWithAVeryLongName(argumentNumberOne, argumentNumberTwo, ${i});`).join("\n");
    const body = longArticle(10).blocks;
    await openPaged(page, {
      ...ARTICLE,
      blocks: [
        ...body.slice(0, 4),
        { id: 30, ordinal: 4, kind: "code", text: code, attrs: {}, translation: null },
        ...body.slice(4).map((b, i) => ({ ...b, ordinal: 5 + i })),
      ],
    });
    await tapTop(page);
    await page.getByRole("button", { name: from }).click();
    await page.locator("header").dispatchEvent("click");
    const codePages = await page.evaluate(() => {
      const m = document.querySelector("main")!;
      return [...new Set([...document.querySelector("[data-block='30']")!.getClientRects()].map((r) => Math.floor(r.left / m.clientWidth)))];
    });
    expect(codePages.length, "over three pages").toBeGreaterThanOrEqual(3);
    await turnOn(page, codePages[1]);
    const top = await page.evaluate(() => document.caretPositionFromPoint(40, 22)!.offset);
    /** Whether that place in the code is on the page shown. */
    const shown = () =>
      page.evaluate((offset) => {
        const m = document.querySelector("main")!;
        const range = document.createRange();
        range.setStart(document.querySelector("[data-block='30'] code")!.firstChild!, offset);
        const r = range.getClientRects()[0];
        return r.left >= 0 && r.left < m.clientWidth;
      }, top);
    expect(await shown()).toBe(true);
    await tapTop(page);
    await page.getByRole("button", { name: to }).click();
    await expect(page.getByText(shows, { exact: false })).toBeAttached();
    await expect.poll(shown).toBe(true);
  });
}

test("paged, a link, button or summary at an edge does what it does instead of turning", async ({ page }) => {
  const body = longArticle(30).blocks;
  const href = "https://example.com/more";
  const link = {
    id: 200,
    ordinal: 15,
    kind: "paragraph",
    text: "A link that runs over a few lines of the phone's screen, so that each of its lines begins at the left edge of the page.",
    inlines: [
      { t: "link", v: "A link that runs over a few lines of the phone's screen, so that each of its lines begins at the left edge of the page.", href },
    ],
    attrs: {},
    translation: null,
  };
  await openPaged(page, { ...ARTICLE, blocks: [...body.slice(0, 15), link, ...body.slice(15).map((b, i) => ({ ...b, ordinal: 16 + i }))] });
  await page.route(`${href}*`, (route) => route.fulfill({ body: "elsewhere" }));
  await page.evaluate(() => {
    window.open = (url) => {
      (window as unknown as { opened: unknown }).opened = url;
      return null;
    };
  });
  await tapTop(page);
  await page.getByRole("button", { name: "要約", exact: true }).click();
  const sheet = page.getByRole("dialog", { name: "要約" });
  await expect(sheet.getByText("A short summary.")).toBeVisible();
  await sheet.getByRole("button", { name: "閉じる" }).click();
  expect(await shownPage(page), "the summary opened in a sheet without turning the page").toBe(0);

  const on = await page.locator("[data-block='200']").evaluate((e) => Math.floor(e.getClientRects()[0].left / 390));
  expect(on, "past the first page").toBeGreaterThan(0);
  await turnOn(page, on);
  const line = await page.locator("[data-block='200'] a").evaluate((e) => {
    const r = [...e.getClientRects()].find((r) => r.left >= 0 && r.left < 390 * 0.25)!;
    return { x: r.left + 10, y: r.top + r.height / 2 };
  });
  await page.mouse.click(line.x, line.y);
  await expect.poll(() => page.evaluate(() => (window as unknown as { opened?: unknown }).opened)).toBe(href);
  expect(await shownPage(page), "the link opened instead").toBe(on);
});

test("paged, a click that ends a selection at an edge does not turn", async ({ page }) => {
  await openPaged(page);
  const first = await turnOn(page, 1);
  await page.evaluate((id) => {
    const text = document.querySelector(`[data-block='${id}'] .sent`)!.firstChild!;
    const range = document.createRange();
    range.setStart(text, 0);
    range.setEnd(text, 2);
    getSelection()!.removeAllRanges();
    getSelection()!.addRange(range);
  }, first);
  // As a long press that selects ends: a click without a press that would collapse the selection first.
  await page.locator("main").dispatchEvent("click", { clientX: 370, clientY: 500 });
  await page.waitForTimeout(500);
  expect(await shownPage(page)).toBe(1);
});

test("paged, turning the phone and back keeps the block that began the page in view", async ({ page }) => {
  await openPaged(page);
  const first = await turnOn(page, 3);
  await page.setViewportSize({ width: 844, height: 390 });
  await expect.poll(() => showsBlock(page, first)).toBe(true);
  await page.setViewportSize({ width: 390, height: 844 });
  await expect.poll(() => showsBlock(page, first)).toBe(true);
});

/** `longArticle(10)` with a code block (30) of 70 long lines after its fourth paragraph, which wrap over several pages. */
const codeArticle = () => {
  const code = Array.from({ length: 70 }, (_, i) => `const line${i} = someFunctionWithAVeryLongName(argumentNumberOne, argumentNumberTwo, ${i});`).join("\n");
  const body = longArticle(10).blocks;
  const block = { id: 30, ordinal: 4, kind: "code", text: code, attrs: {}, translation: null };
  return { ...ARTICLE, blocks: [...body.slice(0, 4), block, ...body.slice(4).map((b, i) => ({ ...b, ordinal: 5 + i }))] };
};

/** Whether the character `offset` into the code block is on the page shown. */
const showsCode = (page: Page, offset: number) =>
  page.evaluate((offset) => {
    const m = document.querySelector("main")!;
    const range = document.createRange();
    range.setStart(document.querySelector("[data-block='30'] code")!.firstChild!, offset);
    const r = range.getClientRects()[0];
    return r.left >= 0 && r.left < m.clientWidth;
  }, offset);

for (const k of [1, 2]) {
  test(`paged, turning the phone on page ${k + 1} of a long code block keeps its line at the top of the page in view, and the article opens there again`, async ({
    page,
  }) => {
    await openPaged(page, codeArticle());
    const pages = await page.evaluate(() => {
      const m = document.querySelector("main")!;
      return [...new Set([...document.querySelector("[data-block='30']")!.getClientRects()].map((r) => Math.floor(r.left / m.clientWidth)))];
    });
    await turnOn(page, pages[k]);
    /** Where the code's first line on the page begins. */
    const top = await page.evaluate(() => document.caretPositionFromPoint(40, 22)!.offset);
    expect(await showsCode(page, top)).toBe(true);
    await page.setViewportSize({ width: 844, height: 390 });
    // Past the page the layout change goes back to, and the place it keeps.
    await page.waitForTimeout(800);
    expect(await showsCode(page, top)).toBe(true);
    await page.reload();
    await expect(page.locator("[data-block='30']")).toBeAttached();
    await expect.poll(() => showsCode(page, top)).toBe(true);
  });
}

test("paged, a word selected on a later page can be saved, and the page stays", async ({ page }) => {
  const seen = await start(page);
  await page.route("**/api/articles/1", (route) => route.fulfill({ json: longArticle(60) }));
  await page.getByRole("link", { name: /First article/ }).click();
  await pickInMenu(page, "ページ送りで読む");
  await turnOn(page, 2);
  await tapTop(page);
  await page.getByRole("button", { name: "原文" }).click();
  await page.locator("header").dispatchEvent("click");
  await expect.poll(() => shownPage(page)).toBeGreaterThanOrEqual(2);
  const on = await shownPage(page);
  const id = await firstOnPage(page);
  await page.evaluate((id) => {
    const text = [...document.querySelectorAll(`[data-block='${id}'] .sent`)].at(-1)!.firstChild!;
    const range = document.createRange();
    range.setStart(text, 0);
    range.setEnd(text, "Paragraph".length);
    getSelection()!.removeAllRanges();
    getSelection()!.addRange(range);
  }, id);
  await page.getByRole("button", { name: "単語を登録: Paragraph" }).click();
  await expect.poll(() => sentOps(seen).at(-1)?.op.kind).toBe("vocab_add");
  await page.waitForTimeout(500);
  expect(await shownPage(page)).toBe(on);
});

test("paged, another language keeps the block that began the last page on the page shown, and its place", async ({ page }) => {
  await openPaged(page);
  await tapTop(page);
  await page.getByRole("button", { name: "原文" }).click();
  await page.evaluate(() => {
    const m = document.querySelector("main")!;
    m.scrollLeft = m.scrollWidth;
  });
  const first = await placeKept(page);
  await tapTop(page);
  await page.getByRole("button", { name: "訳文" }).click();
  await expect(page.getByText(`段落${Number(first) - 100}の文は`, { exact: false })).toBeAttached();
  await expect.poll(() => showsBlock(page, first)).toBe(true);
  await page.waitForTimeout(500);
  expect(await showsBlock(page, first)).toBe(true);
  expect(await page.evaluate(() => localStorage.getItem("lattice.readingPlaces")), "the shorter text is not taken for a turn back").toContain(
    `"block":${first}`,
  );
});

test("paged, no empty page follows a last block that ends on a page's last line", async ({ page }) => {
  // Two lines each, then three of one line: the last ends on a page's last line, with less room below than its margin.
  const short = [0, 1, 2].map((i) => {
    const source = `A short paragraph ${i}.`;
    const translation = `短い段落${i}。`;
    return { id: 128 + i, ordinal: 28 + i, kind: "paragraph", text: source, attrs: {}, translation, units: [{ source, translation }] };
  });
  await openPaged(page, { ...ARTICLE, blocks: [...longArticle(28).blocks, ...short] });
  const pages = await page.evaluate(() => {
    const m = document.querySelector("main")!;
    const end = [...m.querySelector("[data-block='130']")!.getClientRects()].at(-1)!;
    return { all: m.scrollWidth / m.clientWidth, ofText: Math.floor((end.left + m.scrollLeft) / m.clientWidth) + 1, below: innerHeight - end.bottom };
  });
  const room = await page.evaluate(() => parseFloat(getComputedStyle(document.querySelector("main")!).paddingBottom) + 14);
  expect(pages.below, "the last block ends too low for its margin to fit").toBeLessThan(room);
  expect(pages.all).toBe(pages.ofText);
});

test("paged, a layout change just after turning back to the page before leaves the reader there", async ({ page }) => {
  await openPaged(page);
  await turnOn(page, 1);
  const left = await page.evaluate(async () => {
    const m = document.querySelector("main")!;
    const frame = () => new Promise((resolve) => requestAnimationFrame(resolve));
    m.scrollLeft = 0;
    await frame();
    await frame();
    (document.querySelector(".m-article h1") as HTMLElement).style.marginBottom = "180px";
    await frame();
    await frame();
    return m.scrollLeft;
  });
  expect(left, "still on the page turned back to").toBe(0);
  await expect.poll(() => page.evaluate(() => localStorage.getItem("lattice.readingPlaces")), "the first page is the place").toBe("[]");
  expect(await shownPage(page)).toBe(0);
});

test("paged, a screen whose width is not a whole number of px keeps the block that begins a page far on", async ({ page }) => {
  await openPaged(page, longArticle(900));
  // A phone with a device pixel ratio of 2.75 is 392.727px wide, which clientWidth gives as 393.
  await page.addStyleTag({ content: "html { width: 392.727px }" });
  await expect.poll(() => page.evaluate(() => document.querySelector("main")!.getBoundingClientRect().width)).toBeCloseTo(392.727, 1);
  await page.evaluate(() => {
    const m = document.querySelector("main")!;
    m.scrollLeft = 70 * m.getBoundingClientRect().width;
  });
  await expect.poll(() => shownPage(page)).toBeCloseTo(70, 0);
  await placeKept(page);
});

test("paged, a screen whose width is not a whole number of px has no page after the last", async ({ page }) => {
  await openPaged(page);
  // Wider than clientWidth gives it: counted in whole px, the pages come to a little more than there are.
  await page.addStyleTag({ content: "html { width: 389.4px }" });
  await expect.poll(() => page.evaluate(() => document.querySelector("main")!.getBoundingClientRect().width)).toBeCloseTo(389.4, 1);
  const past = () =>
    page.evaluate(() => {
      const m = document.querySelector("main")!;
      m.scrollLeft = m.scrollWidth;
      const end = [...m.querySelector("[data-block='159']")!.getClientRects()].at(-1)!;
      return Math.round(end.left - m.getBoundingClientRect().left);
    });
  await expect.poll(past, "the last page begins at the screen's edge").toBe(16);
});

test("paged, a sentence tapped as soon as a turn arrives shows its other language on the page turned to", async ({ page }) => {
  await openPaged(page);
  const tapped = await page.evaluate(async () => {
    const m = document.querySelector("main")!;
    const frame = () => new Promise((resolve) => requestAnimationFrame(resolve));
    m.scrollLeft = m.clientWidth;
    await frame();
    await frame();
    const sent = [...m.querySelectorAll<HTMLElement>(".sent")].find((s) => {
      const r = s.getBoundingClientRect();
      return r.left >= 0 && r.left < m.clientWidth && r.top > innerHeight / 4;
    })!;
    sent.dispatchEvent(new MouseEvent("click", { bubbles: true, clientX: m.clientWidth / 2, clientY: innerHeight / 2 }));
    await frame();
    await frame();
    return { id: sent.closest<HTMLElement>("[data-block]")!.dataset.block, left: m.scrollLeft };
  });
  expect(tapped.left, "still on the page turned to").toBe(390);
  await expect(page.locator(`[data-block='${tapped.id}']`)).toContainText("Paragraph");
  await page.waitForTimeout(500);
  expect(await shownPage(page)).toBe(1);
  expect(await showsBlock(page, tapped.id)).toBe(true);
});

test("paged, on a screen whose width is not a whole number of px, a sentence tapped as soon as a turn far on arrives stays on its page", async ({ page }) => {
  await openPaged(page, longArticle(900));
  await page.addStyleTag({ content: "html { width: 392.727px }" });
  await expect.poll(() => page.evaluate(() => document.querySelector("main")!.getBoundingClientRect().width)).toBeCloseTo(392.727, 1);
  const tapped = await page.evaluate(async () => {
    const m = document.querySelector("main")!;
    const { width } = m.getBoundingClientRect();
    const frame = () => new Promise((resolve) => requestAnimationFrame(resolve));
    m.scrollLeft = 70 * width;
    await frame();
    await frame();
    const sent = [...m.querySelectorAll<HTMLElement>(".sent")].find((s) => {
      const r = s.getBoundingClientRect();
      return r.left >= 0 && r.left < width && r.top > innerHeight / 4;
    })!;
    sent.dispatchEvent(new MouseEvent("click", { bubbles: true, clientX: width / 2, clientY: innerHeight / 2 }));
    await frame();
    await frame();
    return { id: sent.closest<HTMLElement>("[data-block]")!.dataset.block, page: m.scrollLeft / width };
  });
  expect(tapped.page, "still on the page turned to").toBeCloseTo(70, 1);
  await expect(page.locator(`[data-block='${tapped.id}']`)).toContainText("Paragraph");
  await page.waitForTimeout(500);
  expect(await shownPage(page)).toBeCloseTo(70, 0);
  expect(await showsBlock(page, tapped.id)).toBe(true);
});

/** The numbers of the first and last words on the page shown, of block 30's words `word0`, `word1`, …, each begun by `word`. */
const wordsShown = (page: Page, word = "word") =>
  page.evaluate((word) => {
    const m = document.querySelector("main")!;
    const node = document.createTreeWalker(m.querySelector("[data-block='30']")!, NodeFilter.SHOW_TEXT).nextNode() as Text;
    const shown = [...node.data.matchAll(new RegExp(`${word}(\\d+)`, "g"))].filter((w) => {
      const range = document.createRange();
      range.setStart(node, w.index);
      range.setEnd(node, w.index + w[0].length);
      const r = range.getClientRects()[0];
      return r.left >= 0 && r.left < m.clientWidth;
    });
    return shown.length > 0 ? [Number(shown[0][1]), Number(shown.at(-1)![1])] : [-1, -1];
  }, word);

test("paged, a bigger text size keeps the words that began a page inside a long block without sentences in view", async ({ page }) => {
  const text = Array.from({ length: 1500 }, (_, i) => `word${i}`).join(" ");
  await openPaged(page, { ...ARTICLE, blocks: [{ id: 30, ordinal: 0, kind: "paragraph", text, attrs: {}, translation: null }] });
  await turnOn(page, 5);
  const [top, end] = await wordsShown(page);
  expect(top, "well into the block").toBeGreaterThan(100);
  await page.addStyleTag({ content: ".m-article { font-size: 24px }" });
  const count = async () => {
    const [first, last] = await wordsShown(page);
    return last - first;
  };
  await expect.poll(count, "fewer words fit on a page").toBeLessThan(end - top);
  const [first, last] = await wordsShown(page);
  expect(first).toBeLessThanOrEqual(top);
  expect(last).toBeGreaterThanOrEqual(top);
});

test("paged, another language keeps the words that began a page inside a long block without sentences in view", async ({ page }) => {
  const words = (word: string) => Array.from({ length: 1200 }, (_, i) => `${word}${i}`).join(" ");
  await openPaged(page, { ...ARTICLE, blocks: [{ id: 30, ordinal: 0, kind: "paragraph", text: words("word"), attrs: {}, translation: words("訳") }] });
  await turnOn(page, 5);
  const [top] = await wordsShown(page, "訳");
  expect(top, "well into the block").toBeGreaterThan(100);
  await tapTop(page);
  await page.getByRole("button", { name: "原文" }).click();
  await expect.poll(async () => (await wordsShown(page))[0], "the English is shown").toBeGreaterThanOrEqual(0);
  await page.waitForTimeout(500);
  const [first, last] = await wordsShown(page);
  expect(first).toBeLessThanOrEqual(top);
  expect(last).toBeGreaterThanOrEqual(top);
});

const sticky = (id: number, block: number, quote: string, messages: [number, string, string][], more: Record<string, unknown> = {}) => ({
  id,
  article_id: 1,
  block_id: block,
  parent: null,
  origin: "text",
  kind: "question",
  quote,
  quote_prefix: null,
  quote_suffix: null,
  messages: messages.map(([id, question, answer]) => ({ id, question, answer, citations: [] })),
  ...more,
});

const STICKIES = [
  sticky(1, 11, "二文目", [
    [501, "なぜ二文目?", "<b>理由</b>は[1]です。"],
    [504, "続けて聞くと?", "続きの答え。"],
  ]),
  // On an answer: the same words in the article's text are not its passage.
  sticky(2, 11, "一文目", [[502, "", "わけ。"]], { parent: 501, origin: "answer", kind: "term" }),
  sticky(3, 10, "A heading", [[503, "", "見出しの説明。"]], { kind: "detail" }),
];

/** A point of the marked passage on the screen, between `from` and `to` across. */
const markAt = (page: Page, from = 0, to = 390) =>
  page.evaluate(
    ([from, to]) => {
      const rects = [...CSS.highlights.get("sticky")!].flatMap((r) => [...(r as Range).getClientRects()]);
      const r = rects.find((r) => r.right > from && r.left < to)!;
      return { x: (Math.max(r.left, from) + Math.min(r.right, to)) / 2, y: (r.top + r.bottom) / 2 };
    },
    [from, to],
  );
const marks = (page: Page) => page.evaluate(() => CSS.highlights.get("sticky")?.size ?? 0);

test("a sticky from the PC is marked on its passage, and a tap opens it with what was asked on its answers", async ({ page }) => {
  await start(page);
  await page.route("**/api/articles/1", (route) => route.fulfill({ json: { ...ARTICLE, stickies: STICKIES } }));
  await page.getByRole("link", { name: /First article/ }).click();
  await expect.poll(() => marks(page), "the heading's passage is not in the translation shown").toBe(1);
  // A sentence shown in its other language is drawn anew, and its marks with it. Clicked where no mark is.
  await page.getByText("二文目。").dispatchEvent("click");
  await expect(page.getByText("Second sentence.")).toBeVisible();
  await expect.poll(() => marks(page), "the passage is not in the sentence shown now").toBe(0);
  await page.getByText("Second sentence.").dispatchEvent("click");
  await expect.poll(() => marks(page)).toBe(1);
  const at = await markAt(page);
  await page.mouse.click(at.x, at.y);
  const sheet = page.getByRole("dialog", { name: "付箋" });
  await expect(sheet.getByText("なぜ二文目?")).toBeVisible();
  await expect(sheet.getByText("<b>理由</b>は[1]です。"), "the answer is text").toBeVisible();
  await expect(sheet.getByText("続けて聞くと?"), "a follow-up question").toBeVisible();
  await expect(sheet.getByText("続きの答え。")).toBeVisible();
  await expect(sheet.getByText("用語(回答から)")).toBeVisible();
  await expect(sheet.getByText("わけ。")).toBeVisible();
  await expect(sheet.getByText("見出しの説明。"), "only the stickies at the tap").toHaveCount(0);
  await sheet.getByRole("button", { name: "閉じる" }).click();
  await expect(sheet).toBeHidden();
  await expect(page.getByText("二文目。"), "the tap opened the sticky, not the sentence's other language").toBeVisible();
});

test("every sticky is in the menu, one whose passage is not shown too", async ({ page }) => {
  await start(page);
  await page.route("**/api/articles/1", (route) => route.fulfill({ json: { ...ARTICLE, stickies: STICKIES } }));
  await page.getByRole("link", { name: /First article/ }).click();
  await pickInMenu(page, "付箋を見る");
  const sheet = page.getByRole("dialog", { name: "付箋" });
  await expect(sheet.locator(".m-sticky-a")).toHaveText(["見出しの説明。", "<b>理由</b>は[1]です。", "続きの答え。", "わけ。"]);
  await sheet.getByRole("button", { name: "閉じる" }).click();
  await page.getByRole("button", { name: "原文" }).click();
  await expect.poll(() => marks(page), "now the heading's passage is shown, and the translated one is not").toBe(1);
  const at = await markAt(page);
  await page.mouse.click(at.x, at.y);
  await expect(sheet.locator(".m-sticky-a")).toHaveText(["見出しの説明。"]);
});

test("an article without stickies offers none", async ({ page }) => {
  await start(page);
  await page.getByRole("link", { name: /First article/ }).click();
  await expect(page.getByText("一文目。")).toBeVisible();
  await page.getByRole("button", { name: "メニュー" }).click();
  await expect(page.getByRole("menuitem", { name: /付箋/ })).toHaveCount(0);
  expect(await marks(page)).toBe(0);
});

test("paged, a tap on a sticky's passage opens it, and one at an edge still turns the page", async ({ page }) => {
  const article = longArticle(60);
  await openPaged(page, { ...article, stickies: [sticky(1, 101, "スマホの画面で2行にわたるほど長く", [[501, "", "長さの説明。"]])] });
  await expect.poll(() => marks(page)).toBe(1);
  const at = await markAt(page, 110, 280);
  await page.mouse.click(at.x, at.y);
  const sheet = page.getByRole("dialog", { name: "付箋" });
  await expect(sheet.getByText("長さの説明。")).toBeVisible();
  expect(await shownPage(page)).toBe(0);
  await sheet.getByRole("button", { name: "閉じる" }).click();
  await expect(page.locator(".m-bar")).toBeHidden();
  const edge = await markAt(page, 293, 390);
  await page.mouse.click(edge.x, edge.y);
  await expect.poll(() => shownPage(page)).toBe(1);
  await expect(sheet).toBeHidden();
});

test("paged, a tap on a sticky's passage at the top of the screen shows the bar, as any tap there does", async ({ page }) => {
  const article = longArticle(60);
  const stickies = article.blocks.map((b, i) => sticky(i + 1, b.id, "スマホの画面で2行にわたる", [[500 + i, "", "説明。"]]));
  await openPaged(page, { ...article, stickies });
  await turnOn(page, 1);
  const top = await page.evaluate(() => {
    const band = innerHeight / 8;
    const rects = [...CSS.highlights.get("sticky")!].flatMap((r) => [...(r as Range).getClientRects()]);
    const r = rects.find((r) => r.left < 290 && r.right > 110 && r.top >= 0 && r.bottom < band)!;
    return { x: (Math.max(r.left, 110) + Math.min(r.right, 280)) / 2, y: (r.top + r.bottom) / 2 };
  });
  await page.mouse.click(top.x, top.y);
  await expect(page.locator(".m-bar")).toBeVisible();
  await expect(page.getByRole("dialog", { name: "付箋" })).toHaveCount(0);
});

test("without highlights, a tap on a sticky's passage shows its sentence in the other language, and the menu still has the sticky", async ({ page }) => {
  await page.addInitScript(() => {
    delete (CSS as unknown as Record<string, unknown>).highlights;
  });
  await start(page);
  await page.route("**/api/articles/1", (route) => route.fulfill({ json: { ...ARTICLE, stickies: STICKIES } }));
  await page.getByRole("link", { name: /First article/ }).click();
  await page.getByText("二文目。").click();
  await expect(page.getByText("Second sentence.")).toBeVisible();
  await expect(page.getByRole("dialog", { name: "付箋" })).toHaveCount(0);
  await pickInMenu(page, "付箋を見る");
  await expect(page.getByRole("dialog", { name: "付箋" }).getByText("続きの答え。")).toBeVisible();
});

test("an article opens, stickies and all, in a browser without Map.groupBy and toSorted (iOS before 17.4)", async ({ page }) => {
  await page.addInitScript(() => {
    delete (Map as unknown as Record<string, unknown>).groupBy;
    delete (Array.prototype as unknown as Record<string, unknown>).toSorted;
  });
  await start(page);
  await page.route("**/api/articles/1", (route) => route.fulfill({ json: { ...ARTICLE, stickies: STICKIES } }));
  await page.getByRole("link", { name: /First article/ }).click();
  await expect(page.getByText("一文目。")).toBeVisible();
  await pickInMenu(page, "付箋を見る");
  await expect(page.getByRole("dialog", { name: "付箋" }).locator(".m-sticky-a")).toHaveText([
    "見出しの説明。",
    "<b>理由</b>は[1]です。",
    "続きの答え。",
    "わけ。",
  ]);
});

for (const safari of [false, true]) {
  test(`paged, a passage scrolled out of sight in a wide table takes no tap on another page's text${safari ? ", with caretRangeFromPoint alone (Safari before 18.2)" : ""}`, async ({
    page,
  }) => {
    if (safari) {
      await page.addInitScript(() => {
        delete (Document.prototype as unknown as Record<string, unknown>).caretPositionFromPoint;
      });
    }
    const cells = Array.from({ length: 12 }, (_, c) => `cell${c}-wide-heading-text`);
    const article = longArticle(30);
    await openPaged(page, {
      ...article,
      blocks: [{ id: 90, ordinal: 0, kind: "table", text: "A table", attrs: { rows: [cells, cells] }, translation: null }, ...article.blocks],
      stickies: cells.map((c, i) => sticky(i + 1, 90, c, [[500 + i, "", `${c} の説明。`]], { quote_suffix: "cell" })),
    });
    await expect.poll(() => marks(page)).toBeGreaterThan(0);
    await turnOn(page, 1);
    // A mark of the table on the page before, out of its box, over a block's text on this one.
    const hidden = await page.evaluate(() => {
      const rects = [...CSS.highlights.get("sticky")!].flatMap((r) => [...(r as Range).getClientRects()]);
      const under = (r: DOMRect) => document.elementFromPoint((r.left + r.right) / 2, (r.top + r.bottom) / 2);
      const r = rects.find((r) => r.left > 110 && r.right < 280 && under(r)?.closest(".sent") && !under(r)?.closest("table"));
      return r && { x: (r.left + r.right) / 2, y: (r.top + r.bottom) / 2 };
    });
    expect(hidden, "a mark of the table lies over this page's text").toBeTruthy();
    await page.mouse.click(hidden!.x, hidden!.y);
    await expect(page.getByRole("dialog", { name: "付箋" })).toHaveCount(0);
  });
}

test("a tap in the blank past the end of a passage at the end of its paragraph opens nothing", async ({ page }) => {
  await start(page);
  await page.route("**/api/articles/1", (route) => route.fulfill({ json: { ...ARTICLE, stickies: [sticky(1, 11, "二文目。", [[501, "", "答え。"]])] } }));
  await page.getByRole("link", { name: /First article/ }).click();
  await expect.poll(() => marks(page)).toBe(1);
  const past = await page.evaluate(() => {
    const last = [...CSS.highlights.get("sticky")!].flatMap((r) => [...(r as Range).getClientRects()]).at(-1)!;
    return { x: Math.min(last.right + 60, 380), y: (last.top + last.bottom) / 2 };
  });
  await page.mouse.click(past.x, past.y);
  await expect(page.getByRole("dialog", { name: "付箋" })).toHaveCount(0);
});

test("a tap at the start of a passage opens its sticky where the browser gives that point as the end of the text before (WebKit)", async ({ page }) => {
  // As WebKit does: a point at the start of a text node comes back as the end of the one before it.
  await page.addInitScript(() => {
    const own = document.caretPositionFromPoint.bind(document);
    document.caretPositionFromPoint = (x: number, y: number) => {
      const p = own(x, y);
      if (!p || p.offset > 0) {
        return p;
      }
      const walk = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
      walk.currentNode = p.offsetNode;
      const before = walk.previousNode();
      return before ? { offsetNode: before, offset: before.textContent?.length ?? 0, getClientRect: () => p.getClientRect() } : p;
    };
  });
  await start(page);
  await page.route("**/api/articles/1", (route) => route.fulfill({ json: { ...ARTICLE, stickies: STICKIES } }));
  await page.getByRole("link", { name: /First article/ }).click();
  await expect.poll(() => marks(page)).toBe(1);
  const first = await page.evaluate(() => {
    const r = [...CSS.highlights.get("sticky")!].flatMap((r) => [...(r as Range).getClientRects()])[0];
    return { x: r.left + 2, y: (r.top + r.bottom) / 2 };
  });
  await page.mouse.click(first.x, first.y);
  await expect(page.getByRole("dialog", { name: "付箋" }).getByText("なぜ二文目?")).toBeVisible();
});

const SITE = {
  id: 7,
  name: "Docs",
  url_prefix: "https://docs.example/",
  resume_url: "https://docs.example/ch2",
  last_visited_url: null,
  last_visited_at: null,
  profile: { skip_translate: false, requires_login: false },
  created_at: "2026-11-01T00:00:00Z",
  updated_at: "2026-11-01T00:00:00Z",
  pages: 2,
};

const concept = (id: number, name: string, definition: string) => ({
  id,
  name,
  aliases: [],
  definition,
  edge_cases: "",
  source_refs: [],
  last_seen_at: null,
  interval_days: 1,
  encounters: 0,
  created_at: "2026-11-01T00:00:00Z",
  updated_at: "2026-11-01T00:00:00Z",
});

const triageIndex = (more: Record<string, unknown> = {}) => ({
  format: 2,
  ...INDEX,
  generated_at: 1,
  ui_language: "ja",
  applied_ops: [],
  articles: [
    row(1, "First article", { relevance: 5 }),
    row(4, "Second arrival"),
    row(2, "Kept article", { kind: "library" }),
    row(5, "Chapter 1", { kind: "site_page", study_site_id: 7, original_url: "https://docs.example/ch1" }),
    row(6, "Chapter 2", { kind: "site_page", study_site_id: 7, original_url: "https://docs.example/ch2" }),
  ],
  summaries: { 1: "What the first article says, in a line." },
  study_sites: [SITE],
  concepts: [concept(30, "Raft", "合意の仕組み")],
  ...more,
});

test("the bottom bar lists what arrived, the library, and the study sites with their pages and the reader's notes", async ({ page }) => {
  await start(page, { index: triageIndex() });
  const tabs = page.getByRole("navigation", { name: "一覧の切り替え" });
  const inbox = tabs.getByRole("button", { name: "届いたもの 重要な未読1件" });
  await expect(inbox).toHaveAttribute("aria-pressed", "true");
  await expect(page.getByRole("link", { name: /First article/ })).toContainText("What the first article says, in a line.");
  await expect(page.getByRole("link", { name: /Kept article/ })).toHaveCount(0);

  await tabs.getByRole("button", { name: "ライブラリ" }).click();
  await expect(page.getByRole("link", { name: /Kept article/ })).toBeVisible();
  await expect(page.getByRole("link", { name: /First article/ })).toHaveCount(0);

  await tabs.getByRole("button", { name: "学習サイト" }).click();
  await expect(page.getByRole("button", { name: "絞り込み", exact: true }), "the library's filters are not the sites'").toHaveCount(0);
  await page.getByRole("button", { name: /Docs/ }).click();
  await expect(page.getByRole("link", { name: /Chapter 1/ })).toBeVisible();
  await expect(page.getByRole("link", { name: /Chapter 2/ }), "where the reader left off").toContainText("続きから");
  await page.reload();
  await expect(page.getByRole("link", { name: /Chapter 2/ }), "the phone keeps the list it showed").toBeVisible();
  await page.getByRole("button", { name: "サイト一覧" }).click();
  await page.getByRole("button", { name: /概念のメモ/ }).click();
  await expect(page.getByRole("dialog", { name: "概念のメモ" })).toContainText("合意の仕組み");
});

test("a study site resumes at its page however the resume address ends, as on the PC", async ({ page }) => {
  await start(page, { index: triageIndex({ study_sites: [{ ...SITE, resume_url: "http://docs.example/ch2/#part-3" }] }) });
  await page.getByRole("navigation", { name: "一覧の切り替え" }).getByRole("button", { name: "学習サイト" }).click();
  await page.getByRole("button", { name: /Docs/ }).click();
  await expect(page.getByRole("link", { name: /Chapter 2/ })).toContainText("続きから");
  await expect(page.getByRole("link", { name: /Chapter 1/ })).not.toContainText("続きから");
});

test("a row pulled right goes into the library and one pulled left is archived; its menu does the same", async ({ page }) => {
  const seen = await start(page, { index: triageIndex() });
  const pull = async (name: RegExp, by: number) => {
    const box = (await page.getByRole("link", { name }).boundingBox())!;
    const y = box.y + box.height / 2;
    await page.mouse.move(195, y);
    await page.mouse.down();
    for (let x = 1; x <= 6; x++) {
      await page.mouse.move(195 + (by * x) / 6, y);
    }
    await expect(page.locator(".m-swipe")).toHaveText(by > 0 ? "ライブラリへ" : "アーカイブ");
    await page.mouse.up();
  };
  await pull(/First article/, 150);
  await expect(page.getByRole("link", { name: /First article/ })).toHaveCount(0);
  expect(page.url(), "a pull opens nothing").not.toContain("#/a/");
  await page.getByRole("navigation", { name: "一覧の切り替え" }).getByRole("button", { name: "ライブラリ" }).click();
  await expect(page.getByRole("link", { name: /First article/ }), "at once, before the PC answers").toBeVisible();
  await pull(/Kept article/, -150);
  await expect(page.getByRole("link", { name: /Kept article/ })).toHaveCount(0);
  await page.getByRole("navigation", { name: "一覧の切り替え" }).getByRole("button", { name: "届いたもの" }).click();
  await pickInMenu(page, "アーカイブ", "「Second arrival」の操作");
  await expect(page.getByRole("link", { name: /Second arrival/ })).toHaveCount(0);
  await expect
    .poll(() => sentOps(seen).map((o) => o.op))
    .toEqual([
      { kind: "set_kind", article_id: 1, article_kind: "library" },
      { kind: "set_kind", article_id: 2, article_kind: "archived" },
      { kind: "set_kind", article_id: 4, article_kind: "archived" },
    ]);
});

test("the article's controls are at the top; Smart Mix keeps a word being learnt in English, and what is due is reviewed in one tap", async ({ page }) => {
  const second = {
    id: 40,
    headword: "second",
    forms: ["second", "Second"],
    meaning: "2番目の",
    definition: "",
    last_seen_at: null,
    interval_days: 1,
    encounters: 0,
  };
  const seen = await start(page, { index: triageIndex({ concepts: [concept(30, "sentence", "文のこと")], vocab: [second] }) });
  await page.getByRole("link", { name: /First article/ }).click();
  await expect(page.getByRole("link", { name: "一覧" })).toBeVisible();
  await expect.poll(() => page.locator("header").evaluate((e) => Math.round(e.getBoundingClientRect().top)), "at the top").toBe(0);
  await page.getByRole("button", { name: "混在" }).click();
  await expect(page.getByRole("button", { name: "Smart Mix" })).toHaveAttribute("aria-pressed", "true");
  const text = page.locator("[data-block='11']");
  await expect(text).toContainText("Second sentence.");
  await expect(text).toContainText("一文目。");
  await page.getByRole("button", { name: "対訳" }).click();
  await expect(text, "the translation under its original").toContainText("First sentence. Second sentence.");
  await expect(text).toContainText("一文目。二文目。");

  await page.getByRole("button", { name: "学習(復習2件)" }).click();
  const sheet = page.getByRole("dialog", { name: "学習" });
  const card = sheet.getByRole("region", { name: "sentence" });
  await card.getByRole("button", { name: "答えを見る" }).click();
  await expect(card).toContainText("文のこと");
  await card.getByRole("button", { name: "思い出した" }).click();
  await expect(card).toHaveCount(0);
  await sheet.getByRole("region", { name: "Second" }).getByRole("button", { name: "忘れた" }).click();
  await expect(sheet).toContainText("この記事で復習するものはありません。");
  await expect(sheet, "the note stays readable").toContainText("文のこと");
  await sheet.getByRole("button", { name: "閉じる" }).click();
  await expect(page.getByRole("button", { name: "学習", exact: true })).toBeVisible();
  await expect
    .poll(() => sentOps(seen).map((o) => o.op))
    .toEqual([
      { kind: "set_read", article_id: 1, read: true },
      { kind: "concept_encounter", concept_id: 30, recalled: true, at: expect.any(Number) },
      { kind: "vocab_encounter", entry_id: 40, recalled: false, at: expect.any(Number) },
    ]);
});

test("scrolled, the top bar hides on scrolling down and comes back on scrolling up, and the back control is an icon link", async ({ page }) => {
  await start(page);
  await page.route("**/api/articles/1", (route) => route.fulfill({ json: longArticle(40) }));
  await page.getByRole("link", { name: /First article/ }).click();
  const back = page.getByRole("link", { name: "一覧" });
  await expect(back).toBeVisible();
  await expect(back.locator("svg")).toHaveCount(1);
  const header = page.locator("header.m-bar");
  await expect(header).not.toHaveClass(/m-bar-hidden/);

  await page.evaluate(() => window.scrollTo(0, 300));
  await expect(header).toHaveClass(/m-bar-hidden/);

  // Focusing a control inside the hidden bar brings it back for keyboard and screen-reader users.
  await back.focus();
  await expect(header).not.toHaveClass(/m-bar-hidden/);

  // Keeping the ⋯ menu open keeps the bar visible while scrolling down.
  await page.evaluate(() => window.scrollTo(0, 0));
  await page.getByRole("button", { name: "メニュー" }).click();
  await page.evaluate(() => window.scrollTo(0, 300));
  await expect(header).not.toHaveClass(/m-bar-hidden/);
  await page.keyboard.press("Escape");

  await page.evaluate(() => window.scrollTo(0, 420));
  await expect(header).toHaveClass(/m-bar-hidden/);

  await page.evaluate(() => window.scrollTo(0, 320));
  await expect(header).not.toHaveClass(/m-bar-hidden/);
});
