import { test } from "node:test";
import assert from "node:assert/strict";
import type { Screen } from "../api.ts";
import { activeTab, focusedPane, open, openTool, single } from "../layout/layout.ts";
import { createWorkspaceStore } from "../layout/workspaceStore.ts";
import { attachScreenSubscription, selectPassage } from "./screenSubscription.ts";

test("attachScreenSubscription publishes initial screen, tracks tabs and passages, deduplicates unchanged screens, and unsubscribes", () => {
  const store = createWorkspaceStore(single());
  const sent: Screen[] = [];
  const unsub = attachScreenSubscription(store, (s) => {
    sent.push(s);
    return Promise.resolve();
  });

  // Initial empty workspace publishes once.
  assert.deepEqual(sent, [{ focused: null, passage: null, open: [] }]);

  // Opening a reader tab publishes focused and open article ids.
  store.getState().setLayout((l) => open(l, { kind: "reader", articleId: 10 }, "active"));
  const readerTabId = activeTab(focusedPane(store.getState().layout))!.id;
  assert.deepEqual(sent.at(-1), { focused: 10, passage: null, open: [10] });

  // Selecting a passage on the focused tab emits; selecting on another tab does not leak into focused.
  selectPassage(readerTabId, { ref: "b101", text: "MVCC" });
  assert.deepEqual(sent.at(-1), { focused: 10, passage: { ref: "b101", text: "MVCC" }, open: [10] });

  // Identical layout/passage produces no duplicate publish.
  const countBeforeDup = sent.length;
  selectPassage(readerTabId, { ref: "b101", text: "MVCC" });
  assert.equal(sent.length, countBeforeDup);

  // Focusing a tool pane beside the reader keeps the visible reader as focused document.
  store.getState().setLayout((l) => openTool(l, { kind: "settings" }, "row"));
  assert.equal(sent.at(-1)?.focused, 10);

  // Clearing passage on another tab leaves the active tab's passage untouched.
  selectPassage(readerTabId + 999, null);
  assert.deepEqual(sent.at(-1)?.passage, { ref: "b101", text: "MVCC" });

  selectPassage(readerTabId, null);
  assert.equal(sent.at(-1)?.passage, null);

  // Unsubscribing stops further screen notifications.
  const countBeforeUnsub = sent.length;
  unsub();
  store.getState().setLayout((l) => open(l, { kind: "reader", articleId: 20 }, "active"));
  selectPassage(readerTabId, { ref: "b102", text: "after unsub" });
  assert.equal(sent.length, countBeforeUnsub);
  selectPassage(readerTabId, null);
});
