import { test } from "node:test";
import assert from "node:assert/strict";
import { MIN_INTERVAL_MAX, minIntervalOf, unitOf, wholeNumber } from "./quizInterval.ts";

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

test("wholeNumber: non-negative whole numbers only", () => {
  assert.equal(wholeNumber("0"), 0);
  assert.equal(wholeNumber("9999"), 9999);
  for (const text of ["", " ", "1.5", "-1", "1e2", "+3", "abc"]) {
    assert.equal(wholeNumber(text), null, text);
  }
});

test("minIntervalOf: multiplies valid whole numbers (out-of-range values pass through to backend validation)", () => {
  assert.equal(minIntervalOf("1", 1440), 1440);
  assert.equal(minIntervalOf("30", 1440), MIN_INTERVAL_MAX);
  assert.equal(minIntervalOf("31", 1440), 31 * 1440);
  assert.equal(minIntervalOf("720", 60), MIN_INTERVAL_MAX);
  assert.equal(minIntervalOf("1", 1), 1);
  assert.equal(minIntervalOf("0", 1), 0);
});

test("minIntervalOf: rejects blank, fractional, or signed input", () => {
  assert.equal(minIntervalOf("", 60), null);
  assert.equal(minIntervalOf("1.5", 60), null);
  assert.equal(minIntervalOf("-2", 60), null);
});
