import { test } from "node:test";
import assert from "node:assert/strict";
import { createTransferDedup, hostOf, nextDocLabel, openWindows, pageLangOnStart, windowHandoffKey, windowKey } from "./windows.ts";

test("a window's label says what it shows; anything unexpected is the main shell", () => {
  assert.deepEqual(hostOf("main"), { kind: "main" });
  assert.deepEqual(hostOf("doc-3"), { kind: "doc", label: "doc-3" });
  assert.deepEqual(hostOf("chat"), { kind: "main" }, "no window shows the chat alone: a conversation is a tab");
  assert.deepEqual(hostOf("doc-"), { kind: "main" });
  assert.deepEqual(hostOf("browser-abc"), { kind: "main" });
});

test("open pop-outs are the window keys in storage; the next document window takes the lowest free number", () => {
  const keys = ["lattice.layout", windowKey("doc-2"), "lattice.window.junk", windowKey("chat"), "lattice.shortcuts"];
  assert.deepEqual(openWindows(keys), ["doc-2"]);
  assert.equal(nextDocLabel([]), "doc-1");
  assert.equal(nextDocLabel(["doc-1", "doc-3", "chat"]), "doc-2");
});

test("only the main window sends the shared overlay config; a document window takes main's Page language", () => {
  assert.equal(pageLangOnStart(hostOf("main")), "send");
  assert.equal(pageLangOnStart(hostOf("doc-1")), "ask");
});

test("transfer deduplication accepts each id once and stays bounded", () => {
  const dedup = createTransferDedup(2);
  assert.equal(dedup.accept("tr-1"), true);
  assert.equal(dedup.accept("tr-1"), false, "duplicate transfer id is rejected");
  assert.equal(dedup.accept("tr-2"), true);
  assert.equal(dedup.accept("tr-3"), true);
  assert.equal(dedup.accept("tr-1"), true, "oldest entry evicted once limit exceeded");
  assert.equal(windowHandoffKey("doc-1"), "lattice.transfer.doc-1");
});
