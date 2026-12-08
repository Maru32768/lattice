// Named workbenches (design-review §43): the main window's tabs and panes are the active desk's, switched whole; a desk's
// pad is shared by the drawer's header and its Pad tab.
import type { Page } from "@playwright/test";
import { test, expect, list, callsOf, invoke, navItem, openPage, toRoot } from "./harness.ts";
import { ARTICLES } from "./fixtures.ts";

const [a, b] = ARTICLES;
const rust = ARTICLES[19];
const SCRATCH = 1000;
const MVCC = 1;
const row = (page: Page, title: string) => list(page).locator(".row", { hasText: title });
const panes = (page: Page) => page.locator(".dpane");
const tabTitles = (page: Page) => page.locator(".dpane").getByRole("tab").locator(".tab-t");
const switcher = (page: Page) => page.locator(".titlebar").getByRole("button", { name: "ワークスペースを切り替え" });
async function switchTo(page: Page, name: string) {
  await switcher(page).click();
  await page.getByRole("menuitemradio", { name }).click();
  await expect(switcher(page)).toHaveText(name);
}
const storedLayout = async (page: Page, id: number) => ((await invoke(page, "get_workbench", { id })) as { layout_json: string | null }).layout_json;
async function showDesk(page: Page, name: string) {
  await toRoot(page);
  await navItem(page, name).click();
}

test("switching workbench keeps each desk's tabs and split, and brings them back whole", async ({ app }) => {
  await expect(switcher(app)).toHaveText("通常");
  await row(app, a.title!).click();
  await app.keyboard.press("Control+\\");
  await row(app, b.title!).click();
  await expect(panes(app)).toHaveCount(2);

  await switchTo(app, "MVCC調査");
  await expect.poll(() => storedLayout(app, SCRATCH)).toContain(`"articleId":${b.id}`);
  await expect(panes(app)).toHaveCount(1);
  await expect(app.locator(".dpane").getByRole("tab")).toHaveCount(0);
  await row(app, b.title!).click();
  await expect(tabTitles(app)).toHaveText([b.title!]);

  await switchTo(app, "通常");
  await expect(panes(app)).toHaveCount(2);
  await expect(tabTitles(app)).toHaveText([a.title!, b.title!]);
  expect(JSON.parse((await storedLayout(app, MVCC))!)).toMatchObject({ root: { kind: "pane", tabs: [{ kind: "reader", articleId: b.id }] } });

  // A new desk from the switcher starts empty, and is the one the app comes back to.
  await switcher(app).click();
  await app.getByRole("menuitem", { name: "新しいワークスペース…" }).click();
  await app.getByRole("textbox", { name: "ワークスペースの名前" }).fill("新しい論点");
  await app.keyboard.press("Enter");
  await expect(switcher(app)).toHaveText("新しい論点");
  await expect(app.locator(".dpane").getByRole("tab")).toHaveCount(0);
  const id = ((await invoke(app, "list_workbenches", {})) as { id: number; name: string }[]).find((d) => d.name === "新しい論点")!.id;
  expect(await app.evaluate(() => localStorage.getItem("lattice.workbench"))).toBe(String(id));
});

test("a tab closed while the next desk is being read stays closed on the desk left", async ({ shell }) => {
  await shell.addInitScript(() => void (window.__e2eHold = ["get_workbench"]));
  await shell.goto("/");
  await expect(list(shell).locator(".row").first()).toBeVisible({ timeout: 30_000 });
  await row(shell, a.title!).click();
  await shell.keyboard.press("Control+\\");
  await row(shell, b.title!).click();
  await expect(panes(shell)).toHaveCount(2);

  await switcher(shell).click();
  await shell.getByRole("menuitemradio", { name: "MVCC調査" }).click();
  await expect.poll(async () => (await callsOf(shell, "get_workbench")).length).toBe(1);
  await shell.getByRole("tab", { name: new RegExp(b.title!) }).click({ button: "middle" });
  await expect(tabTitles(shell)).toHaveText([a.title!]);
  await shell.evaluate(() => window.__e2e.release("get_workbench"));
  await expect(switcher(shell)).toHaveText("MVCC調査");
  const scratchSaves = async () => ((await callsOf(shell, "set_workbench_layout")) as { id: number; layout: string }[]).filter((c) => c.id === SCRATCH);
  await expect.poll(async () => (await scratchSaves()).at(-1)?.layout).not.toContain(`"articleId":${b.id}`);

  await switcher(shell).click();
  await shell.getByRole("menuitemradio", { name: "通常" }).click();
  await expect.poll(async () => (await callsOf(shell, "get_workbench")).length).toBe(2);
  await shell.evaluate(() => window.__e2e.release("get_workbench"));
  await expect(tabTitles(shell)).toHaveText([a.title!]);
});

test("the drawer's header switches to its desk, and deleting the active desk falls back to the scratch desk", async ({ app }) => {
  await row(app, a.title!).click();
  await showDesk(app, "Rust勉強会");
  const head = list(app).getByRole("group", { name: "Rust勉強会の説明とまとめメモ" });
  await head.getByRole("button", { name: "このワークスペースに切替" }).click();
  await expect(switcher(app)).toHaveText("Rust勉強会");
  await expect(head.getByText("作業中")).toBeVisible();
  await expect(app.locator(".dpane").getByRole("tab")).toHaveCount(0);
  await row(app, rust.title!).click();
  await expect(tabTitles(app)).toHaveText([rust.title!]);

  await toRoot(app);
  await navItem(app, "Rust勉強会").click({ button: "right" });
  await app.getByRole("menuitem", { name: "削除" }).click();
  await app.getByRole("alertdialog").getByRole("button", { name: "削除", exact: true }).click();
  await expect(switcher(app)).toHaveText("通常");
  await expect(tabTitles(app), "the scratch desk's own tabs").toHaveText([a.title!]);
});

test("the Pad tab and the drawer's pad share the writing, the save and the choice over a newer pad", async ({ app }) => {
  await showDesk(app, "MVCC調査");
  const head = list(app).getByRole("group", { name: "MVCC調査の説明とまとめメモ" });
  await head.getByRole("button", { name: "タブで開く" }).click();
  await expect(app.getByRole("tab", { name: /MVCC調査のまとめメモ/ })).toBeVisible();
  const view = app.locator(".pad-view");
  await view.getByRole("textbox", { name: "まとめメモ" }).fill("論点A");
  // Typed in the tab, it shows in the drawer's pad, which opens with it.
  await expect(head.getByRole("textbox", { name: "まとめメモ" })).toHaveValue("論点A");
  await head.getByRole("textbox", { name: "まとめメモ" }).fill("論点AB");
  await expect(view.getByRole("textbox", { name: "まとめメモ" })).toHaveValue("論点AB");
  await view.getByRole("button", { name: "保存", exact: true }).click();
  await expect.poll(async () => (await callsOf(app, "set_workbench_pad")).at(-1)).toEqual({ id: MVCC, body: "論点AB", revision: 1 });
  await expect(head.getByRole("textbox", { name: "まとめメモ" }), "saved, the drawer's pad closes").toBeHidden();
  await expect(view.getByRole("textbox", { name: "まとめメモ" })).toHaveValue("論点AB");

  // Saved elsewhere meanwhile: both views warn, and the choice made in one ends it in both.
  await view.getByRole("textbox", { name: "まとめメモ" }).fill("mine");
  await invoke(app, "set_workbench_pad", { id: MVCC, body: "theirs", revision: 2 });
  await head.getByRole("button", { name: "保存", exact: true }).click();
  await expect(head.getByRole("alert")).toHaveText(/ほかの場所で保存されました/);
  await expect(view.getByRole("alert")).toHaveText(/ほかの場所で保存されました/);
  await expect(view.getByRole("button", { name: "保存", exact: true })).toBeDisabled();
  await view.getByRole("button", { name: "保存されたまとめメモを読み込む" }).click();
  await expect(view.getByRole("textbox", { name: "まとめメモ" })).toHaveValue("theirs");
  await expect(head.getByRole("textbox", { name: "まとめメモ" })).toHaveValue("theirs");
  await expect(head.getByRole("alert")).toBeHidden();

  await view.getByRole("textbox", { name: "まとめメモ" }).fill("mine again");
  await invoke(app, "set_workbench_pad", { id: MVCC, body: "theirs again", revision: 3 });
  await view.getByRole("button", { name: "保存", exact: true }).click();
  await head.getByRole("alert").getByRole("button", { name: "ここでの入力で上書き" }).click();
  await expect(view.getByRole("alert")).toBeHidden();
  expect((await callsOf(app, "set_workbench_pad")).at(-1)).toEqual({ id: MVCC, body: "mine again", revision: 4 });

  // Opened again, the desk's Pad tab comes to the front rather than a second one.
  await head.getByRole("button", { name: "タブで開く" }).click();
  await expect(app.getByRole("tab", { name: /MVCC調査のまとめメモ/ })).toHaveCount(1);
});

test("Vim: the Pad tab takes a pad saved elsewhere while nothing is written, and typing after it saves from that one", async ({ shell }) => {
  await shell.addInitScript(() => localStorage.setItem("lattice.chatVim", "on"));
  await shell.goto("/");
  await expect(list(shell).locator(".row").first()).toBeVisible({ timeout: 30_000 });
  await showDesk(shell, "MVCC調査");
  await list(shell).getByRole("group", { name: "MVCC調査の説明とまとめメモ" }).getByRole("button", { name: "タブで開く" }).click();
  const view = shell.locator(".pad-view");
  const editor = view.getByRole("textbox", { name: "まとめメモ" });
  await expect(editor).toBeVisible();

  await invoke(shell, "set_workbench_pad", { id: MVCC, body: "theirs", revision: 1 });
  await expect(editor).toHaveText("theirs");

  await editor.focus();
  await shell.keyboard.type("X");
  await expect(editor, "the editor stays as typing begins").toHaveText("theirsX");
  await expect(editor).toBeFocused();
  await view.getByRole("button", { name: "保存", exact: true }).click();
  await expect.poll(async () => (await callsOf(shell, "set_workbench_pad")).at(-1)).toEqual({ id: MVCC, body: "theirsX", revision: 2 });
  await expect(view.getByRole("alert")).toHaveCount(0);
});

test("back and forward stay within the desk on screen, whose tab ids another desk's places would name", async ({ app }) => {
  await row(app, a.title!).click();
  await expect(tabTitles(app)).toHaveText([a.title!]);
  await switchTo(app, "MVCC調査");
  await row(app, b.title!).click();
  await expect(tabTitles(app)).toHaveText([b.title!]);
  for (let i = 0; i < 3; i++) {
    await app.keyboard.press("Alt+ArrowLeft");
  }
  await expect(tabTitles(app), "the scratch desk's article does not come over").toHaveText([b.title!]);

  await switchTo(app, "通常");
  await expect(tabTitles(app)).toHaveText([a.title!]);
  await app.keyboard.press("Alt+ArrowRight");
  await expect(tabTitles(app), "nor the other way").toHaveText([a.title!]);
});

test("the palette switches workbench", async ({ app }) => {
  await app.keyboard.press("Control+p");
  await app.keyboard.type("ワークスペースを切り替え MVCC");
  await app.getByRole("option", { name: /ワークスペースを切り替え: MVCC調査/ }).click();
  await expect(switcher(app)).toHaveText("MVCC調査");
});

test("the switchWorkbench key opens the title bar's menu, and the keyboard alone picks a desk there", async ({ app }) => {
  await app.keyboard.press("Control+a");
  await app.keyboard.press("s");
  await expect(app.getByRole("menuitemradio", { name: "MVCC調査" })).toBeVisible();
  await app.keyboard.type("MVCC");
  await expect(app.getByRole("menuitemradio", { name: "MVCC調査" })).toBeFocused();
  await app.keyboard.press("Enter");
  await expect(switcher(app)).toHaveText("MVCC調査");
  await expect(app.getByRole("menu")).toHaveCount(0);
});

test("a pop-out keeps its tabs and webviews when the main window switches workbench", async ({ app }) => {
  await openPage(app, a.title!);
  const { tab } = (await callsOf(app, "browser_open")).at(-1) as { tab: string };
  await app.getByRole("tab").first().click({ button: "right" });
  await app.getByRole("menuitem", { name: "別ウィンドウで開く", exact: true }).click();
  const DOC = "lattice.window.doc-1";
  const HANDOFF = "lattice.transfer.doc-1";
  await expect.poll(() => app.evaluate((k) => localStorage.getItem(k), HANDOFF)).not.toBeNull();
  const handoff = JSON.parse((await app.evaluate((k) => localStorage.getItem(k), HANDOFF))!) as { transferId: string };
  await app.evaluate((id) => window.__e2e.emit("tab-transfer-ack", { transferId: id, ok: true }), handoff.transferId);
  await expect(app.getByRole("tab")).toHaveCount(0);
  const popped = await app.evaluate((k) => localStorage.getItem(k), DOC);
  expect(popped).toContain(tab);

  await switchTo(app, "MVCC調査");
  await switchTo(app, "通常");
  expect(await app.evaluate((k) => localStorage.getItem(k), DOC)).toBe(popped);
  expect((await callsOf(app, "browser_close")).filter((c) => (c as { tab: string }).tab === tab)).toEqual([]);
  expect(await storedLayout(app, SCRATCH)).not.toContain(tab);
});
