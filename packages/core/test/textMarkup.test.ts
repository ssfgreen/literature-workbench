// Markup left in abstracts and titles (src/textMarkup.ts).
import { test } from "node:test";
import assert from "node:assert/strict";
import { decodeTextMarkup } from "../src/textMarkup.ts";
import { cleanAbstract } from "../src/abstractPolicy.ts";

test("MathJax unicode codes become the character", () => {
  assert.equal(
    decodeTextMarkup("We argue that metacognition$\\unicode{x2013}$the ability to monitor one's thoughts$\\unicode{x2013}$matters"),
    "We argue that metacognition\u2013the ability to monitor one's thoughts\u2013matters"
  );
  assert.equal(decodeTextMarkup("a \\unicode{8212} b"), "a \u2014 b");
  assert.equal(decodeTextMarkup("bad $\\unicode{xD800}$ code"), "bad $\\unicode{xD800}$ code");
});

test("LaTeX symbols in inline maths become characters, real maths stays", () => {
  assert.equal(decodeTextMarkup("Cronbach's $\\alpha = 0.8$, $p \\leq .05$, $R^2$ and $\\chi^{2}$"), "Cronbach's \u03b1 = 0.8, p \u2264 .05, R\u00b2 and \u03c7\u00b2");
  assert.equal(decodeTextMarkup("over 10\\textendash 20 years"), "over 10\u201320 years");
  assert.equal(decodeTextMarkup("$\\frac{a}{b}$ stays"), "$\\frac{a}{b}$ stays");
  assert.equal(decodeTextMarkup("costs $5 and $10"), "costs $5 and $10");
  assert.equal(decodeTextMarkup("$N = 30$ people"), "$N = 30$ people");
});

test("HTML entities become characters", () => {
  assert.equal(decodeTextMarkup("Smith &amp; Jones &#8211; &#x2014; &mdash; &quot;x&quot; &unknown;"), 'Smith & Jones \u2013 \u2014 \u2014 "x" &unknown;');
});

test("cleanAbstract decodes markup as it stores an abstract", () => {
  assert.equal(cleanAbstract("<p>Abstract: Metacognition$\\unicode{x2013}$monitoring &amp; control</p>"), "Metacognition\u2013monitoring & control");
});
