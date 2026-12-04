import { test } from "node:test";
import assert from "node:assert/strict";
import { articleRef, scopeRef } from "./articleRef.ts";

test("articleRef: the article, one block, and a run of blocks", () => {
  assert.equal(articleRef(12), "lattice:article/12");
  assert.equal(articleRef(12, [345, 345]), "lattice:article/12#b345");
  assert.equal(articleRef(12, [345, 347]), "lattice:article/12#b345-b347");
});

test("scopeRef: the forms scope reads as group:ID, feed:ID and folder:ID", () => {
  assert.equal(scopeRef("group", 3), "lattice:group/3");
  assert.equal(scopeRef("feed", 12), "lattice:feed/12");
  assert.equal(scopeRef("folder", 2), "lattice:folder/2");
});
