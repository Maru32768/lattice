import { test } from "node:test";
import assert from "node:assert/strict";
import { coverRect, hasDrawnPage, isBoxCovered, isUnderPage, openOverlays, pageClickable, pageDrawn, resetCoverStateForTest, watchCover } from "./cover.ts";

test("cover distinguishes registration from clear until overlapping child webview hides", () => {
  resetCoverStateForTest();
  const pageBox = { left: 500, top: 0, right: 1000, bottom: 700 };
  const floatingOverPage = { left: 460, top: 120, right: 700, bottom: 200 };
  const floatingAway = { left: 10, top: 10, right: 200, bottom: 80 };

  let notifications = 0;
  const unwatch = watchCover(() => {
    notifications += 1;
  });

  assert.equal(hasDrawnPage(), false);
  pageDrawn("tab-1", () => pageBox);
  assert.equal(hasDrawnPage(), true);
  assert.equal(pageClickable("tab-1"), true);
  assert.equal(isBoxCovered(pageBox), false);
  assert.equal(isUnderPage(floatingAway), false);

  // Registering an overlapping floating surface (keys=false, like InfoTip/.enc-pop/.vw-cap)
  // immediately marks the page covered, keeps openOverlays at 0, and stays not-clear while the page is drawn.
  const withdraw = coverRect(floatingOverPage, false);
  assert.equal(isBoxCovered(pageBox), true);
  assert.equal(pageClickable("tab-1"), false);
  assert.equal(openOverlays(), 0);
  assert.equal(isUnderPage(floatingOverPage), true, "surface must wait while webview is still drawn");

  // Once BrowserView replaces the native webview with its still and reports pageDrawn(key, null),
  // the surface becomes clear and watchers are notified.
  const beforeHide = notifications;
  pageDrawn("tab-1", null);
  assert.ok(notifications > beforeHide);
  assert.equal(hasDrawnPage(), false);
  assert.equal(isUnderPage(floatingOverPage), false, "surface is clear once webview is hidden");

  // Withdrawing the cover clears the page coverage; duplicate withdraw is idempotent.
  withdraw();
  withdraw();
  assert.equal(isBoxCovered(pageBox), false);

  // Growing a floating surface at the same anchor (register new before withdrawing old) never drops coverage.
  pageDrawn("tab-2", () => pageBox);
  const smallBar = { left: 300, top: 120, right: 480, bottom: 160 };
  const wideStatus = { left: 260, top: 120, right: 540, bottom: 160 };
  const w1 = coverRect(smallBar, false);
  assert.equal(isBoxCovered(pageBox), false);
  const w2 = coverRect(wideStatus, false);
  w1();
  assert.equal(isBoxCovered(pageBox), true, "expanded bar covers adjacent page webview");
  assert.equal(isUnderPage(wideStatus), true, "expanded bar waits until adjacent webview hides");
  w2();
  assert.equal(isBoxCovered(pageBox), false);

  // Modal cover (keys=true) increments openOverlays until withdrawn.
  const withdrawModal = coverRect(floatingAway, true);
  assert.equal(openOverlays(), 1);
  assert.equal(isUnderPage(floatingAway), false);
  withdrawModal();
  assert.equal(openOverlays(), 0);

  unwatch();
  resetCoverStateForTest();
});
