import assert from "node:assert/strict";
import { test } from "node:test";
import { allTabs, open, single, type Doc } from "../layout/layout.ts";
import { firstUndismissed, libraryNeeds, liveDismissals, type LibraryUsage } from "./libraryData.ts";

const popout = { isMain: false, palette: false, groupPick: false, tagPick: false };
function enabled(docs: Doc[], usage: Partial<LibraryUsage> = {}) {
  const layout = docs.reduce((l, doc) => open(l, doc, "new"), single());
  const needs = libraryNeeds(allTabs(layout), { ...popout, ...usage });
  return Object.entries(needs)
    .flatMap(([key, on]) => (on ? [key] : []))
    .sort();
}

test("library queries follow the window and all its tabs, even background tabs", () => {
  assert.deepEqual(enabled([], { isMain: true }), ["articles", "desks", "feeds", "folders", "groups", "relevance", "sites", "tags"]);
  assert.deepEqual(enabled([{ kind: "settings" }]), []);
  assert.deepEqual(enabled([{ kind: "page", url: "https://example.test", saved: 5 }]), ["sites"]);
  assert.deepEqual(
    enabled([
      { kind: "reader", articleId: 2 },
      { kind: "pad", workbenchId: 8 },
    ]),
    ["desks", "groups", "sites"],
  );
  assert.deepEqual(enabled([{ kind: "research" }]), ["articles", "feeds", "folders", "groups", "tags"]);
  assert.deepEqual(enabled([{ kind: "feeds" }]), ["articles", "feeds", "folders"]);
  assert.deepEqual(enabled([{ kind: "import" }]), ["groups"]);
  assert.deepEqual(enabled([{ kind: "organize" }]), ["groups"]);
});

test("pop-out pickers and palette request only their own collections", () => {
  assert.deepEqual(enabled([], { groupPick: true }), ["groups"]);
  assert.deepEqual(enabled([], { tagPick: true }), ["tags"]);
  assert.deepEqual(enabled([], { palette: true }), ["articles", "feeds", "folders", "groups"]);
});

test("dismissals last only while the same source reports the same error", () => {
  const feeds = { id: "feeds", text: "offline" };
  const view = { id: "view", text: "offline" };
  const errors = [feeds, view];
  const dismissed = { feeds: "offline" };
  assert.equal(firstUndismissed(errors, {}), feeds);
  assert.equal(liveDismissals(dismissed, errors), dismissed);
  assert.equal(firstUndismissed(errors, dismissed), view);
  assert.equal(firstUndismissed(errors, { ...dismissed, view: "offline" }), null);
  assert.deepEqual(liveDismissals(dismissed, [{ ...feeds, text: "timeout" }]), {});
  const recovered = liveDismissals(dismissed, [view]);
  assert.deepEqual(recovered, {});
  assert.equal(firstUndismissed(errors, recovered), feeds);
});
