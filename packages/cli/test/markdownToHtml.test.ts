import { test } from "node:test";
import assert from "node:assert/strict";
import { markdownToHtml } from "../src/markdownToHtml.ts";

test("paragraphs, emphasis, code and links", () => {
  assert.equal(markdownToHtml("Shows **very** few *studies*.\n\nA `gap` and [a link](https://example.org)."), '<p>Shows <strong>very</strong> few <em>studies</em>.</p>\n<p>A <code>gap</code> and <a href="https://example.org">a link</a>.</p>');
});

test("headings, lists, nested lists, quotes and rules", () => {
  assert.equal(markdownToHtml("## Aims"), "<h2>Aims</h2>");
  assert.equal(markdownToHtml("- one\n- two\n  - inner\n- three"), "<ul><li>one</li><li>two<ul><li>inner</li></ul></li><li>three</li></ul>");
  assert.equal(markdownToHtml("1. first\n2. second"), "<ol><li>first</li><li>second</li></ol>");
  assert.equal(markdownToHtml("> quoted"), "<blockquote><p>quoted</p></blockquote>");
  assert.equal(markdownToHtml("a\n\n---\n\nb"), "<p>a</p>\n<hr>\n<p>b</p>");
});

test("raw HTML and unsafe links are escaped, not passed through", () => {
  assert.equal(markdownToHtml("<script>x</script> & [bad](javascript:alert(1))"), "<p>&lt;script&gt;x&lt;/script&gt; &amp; [bad](javascript:alert(1))</p>");
});

test("maths and underscores inside words are kept as written", () => {
  assert.equal(markdownToHtml("$x_1 + y_2$ and snake_case_name"), "<p>$x_1 + y_2$ and snake_case_name</p>");
});
