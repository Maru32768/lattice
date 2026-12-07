// 処理状況: what each job type does, on its ⓘ.
import { test, expect, openJobs } from "./harness.ts";

const LABELS = ["取り込みフィルタ", "取得", "描画", "画像", "サイトアイコン", "検索index", "メモの検索index", "翻訳", "要約", "単語の意味", "分類", "重要度"];

test("job types show their names, with the ID on hover", async ({ app }) => {
  await expect(app.locator(".rail").getByRole("button", { name: "処理の失敗2件" })).toBeVisible();
  await openJobs(app);
  const filter = app.getByRole("button", { name: "翻訳 2" });
  await expect(filter).toHaveAttribute("title", "translate");
  await expect(app.locator(".ty", { hasText: /^検索index$/ })).toHaveAttribute("title", "embed");
  await expect(app.locator(".ty", { hasText: /^embed$/ })).toHaveCount(0);
});

test("retrying or cancelling a failed job updates the rail's failure count at once", async ({ app }) => {
  const rail = app.locator(".rail");
  await expect(rail.getByRole("button", { name: "処理の失敗2件" })).toBeVisible();
  await openJobs(app);
  await app.locator("tr", { hasText: "usage limit reached" }).getByRole("button", { name: "再実行" }).click();
  // Sooner than the sidebar's poll.
  await expect(rail.getByRole("button", { name: "処理の失敗1件" })).toBeVisible({ timeout: 3000 });
  await app.locator("tr", { hasText: "timeout after 120 s" }).getByRole("button", { name: "取り消し" }).click();
  await expect(rail.locator(".rail-dot")).toHaveCount(0, { timeout: 3000 });
  await expect(rail.getByRole("button", { name: "処理状況" })).toBeVisible();
});

test("each job type's ⓘ explains it on hover and on keyboard focus, and describes the icon", async ({ app }) => {
  await openJobs(app);
  for (const label of LABELS) {
    await expect(app.getByRole("img", { name: `${label}について`, exact: true })).toHaveCount(1);
  }

  const info = app.getByRole("img", { name: "翻訳について" });
  await expect(info).toHaveAccessibleDescription(/LLMで翻訳します/);
  const tip = app.getByRole("tooltip");
  await expect(tip).toHaveCount(0);
  await info.focus();
  await expect(tip).toHaveText(/記事の段落をLLMで翻訳します/);
  await app.keyboard.press("Escape");
  await expect(tip).toHaveCount(0);
  await expect(app.getByRole("heading", { name: "処理状況" }), "Esc closed the tooltip, not the screen").toBeVisible();

  await app.getByRole("img", { name: "取得について" }).hover();
  await expect(tip).toHaveText(/本文を取り出し/);
  await app.mouse.move(0, 0);
  await expect(tip).toHaveCount(0);
});
