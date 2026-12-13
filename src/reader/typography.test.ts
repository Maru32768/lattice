import { test } from "node:test";
import assert from "node:assert/strict";
import { DEFAULT, MAX_SIZE, MAX_WIDTH, MIN_SIZE, MIN_WIDTH, parseTypography } from "./typography.ts";

test("parseTypography: keeps each valid part, and falls back to the default for one missing, unknown or broken", () => {
  assert.deepEqual(parseTypography(null), DEFAULT);
  assert.deepEqual(parseTypography("not json"), DEFAULT);
  assert.deepEqual(parseTypography("null"), DEFAULT);
  assert.deepEqual(parseTypography(JSON.stringify({ theme: "sepia", font: "sans", size: 20, lineHeight: "wide", width: 7 })), {
    theme: "sepia",
    font: "sans",
    size: 20,
    lineHeight: "wide",
    width: 7,
  });
  assert.equal(parseTypography(JSON.stringify({ width: "narrow" })).width, 2);
  assert.equal(parseTypography(JSON.stringify({ width: "normal" })).width, 4);
  assert.equal(parseTypography(JSON.stringify({ width: "wide" })).width, 6);
  assert.equal(parseTypography(JSON.stringify({ width: "full" })).width, MAX_WIDTH);
  assert.equal(parseTypography(JSON.stringify({ width: "toString" })).width, DEFAULT.width);
  assert.equal(parseTypography(JSON.stringify({ lineHeight: "full" })).lineHeight, DEFAULT.lineHeight, "full is width-only");
  assert.deepEqual(parseTypography(JSON.stringify({ theme: "neon", font: "comic", lineHeight: 2, width: "huge" })), DEFAULT);
  assert.equal(parseTypography(JSON.stringify({ size: 99 })).size, MAX_SIZE, "clamped to the largest");
  assert.equal(parseTypography(JSON.stringify({ size: 3 })).size, MIN_SIZE, "clamped to the smallest");
  assert.equal(parseTypography(JSON.stringify({ size: 16.5 })).size, DEFAULT.size, "only whole pixels");
  assert.equal(parseTypography(JSON.stringify({ width: 99 })).width, MAX_WIDTH, "width clamped to max");
  assert.equal(parseTypography(JSON.stringify({ width: 0 })).width, MIN_WIDTH, "width clamped to min");
  assert.equal(parseTypography(JSON.stringify({ width: 4.5 })).width, DEFAULT.width, "width is whole steps");
});
