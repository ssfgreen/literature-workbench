import { test } from "node:test";
import assert from "node:assert/strict";
import { givesWay } from "../src/utils/staleDraft.ts";

test("an editor gives way to a note changed elsewhere only when it holds nothing of its own", () => {
  assert.equal(givesWay("Old ", "Old", "New", false), true);
  assert.equal(givesWay("Old", "Old", "New", true), false, "still to be saved, or its save failed");
  assert.equal(givesWay("Old. My unsaved paragraph", "Old.", "New", false), false, "a save failed earlier");
  assert.equal(givesWay("Old", "Old", "Old", false), false);
  assert.equal(givesWay("New", "Old", "New", false), false);
});
