import { test } from "node:test";
import assert from "node:assert/strict";
import { notesPlain, simplerNote, unescaped } from "../src/utils/notesText.ts";

test("notesPlain: Markdown marks drop away, the words stay", () => {
  assert.equal(notesPlain("## Key claim\n\n**Offloading** helps *only* when `x` is <u>low</u>.\n- one\n- two"), "Key claim Offloading helps only when x is low. one two");
  assert.equal(notesPlain("H<sub>2</sub>O and E = mc<sup>2</sup>"), "H2O and E = mc2");
  assert.equal(notesPlain("> quoted\n1. first"), "quoted first");
  assert.equal(notesPlain("plain note\nsecond line"), "plain note second line");
  assert.equal(notesPlain("costs 5 \\* 3"), "costs 5 * 3");
});

import { fromEditorMarkdown, toEditorMarkdown } from "../src/utils/notesText.ts";

test("toEditorMarkdown: a stray < is literal, the kept tags and code are left alone", () => {
  assert.equal(toEditorMarkdown("p < .05 and <b> and <br>"), "p \\< .05 and \\<b> and \\<br>");
  assert.equal(toEditorMarkdown("<u>under</u> H<sub>2</sub>O x<sup>2</sup>"), "<u>under</u> H<sub>2</sub>O x<sup>2</sup>");
  assert.equal(toEditorMarkdown("use `a<b` here"), "use `a<b` here");
  assert.equal(toEditorMarkdown("```\nif a < b\n```\nthen c < d"), "```\nif a < b\n```\nthen c \\< d");
  assert.equal(toEditorMarkdown("already \\< escaped"), "already \\< escaped");
});

test("fromEditorMarkdown: entities back to characters, escaped where Markdown needs it", () => {
  assert.equal(fromEditorMarkdown("x &lt; y &amp; z &gt; w"), "x \\< y & z > w");
  assert.equal(fromEditorMarkdown("`a &lt; b` and a &lt; b"), "`a &lt; b` and a \\< b");
  assert.equal(fromEditorMarkdown("&gt; not a quote"), "\\> not a quote");
});

test("fromEditorMarkdown: quote markers, typed entities and empty lines", () => {
  assert.equal(fromEditorMarkdown("- &gt;50% of participants\n> &gt; nested"), "- \\>50% of participants\n> \\> nested");
  assert.equal(fromEditorMarkdown("literal &amp;lt; and Taylor &amp; Francis"), "literal \\&lt; and Taylor & Francis");
  assert.equal(fromEditorMarkdown("text\n\n&nbsp;\n\n&nbsp;"), "text");
  assert.equal(fromEditorMarkdown("&nbsp;"), "");
});

test("notesPlain: escaped characters stay as they are", () => {
  assert.equal(notesPlain("task\\_load\\_index and x\\*y\\*z"), "task_load_index and x*y*z");
});

test("notesPlain: plain notes with _ or * inside words are left alone", () => {
  assert.equal(notesPlain("check NASA_TLX_raw and 2*3*4 effect"), "check NASA_TLX_raw and 2*3*4 effect");
  assert.equal(notesPlain("a **bold** and _soft_ word"), "a bold and soft word");
});

test("a note for the feed keeps its words and loses what the small reader does not know", () => {
  const md = "See [the rota](https://example.org/x), H<sub>2</sub>O, ~~not~~ and 5 \\* 3 \\* 2 **bold** \\<b>";
  assert.equal(unescaped(simplerNote(md)), "See the rota, H2O, not and 5 * 3 * 2 **bold** <b>");
  assert.ok(!simplerNote("\\*a\\*").includes("*"), "an escaped star is no emphasis");
});
