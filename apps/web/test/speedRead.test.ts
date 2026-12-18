import assert from "node:assert/strict";
import { test } from "node:test";
import { clampWpm, focusIndex, peripheryRange, sentenceBack, speedWords, splitAtFocus, timeLeft, wordDelay } from "../src/utils/speedRead.ts";

test("the focus letter sits a little left of the middle, leading punctuation not counted", () => {
  assert.deepEqual(splitAtFocus("a"), ["", "a", ""]);
  assert.deepEqual(splitAtFocus("read"), ["r", "e", "ad"]);
  assert.deepEqual(splitAtFocus("offloading"), ["off", "l", "oading"]);
  assert.deepEqual(splitAtFocus("(metacognition)."), ["(met", "a", "cognition)."]);
  assert.deepEqual(splitAtFocus("“Why"), ["“W", "h", "y"]);
  assert.equal(focusIndex("—"), 0);
});

test("words keep their paragraph and line", () => {
  const w = speedWords("One two three.\n\nFour five", 9);
  assert.deepEqual(
    w.map((x) => [x.text, x.para, x.line]),
    [
      ["One", 0, 0],
      ["two", 0, 0],
      ["three.", 0, 1],
      ["Four", 1, 0],
      ["five", 1, 0],
    ]
  );
  assert.deepEqual(peripheryRange(w, 1, "line"), [0, 2]);
  assert.deepEqual(peripheryRange(w, 2, "paragraph"), [0, 3]);
  assert.deepEqual(peripheryRange(w, 4, "off"), [4, 4]);
});

test("words stay up for longer at the end of a sentence and when long", () => {
  assert.equal(wordDelay("the", 300), 200);
  assert.ok(wordDelay("end.", 300) > wordDelay("end,", 300));
  assert.ok(wordDelay("end,", 300) > wordDelay("end", 300));
  assert.ok(wordDelay("metacognitive", 300) > 200);
  assert.equal(clampWpm(5), 100);
  assert.equal(clampWpm(Number.NaN), 300);
  const w = speedWords("a b c");
  assert.equal(timeLeft(w, 1, 600), 200);
});

test("back a sentence goes to the start of this one, or the one before when already there", () => {
  const w = speedWords("One two. Three four five six. Seven");
  assert.equal(sentenceBack(w, 6), 2);
  assert.equal(sentenceBack(w, 2), 0);
  assert.equal(sentenceBack(w, 5), 2);
});
