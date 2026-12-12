import process from "node:process";
import { defineConfig, devices } from "@playwright/test";

// E2E_PORT keeps parallel checkouts from reusing each other's dev server (reuseExistingServer matches by URL only).
const port = Number(process.env.E2E_PORT ?? 1430);
const workers = Number(process.env.PW_WORKERS) || undefined;
const trace = (() => {
  switch (process.env.E2E_TRACE) {
    case "off":
    case "on":
    case "retain-on-failure":
    case "on-first-retry":
      return process.env.E2E_TRACE;
    default:
      return "retain-on-failure";
  }
})();

export default defineConfig({
  testDir: "e2e",
  testMatch: "*.spec.ts",
  outputDir: process.env.E2E_OUTPUT_DIR || "test-results",
  fullyParallel: true,
  ...(workers ? { workers } : {}),
  forbidOnly: !!process.env.CI,
  retries: process.env.CI ? 1 : 0,
  globalTimeout: (process.env.CI ? 40 : 15) * 60_000,
  reporter: process.env.CI ? [["list"], ["html", { open: "never" }]] : "list",
  // A window opened by `goto` renders after the dev server serves its modules, which under every
  // worker at once can pass the default 5 s.
  expect: { timeout: 15_000 },
  use: { baseURL: `http://localhost:${port}`, trace, ...devices["Desktop Chrome"], viewport: { width: 1440, height: 900 } },
  // The display language follows the WebView's (navigator.language): the specs read the Japanese
  // UI, and english.spec.ts runs the main screens in English.
  projects: [
    { name: "chromium", use: { locale: "ja-JP" }, testIgnore: "english.spec.ts" },
    { name: "english", use: { locale: "en-US" }, testMatch: "english.spec.ts" },
  ],
  globalSetup: "./e2e/warm.ts",
  // Run Vite directly with node: npx adds a cmd.exe layer on Windows that can leave child processes holding stdio pipes open on exit.
  webServer: { command: "node ./node_modules/vite/bin/vite.js -c e2e/vite.config.ts", url: `http://localhost:${port}`, reuseExistingServer: !process.env.CI },
});
