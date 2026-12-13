import { test } from "node:test";
import assert from "node:assert/strict";
import { DEFAULT, MAX_SIZE, MIN_SIZE, parseTypography } from "./typography.ts";

test("parseTypography: keeps each valid part, and falls back to the default for one missing, unknown or broken", () => {
  assert.deepEqual(parseTypography(null), DEFAULT);
  assert.deepEqual(parseTypography("not json"), DEFAULT);
  assert.deepEqual(parseTypography("null"), DEFAULT);
  assert.deepEqual(parseTypography(JSON.stringify({ theme: "sepia", font: "sans", size: 20, lineHeight: "wide", width: "narrow" })), {
    theme: "sepia",
    font: "sans",
    size: 20,
    lineHeight: "wide",
    width: "narrow",
  });
  assert.equal(parseTypography(JSON.stringify({ width: "full" })).width, "full");
  assert.equal(parseTypography(JSON.stringify({ lineHeight: "full" })).lineHeight, DEFAULT.lineHeight, "full is width-only");
  assert.deepEqual(parseTypography(JSON.stringify({ theme: "neon", font: "comic", lineHeight: 2, width: "huge" })), DEFAULT);
  assert.equal(parseTypography(JSON.stringify({ size: 99 })).size, MAX_SIZE, "clamped to the largest");
  assert.equal(parseTypography(JSON.stringify({ size: 3 })).size, MIN_SIZE, "clamped to the smallest");
  assert.equal(parseTypography(JSON.stringify({ size: 16.5 })).size, DEFAULT.size, "only whole pixels");
});
