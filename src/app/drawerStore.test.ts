import { test } from "node:test";
import assert from "node:assert/strict";
import { NO_FACETS } from "../library/library.ts";
import { createDrawerStore } from "./drawerStore.ts";

test("drawerStore maintains stable snapshots, skips no-op notifications, and supports unsubscribe", () => {
  const store = createDrawerStore(true);
  let calls = 0;
  const unsub = store.subscribe(() => {
    calls += 1;
  });

  // No-op updates must not fire subscribers.
  store.getState().setCursor(null);
  store.getState().setGroup("none");
  store.getState().exitSearch();
  assert.equal(calls, 0);

  // Real transitions fire once per change.
  store.getState().setCursor(42);
  assert.equal(calls, 1);
  assert.equal(store.getState().cursor, 42);
  store.getState().setCursor(42);
  assert.equal(calls, 1, "setting the same cursor is a no-op");

  // Search mode & recent history deduplicate and cap at 5.
  store.getState().enterSearch();
  assert.equal(store.getState().searchRequest, "idle");
  assert.equal(store.getState().searchFocus, 1);
  for (const q of ["a", "b", "c", "d", "e", "f", "b"]) {
    store.getState().startSearch(q);
  }
  assert.deepEqual(store.getState().recentSearches, ["b", "f", "e", "d", "c"]);
  store.getState().setSearchKind("notes");
  assert.deepEqual(store.getState().searchRequest, { query: "b", kind: "notes" });

  // Unpinned overlay closes on leaveOverlay, pinned stays open.
  store.getState().setPinned(false);
  store.getState().showDrawer("items");
  assert.equal(store.getState().drawerOpen, true);
  store.getState().leaveOverlay();
  assert.equal(store.getState().drawerOpen, false);

  store.getState().setPinned(true);
  store.getState().showDrawer("items");
  store.getState().leaveOverlay();
  assert.equal(store.getState().drawerOpen, true);

  const countBeforeUnsub = calls;
  unsub();
  store.getState().setFacets({ ...NO_FACETS, state: ["unread"] });
  assert.equal(calls, countBeforeUnsub, "unsubscribed listener is not called");
});

test("drawerStore isolates pop-out instances from main-window stored workbench and recent searches", () => {
  const popout = createDrawerStore(false);
  assert.equal(popout.getState().isMain, false);
  assert.equal(popout.getState().activeWorkbench, null);
  assert.deepEqual(popout.getState().recentSearches, []);
  assert.deepEqual(popout.getState().facetsKept, NO_FACETS);
});
