import { writeFile } from "node:fs/promises";
import type { Page } from "@playwright/test";
import { test, expect, callsOf, navItem, toRoot } from "./harness.ts";
import { GROUPS } from "./fixtures.ts";

/** A PDF whose bytes hold its name, so two files are two articles unless a spec gives them one body. */
const pdf = (name: string, body = `%PDF-1.7 ${name}`) => ({ name, mimeType: "application/pdf", buffer: Buffer.from(body) });
/** An EPUB likewise; the mock refuses one whose bytes start with drm as a book under DRM. */
const epub = (name: string, body = `PK ${name}`) => ({ name, mimeType: "application/epub+zip", buffer: Buffer.from(body) });
/** The PDF tab's hidden file input, which 「PDF･EPUBファイルを選択…」 opens. */
const picker = (app: Page) => app.getByRole("region", { name: "PDF" }).locator('input[type="file"]');

/** Holds every PDF and EPUB import until `releaseImports`, so a spec can look at the screen while a run is surely still on. */
const holdImports = (app: Page) =>
  app.evaluate(() => {
    type Invoke = (cmd: string, args?: unknown, options?: unknown) => Promise<unknown>;
    const internals = (window as unknown as { __TAURI_INTERNALS__: { invoke: Invoke } }).__TAURI_INTERNALS__;
    const invoke = internals.invoke;
    let release = () => {};
    const held = new Promise<void>((r) => (release = r));
    (window as unknown as { releaseImports: () => void }).releaseImports = () => release();
    internals.invoke = async (cmd, args, options) => {
      if (cmd === "import_pdf_bytes" || cmd === "import_epub_bytes") {
        await held;
      }
      return invoke(cmd, args, options);
    };
  });
const releaseImports = (app: Page) => app.evaluate(() => (window as unknown as { releaseImports: () => void }).releaseImports());

/** Every group_add fails as when the group was deleted meanwhile. */
const failGroupAdd = (app: Page) =>
  app.evaluate(() => {
    type Invoke = (cmd: string, args?: unknown, options?: unknown) => Promise<unknown>;
    const internals = (window as unknown as { __TAURI_INTERNALS__: { invoke: Invoke } }).__TAURI_INTERNALS__;
    const invoke = internals.invoke;
    internals.invoke = (cmd, args, options) =>
      cmd === "group_add" ? Promise.reject(new Error('{"code":"groups.notFound","params":{}}')) : invoke(cmd, args, options);
  });

async function openPdfTab(app: Page) {
  await app.keyboard.press("Control+p");
  await app.keyboard.type(">pdf");
  await expect(app.getByRole("dialog", { name: "コマンドパレット" }).getByRole("option")).toHaveText(["PDF･EPUBを取り込む"]);
  await app.keyboard.press("Enter");
  await expect(app.getByRole("group", { name: "インポートの種類" }).getByRole("button", { name: "PDF" })).toHaveAttribute("aria-pressed", "true");
}

test("a PDF picked on the import screen opens in the Reader, and Page shows the saved original", async ({ app }) => {
  await openPdfTab(app);
  await picker(app).setInputFiles(pdf("paper.pdf"));
  await expect(app.locator("h1.art-title")).toHaveText("Dropped Paper");
  expect(await callsOf(app, "import_pdf_bytes")).toHaveLength(1);

  await app.getByRole("button", { name: /^その他/ }).click();
  await expect(app.getByRole("menuitem", { name: "再抽出(保存済みのPDFから)" })).toBeVisible();
  await expect(app.getByRole("menuitem", { name: /描画して取り込み直す/ })).toHaveCount(0);
  await app.keyboard.press("Escape");

  await app.getByRole("group", { name: "表示" }).getByRole("button", { name: /Page/ }).click();
  await expect
    .poll(async () => ((await callsOf(app, "browser_open")).at(-1) as { url: string } | undefined)?.url)
    .toMatch(/^http:\/\/lattice-pdf\.localhost\/\d+$/);
  const tab = app.getByRole("tab", { name: /Dropped Paper/ });
  await expect(tab).toBeVisible();
  await expect(app.getByRole("button", { name: /保存したPDF/ })).toBeVisible();
  await expect(app.getByRole("group", { name: "このページを翻訳" })).toBeVisible();

  // The bar's label is not an address: Enter without an edit must not search the web for it.
  const opened = (await callsOf(app, "browser_open")).length;
  await app.getByRole("button", { name: /保存したPDF/ }).click();
  await app.locator("input.url-pill").press("Enter");
  await expect(app.getByRole("button", { name: /保存したPDF/ })).toBeVisible();
  expect(await callsOf(app, "browser_open")).toHaveLength(opened);

  await app.getByRole("button", { name: /^その他/ }).click();
  await expect(app.getByRole("menuitem", { name: "再抽出(保存済みのPDFから)" })).toBeVisible();
  await expect(app.getByRole("menuitem", { name: /取り込み直す/ })).toHaveCount(0);
  await app.keyboard.press("Escape");
  await app.getByRole("group", { name: "表示" }).getByRole("button", { name: "Reader" }).click();
  await expect(app.locator("h1.art-title")).toHaveText("Dropped Paper");
});

test("several PDFs go in by file name, the screen stays, and one that fails is listed while the rest go in", async ({ app }) => {
  await openPdfTab(app);
  await picker(app).setInputFiles([pdf("10 Ch10.pdf"), pdf("2 scan.pdf", "%no-text"), pdf("1 Ch1.pdf"), pdf("3 第三章.pdf")]);
  await expect(app.getByRole("status")).toHaveText("3件のファイルを取り込みました");
  await expect(app.getByRole("alert")).toHaveText(
    "2 scan.pdfを取り込めませんでした: PDFから本文を取り出せませんでした(文字のない画像だけのPDFには対応していません)",
  );
  const names = (await callsOf(app, "import_pdf_bytes.headers")).map((h) => decodeURIComponent((h as Record<string, string>)["x-file-name"]));
  expect(names).toEqual(["1 Ch1", "2 scan", "3 第三章", "10 Ch10"]);
  const manual = (await callsOf(app, "import_pdf_bytes.headers")).map((h) => (h as Record<string, string>)["x-translate-manual"]);
  expect(manual, "自動で翻訳しない is off by default, and every file says so").toEqual(["false", "false", "false", "false"]);
  await expect(app.getByRole("region", { name: "PDF" })).toBeVisible();
  await expect(app.locator("h1.art-title")).toHaveCount(0);
});

test("an EPUB picked on the PDF tab opens in the Reader without the PDF's phases, and offers re-extraction from the saved EPUB", async ({ app }) => {
  await holdImports(app);
  await openPdfTab(app);
  await picker(app).setInputFiles(epub("book.epub"));
  await expect(app.getByRole("button", { name: "取り込み中…" })).toBeDisabled();
  await expect(app.getByText("モデルを準備中…"), "an EPUB has no layout model to prepare").toHaveCount(0);
  await releaseImports(app);
  await expect(app.locator("h1.art-title")).toHaveText("Dropped Book");
  expect(await callsOf(app, "import_pdf_bytes")).toHaveLength(0);
  const [headers] = (await callsOf(app, "import_epub_bytes.headers")) as Record<string, string>[];
  expect(decodeURIComponent(headers["x-file-name"])).toBe("book");

  await app.getByRole("button", { name: /^その他/ }).click();
  await expect(app.getByRole("menuitem", { name: "再抽出(保存済みのEPUBから)" })).toBeVisible();
  await expect(app.getByRole("menuitem", { name: /描画して取り込み直す/ })).toHaveCount(0);
});

test("PDFs and EPUBs picked together go in by file name, each by its own import, and a book under DRM is listed", async ({ app }) => {
  await openPdfTab(app);
  await picker(app).setInputFiles([epub("3 c.epub"), pdf("2 b.pdf"), epub("10 locked.epub", "drm"), epub("1 a.epub")]);
  await expect(app.getByRole("status")).toHaveText("3件のファイルを取り込みました");
  await expect(app.getByRole("alert")).toHaveText("10 locked.epubを取り込めませんでした: DRMで保護されたEPUBは取り込めません");
  const sent = await app.evaluate(() =>
    window.__e2e.calls
      .filter((c) => c.cmd.endsWith("_bytes.headers"))
      .map((c) => `${c.cmd.replace(".headers", "")} ${decodeURIComponent((c.args as Record<string, string>)["x-file-name"])}`),
  );
  expect(sent).toEqual(["import_epub_bytes 1 a", "import_pdf_bytes 2 b", "import_epub_bytes 3 c", "import_epub_bytes 10 locked"]);
});

test("an EPUB over 50 MB is listed as too large and never sent", async ({ app }, testInfo) => {
  // Playwright passes a buffer of at most 50 MB, so the file goes by path.
  const big = testInfo.outputPath("big.epub");
  await writeFile(big, Buffer.alloc(50 * 1024 * 1024 + 1));
  await openPdfTab(app);
  await picker(app).setInputFiles(big);
  await expect(app.getByRole("alert")).toHaveText("ファイルが大きすぎます(50 MBまで)");
  expect(await callsOf(app, "import_epub_bytes")).toHaveLength(0);
});

test("the PDF tab's 自動で翻訳しない goes with every file and is still checked at the next import", async ({ app }) => {
  await openPdfTab(app);
  await app.getByRole("checkbox", { name: "自動で翻訳しない" }).check();
  await picker(app).setInputFiles([pdf("1 a.pdf"), epub("2 b.epub")]);
  await expect(app.getByRole("status")).toHaveText("2件のファイルを取り込みました");
  const headers = [...(await callsOf(app, "import_pdf_bytes.headers")), ...(await callsOf(app, "import_epub_bytes.headers"))];
  expect(headers.map((h) => (h as Record<string, string>)["x-translate-manual"])).toEqual(["true", "true"]);
  expect(await callsOf(app, "set_ui_prefs")).toContainEqual({ prefs: { "lattice.importNoAutoTranslate": "on" } });

  await toRoot(app);

  await app.locator("nav").getByRole("button", { name: "ソースを管理" }).click();
  await openPdfTab(app);
  await expect(app.getByRole("checkbox", { name: "自動で翻訳しない" })).toBeChecked();
  await app.getByRole("group", { name: "インポートの種類" }).getByRole("button", { name: "Markdown" }).click();
  await expect(app.getByRole("checkbox", { name: "自動で翻訳しない" }), "the Markdown tab shares it").toBeChecked();
});

test("leaving the PDF tab mid-import and coming back shows the import still running, then its result", async ({ app }) => {
  await holdImports(app);
  await openPdfTab(app);
  await picker(app).setInputFiles([pdf("1 a.pdf"), pdf("2 b.pdf")]);
  const kinds = app.getByRole("group", { name: "インポートの種類" });
  await kinds.getByRole("button", { name: "Markdown" }).click();
  await expect(app.getByRole("checkbox", { name: "自動で翻訳しない" }), "the Markdown tab shares the box the run started with").toBeDisabled();
  await kinds.getByRole("button", { name: "PDF" }).click();
  await expect(app.getByRole("button", { name: /^取り込み中…/ }), "the run is still on, so no second one can start beside it").toBeDisabled();
  await expect(app.getByRole("checkbox", { name: "自動で翻訳しない" }), "the run keeps the value it started with").toBeDisabled();
  await expect(app.locator(".import-groups").getByRole("button")).toBeDisabled();
  await releaseImports(app);
  await expect(app.getByRole("status")).toHaveText("2件のファイルを取り込みました");
  expect(await callsOf(app, "import_pdf_bytes")).toHaveLength(2);
  await expect(app.getByRole("checkbox", { name: "自動で翻訳しない" })).toBeEnabled();
});

test("one PDF whose group could not be added to stays on the import screen with the error", async ({ app }) => {
  const [group] = GROUPS;
  await toRoot(app);
  await navItem(app, group.name).click();
  await failGroupAdd(app);
  await openPdfTab(app);
  await picker(app).setInputFiles(pdf("paper.pdf"));
  await expect(app.getByRole("alert")).toHaveText("ワークスペースがありません(削除された可能性があります)");
  await expect(app.locator("h1.art-title")).toHaveCount(0);
});

test("a file of another kind picked with the PDFs is left out, and one alone is refused over the last result", async ({ app }) => {
  await openPdfTab(app);
  await picker(app).setInputFiles([pdf("1 a.pdf"), { name: "notes.txt", mimeType: "text/plain", buffer: Buffer.from("x") }, pdf("2 b.pdf")]);
  await expect(app.getByRole("status")).toHaveText("2件のファイルを取り込みました");
  expect(await callsOf(app, "import_pdf_bytes")).toHaveLength(2);
  await picker(app).setInputFiles({ name: "notes.txt", mimeType: "text/plain", buffer: Buffer.from("x") });
  await expect(app.getByRole("alert")).toHaveText("このファイルは使えません");
  await expect(app.getByRole("status"), "the last batch's count goes with the new error").toHaveCount(0);
});

test("several PDFs all go into the group chosen on the import screen", async ({ app }) => {
  const [group] = GROUPS;
  await toRoot(app);
  await navItem(app, group.name).click();
  await openPdfTab(app);
  await expect(app.locator(".import-groups").getByRole("button")).toHaveText(group.name);
  await picker(app).setInputFiles([pdf("1 a.pdf"), pdf("2 scan.pdf", "%no-text"), pdf("3 c.pdf")]);
  await expect(app.getByRole("status")).toHaveText("2件のファイルを取り込みました");
  const calls = (await callsOf(app, "group_add")) as { id: number; articles: number[] }[];
  expect(calls).toHaveLength(1);
  expect(calls[0]?.id).toBe(group.id);
  expect(calls[0]?.articles, "the two that went in, not the one that failed").toHaveLength(2);
});

test("one PDF that cannot be imported shows why and opens nothing", async ({ app }) => {
  await openPdfTab(app);
  await picker(app).setInputFiles(pdf("scan.pdf", "%no-text"));
  await expect(app.getByRole("alert")).toHaveText("PDFから本文を取り出せませんでした(文字のない画像だけのPDFには対応していません)");
  await expect(app.getByRole("status")).toHaveCount(0);
  await expect(app.locator("h1.art-title")).toHaveCount(0);
});

test("a group picker left open when PDFs start going in closes, and stays closed when the run ends", async ({ app }) => {
  await holdImports(app);
  await openPdfTab(app);
  await app.locator(".import-groups").getByRole("button").click();
  await expect(app.getByRole("dialog", { name: "ワークスペース" })).toBeVisible();
  await app.getByRole("region", { name: "PDF" }).evaluate((el) => {
    const dataTransfer = new DataTransfer();
    for (const name of ["1 a.pdf", "2 b.pdf"]) {
      dataTransfer.items.add(new File([`%PDF-1.7 ${name}`], name, { type: "application/pdf" }));
    }
    el.dispatchEvent(new DragEvent("dragover", { bubbles: true, cancelable: true, dataTransfer }));
    el.dispatchEvent(new DragEvent("drop", { bubbles: true, cancelable: true, dataTransfer }));
  });
  await expect(app.getByRole("dialog", { name: "ワークスペース" })).toHaveCount(0);
  await releaseImports(app);
  await expect(app.getByRole("status")).toHaveText("2件のファイルを取り込みました");
  await expect(app.getByRole("dialog", { name: "ワークスペース" }), "it stays closed when the run ends").toHaveCount(0);
  await expect(app.locator(".import-groups").getByRole("button")).toHaveAttribute("aria-expanded", "false");
});

test("the import screen opened again mid-run shows the groups the run files into", async ({ app }) => {
  const [first, second] = GROUPS;
  await toRoot(app);
  await navItem(app, first.name).click();
  await holdImports(app);
  await openPdfTab(app);
  await picker(app).setInputFiles([pdf("1 a.pdf"), pdf("2 b.pdf")]);
  await toRoot(app);
  await navItem(app, second.name).click();
  await openPdfTab(app);
  await expect(app.locator(".import-groups").getByRole("button"), "not the scope it was opened from").toHaveText(first.name);
  await releaseImports(app);
  await expect(app.getByRole("status")).toHaveText("2件のファイルを取り込みました");
  expect(((await callsOf(app, "group_add")) as { id: number }[]).map((c) => c.id)).toEqual([first.id]);
});

test("several PDFs whose group could not be added to show the count and the error together", async ({ app }) => {
  const [group] = GROUPS;
  await toRoot(app);
  await navItem(app, group.name).click();
  await failGroupAdd(app);
  await openPdfTab(app);
  await picker(app).setInputFiles([pdf("1 a.pdf"), pdf("2 b.pdf")]);
  await expect(app.getByRole("status")).toHaveText("2件のファイルを取り込みました");
  await expect(app.getByRole("alert")).toHaveText("ワークスペースがありません(削除された可能性があります)");
});

test("a new import clears what the last one left: its count, and an error while the new run goes on", async ({ app }) => {
  await openPdfTab(app);
  await picker(app).setInputFiles([pdf("1 a.pdf"), pdf("2 b.pdf")]);
  await expect(app.getByRole("status")).toHaveText("2件のファイルを取り込みました");
  await picker(app).setInputFiles(pdf("scan.pdf", "%no-text"));
  await expect(app.getByRole("alert")).toHaveText("PDFから本文を取り出せませんでした(文字のない画像だけのPDFには対応していません)");
  await expect(app.getByRole("status"), "the count of the batch before goes").toHaveCount(0);

  await holdImports(app);
  await picker(app).setInputFiles([pdf("3 c.pdf"), pdf("4 d.pdf")]);
  await expect(app.getByRole("button", { name: /^取り込み中…/ })).toBeDisabled();
  await expect(app.getByRole("alert"), "the last error goes as the new run starts").toHaveCount(0);
  await releaseImports(app);
  await expect(app.getByRole("status")).toHaveText("2件のファイルを取り込みました");
});

test("the same PDF twice in a batch counts and files as one article, as the backend keeps one per content", async ({ app }) => {
  const [group] = GROUPS;
  await toRoot(app);
  await navItem(app, group.name).click();
  await openPdfTab(app);
  await picker(app).setInputFiles([pdf("1 a.pdf", "%PDF-1.7 same"), pdf("2 copy.pdf", "%PDF-1.7 same")]);
  await expect(app.getByRole("status")).toHaveText("1件のファイルを取り込みました");
  const calls = (await callsOf(app, "group_add")) as { articles: number[] }[];
  expect(calls.map((c) => c.articles.length)).toEqual([1]);
});

test("a refused file's message is gone when the PDF tab is opened again, while a batch's count stays", async ({ app }) => {
  await openPdfTab(app);
  await picker(app).setInputFiles({ name: "notes.txt", mimeType: "text/plain", buffer: Buffer.from("x") });
  await expect(app.getByRole("alert")).toHaveText("このファイルは使えません");
  await toRoot(app);
  await app.locator("nav").getByRole("button", { name: "ソースを管理" }).click();
  await openPdfTab(app);
  await expect(app.getByRole("alert")).toHaveCount(0);

  await picker(app).setInputFiles([pdf("1 a.pdf"), pdf("2 b.pdf")]);
  await expect(app.getByRole("status")).toHaveText("2件のファイルを取り込みました");
  await toRoot(app);
  await app.locator("nav").getByRole("button", { name: "ソースを管理" }).click();
  await openPdfTab(app);
  await expect(app.getByRole("status")).toHaveText("2件のファイルを取り込みました");
});
