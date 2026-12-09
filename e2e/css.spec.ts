// Pointer feedback and text selection (H6).
import { test, expect, chatScope, list, toRoot } from "./harness.ts";
import type { Locator } from "@playwright/test";

const style = (l: Locator, prop: "cursor" | "userSelect") => l.evaluate((e, p) => getComputedStyle(e)[p], prop);

test("clickable controls show the hand; the rail, the drawer and the list do not select as text, the Reader does", async ({ app }) => {
  await list(app).locator(".row").first().click();
  expect(await style(list(app).locator(".row").first(), "cursor")).toBe("pointer");
  expect(await style(list(app).locator(".chip").first(), "cursor")).toBe("pointer");
  expect(await style(app.locator(".dpane").first().getByRole("tab").first(), "cursor")).toBe("pointer");
  expect(await style(app.locator(".rail"), "userSelect")).toBe("none");
  expect(await style(app.locator(".drawer"), "userSelect")).toBe("none");
  expect(await style(list(app), "userSelect")).toBe("none");
  expect(await style(app.locator(".art-title"), "userSelect")).not.toBe("none");

  await toRoot(app);

  await app.locator(".nav").getByRole("button", { name: "ソースを管理" }).click();
  expect(await style(app.locator("label", { hasText: "OPMLを読み込む" }), "cursor"), "a label opening a file picker").toBe("pointer");
});

test("a disabled button shows not-allowed and keeps its tooltip", async ({ app }) => {
  const forward = app.getByRole("banner").getByRole("button", { name: "進む" });
  await expect(forward).toBeDisabled();
  expect(await style(forward, "cursor")).toBe("not-allowed");
  await expect(forward).toHaveAttribute("title", /進む/);
});

/** A control focused from the keyboard draws one ring: its own outline or box-shadow, or its chip's box-shadow. */
async function expectOneRing(control: Locator) {
  await expect(control).toBeFocused();
  const rings = await control.evaluate((e) => {
    const chip = e.closest(".chip");
    const drawn = [
      getComputedStyle(e).outlineStyle !== "none" && getComputedStyle(e).outlineColor !== "rgba(0, 0, 0, 0)",
      getComputedStyle(e).boxShadow !== "none",
      !!chip && chip !== e && getComputedStyle(chip).boxShadow !== "none",
    ];
    return { keyboard: e.matches(":focus-visible"), count: drawn.filter(Boolean).length };
  });
  expect(rings.keyboard, "focused from the keyboard").toBe(true);
  expect(rings.count, `${await control.getAttribute("aria-label")}: one ring`).toBe(1);
}

test("the chat's 範囲 button and AI button each show one focus ring", async ({ app }) => {
  await app.locator(".rail").getByRole("button", { name: "対話" }).click();
  const scope = chatScope(app);
  await scope.focus();
  await app.keyboard.press("Shift+Tab");
  await app.keyboard.press("Tab");
  await expectOneRing(scope);
  await app.locator("[id^=chat-q-]").focus();
  await app.keyboard.press("Tab");
  await expectOneRing(app.getByRole("button", { name: "回答するAI" }));
});

test("in forced colors, where the chip's ring is not drawn, a chip's select draws its own", async ({ app }) => {
  await app.emulateMedia({ forcedColors: "active" });
  await app.keyboard.press("/");
  const scope = app.getByLabel("検索範囲");
  await scope.focus();
  await app.keyboard.press("Shift+Tab");
  await app.keyboard.press("Tab");
  await expect(scope).toBeFocused();
  const outline = await scope.evaluate((e) => [getComputedStyle(e).outlineStyle, getComputedStyle(e).outlineColor]);
  expect(outline[0]).not.toBe("none");
  expect(outline[1]).not.toBe("rgba(0, 0, 0, 0)");
});

test("the search pane's scope select shows one focus ring, its chip's", async ({ app }) => {
  await app.keyboard.press("/");
  const scope = app.getByLabel("検索範囲");
  await scope.focus();
  await app.keyboard.press("Shift+Tab");
  await app.keyboard.press("Tab");
  await expectOneRing(scope);
});

test("CSS Module UI primitives keep contrasting text color, font size, and wrap variant over reset rules", async ({ app }) => {
  await list(app).locator(".row").first().click();
  await app.locator(".docbar").getByRole("button", { name: "文字と配色" }).click();
  const pop = app.getByRole("dialog", { name: "文字と配色" });
  const themeGroup = pop.getByRole("group", { name: "テーマ" });
  const selectedSeg = themeGroup.getByRole("button", { pressed: true });
  const segStyles = await selectedSeg.evaluate((el) => {
    const s = getComputedStyle(el);
    const parent = getComputedStyle(el.parentElement!);
    return { color: s.color, bg: s.backgroundColor, fontSize: s.fontSize, wrap: parent.flexWrap };
  });
  expect(segStyles.color, "selected segment text contrasts with its dark background").not.toBe(segStyles.bg);
  expect(segStyles.fontSize).toBe("12px");
  expect(segStyles.wrap).toBe("wrap");
});
