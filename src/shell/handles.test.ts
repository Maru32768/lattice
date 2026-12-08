import { test } from "node:test";
import assert from "node:assert/strict";
import { createHandleRegistry } from "./handles.ts";

test("HandleRegistry registers, invokes, and safely cleans up Reader, UrlBar, and DrawerSearch handles", () => {
  const handles = createHandleRegistry();
  const events: string[] = [];

  const h1 = {
    saveWord: () => events.push("save1"),
    openGroupPicker: () => events.push("group1"),
  };
  const h2 = {
    saveWord: () => events.push("save2"),
    openGroupPicker: () => events.push("group2"),
  };

  const unsub1 = handles.registerReader(10, h1);
  handles.reader(10)?.saveWord();
  handles.reader(10)?.openGroupPicker();
  assert.deepEqual(events, ["save1", "group1"]);

  // Replacing a handle and running the older cleanup must not remove the newer handle (StrictMode / remount safety).
  const unsub2 = handles.registerReader(10, h2);
  unsub1();
  assert.equal(handles.reader(10), h2);
  handles.reader(10)?.saveWord();
  assert.deepEqual(events, ["save1", "group1", "save2"]);

  unsub2();
  assert.equal(handles.reader(10), undefined);

  // UrlBar handle invokes by tabId.
  const unsubUrl = handles.registerUrlBar(20, { focusAndSelect: () => events.push("url20") });
  handles.urlBar(20)?.focusAndSelect();
  assert.equal(events.at(-1), "url20");
  unsubUrl();
  assert.equal(handles.urlBar(20), undefined);

  // DrawerSearch focus requested before mount runs once as soon as the drawer search mounts.
  handles.focusDrawerSearch();
  let visible = false;
  const unsubSearch = handles.registerDrawerSearch({
    focusAndSelect: () => {
      if (!visible) {
        return false;
      }
      events.push("search");
      return true;
    },
  });
  assert.notEqual(events.at(-1), "search", "hidden drawer leaves focus pending");

  // Once unzoomed / visible, flushing focuses and clears the pending flag.
  visible = true;
  handles.flushDrawerSearchFocus();
  assert.equal(events.at(-1), "search");
  handles.flushDrawerSearchFocus();
  assert.equal(events.filter((e) => e === "search").length, 1, "flushing again after focus landed is a no-op");

  // Once mounted and visible, focusDrawerSearch runs immediately.
  handles.focusDrawerSearch();
  assert.deepEqual(events.slice(-2), ["search", "search"]);
  unsubSearch();
});
