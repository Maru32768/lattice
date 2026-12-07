import { test } from "node:test";
import assert from "node:assert/strict";
import { dropSaved, pruneDrafts } from "./drafts.ts";

test("dropSaved drops only the saved row's draft", () => {
  assert.deepEqual(dropSaved({ a: " Rust ", b: "kept" }, "a", "Rust"), { b: "kept" });
});

test("dropSaved keeps a draft typed on after it was sent", () => {
  const drafts = { a: "Rust 2", b: "kept" };
  assert.equal(dropSaved(drafts, "a", "Rust"), drafts);
});

test("pruneDrafts drops drafts for removed keys and keeps existing ones", () => {
  assert.deepEqual(pruneDrafts({ gone: "x", kept: "y" }, new Set(["kept"])), { kept: "y" });
  const intact = { kept: "y" };
  assert.equal(pruneDrafts(intact, new Set(["kept"])), intact);
});
