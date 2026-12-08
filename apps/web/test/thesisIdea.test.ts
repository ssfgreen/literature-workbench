// The research idea tab: the placeholder seed, the save validation and the small Markdown reader. No database, no network.
import { test } from "node:test";
import assert from "node:assert/strict";
import { THESIS_IDEA_SEED } from "../api/_thesisIdeaSeed.js";
import { MAX_TEXT, cleanText } from "../api/_routes/thesis-idea.js";
import { parseBlocks, parseInline } from "../src/utils/miniMarkdown.ts";

test("the seed is a clean generic placeholder with no blockquote leftovers", () => {
  assert.ok(THESIS_IDEA_SEED.startsWith("# Working Research Idea"));
  assert.ok(THESIS_IDEA_SEED.includes("Describe your research question"));
  assert.ok(!/^>/m.test(THESIS_IDEA_SEED), "no blockquote markers left over");
});

test("cleanText trims trailing space, normalises line endings and refuses empty or huge text", () => {
  assert.equal(cleanText("a\r\nb  \n\n"), "a\nb");
  assert.equal(cleanText("   \n"), null);
  assert.equal(cleanText(42), null);
  assert.equal(cleanText("x".repeat(MAX_TEXT + 1)), null);
});

test("inline Markdown: bold with italic inside, italic, code", () => {
  assert.deepEqual(parseInline("a **b *c* d** `e` *f*"), [
    { kind: "text", text: "a " },
    { kind: "strong", children: [{ kind: "text", text: "b " }, { kind: "em", children: [{ kind: "text", text: "c" }] }, { kind: "text", text: " d" }] },
    { kind: "text", text: " " },
    { kind: "code", text: "e" },
    { kind: "text", text: " " },
    { kind: "em", children: [{ kind: "text", text: "f" }] },
  ]);
});

test("the seed parses into a heading and paragraph", () => {
  const blocks = parseBlocks(THESIS_IDEA_SEED);
  const kinds = blocks.map((b) => (b.kind === "list" ? (b.ordered ? "ol" : "ul") : b.kind));
  assert.deepEqual(kinds, ["heading", "paragraph"]);
});

test("headings, quoted lines and indented list continuations", () => {
  const blocks = parseBlocks("# Title\n> quoted\n\n- one\n  more\n- two\nafter");
  assert.equal(blocks[0].kind, "heading");
  assert.equal(blocks[1].kind, "paragraph");
  assert.equal(blocks[2].kind, "list");
  if (blocks[2].kind === "list") assert.equal(blocks[2].items.length, 2);
  assert.equal(blocks[3].kind, "paragraph");
});
