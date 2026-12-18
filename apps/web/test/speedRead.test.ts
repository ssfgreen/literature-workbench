import assert from "node:assert/strict";
import { test } from "node:test";
import { clampDim, clampWpm, endsSentence, sentenceEnd, splitHyphens, focusIndex, peripheryRange, sentenceBack, speedWords, splitAtFocus, timeLeft, wordDelay } from "../src/utils/speedRead.ts";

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
  // The last word ends the abstract, so it waits as a sentence end does.
  assert.equal(timeLeft(w, 1, 600), 100 + 220);
});

test("back a sentence goes to the start of this one, or the one before when already there", () => {
  const w = speedWords("One two. Three four five six. Seven");
  assert.equal(sentenceBack(w, 6), 2);
  assert.equal(sentenceBack(w, 2), 0);
  assert.equal(sentenceBack(w, 5), 2);
});

test("hyphenated words split after the hyphen and keep their sentence", () => {
  assert.deepEqual(splitHyphens("peer-reviewed"), ["peer-", "reviewed"]);
  assert.deepEqual(splitHyphens("state-of-the-art"), ["state-", "of-", "the-", "art"]);
  assert.deepEqual(splitHyphens("-5"), ["-5"]);
  assert.deepEqual(splitHyphens("well-"), ["well-"]);
  const w = speedWords("A peer-reviewed study. Next one.\nNew para");
  assert.deepEqual(
    w.map((x) => [x.text, x.sentence, !!x.joined]),
    [
      ["A", 0, false],
      ["peer-", 0, false],
      ["reviewed", 0, true],
      ["study.", 0, false],
      ["Next", 1, false],
      ["one.", 1, false],
      ["New", 2, false],
      ["para", 2, false],
    ]
  );
  // A hyphen part is not a clause end, so it does not wait longer.
  assert.equal(wordDelay("peer-", 300), 200);
  assert.deepEqual(peripheryRange(w, 5, "sentence-around"), [4, 6]);
  assert.deepEqual(peripheryRange(w, 1, "paragraph-around"), [0, 6]);
});

test("the opacity of the text round the word stays within its range", () => {
  assert.equal(clampDim(0), 0.1);
  assert.equal(clampDim(0.95), 0.7);
  assert.equal(clampDim(0.456), 0.46);
  assert.equal(clampDim(Number.NaN), 0.3);
});

test("abbreviations and a stop before a lower-case word do not end a sentence", () => {
  const w = speedWords("See Fig. 3 e.g. this et al. say. A U.S. study. Done");
  assert.deepEqual([...new Set(w.map((x) => x.sentence))], [0, 1, 2]);
  assert.equal(endsSentence("e.g."), false);
  assert.equal(endsSentence("end.", "next"), false);
  assert.equal(endsSentence("end.", "Next"), true);
  assert.equal(sentenceEnd(w, w.findIndex((x) => x.text === "say.")), true);
  assert.equal(wordDelay("e.g.", 300), 200);
});

test("an accent stays with its letter", () => {
  assert.deepEqual(splitAtFocus("re\u0301sume\u0301".normalize("NFC")), ["ré", "s", "umé"]);
  assert.deepEqual(splitAtFocus("e\u0301tude"), ["e\u0301", "t", "ude"]);
  assert.equal(speedWords("re\u0301sume\u0301")[0].text, "résumé");
});
