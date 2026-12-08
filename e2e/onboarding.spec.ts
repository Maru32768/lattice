import type { Page } from "@playwright/test";
import { test, expect, callsOf, list } from "./harness.ts";
import { ARTICLES } from "./fixtures.ts";

test("the empty library explains AI defaults and data sharing, and opens provider settings", async ({ app }) => {
  await app.evaluate(
    async (ids) => {
      await window.__e2e.deleteArticles(ids);
      await window.__e2e.emit("article-changed", 0);
    },
    ARTICLES.map((article) => article.id),
  );
  const firstRun = app.getByRole("region", { name: "最初の記事を入れる" });
  await expect(firstRun).toBeVisible();
  await expect(firstRun).toContainText("記事の保存・閲覧・全文検索は、AIを設定せずに使えます。");
  await expect(firstRun).toContainText("Claude CLIをインストールしてログイン");
  await expect(firstRun).toContainText("自動分類を含むAI機能は、記事の本文を設定したAIプロバイダに送信します。");
  await firstRun.getByRole("button", { name: "URLを貼る" }).click();
  await expect(app.getByRole("dialog", { name: "コマンドパレット" })).toBeVisible();
  await app.keyboard.press("Escape");
  await firstRun.getByRole("button", { name: "AIプロバイダの設定", exact: true }).click();
  await expect(app.locator(".stg main h1")).toHaveText("AIと翻訳");
  await expect(app.locator("#stg-provider")).toBeInViewport();
});

test("a library read overtaken by a later one does not show the first run over the library", async ({ shell }) => {
  await shell.addInitScript(() => {
    window.__e2eHold = ["list_articles"];
  });
  await shell.goto("/");
  const reads = async () => (await callsOf(shell, "list_articles")).length;
  await expect.poll(reads, { timeout: 30_000 }).toBeGreaterThan(0);
  const first = await reads();
  await expect(list(shell), "the list shows while the library is read").toBeVisible();
  await expect(list(shell).locator(".list-body"), "nothing read yet is not an empty library").toBeEmpty();
  await expect(list(shell).locator(".count")).toHaveCount(0);
  await shell.evaluate(() => window.__e2e.emit("article-changed", 1));
  await expect.poll(reads).toBeGreaterThan(first);
  await shell.evaluate((n) => window.__e2e.release("list_articles", n), first);
  await shell.waitForTimeout(300);
  const firstRun = shell.getByRole("region", { name: "最初の記事を入れる" });
  await expect(firstRun, "the overtaken read's articles are dropped, and the later read is still out").toBeHidden();
  await shell.evaluate(() => window.__e2e.release("list_articles"));
  await expect(list(shell).locator(".row").first()).toBeVisible();
  await expect(firstRun).toBeHidden();
});

/** The first-run screen of a library emptied after `init` ran before the app. */
async function firstRunWith(shell: Page, init: () => void) {
  await shell.addInitScript(init);
  await shell.goto("/");
  await expect(list(shell).locator(".row").first()).toBeVisible({ timeout: 30_000 });
  await shell.evaluate(
    async (ids) => {
      await window.__e2e.deleteArticles(ids);
      await window.__e2e.emit("article-changed", 0);
    },
    ARTICLES.map((article) => article.id),
  );
  const firstRun = shell.getByRole("region", { name: "最初の記事を入れる" });
  await expect(firstRun).toBeVisible();
  return firstRun;
}

test("the first run's sample switches between the original, mixed, side by side and translated views", async ({ shell }) => {
  const firstRun = await firstRunWith(shell, () => {});
  const sample = firstRun.getByRole("region", { name: "サンプルで試す" });
  const text = sample.locator(".first-sample-text");
  const en = "A write-ahead log records every change";
  const ja = "先行書き込みログは";
  await expect(sample.getByRole("button", { name: /^混在/ })).toHaveAttribute("aria-pressed", "true");
  await sample.getByRole("button", { name: "原文", exact: true }).click();
  await expect(text).toContainText(en);
  await expect(text).not.toContainText("します");
  await sample.getByRole("button", { name: "訳文", exact: true }).click();
  await expect(text).toContainText(ja);
  await expect(text).not.toContainText("database");
  await sample.getByRole("button", { name: "対訳", exact: true }).click();
  await expect(text).toContainText(en);
  await expect(text).toContainText(ja);
  await sample.getByRole("button", { name: /^混在/ }).click();
  const ratio = sample.getByRole("slider", { name: "混在の割合" });
  await ratio.fill("0");
  await expect(text).not.toContainText("します");
  await ratio.fill("100");
  await expect(text).not.toContainText("database");
  await ratio.fill("50");
  await expect(text).toContainText("します");
  await expect(text).toContainText("database");
  await expect(sample.getByRole("checkbox", { name: "Smart Mix" })).toBeVisible();
});

test("a CLI found on PATH becomes the AI provider in one click when none was chosen", async ({ shell }) => {
  const firstRun = await firstRunWith(shell, () => {
    window.__e2eLlmUnset = true;
    window.__e2eLocalClis = [{ provider: "codex_cli", command: "/usr/local/bin/codex" }];
  });
  await expect(firstRun).toContainText("Codex CLIが見つかりました。");
  await firstRun.getByRole("button", { name: "Codex CLIをAIプロバイダに設定" }).click();
  await expect(firstRun.getByRole("status")).toContainText("Codex CLIをAIプロバイダに設定しました。");
  expect(await callsOf(shell, "set_llm_chain")).toEqual([{ chain: [{ kind: "codex_cli", model: null }] }]);
  await firstRun.getByRole("button", { name: "AIプロバイダの設定", exact: true }).click();
  await expect(shell.locator(".stg main h1")).toHaveText("AIと翻訳");
});

test("a failed one-click setup says so and keeps the offer", async ({ shell }) => {
  const firstRun = await firstRunWith(shell, () => {
    window.__e2eLlmUnset = true;
    window.__e2eLocalClis = [{ provider: "claude_cli", command: "/usr/local/bin/claude" }];
    window.__e2eFail = ["set_llm_chain"];
  });
  await firstRun.getByRole("button", { name: "Claude CLIをAIプロバイダに設定" }).click();
  await expect(firstRun.getByRole("alert")).toContainText("set_llm_chain failed");
  await expect(firstRun.getByRole("button", { name: "Claude CLIをAIプロバイダに設定" })).toBeEnabled();
});

test("the one-click setup keeps a provider chosen in another window since the offer", async ({ shell }) => {
  const firstRun = await firstRunWith(shell, () => {
    window.__e2eLlmUnset = true;
    window.__e2eLocalClis = [{ provider: "codex_cli", command: "/usr/local/bin/codex" }];
  });
  await expect(firstRun).toContainText("Codex CLIが見つかりました。");
  await shell.evaluate(() => {
    window.__e2eLlmUnset = false;
  });
  await firstRun.getByRole("button", { name: "Codex CLIをAIプロバイダに設定" }).click();
  await expect(firstRun.getByRole("status")).toContainText("AIプロバイダは設定済みです。");
  expect(await callsOf(shell, "set_llm_chain")).toEqual([]);
});

test("the first run offers no one-click setup when no CLI is found or a provider was already chosen", async ({ shell }) => {
  let firstRun = await firstRunWith(shell, () => {
    window.__e2eLlmUnset = true;
  });
  await expect(firstRun).toContainText("Claude CLIをインストールしてログイン");
  await expect(firstRun.getByRole("button", { name: /をAIプロバイダに設定$/ })).toHaveCount(0);
  firstRun = await firstRunWith(shell, () => {
    window.__e2eLlmUnset = false;
    window.__e2eLocalClis = [{ provider: "claude_cli", command: "/usr/local/bin/claude" }];
  });
  await expect(firstRun).toContainText("Claude CLIをインストールしてログイン");
  await expect(firstRun.getByRole("button", { name: /をAIプロバイダに設定$/ })).toHaveCount(0);
});
