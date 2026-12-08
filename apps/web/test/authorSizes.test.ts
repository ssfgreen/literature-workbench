import test from "node:test";
import assert from "node:assert/strict";
import { SIZE_RADII, sizeScale } from "../src/components/graph/authorSizes.ts";

test("node sizes: seven steps between the least and most cited", () => {
  const s = sizeScale([15, 20, 30, 45, 60, 90, 129]);
  assert.equal(SIZE_RADII.length, 7);
  assert.equal(s.step(15), 0);
  assert.equal(s.step(129), 6);
  assert.equal(s.bounds.length, 7);
  assert.equal(s.bounds[0], 15);
  for (const b of s.bounds) assert.ok(b >= 15 && b <= 129);
  for (let i = 1; i < s.bounds.length; i++) assert.equal(s.step(s.bounds[i]), i);
  // Monotone: more citations never gives a smaller node.
  let last = 0;
  for (let c = 15; c <= 129; c++) {
    assert.ok(s.radius(c) >= last);
    last = s.radius(c);
  }
});

test("node sizes: one count shown gives one step", () => {
  const s = sizeScale([7, 7, 7]);
  assert.equal(s.bounds.length, 1);
  assert.equal(new Set([s.radius(7)]).size, 1);
});
