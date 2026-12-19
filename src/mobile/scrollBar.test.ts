import assert from "node:assert/strict";
import { test } from "node:test";
import { scrollBarStep, startTrack } from "./scrollBar.ts";

const normal = { restoring: false, blocked: false };

test("restoration wins over the top edge, which wins over blocked scrolling", () => {
  const track = scrollBarStep(startTrack(50), 62, normal).track;
  assert.deepEqual(scrollBarStep(track, 8, { restoring: true, blocked: true }), { track: startTrack(8) });
  assert.deepEqual(scrollBarStep(track, 8, { restoring: false, blocked: true }), { track: startTrack(8), visible: true });
  assert.deepEqual(scrollBarStep(track, 9, { restoring: false, blocked: true }), { track: startTrack(9) });
  assert.deepEqual(scrollBarStep(track, 100, { restoring: true, blocked: false }), { track: startTrack(100) });
});

test("the bar hides only below 48px after more than 16px down, and resets its distance", () => {
  const nearTop = scrollBarStep(startTrack(0), 48, normal);
  assert.equal(nearTop.visible, undefined);
  const hidden = scrollBarStep(nearTop.track, 49, normal);
  assert.equal(hidden.visible, false);
  const still = scrollBarStep(hidden.track, 65, normal);
  assert.equal(still.visible, undefined);
  assert.equal(scrollBarStep(still.track, 66, normal).visible, false);
});

test("a reversal starts measuring at the last position and ignores stationary events", () => {
  const down = scrollBarStep(startTrack(80), 95, normal);
  const up = scrollBarStep(down.track, 83, normal);
  assert.equal(up.visible, undefined);
  assert.deepEqual(scrollBarStep(up.track, 83, normal), up);
  assert.equal(scrollBarStep(up.track, 82, normal).visible, true);
  assert.equal(scrollBarStep(up.track, 99, normal).visible, undefined);
});
