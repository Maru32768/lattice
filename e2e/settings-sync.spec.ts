// Slice 1d end-to-end verification: two-window propagation of operational settings
// (LLM chain + live AI badge, translation settings, taskbar toggles, R2, Mobile, and MCP).
import { test, expect } from "./multiWindow.ts";

const settingsLayout = (section: "general" | "ai" | "library" | "keys" | "data") =>
  JSON.stringify({
    root: { kind: "pane", id: 1, tabs: [{ kind: "settings", id: 2, section }], active: 2 },
    focused: 1,
  });

async function openSection(page: import("@playwright/test").Page, label: string) {
  const nav = page.getByRole("navigation", { name: "設定カテゴリ" });
  await nav
    .locator(".ni")
    .filter({ has: page.locator(".label").getByText(label, { exact: true }) })
    .click();
  return nav;
}

test("model chain edits update both windows and the AI badge live", async ({ rig }) => {
  const main = await rig.openWindow("main");
  await main.locator(".rail").getByRole("button", { name: "設定" }).click();
  const mainNav = await openSection(main, "AIプロバイダ");
  await expect(mainNav.locator(".ni").filter({ has: main.locator(".label").getByText("AIと翻訳", { exact: true }) })).toContainText("2モデル");

  const doc = await rig.openWindow("doc-1", { storage: { "lattice.window.doc-1": settingsLayout("ai") } });
  const docNav = doc.getByRole("navigation", { name: "設定カテゴリ" });
  await expect(docNav.locator(".ni").filter({ has: doc.locator(".label").getByText("AIと翻訳", { exact: true }) })).toContainText("2モデル");

  // Add a 3rd provider in the pop-out window and save: main window updates both the chain and the "3モデル" badge without switching sections.
  await doc.getByRole("combobox", { name: "3番目のプロバイダ" }).selectOption("anthropic");
  await doc.locator(".btn-row").getByRole("button", { name: "保存", exact: true }).click();

  await expect(docNav.locator(".ni").filter({ has: doc.locator(".label").getByText("AIと翻訳", { exact: true }) })).toContainText("3モデル");
  await expect(mainNav.locator(".ni").filter({ has: main.locator(".label").getByText("AIと翻訳", { exact: true }) })).toContainText("3モデル");
  await expect(main.getByRole("combobox", { name: "3番目のプロバイダ" })).toHaveValue("anthropic");
});

test("translation and taskbar operational settings sync across two windows", async ({ rig }) => {
  const main = await rig.openWindow("main");
  await main.locator(".rail").getByRole("button", { name: "設定" }).click();
  await openSection(main, "翻訳");

  const doc = await rig.openWindow("doc-2", { storage: { "lattice.window.doc-2": settingsLayout("ai") } });
  await openSection(doc, "翻訳");

  const mainForm = main.getByRole("combobox", { name: "文体" });
  const docForm = doc.getByRole("combobox", { name: "文体" });
  await expect(mainForm).toHaveValue("");
  await docForm.selectOption({ label: "敬体(です、ます)" });
  await expect(mainForm).toHaveValue("polite");

  // Switch both to taskbar settings and toggle close-to-tray from the main window.
  await openSection(main, "起動・タスクバー");
  await openSection(doc, "起動・タスクバー");
  const mainTray = main.getByRole("switch", { name: "ウィンドウを閉じてもタスクトレイに残す" });
  const docTray = doc.getByRole("switch", { name: "ウィンドウを閉じてもタスクトレイに残す" });
  await expect(docTray).not.toBeChecked();
  await mainTray.click();
  await expect(docTray).toBeChecked();
});

test("R2, Mobile, and MCP operational settings sync across two windows", async ({ rig }) => {
  const main = await rig.openWindow("main");
  await main.locator(".rail").getByRole("button", { name: "設定" }).click();
  await openSection(main, "AIエージェント(MCP)");

  const doc = await rig.openWindow("doc-3", { storage: { "lattice.window.doc-3": settingsLayout("data") } });
  await openSection(doc, "AIエージェント(MCP)");

  // Enable MCP in the pop-out window -> main window switch updates immediately.
  const mainMcp = main.getByRole("switch", { name: "MCPサーバーを動かす" });
  const docMcp = doc.getByRole("switch", { name: "MCPサーバーを動かす" });
  await expect(mainMcp).not.toBeChecked();
  await docMcp.click();
  await expect(mainMcp).toBeChecked();

  // Switch both to R2 backup settings and save bucket name in main -> pop-out updates.
  await openSection(main, "クラウドバックアップ(R2)");
  await openSection(doc, "クラウドバックアップ(R2)");
  await main.locator("#stg-r2").getByLabel("Bucket").fill("synced-bucket");
  await main.locator("#stg-r2 .btn-row").getByRole("button", { name: "保存", exact: true }).click();
  await expect(doc.locator("#stg-r2").getByLabel("Bucket")).toHaveValue("synced-bucket");

  // Switch both to Mobile settings and enable Local mode in pop-out -> main updates.
  await openSection(main, "スマホで読む");
  await openSection(doc, "スマホで読む");
  await doc.getByRole("combobox", { name: "このPCから配信" }).selectOption("local");
  await doc.locator("#stg-mobile section").first().getByRole("button", { name: "保存", exact: true }).click();
  await expect(main.getByRole("combobox", { name: "このPCから配信" })).toHaveValue("local");
});

test("concurrent instruction saves from two windows patch their own fields without overwriting each other", async ({ rig }) => {
  const main = await rig.openWindow("main");
  await main.locator(".rail").getByRole("button", { name: "設定" }).click();
  await openSection(main, "自分について");

  const doc = await rig.openWindow("doc-4", { storage: { "lattice.window.doc-4": settingsLayout("ai") } });
  await openSection(doc, "要約・対話");

  // Edit profile in main and summary in doc concurrently, leaving an unsaved chat draft in doc.
  await main.locator("#stg-profile").getByLabel("自分について").fill("Rust開発者");
  await doc.locator("#stg-instructions").getByLabel("要約の追加の指示").fill("箇条書きで");
  await doc.locator("#stg-instructions").getByLabel("対話の追加の指示").fill("短く答える");

  // Save profile in main first; doc's unsaved summary/chat drafts must stay intact while profile updates.
  await main.locator("#stg-profile").getByRole("button", { name: "保存", exact: true }).click();
  await expect(main.locator("#stg-profile").getByRole("status")).toHaveText("保存しました");
  await expect(doc.locator("#stg-profile").getByLabel("自分について")).toHaveValue("Rust開発者");
  await expect(doc.locator("#stg-instructions").getByLabel("要約の追加の指示")).toHaveValue("箇条書きで");

  // Save summary+chat in doc: main's profile must remain intact and summary+chat must sync to main.
  await doc.locator("#stg-instructions").getByRole("button", { name: "保存", exact: true }).click();
  await expect(doc.locator("#stg-instructions").getByRole("status")).toHaveText("保存しました");
  await expect(main.locator("#stg-profile").getByLabel("自分について")).toHaveValue("Rust開発者");
  await expect(main.locator("#stg-instructions").getByLabel("要約の追加の指示")).toHaveValue("箇条書きで");
  await expect(main.locator("#stg-instructions").getByLabel("対話の追加の指示")).toHaveValue("短く答える");
});
