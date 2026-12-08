import { test, expect, navItem, callsOf, invoke, toRoot } from "./harness.ts";
import type { Page } from "@playwright/test";
import { GROUPS } from "./fixtures.ts";

/** A drawer section's 管理, from the drawer's upper level. */
async function manage(app: Page, section: string) {
  await toRoot(app);
  return app.locator(".nav").getByRole("button", { name: `${section}を管理` });
}
const screen = (app: Page) => app.locator("main.organize");

test("each drawer section's 管理 opens its screen", async ({ app }) => {
  await toRoot(app);
  await expect(app.locator(".nav .sec .link")).toHaveText(["管理", "管理"]);
  for (const [i, name] of ["ワークスペースを管理", "ソースを管理"].entries()) {
    await expect(app.locator(".nav .sec .link").nth(i)).toHaveAccessibleName(name);
  }

  await (await manage(app, "ワークスペース")).click();
  await expect(screen(app).locator("h1")).toHaveText("分類の管理");
  for (const g of GROUPS) {
    await expect(screen(app).getByRole("textbox", { name: `${g.name}の新しい名前` })).toHaveValue(g.name);
  }

  await expect(screen(app).getByRole("textbox", { name: "ワークスペースを作成" })).toBeVisible();

  await (await manage(app, "ソース")).click();
  await expect(app.locator("main.manage h1")).toHaveText("フィードを管理");
});

test("the groups screen creates, renames and deletes groups", async ({ app }) => {
  const [mvcc, rust] = GROUPS;
  await (await manage(app, "ワークスペース")).click();
  const add = screen(app).getByRole("textbox", { name: "ワークスペースを作成" });
  await add.fill(rust.name.toUpperCase());
  await expect(screen(app)).toContainText(`「${rust.name}」はすでにあります`);
  await expect(screen(app).getByRole("button", { name: "追加" })).toBeDisabled();
  await add.fill("論文");
  await screen(app).getByRole("button", { name: "追加" }).click();
  await toRoot(app);
  await expect(navItem(app, "論文")).toBeVisible();

  const rename = screen(app).getByRole("textbox", { name: `${mvcc.name}の新しい名前` });
  await rename.fill(rust.name);
  await expect(screen(app)).toContainText(`「${rust.name}」はすでにあります`);
  await rename.fill("MVCC");
  await rename.press("Enter");
  await expect(screen(app).getByRole("status")).toHaveText(`「${mvcc.name}」を「MVCC」に変更しました`);
  await toRoot(app);
  await expect(navItem(app, "MVCC")).toBeVisible();
  expect(await callsOf(app, "rename_group")).toEqual([{ id: mvcc.id, name: "MVCC" }]);

  await screen(app).getByRole("button", { name: "MVCCを削除" }).click();
  await app.getByRole("alertdialog", { name: "ワークスペース「MVCC」を削除しますか？" }).getByRole("button", { name: "削除", exact: true }).click();
  await toRoot(app);
  await expect(navItem(app, "MVCC")).toHaveCount(0);
  expect(await callsOf(app, "delete_group")).toEqual([{ id: mvcc.id }]);
});

test("a group's description is edited on the groups screen, opened from its nav menu; blank removes it", async ({ app }) => {
  const [mvcc, rust] = GROUPS;
  await (await manage(app, "ソース")).click();
  await toRoot(app);
  await navItem(app, rust.name).click({ button: "right" });
  await app.getByRole("menu").getByRole("menuitem", { name: "説明を編集" }).click();
  await expect(screen(app).locator("h1"), "from another screen too").toHaveText("分類の管理");
  const about = screen(app).getByRole("textbox", { name: `${rust.name}の説明` });
  await expect(about, "the menu's group, not the first").toBeFocused();
  await expect(about).toHaveValue("");
  const save = about.locator("xpath=..").getByRole("button", { name: "説明を保存" });
  await expect(save).toBeDisabled();
  await (await manage(app, "ソース")).click();
  await (await manage(app, "ワークスペース")).click();
  await expect(about, "the menu's focus is taken once, not on every return to the screen").not.toBeFocused();

  const other = screen(app).getByRole("textbox", { name: `${mvcc.name}の説明` });
  const otherName = screen(app).getByRole("textbox", { name: `${mvcc.name}の新しい名前` });
  await other.fill("下書き");
  await otherName.fill("MVCC");
  await about.fill("  所有権の章を読む会\n毎週木曜  ");
  await save.click();
  await expect(screen(app).getByRole("status")).toHaveText(`「${rust.name}」の説明を保存しました`);
  expect(await callsOf(app, "set_group_description")).toEqual([{ id: rust.id, description: "所有権の章を読む会\n毎週木曜" }]);
  await expect(about).toHaveValue("所有権の章を読む会\n毎週木曜");
  await expect(save).toBeDisabled();
  await expect(other, "another row's unsaved description stays").toHaveValue("下書き");
  await expect(otherName, "and its unsaved name").toHaveValue("MVCC");
  await otherName.press("Enter");
  await expect(screen(app).getByRole("status")).toHaveText(`「${mvcc.name}」を「MVCC」に変更しました`);
  await expect(screen(app).getByRole("textbox", { name: "MVCCの説明" }), "a rename keeps the row's description draft").toHaveValue("下書き");
  expect(await callsOf(app, "set_group_description"), "drafts are never saved on their own").toHaveLength(1);

  await about.fill("  \n ");
  await save.click();
  expect((await callsOf(app, "set_group_description")).at(-1)).toEqual({ id: rust.id, description: "" });
  await expect(about).toHaveValue("");

  await app.keyboard.press("Escape");
  await (await manage(app, "ワークスペース")).click();
  await expect(screen(app).getByRole("textbox", { name: `${rust.name}の説明` }), "管理 opens the screen without taking the focus").not.toBeFocused();
});

test("typing in a description while its save is on its way keeps the newer text", async ({ shell }) => {
  const rust = GROUPS[1];
  await shell.addInitScript(() => void (window.__e2eHold = ["set_group_description", "rename_group"]));
  await shell.goto("/");
  await (await manage(shell, "ワークスペース")).click();
  const about = screen(shell).getByRole("textbox", { name: `${rust.name}の説明` });
  const save = about.locator("xpath=..").getByRole("button", { name: "説明を保存" });
  await about.fill("first");
  await save.click();
  await expect.poll(async () => (await callsOf(shell, "set_group_description")).length).toBe(1);
  await about.fill("second");
  await shell.evaluate(() => window.__e2e.release("set_group_description"));
  await expect(screen(shell).getByRole("status")).toHaveText(`「${rust.name}」の説明を保存しました`);
  await expect(about).toHaveValue("second");
  await expect(save, "the newer text is still unsaved").toBeEnabled();

  const name = screen(shell).getByRole("textbox", { name: `${rust.name}の新しい名前` });
  await name.fill("Rust");
  await name.press("Enter");
  await expect.poll(async () => (await callsOf(shell, "rename_group")).length).toBe(1);
  await name.fill("Rust本");
  await shell.evaluate(() => window.__e2e.release("rename_group"));
  await expect(screen(shell).getByRole("status")).toHaveText(`「${rust.name}」を「Rust」に変更しました`);
  await expect(screen(shell).getByRole("textbox", { name: "Rustの新しい名前" }), "and so does a name").toHaveValue("Rust本");
});

/** Unsaved drafts on a row that stays: deleting or making another group must not take them. */
async function keptDrafts(app: Page, name: string) {
  await screen(app)
    .getByRole("textbox", { name: `${name}の新しい名前` })
    .fill("残る名前");
  await screen(app)
    .getByRole("textbox", { name: `${name}の説明` })
    .fill("残る説明");
}

async function expectKeptDrafts(app: Page, name: string) {
  await expect(screen(app).getByRole("textbox", { name: `${name}の新しい名前` }), "another row's unsaved name stays").toHaveValue("残る名前");
  await expect(screen(app).getByRole("textbox", { name: `${name}の説明` }), "and its unsaved description").toHaveValue("残る説明");
}

test("a deleted group's unsaved drafts do not come back on the next group, which can take its id", async ({ app }) => {
  const [, kept, last] = GROUPS;
  await (await manage(app, "ワークスペース")).click();
  await keptDrafts(app, kept.name);
  await screen(app)
    .getByRole("textbox", { name: `${last.name}の新しい名前` })
    .fill("古い名前");
  await screen(app)
    .getByRole("textbox", { name: `${last.name}の説明` })
    .fill("古い説明");
  await screen(app)
    .getByRole("button", { name: `${last.name}を削除` })
    .click();
  await app.getByRole("alertdialog").getByRole("button", { name: "削除", exact: true }).click();
  await toRoot(app);
  await expect(navItem(app, last.name)).toHaveCount(0);
  await screen(app).getByRole("textbox", { name: "ワークスペースを作成" }).fill("新規");
  await screen(app).getByRole("button", { name: "追加" }).click();
  await toRoot(app);
  await expect(navItem(app, "新規")).toBeVisible();
  expect(
    ((await invoke(app, "list_groups", {})) as { id: number }[]).find((g) => g.id === last.id),
    "the id is taken again",
  ).toBeTruthy();
  await expect(screen(app).getByRole("textbox", { name: "新規の新しい名前" })).toHaveValue("新規");
  await expect(screen(app).getByRole("textbox", { name: "新規の説明" })).toHaveValue("");
  await expectKeptDrafts(app, kept.name);
});

test("a group deleted and made again by an agent, seen in one refresh, starts blank too", async ({ app }) => {
  const [, kept, last] = GROUPS;
  await (await manage(app, "ワークスペース")).click();
  await keptDrafts(app, kept.name);
  await screen(app)
    .getByRole("textbox", { name: `${last.name}の説明` })
    .fill("古い説明");
  await invoke(app, "delete_group", { id: last.id });
  await invoke(app, "create_group", { name: "新規" });
  await app.evaluate(() => window.__e2e.emit("article-changed", 0));
  await toRoot(app);
  await expect(navItem(app, "新規")).toBeVisible();
  expect(
    ((await invoke(app, "list_groups", {})) as { id: number }[]).find((g) => g.id === last.id),
    "the id is taken again",
  ).toBeTruthy();
  await expect(screen(app).getByRole("textbox", { name: "新規の説明" })).toHaveValue("");
  await expectKeptDrafts(app, kept.name);
});
