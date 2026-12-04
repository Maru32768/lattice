import { test } from "node:test";
import assert from "node:assert/strict";
import { layoutOf, rightBound, slotOf, turn, turnOf, wheelTurn } from "./paging.ts";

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
  assert.equal(layoutOf("cover-rtl"), "cover-rtl");
  assert.equal(layoutOf(null), "scroll");
  assert.equal(layoutOf("book"), "scroll");
});

test("wheelTurn turns once for a swipe of many events, and again after a pause", () => {
  const turns = (events: [now: number, dx: number, dy: number][]) => {
    let last = -Infinity;
    return events.map(([now, dx, dy]) => {
      const wheel = wheelTurn(last, now, dx, dy);
      last = wheel.last;
      return wheel.dir;
    });
  };
  // A second-long swipe whose events come every 100 ms, then a pause of 300 ms.
  const swipe = Array.from({ length: 11 }, (_, i): [number, number, number] => [i * 100, 0, 40]);
  assert.deepEqual(turns([...swipe, [1300, 0, 40]]), [1, ...Array<number>(10).fill(0), 1]);
  assert.deepEqual(turns([[0, 0, -40]]), [-1]);
  assert.deepEqual(
    turns([
      [0, 30, 5],
      [500, -30, 5],
      [1000, 0, 0],
    ]),
    [1, -1, 0],
  );
});

test("slotOf pairs pages 1-2, 3-4 in spreads, 2-3, 4-5 after a lone first page, and mirrors a right-bound book", () => {
  const slots = (layout: Parameters<typeof slotOf>[1]) => [0, 1, 2, 6].map((i) => slotOf(i, layout));
  assert.deepEqual(slots("spread"), [
    { row: 1, col: 1 },
    { row: 1, col: 2 },
    { row: 2, col: 1 },
    { row: 4, col: 1 },
  ]);
  assert.deepEqual(slots("cover"), [
    { row: 1, col: 2 },
    { row: 2, col: 1 },
    { row: 2, col: 2 },
    { row: 4, col: 2 },
  ]);
  assert.deepEqual(slots("spread-rtl"), [
    { row: 1, col: 2 },
    { row: 1, col: 1 },
    { row: 2, col: 2 },
    { row: 4, col: 2 },
  ]);
  assert.deepEqual(slots("cover-rtl"), [
    { row: 1, col: 1 },
    { row: 2, col: 2 },
    { row: 2, col: 1 },
    { row: 4, col: 1 },
  ]);
  assert.equal(slotOf(0, "single"), null);
  assert.equal(slotOf(0, "scroll"), null);
});

test("rightBound holds for the right-bound spreads only", () => {
  assert.deepEqual(
    (["scroll", "single", "spread", "cover", "spread-rtl", "cover-rtl"] as const).filter(rightBound),
    ["spread-rtl", "cover-rtl"],
  );
});
