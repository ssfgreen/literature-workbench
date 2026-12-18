// Markup in older abstracts is decoded as the data arrives (src/utils/tidyText.ts). No browser.
import { test } from "node:test";
import assert from "node:assert/strict";
import { tidyPayload } from "../src/utils/tidyText.ts";

test("abstracts and titles lose their MathJax codes; untouched payloads are kept as they are", () => {
  const node = { id: "a", title: "Mind$\\unicode{x2013}$tools", abstract: "metacognition$\\unicode{x2013}$the ability" };
  const p = { nodes: [node, { id: "b", title: "Plain", abstract: "Plain text." }] } as never;
  const out = tidyPayload(p) as unknown as { nodes: { title: string; abstract?: string }[] };
  assert.equal(out.nodes[0].title, "Mind\u2013tools");
  assert.equal(out.nodes[0].abstract, "metacognition\u2013the ability");
  assert.equal(out.nodes[1], (p as unknown as { nodes: unknown[] }).nodes[1]);
  const plain = { nodes: [{ id: "b", title: "Plain" }] } as never;
  assert.equal(tidyPayload(plain), plain);
  assert.equal(tidyPayload(null), null);
});
