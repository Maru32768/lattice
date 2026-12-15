import { test as base, expect, type Locator, type Page } from "@playwright/test";
import { NOW } from "./fixtures.ts";
import type { ArticleView } from "../src/api.ts";

/**
 * `shell`: a page not yet navigated (a spec opens it as the main window or a pop-out). `app`: the
 * main window with the library loaded. Both fail the test when the app called a command the mock
 * does not answer, threw, or logged an error.
 */
export const test = base.extend<{ shell: Page; app: Page }>({
  shell: async ({ page }, provide) => {
    const errors: string[] = [];
    page.on("pageerror", (e) => errors.push(String(e)));
    page.on("console", (m) => {
      if (m.type() === "error") {
        errors.push(m.text());
      }
    });
    await page.clock.setFixedTime(NOW);
    await provide(page);
    expect(await page.evaluate(() => window.__e2e.unmocked), "commands the mock does not answer").toEqual([]);
    expect(errors, "page errors").toEqual([]);
  },
  app: async ({ shell }, provide) => {
    await shell.goto("/");
    // The first pages after the dev server starts wait for it to transform the app.
    await expect(list(shell).locator(".row").first()).toBeVisible({ timeout: 30_000 });
    await provide(shell);
  },
});

export { expect };

/** As another window would: nothing in this one asked. */
export const invoke = (page: Page, cmd: string, args: object) =>
  page.evaluate(
    ([cmd, args]) =>
      (window as unknown as { __TAURI_INTERNALS__: { invoke: (cmd: string, args: object) => Promise<unknown> } }).__TAURI_INTERNALS__.invoke(cmd, args),
    [cmd, args] as const,
  );

/** The memo of article `id` as stored. */
export const storedNote = async (page: Page, id: number) => ((await invoke(page, "get_article", { id })) as ArticleView).note;

/** Clicks `save` just after another window saves the pad of desk `id` from `revision`: in one task, since the news of that save disables the button. */
export const clickAsAnotherSavesPad = (save: Locator, id: number, body: string, revision: number) =>
  save.evaluate(
    async (button, args) => {
      type Invoke = (cmd: string, args: object) => Promise<unknown>;
      const saved = (window as unknown as { __TAURI_INTERNALS__: { invoke: Invoke } }).__TAURI_INTERNALS__.invoke("set_workbench_pad", args);
      (button as HTMLButtonElement).click();
      await saved;
    },
    { id, body, revision },
  );

/** Types `text` at the end of the memo of article `id` and, before that can be saved, another window saves `body` from `revision`. */
export const typedAsAnotherSaves = (page: Page, id: number, text: string, body: string, revision: number) =>
  page.evaluate(
    ([id, text, body, revision]) => {
      const field = document.querySelector<HTMLTextAreaElement>("textarea.note-text")!;
      // Past React's record of the value, as typing is.
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(field, field.value + text);
      field.dispatchEvent(new Event("input", { bubbles: true }));
      type Invoke = (cmd: string, args: object) => Promise<unknown>;
      return (window as unknown as { __TAURI_INTERNALS__: { invoke: Invoke } }).__TAURI_INTERNALS__.invoke("set_article_note", { id, body, revision });
    },
    [id, text, body, revision] as const,
  );

/** Holds the events named `name` as those from another window still on their way would be; resolves to what lets them go. */
export async function holdEvents(page: Page, name: string) {
  await page.evaluate((name) => {
    type Invoke = (cmd: string, args?: { event?: string }, options?: unknown) => Promise<unknown>;
    const w = window as unknown as { __TAURI_INTERNALS__: { invoke: Invoke }; __letEventsGo: () => void };
    const held = new Promise<void>((go) => (w.__letEventsGo = go));
    const invoke = w.__TAURI_INTERNALS__.invoke;
    w.__TAURI_INTERNALS__.invoke = (cmd, args, options) =>
      cmd === "plugin:event|emit" && args?.event === name ? held.then(() => invoke(cmd, args, options)) : invoke(cmd, args, options);
  }, name);
  return () => page.evaluate(() => (window as unknown as { __letEventsGo: () => void }).__letEventsGo());
}

/** Holds every call of command `cmd` until what this resolves to lets them go, as a slow backend would. */
export async function holdCommand(page: Page, cmd: string) {
  await page.evaluate((cmd) => {
    type Invoke = (cmd: string, args?: object, options?: unknown) => Promise<unknown>;
    const w = window as unknown as { __TAURI_INTERNALS__: { invoke: Invoke }; __letCommandsGo: () => void };
    const held = new Promise<void>((go) => (w.__letCommandsGo = go));
    const invoke = w.__TAURI_INTERNALS__.invoke;
    w.__TAURI_INTERNALS__.invoke = (c, args, options) => (c === cmd ? held.then(() => invoke(c, args, options)) : invoke(c, args, options));
  }, cmd);
  return () => page.evaluate(() => (window as unknown as { __letCommandsGo: () => void }).__letCommandsGo());
}

/** The arguments of every call of `cmd` so far. */
export const callsOf = (page: Page, cmd: string) => page.evaluate((c) => window.__e2e.calls.filter((x) => x.cmd === c).map((x) => x.args), cmd);

/** An entry of the drawer's upper level by its exact label; its count is `.n`. */
export const navItem = (page: Page, label: string) => page.locator(".nav .ni").filter({ has: page.locator(".label").getByText(label, { exact: true }) });

/** The list drawer, in either display language. */
export const drawer = (page: Page) => page.getByRole("complementary", { name: /^(一覧ドロワー|List drawer)$/ });

/** Up to the drawer's upper level, out of a list or the search. */
export async function toRoot(page: Page) {
  await expect(drawer(page)).toBeVisible();
  const nav = drawer(page).locator("[data-pane='nav']");
  if (await nav.isVisible()) {
    return;
  }
  if (await page.getByRole("region", { name: /^(検索結果|Search results)$/ }).isVisible()) {
    await page.locator("#search-q").fill("");
  }
  await drawer(page).locator(".drawer-up").click();
  await expect(nav).toBeVisible();
}

/** All the articles, narrowed by the list's chip `chip` (未読, 重要4+, …). */
export async function showChip(page: Page, chip: string | RegExp) {
  await showList(page, "すべての記事");
  const button = list(page).locator(".chip.tog").filter({ hasText: chip });
  if ((await button.getAttribute("aria-pressed")) !== "true") {
    await button.click();
  }
  await expect(button).toHaveAttribute("aria-pressed", "true");
}
export const showUnread = (page: Page) => showChip(page, "未読");
export const showImportant = (page: Page) => showChip(page, /^重要\d\+$/);

/** The list's ⋯ (一覧の操作), which holds すべて既読にする, 選択, the sort and the grouping. */
export const listActions = (page: Page) => list(page).getByRole("button", { name: /^(一覧の操作|List actions)$/ });

/** Starts picking rows for a bulk action, from the list's ⋯. */
export async function startPicking(page: Page) {
  await listActions(page).click();
  await page.getByRole("menuitem", { name: /^(選択|Select)/ }).click();
}

/** Opens the jobs tab from the rail, through its menu while a job has failed. */
export async function openJobs(page: Page) {
  const jobs = page.locator(".rail").getByRole("button", { name: /^(処理状況|処理の失敗|Jobs|\d+ failed jobs)/ });
  const failed = /失敗|failed/.test((await jobs.getAttribute("aria-label")) ?? "");
  await jobs.click();
  if (failed) {
    await page.getByRole("menuitem", { name: /^(処理状況を開く|Open jobs)$/ }).click();
  }
}

/** Opens the list `label` from the drawer's upper level. */
export async function showList(page: Page, label: string) {
  await toRoot(page);
  await navItem(page, label).click();
  await expect(list(page)).toBeVisible();
}

/** The article list, in either display language. */
export const list = (page: Page) => page.getByRole("region", { name: /^(記事一覧|Articles)$/ });
export const listCount = (page: Page) => list(page).locator(".count");
export const listTitle = (page: Page) => list(page).locator(".list-title h1");
export const chips = (page: Page) => list(page).locator('.chip[data-active="true"] .chip-body');

/** Opens an article (the one titled `title`, else the first), then its Page view, and lets the page finish loading. */
export async function openPage(app: Page, title?: string) {
  await (title ? list(app).locator(".row", { hasText: title }) : list(app).locator(".row").first()).click();
  await app.locator(".docbar").getByRole("button", { name: "Page" }).click();
  await expect.poll(async () => (await callsOf(app, "browser_open")).length).toBeGreaterThan(0);
  const { tab, url } = (await callsOf(app, "browser_open")).at(-1) as { tab: string; url: string };
  await app.evaluate((p) => window.__e2e.emit("browser-page", p), { tab, url, loading: false, can_go_back: false, can_go_forward: false });
}

/** The document's side panel in `within` (a pane, or the only one), opened at `tab` ("メモ", "要約･目次", "情報", "付箋"). */
export async function sidePanel(within: Page | Locator, tab: string) {
  const panel = within.getByRole("complementary", { name: "サイドパネル" });
  if ((await panel.count()) === 0) {
    await within.locator(".docbar").getByRole("button", { name: "サイドパネル", exact: true }).click();
  }
  await panel.getByRole("tab", { name: tab }).click();
  return panel.getByRole("tabpanel", { name: tab });
}

/** Selects `word` inside block `block` as a mouse would, ending with mouseup. */
export async function selectWord(page: Page, block: number, word: string) {
  await page.evaluate(
    ({ block, word }) => {
      const root = document.getElementById(`b-${block}`)!;
      const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
      for (let n = walker.nextNode(); n; n = walker.nextNode()) {
        const i = n.textContent!.indexOf(word);
        if (i < 0) {
          continue;
        }
        const range = document.createRange();
        range.setStart(n, i);
        range.setEnd(n, i + word.length);
        getSelection()!.removeAllRanges();
        getSelection()!.addRange(range);
        root.dispatchEvent(new MouseEvent("mouseup", { bubbles: true }));
        return;
      }
      throw new Error(`${word} not in block ${block}`);
    },
    { block, word },
  );
}

/** The chat's 範囲: the button that shows the scope, and the dialog it opens. */
export const chatScope = (page: Page) => page.getByRole("combobox", { name: "質問の範囲", exact: true });
export const scopeDialog = (page: Page) => page.getByRole("dialog", { name: "質問の範囲" });

/** Picks the chat scope named `name`, searching for it: the list draws only the options in view. */
export async function pickScope(page: Page, name: string) {
  await chatScope(page).click();
  await scopeDialog(page).getByRole("combobox", { name: "範囲を検索" }).fill(name);
  await scopeDialog(page).getByRole("option", { name, exact: true }).click();
  await expect(scopeDialog(page)).toBeHidden();
}

export async function filterByTag(page: Page, tag: string) {
  await list(page).getByRole("button", { name: "タグ", exact: true }).click();
  const pv = page.getByRole("dialog", { name: "タグで絞り込む" });
  await pv.getByRole("combobox").fill(tag);
  await page.keyboard.press("Enter");
  await page.keyboard.press("Escape");
  await expect(pv).toBeHidden();
  await expect(chips(page)).toHaveText(`タグ${tag}`);
}

/**
 * The list row of the article titled `title`, scrolled into view first: the list is virtualized, so a row
 * out of view is not in the DOM until the list scrolls to it.
 */
export async function listRow(page: Page, title: string) {
  const row = list(page).locator(".row", { hasText: title });
  const body = list(page).locator(".list-body");
  await expect(list(page).locator(".row").first()).toBeVisible();
  // The list draws the range it scrolled to a frame or more later: a row counted before then can be unmounted after,
  // which left scrollIntoViewIfNeeded waiting for good. Such a scan starts over.
  await expect(async () => {
    await body.evaluate((el) => el.scrollTo(0, 0));
    await page.evaluate(() => new Promise(requestAnimationFrame));
    for (let i = 0; i < 100 && (await row.count()) === 0; i++) {
      const end = await body.evaluate((el) => {
        el.scrollBy(0, el.clientHeight / 2);
        return el.scrollTop + el.clientHeight >= el.scrollHeight - 1;
      });
      // Let the list draw what it scrolled to before looking again.
      await page.evaluate(() => new Promise(requestAnimationFrame));
      if (end && i > 0 && (await row.count()) === 0) {
        break;
      }
    }
    await row.first().scrollIntoViewIfNeeded({ timeout: 2000 });
  }).toPass();
  return row;
}
