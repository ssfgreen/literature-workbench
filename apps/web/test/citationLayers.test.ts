import { test } from "node:test";
import assert from "node:assert/strict";
import type { GraphEdge } from "../src/types.ts";
import {
  DEFAULT_CITATION_LAYERS,
  citationLayerCounts,
  citationLayerOf,
  focusSetsOf,
  graphIndexOf,
  visibleFocusOf,
} from "../src/utils/graphIndex.ts";

const cites = (source_id: string, target_id: string): GraphEdge => ({ source_id, target_id, edge_type: "cites", origin: "test" });

// S cites A, A cites B (follow-on ancestor). C cites S, D cites C (follow-on descendant). A cites C too.
const edges = [cites("S", "A"), cites("A", "B"), cites("C", "S"), cites("D", "C"), cites("A", "C")];
const index = graphIndexOf(edges);
const direct = focusSetsOf(index, edges, "S", 1);
const full = focusSetsOf(index, edges, "S");

test("direct is the one hop set, full adds the second hop", () => {
  assert.deepEqual([...direct.ancestors].sort(), ["A"]);
  assert.deepEqual([...direct.descendants].sort(), ["C"]);
  assert.deepEqual([...full.ancestors].sort(), ["A", "B", "C"]);
  assert.deepEqual([...full.descendants].sort(), ["A", "C", "D"]);
});

test("counts do not double count works reached both ways or at both hops", () => {
  assert.deepEqual(citationLayerCounts(direct, full), { direct: 2, followOn: 2 });
});

test("visible focus follows the toggles", () => {
  assert.equal(visibleFocusOf(direct, full, { direct: true, followOn: false }), direct);
  assert.equal(visibleFocusOf(direct, full, { direct: true, followOn: true }), full);
  const far = visibleFocusOf(direct, full, { direct: false, followOn: true });
  assert.deepEqual([...far.ancestors].sort(), ["B"]);
  assert.deepEqual([...far.descendants].sort(), ["D"]);
  const none = visibleFocusOf(direct, full, { direct: false, followOn: false });
  assert.equal(none.ancestors.size + none.descendants.size, 0);
});

test("the default shows direct citations only", () => {
  assert.deepEqual(DEFAULT_CITATION_LAYERS, { direct: true, followOn: false });
});

test("a link between two direct works is direct; one leaving them is follow-on; one beyond them is neither", () => {
  assert.equal(citationLayerOf("S", "A", "S", direct), "direct");
  assert.equal(citationLayerOf("A", "C", "S", direct), "direct");
  assert.equal(citationLayerOf("A", "B", "S", direct), "followOn");
  assert.equal(citationLayerOf("D", "C", "S", direct), "followOn");
  assert.equal(citationLayerOf("B", "D", "S", direct), null);
});
