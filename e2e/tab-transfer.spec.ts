// Tab contract & cross-window transfer invariants (design-review §44 slice 2):
// ack-before-close, idempotent transferId dedup, Rust-reserved labels, companion/readerLang/pending-chat handoff,
// failure rollback, and Reader <-> Page webview lifecycle.
import { test, expect } from "./multiWindow.ts";
import { callsOf, sidePanel } from "./harness.ts";
import { ARTICLES } from "./fixtures.ts";
import type { Page } from "@playwright/test";

const [a, b] = ARTICLES;

const titles = (page: Page) => page.locator(".dpane").first().getByRole("tab").locator(".tab-t");
const row = (page: Page, title: string) => page.locator("[data-pane='list'] .row", { hasText: title });

async function tabMenu(page: Page, index: number, item: string) {
  await page.locator(".dpane").first().getByRole("tab").nth(index).click({ button: "right" });
  await page.getByRole("menuitem", { name: item, exact: true }).click();
}

test("returning a Reader tab to main waits for ack and preserves Reader language and open companion panel", async ({ rig }) => {
  const main = await rig.openWindow("main");
  const docLayout = JSON.stringify({
    root: {
      kind: "pane",
      id: 1,
      tabs: [
        { kind: "reader", id: 2, articleId: a.id },
        { kind: "reader", id: 3, articleId: b.id },
      ],
      active: 2,
    },
    focused: 1,
  });
  const doc = await rig.openWindow("doc-1", { storage: { "lattice.window.doc-1": docLayout } });
  await expect(doc.locator(".art-title")).toHaveText(a.title!);

  // Pick original language on this tab and open the companion info tab (non-default).
  await doc.getByRole("group", { name: "表示言語" }).getByRole("button", { name: "原文", exact: true }).click();
  await expect(doc.getByRole("group", { name: "表示言語" }).getByRole("button", { name: "原文", exact: true })).toHaveAttribute("aria-pressed", "true");
  await sidePanel(doc, "情報");

  // Hold the acknowledgement so we can observe ack-before-close directly.
  rig.setPolicy("doc-1", "tab-transfer-ack", "hold");
  await tabMenu(doc, 0, "メインウィンドウに戻す");
  await rig.settle();

  // Destination has received the tab with its language and open companion, while source has NOT closed it yet.
  await expect(main.locator(".art-title")).toHaveText(a.title!);
  await expect(main.getByRole("group", { name: "表示言語" }).getByRole("button", { name: "原文", exact: true })).toHaveAttribute("aria-pressed", "true");
  await expect(main.getByRole("complementary", { name: "サイドパネル" }).getByRole("tab", { name: "情報" })).toHaveAttribute("aria-selected", "true");
  await expect(titles(doc), "source holds onto the tab until ack arrives").toHaveText([a.title!, b.title!]);
  expect(rig.pending("doc-1", "tab-transfer-ack")).toHaveLength(1);

  // Release the ack: source now closes the tab cleanly.
  await rig.deliverAll("doc-1", "tab-transfer-ack");
  await expect(titles(doc)).toHaveText([b.title!]);

  // Close the companion in main and pop out again: the stale arrival seed must not reopen it in doc-2.
  await main.locator(".docbar").getByRole("button", { name: "サイドパネル", exact: true }).click();
  await expect(main.getByRole("complementary", { name: "サイドパネル" })).toHaveCount(0);
  await tabMenu(main, 0, "別ウィンドウで開く");
  await expect.poll(() => main.evaluate(() => localStorage.getItem("lattice.transfer.doc-2"))).not.toBeNull();
  const doc2Handoff = JSON.parse((await main.evaluate(() => localStorage.getItem("lattice.transfer.doc-2")))!) as {
    transfer: { companion?: unknown };
    transferId: string;
  };
  expect(doc2Handoff.transfer.companion, "closed companion is not re-sent from stale arrival seed").toBeUndefined();
  await rig.emitTo("main", "tab-transfer-ack", { transferId: doc2Handoff.transferId, ok: true });
  await expect(main.locator(".dpane").first().getByRole("tab")).toHaveCount(0);
});

test("duplicate delivery of the same transferId opens only one tab in the destination window", async ({ rig }) => {
  const main = await rig.openWindow("main");
  const docLayout = JSON.stringify({
    root: {
      kind: "pane",
      id: 1,
      tabs: [
        { kind: "reader", id: 2, articleId: a.id },
        { kind: "reader", id: 3, articleId: b.id },
      ],
      active: 2,
    },
    focused: 1,
  });
  const doc = await rig.openWindow("doc-1", { storage: { "lattice.window.doc-1": docLayout } });
  await expect(doc.locator(".art-title")).toHaveText(a.title!);

  rig.setPolicy("main", "main-request", { kind: "duplicate", times: 2 });
  await tabMenu(doc, 0, "メインウィンドウに戻す");
  await rig.settle();

  await expect(titles(main), "duplicate transferId accepted at most once").toHaveText([a.title!]);
  await expect(titles(doc)).toHaveText([b.title!]);
});

test("failed transfer keeps the source tab intact (rejected ack and failed open_window)", async ({ rig }) => {
  const main = await rig.openWindow("main");
  const docLayout = JSON.stringify({
    root: {
      kind: "pane",
      id: 1,
      tabs: [
        { kind: "reader", id: 2, articleId: a.id },
        { kind: "reader", id: 3, articleId: b.id },
      ],
      active: 2,
    },
    focused: 1,
  });
  const doc = await rig.openWindow("doc-1", { storage: { "lattice.window.doc-1": docLayout } });
  await expect(doc.locator(".art-title")).toHaveText(a.title!);

  // Hold main-request and inject an explicit rejection ack: source must keep the tab.
  rig.setPolicy("main", "main-request", "hold");
  await tabMenu(doc, 0, "メインウィンドウに戻す");
  await rig.settle();
  const held = rig.pending("main", "main-request").find((e) => (e.payload as { kind?: string }).kind === "open");
  expect(held).toBeDefined();
  const transferId = (held!.payload as { transferId: string }).transferId;
  rig.dropPending("main", "main-request");
  await rig.emitTo("doc-1", "tab-transfer-ack", { transferId, ok: false });
  await expect(titles(doc), "rejected transfer leaves the tab in source").toHaveText([a.title!, b.title!]);
  await expect(main.locator(".dpane").first().getByRole("tab")).toHaveCount(0);

  // Opening a new document window that fails rolls back storage, releases the label, and keeps the source tab.
  await row(main, a.title!).click();
  await expect(titles(main)).toHaveText([a.title!]);
  await main.evaluate(() => {
    window.__e2eFail = ["open_window"];
  });
  await tabMenu(main, 0, "別ウィンドウで開く");
  await expect.poll(async () => (await callsOf(main, "release_doc_label")).length).toBe(1);
  await expect(titles(main), "source tab kept when open_window fails").toHaveText([a.title!]);
  expect(await main.evaluate(() => localStorage.getItem("lattice.window.doc-2"))).toBeNull();
});

test("popping out to a new document window holds the source tab until the new frontend mounts and acknowledges", async ({ rig }) => {
  const main = await rig.openWindow("main");
  await row(main, a.title!).click();
  await expect(main.locator(".art-title")).toHaveText(a.title!);

  await main.getByRole("group", { name: "表示言語" }).getByRole("button", { name: "原文", exact: true }).click();
  await sidePanel(main, "情報");

  await tabMenu(main, 0, "別ウィンドウで開く");
  await expect.poll(() => main.evaluate(() => localStorage.getItem("lattice.transfer.doc-1"))).not.toBeNull();
  // Before the new window mounts and acknowledges, the source window still keeps its tab.
  await expect(titles(main)).toHaveText([a.title!]);
  const storedLayout = await main.evaluate(() => localStorage.getItem("lattice.window.doc-1"));
  const storedHandoff = await main.evaluate(() => localStorage.getItem("lattice.transfer.doc-1"));
  expect(storedLayout).toBeTruthy();
  expect(storedHandoff).toBeTruthy();

  const doc = await rig.openWindow("doc-1", {
    storage: {
      "lattice.window.doc-1": storedLayout!,
      "lattice.transfer.doc-1": storedHandoff!,
    },
  });
  await rig.settle();
  await expect(doc.locator(".art-title")).toHaveText(a.title!);
  await expect(doc.getByRole("group", { name: "表示言語" }).getByRole("button", { name: "原文", exact: true })).toHaveAttribute("aria-pressed", "true");
  await expect(doc.getByRole("complementary", { name: "サイドパネル" }).getByRole("tab", { name: "情報" })).toHaveAttribute("aria-selected", "true");
  expect(await doc.evaluate(() => localStorage.getItem("lattice.transfer.doc-1")), "one-shot handoff removed after boot").toBeNull();
  await expect(main.locator(".dpane").first().getByRole("tab"), "source closes once new window acks").toHaveCount(0);
});

test("moving a conversation tab while a chat send is in flight carries the pending question and settles in the destination window", async ({ rig }) => {
  const main = await rig.openWindow("main");
  const docLayout = JSON.stringify({
    root: { kind: "pane", id: 1, tabs: [{ kind: "reader", id: 2, articleId: a.id }], active: 2 },
    focused: 1,
  });
  const doc = await rig.openWindow("doc-1", { storage: { "lattice.window.doc-1": docLayout } });
  await expect(doc.locator(".art-title")).toHaveText(a.title!);

  await doc.evaluate(() => {
    void window.__e2e.deliverLocal("main-request", { kind: "open", docs: [{ kind: "research", threadId: null, scopeKey: "all" }] });
  });
  const input = doc.getByLabel("質問", { exact: true });
  await expect(input).toBeVisible();

  rig.backend.holdChatAsk();
  await input.fill("転送中に送信中の質問");
  await doc.getByRole("button", { name: "送信", exact: true }).click();
  await expect(doc.locator(".chat .pending")).toBeVisible();

  // Transfer the in-flight conversation tab to main.
  await tabMenu(doc, 1, "メインウィンドウに戻す");
  await rig.settle();

  // Destination displays the in-flight question & status while source tab is closed after ack.
  await expect(main.locator(".chat .question")).toHaveText(["転送中に送信中の質問"]);
  await expect(main.locator(".chat .pending")).toBeVisible();
  await expect(titles(doc)).toHaveText([a.title!]);

  // Settle the in-flight ask in the backend: destination receives chat-settled and renders the answer.
  rig.backend.releaseChatAsk();
  await rig.settle();
  await expect(main.locator(".chat .pending")).toHaveCount(0);
  await expect(main.locator(".chat .answer")).toHaveCount(1);
});

test("an in-flight conversation that settles before the new pop-out window mounts recovers via chat_ask_status", async ({ rig }) => {
  const main = await rig.openWindow("main");
  await main.locator(".rail").getByRole("button", { name: "対話" }).click();
  const input = main.getByLabel("質問", { exact: true });
  await expect(input).toBeVisible();

  rig.backend.holdChatAsk();
  await input.fill("起動前に完了した質問");
  await main.getByRole("button", { name: "送信", exact: true }).click();
  await expect(main.locator(".chat .pending")).toBeVisible();

  // Pop out the conversation while still pending, then let the backend finish BEFORE doc-1 boots.
  await tabMenu(main, 0, "別ウィンドウで開く");
  await expect.poll(() => main.evaluate(() => localStorage.getItem("lattice.transfer.doc-1"))).not.toBeNull();
  const storedLayout = (await main.evaluate(() => localStorage.getItem("lattice.window.doc-1")))!;
  const storedHandoff = (await main.evaluate(() => localStorage.getItem("lattice.transfer.doc-1")))!;

  rig.backend.releaseChatAsk();
  await rig.settle();

  // Now boot doc-1: it missed the broadcast, so chat_ask_status settles it immediately without staying stuck pending.
  const doc = await rig.openWindow("doc-1", {
    storage: {
      "lattice.window.doc-1": storedLayout,
      "lattice.transfer.doc-1": storedHandoff,
    },
  });
  await rig.settle();
  await expect(doc.locator(".chat .pending")).toHaveCount(0);
  await expect(doc.locator(".chat .question")).toHaveText(["起動前に完了した質問"]);
  await expect(doc.locator(".chat .answer")).toHaveCount(1);
});

test("switching Reader -> Page -> Reader -> Page keeps the hidden webview until the Reader leaves for another window", async ({ rig }) => {
  const main = await rig.openWindow("main");
  await row(main, a.title!).click();
  await main.getByRole("button", { name: "Page", exact: true }).click();
  await expect.poll(async () => (await callsOf(main, "browser_open")).length).toBe(1);
  const [{ tab }] = (await callsOf(main, "browser_open")) as { tab: string }[];

  await main.getByRole("button", { name: "Reader", exact: true }).click();
  await expect(main.locator(".art-title")).toHaveText(a.title!);
  await main.getByRole("button", { name: "Page", exact: true }).click();
  await expect
    .poll(async () => ((await callsOf(main, "browser_open")) as { tab: string; fromReader: boolean }[]).map((o) => [o.tab, o.fromReader]))
    .toEqual([
      [tab, false],
      [tab, true],
    ]);
  expect(await callsOf(main, "browser_close")).toEqual([]);

  await main.getByRole("button", { name: "Reader", exact: true }).click();
  await expect(main.locator(".art-title")).toHaveText(a.title!);
  await tabMenu(main, 0, "別ウィンドウで開く");
  await expect.poll(() => main.evaluate(() => localStorage.getItem("lattice.transfer.doc-1"))).not.toBeNull();
  const handoff = JSON.parse((await main.evaluate(() => localStorage.getItem("lattice.transfer.doc-1")))!) as { transferId: string };
  await rig.emitTo("main", "tab-transfer-ack", { transferId: handoff.transferId, ok: true });
  await expect.poll(() => callsOf(main, "browser_close")).toEqual([{ tab }]);
});

test("retrying after a lost ack reuses transferId and does not duplicate the destination tab", async ({ rig }) => {
  const main = await rig.openWindow("main");
  const docLayout = JSON.stringify({
    root: {
      kind: "pane",
      id: 1,
      tabs: [
        { kind: "reader", id: 2, articleId: a.id },
        { kind: "reader", id: 3, articleId: b.id },
      ],
      active: 2,
    },
    focused: 1,
  });
  const doc = await rig.openWindow("doc-1", { storage: { "lattice.window.doc-1": docLayout } });
  await expect(doc.locator(".art-title")).toHaveText(a.title!);

  // Drop the first ack so the source times out while destination already committed the tab.
  rig.setPolicy("doc-1", "tab-transfer-ack", "drop");
  await tabMenu(doc, 0, "メインウィンドウに戻す");
  await rig.settle();
  await expect(titles(main)).toHaveText([a.title!]);
  // Wait past the 5s transfer ack timeout so source clears pendingTabs and retains the retry transferId.
  await expect(doc.locator(".banner")).toBeVisible({ timeout: 10_000 });
  await expect(titles(doc)).toHaveText([a.title!, b.title!]);

  // Re-enable acks and retry: destination sees the same transferId, opens no duplicate, and acks so source closes cleanly.
  rig.clearPolicy("doc-1", "tab-transfer-ack");
  await tabMenu(doc, 0, "メインウィンドウに戻す");
  await rig.settle();
  await expect(titles(main), "retried transferId never creates a duplicate tab").toHaveText([a.title!]);
  await expect(titles(doc)).toHaveText([b.title!]);
});
