import test from "node:test";
import assert from "node:assert/strict";
import { clearDirty, isTabDirty, markDirty } from "./dirty.ts";

test("dirty registry tracks multiple forms per tab independently", () => {
  const a = Symbol("a");
  const b = Symbol("b");
  assert.equal(isTabDirty(101), false);
  markDirty(101, a);
  markDirty(101, b);
  assert.equal(isTabDirty(101), true);
  assert.equal(isTabDirty(102), false);

  clearDirty(101, a);
  assert.equal(isTabDirty(101), true, "second form is still dirty");

  clearDirty(101, b);
  assert.equal(isTabDirty(101), false);
});
