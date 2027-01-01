// Tests for src/utils/scrubMarks.ts: the sections' names beside the scrub handle.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spreadMarks } from "../src/utils/scrubMarks.ts";

test("names with room between them stay at their own places", () => {
  assert.deepEqual(spreadMarks([0, 100, 250], 26, 400), [0, 100, 250]);
  assert.deepEqual(spreadMarks([], 26, 400), []);
});

test("names too close together move apart, in order and on the track", () => {
  assert.deepEqual(spreadMarks([0, 10, 200], 26, 400), [0, 26, 200]);
  // The closing parts of a paper, all at its end.
  assert.deepEqual(spreadMarks([100, 395, 398, 400], 26, 400), [100, 348, 374, 400]);
});

test("when they do not all fit, the closest to the one before goes, and the rest stay apart", () => {
  assert.deepEqual(spreadMarks([0, 40, 45, 100], 50, 100), [0, 50, null, 100]);
  const many = spreadMarks(Array.from({ length: 60 }, (_, i) => i * 5), 26, 300).filter((y) => y !== null);
  assert.equal(many.length, 12);
  for (let i = 1; i < many.length; i++) assert.ok(many[i] - many[i - 1] >= 26);
  assert.ok(many[0] >= 0 && many[many.length - 1] <= 300);
});
