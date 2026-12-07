import { test } from "node:test";
import assert from "node:assert/strict";
import { MIN_INTERVAL_MAX, minIntervalOf, unitOf, wholeIn } from "./quizInterval.ts";

test("unitOf: the largest unit that divides evenly", () => {
  assert.equal(unitOf(1440), 1440);
  assert.equal(unitOf(2880), 1440);
  assert.equal(unitOf(120), 60);
  assert.equal(unitOf(90), 1);
  assert.equal(unitOf(1), 1);
});

test("unitOf: never throws on a fraction or a stray value", () => {
  assert.equal(unitOf(1.5), 1);
  assert.equal(unitOf(Number.NaN), 1);
  assert.equal(unitOf(-30), 1);
});

test("wholeIn: whole numbers in range only", () => {
  assert.equal(wholeIn("0", 0, 9999), 0);
  assert.equal(wholeIn("9999", 0, 9999), 9999);
  assert.equal(wholeIn("10000", 0, 9999), null);
  assert.equal(wholeIn("0", 1, 9999), null);
  for (const text of ["", " ", "1.5", "-1", "1e2", "+3", "abc"]) {
    assert.equal(wholeIn(text, 0, 9999), null, text);
  }
});

test("minIntervalOf: the count times the unit, within the backend's bounds", () => {
  assert.equal(minIntervalOf("1", 1440), 1440);
  assert.equal(minIntervalOf("30", 1440), MIN_INTERVAL_MAX);
  assert.equal(minIntervalOf("31", 1440), null);
  assert.equal(minIntervalOf("720", 60), MIN_INTERVAL_MAX);
  assert.equal(minIntervalOf("721", 60), null);
  assert.equal(minIntervalOf("1", 1), 1);
  assert.equal(minIntervalOf("0", 1), null);
});

test("minIntervalOf: a cleared or half-typed field saves nothing, so the unit stays", () => {
  assert.equal(minIntervalOf("", 60), null);
  assert.equal(minIntervalOf("1.5", 60), null);
  assert.equal(minIntervalOf("-2", 60), null);
});
