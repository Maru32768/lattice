import { test } from "node:test";
import assert from "node:assert/strict";
import { layoutOf, turn, turnOf } from "./paging.ts";

test("turn goes to the next or previous row and stops at the ends", () => {
  const rows = [0, 1000, 2000];
  assert.equal(turn(rows, 0, 1), 1000);
  assert.equal(turn(rows, 1000, -1), 0);
  assert.equal(turn(rows, 2000, 1), null);
  assert.equal(turn(rows, 0, -1), null);
});

test("turn treats a view a pixel off a row as on it, and one between rows as before the next", () => {
  const rows = [0, 1000, 2000];
  assert.equal(turn(rows, 999.4, 1), 2000);
  assert.equal(turn(rows, 1000.6, -1), 0);
  assert.equal(turn(rows, 1500, 1), 2000);
  assert.equal(turn(rows, 1500, -1), 1000);
});

test("turnOf turns forward on →, ↓, PageDown and Space, back on the others, and swaps ← → for a right-to-left book", () => {
  const cases: [key: string, shift: boolean, ltr: 1 | -1 | null, rtl: 1 | -1 | null][] = [
    ["ArrowRight", false, 1, -1],
    ["ArrowLeft", false, -1, 1],
    ["ArrowDown", false, 1, 1],
    ["ArrowUp", false, -1, -1],
    ["PageDown", false, 1, 1],
    ["PageUp", false, -1, -1],
    [" ", false, 1, 1],
    [" ", true, -1, -1],
    ["ArrowDown", true, null, null],
    ["ArrowRight", true, null, null],
    ["j", false, null, null],
  ];
  for (const [key, shift, ltr, rtl] of cases) {
    assert.equal(turnOf(key, shift, false), ltr, `${key} shift=${shift}`);
    assert.equal(turnOf(key, shift, true), rtl, `${key} shift=${shift} rtl`);
  }
});

test("layoutOf falls back to scrolling for a missing or unknown choice", () => {
  assert.equal(layoutOf("spread"), "spread");
  assert.equal(layoutOf(null), "scroll");
  assert.equal(layoutOf("book"), "scroll");
});
