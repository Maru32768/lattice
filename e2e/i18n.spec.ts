import { test, expect, callsOf, navItem, toRoot, listActions } from "./harness.ts";

test("the display language switches live in Settings and sends the backend setting", async ({ app }) => {
  expect(await callsOf(app, "set_ui_language"), "the first start stores the detected language").toContainEqual({ lang: "ja" });
  await app.locator(".rail").getByRole("button", { name: "設定" }).click();
  const nav = app.getByRole("navigation", { name: "設定カテゴリ" });
  await nav.getByRole("button", { name: "表示言語" }).click();
  await app.getByLabel("表示言語").selectOption("en");

  const navEn = app.getByRole("navigation", { name: "Settings categories" });
  await expect(app.locator(".stg main h1")).toHaveText("General");
  await expect(navEn.getByRole("button", { name: "AI providers" })).toBeVisible();
  await expect(app.locator("html")).toHaveAttribute("lang", "en");
  expect((await callsOf(app, "set_ui_language")).at(-1)).toEqual({ lang: "en" });
  await navEn.getByRole("button", { name: "Translation", exact: true }).click();
  await expect(app.getByText("Keep technical terms in English")).toBeVisible();
  await navEn.getByRole("button", { name: "Shortcuts", exact: true }).click();
  await expect(app.locator(".stg main")).toContainText("Command palette");
  await navEn.getByRole("button", { name: "AI providers" }).click();
  await expect(app.getByLabel("Provider for step 1")).toBeVisible();

  await app.getByRole("tab", { name: "Settings" }).getByRole("button", { name: "Close Settings" }).click();
  await toRoot(app);
  await navItem(app, "All articles").click();
  await expect(app.getByRole("region", { name: "Articles" }).locator(".row").first()).toBeVisible();
  await listActions(app).click();
  await expect(app.getByRole("menuitemradio", { name: "Date added, newest first" })).toBeChecked();
  await app.keyboard.press("Escape");

  await app.locator(".rail").getByRole("button", { name: "Settings" }).click();
  await navEn.getByRole("button", { name: "Display language" }).click();
  await app.getByLabel("Display language").selectOption("ja");
  await expect(app.locator(".stg main h1")).toHaveText("一般");
});
