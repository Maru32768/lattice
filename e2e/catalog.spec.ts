// Visual regression over the UI component catalog across all themes, live OS scheme tracking, and forced colors (design-review §44 slice 0).
import { test, expect, type Page } from "@playwright/test";

const EXPLICIT_THEMES = ["paper", "white", "sepia", "dark"] as const;

async function openCatalog(page: Page, theme: string) {
  await page.goto(`/catalog.html?theme=${theme}`);
  await expect(page.locator("[data-catalog-ready='true']")).toBeVisible();
  await page.evaluate(() => document.fonts.ready);
}

for (const theme of EXPLICIT_THEMES) {
  test(`catalog renders ${theme} theme consistently under both OS light and dark schemes`, async ({ page }) => {
    await page.setViewportSize({ width: 1200, height: 900 });
    await page.emulateMedia({ colorScheme: "light" });
    await openCatalog(page, theme);
    await expect(page).toHaveScreenshot(`catalog-${theme}.png`, { fullPage: true, animations: "disabled" });

    // Switching OS color scheme on the live page must not alter an explicit theme (guards `:root:not([data-theme])` in slice 5).
    await page.emulateMedia({ colorScheme: "dark" });
    await expect(page).toHaveScreenshot(`catalog-${theme}.png`, { fullPage: true, animations: "disabled" });
  });
}

test("system theme follows live OS light and dark color scheme changes without reloading", async ({ page }) => {
  await page.setViewportSize({ width: 1200, height: 900 });
  await page.emulateMedia({ colorScheme: "light" });
  await openCatalog(page, "system");
  await expect(page).toHaveScreenshot("catalog-paper.png", { fullPage: true, animations: "disabled" });

  await page.emulateMedia({ colorScheme: "dark" });
  await expect(page).toHaveScreenshot("catalog-dark.png", { fullPage: true, animations: "disabled" });

  await page.emulateMedia({ colorScheme: "light" });
  await expect(page).toHaveScreenshot("catalog-paper.png", { fullPage: true, animations: "disabled" });
});

test("forced colors shows visible focus rings on keyboard-focused controls", async ({ page }) => {
  await page.setViewportSize({ width: 1200, height: 900 });
  await page.emulateMedia({ forcedColors: "active" });
  await openCatalog(page, "paper");

  for (const testId of ["cat-btn", "cat-input", "cat-select"]) {
    const control = page.getByTestId(testId);
    await control.focus();
    await page.keyboard.press("Shift+Tab");
    await page.keyboard.press("Tab");
    await expect(control).toBeFocused();
    const ring = await control.evaluate((el) => {
      const s = getComputedStyle(el);
      return { style: s.outlineStyle, color: s.outlineColor, keyboard: el.matches(":focus-visible") };
    });
    expect(ring.keyboard, `${testId} matches :focus-visible`).toBe(true);
    expect(ring.style, `${testId} draws an outline`).not.toBe("none");
    expect(ring.color, `${testId} outline color is visible`).not.toBe("rgba(0, 0, 0, 0)");
  }
});
