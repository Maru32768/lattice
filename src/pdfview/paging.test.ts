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

test("turnOf reads arrows, page keys and Space, and reverses ← → for a right-to-left book", () => {
  assert.equal(turnOf("ArrowRight", false, false), 1);
  assert.equal(turnOf("ArrowRight", false, true), -1);
  assert.equal(turnOf("ArrowLeft", false, true), 1);
  assert.equal(turnOf("PageUp", false, false), -1);
  assert.equal(turnOf(" ", true, false), -1);
  assert.equal(turnOf("ArrowDown", true, false), null);
  assert.equal(turnOf("j", false, false), null);
});

test("layoutOf falls back to scrolling for a missing or unknown choice", () => {
  assert.equal(layoutOf("spread"), "spread");
  assert.equal(layoutOf(null), "scroll");
  assert.equal(layoutOf("book"), "scroll");
});
