import { test, expect } from "./harness.ts";

test("the drawer keeps the width it was dragged to across a reload", async ({ app }) => {
  const handle = app.getByRole("separator", { name: "一覧ドロワーの幅" });
  const drawer = app.locator(".drawer");
  await expect(handle).toHaveAttribute("aria-valuenow", "288");
  const box = (await handle.boundingBox())!;
  await app.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
  await app.mouse.down();
  await app.mouse.move(box.x + box.width / 2 + 100, box.y + box.height / 2, { steps: 5 });
  await app.mouse.up();
  await expect(handle).toHaveAttribute("aria-valuenow", "388");
  expect(Math.round((await drawer.boundingBox())!.width)).toBe(388);

  await app.reload();
  await expect(app.getByRole("separator", { name: "一覧ドロワーの幅" })).toHaveAttribute("aria-valuenow", "388");
  expect(Math.round((await drawer.boundingBox())!.width)).toBe(388);
});

test("the keyboard resizes within limits, and a double-click restores the default", async ({ app }) => {
  const handle = app.getByRole("separator", { name: "一覧ドロワーの幅" });
  await handle.focus();
  await app.keyboard.press("ArrowRight");
  await expect(handle).toHaveAttribute("aria-valuenow", "304");
  for (let i = 0; i < 6; i++) {
    await app.keyboard.press("Shift+ArrowRight");
  }
  await expect(handle).toHaveAttribute("aria-valuenow", "640");
  await app.keyboard.press("Shift+ArrowLeft");
  await expect(handle).toHaveAttribute("aria-valuenow", "576");
  await handle.dblclick();
  await expect(handle).toHaveAttribute("aria-valuenow", "288");
});
