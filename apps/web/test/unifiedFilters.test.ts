// The shared filter set (src/utils/unifiedFilters.ts). No browser.
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  EMPTY_UNIFIED_FILTERS,
  clearUnifiedFilters,
  countUnifiedFilters,
  matchesUnifiedFilters,
  parseUnifiedFilters,
  type UnifiedFilters,
} from "../src/utils/unifiedFilters.ts";
import type { PaperNode } from "../src/types.ts";

const node = (over: Partial<PaperNode> = {}): PaperNode =>
  ({
    id: "w1",
    title: "A study",
    authors: ["A. Author"],
    venue: "CHI Conference on Human Factors in Computing Systems",
    discipline: "HCI",
    tags: [],
    keywords: ["Trust", "reliance"],
    lenses: [{ lens_id: "hci-offloading-reliance", inferred: true }],
    markdown_path: undefined,
    zotero_status: "in_zotero_pdf",
    agent_screen: { proximity: 6, include: 1, work_kind: "empirical_study", human_thinking: 2, model_behaviour: 1, lineage_role: 0, setting_closeness: 1 },
    ...over,
  }) as unknown as PaperNode;

const withF = (over: Partial<UnifiedFilters>): UnifiedFilters => ({ ...EMPTY_UNIFIED_FILTERS, ...over });

test("no filters pass every work, and a missing work", () => {
  assert.equal(matchesUnifiedFilters(node(), EMPTY_UNIFIED_FILTERS, { view: "library" }), true);
  assert.equal(matchesUnifiedFilters(null, EMPTY_UNIFIED_FILTERS, { view: "reading" }), true);
});

test("proximity, tier, discipline, lens and keywords combine with AND", () => {
  const f = withF({ agent: { ...EMPTY_UNIFIED_FILTERS.agent, minProximity: 6 }, tiers: ["1"], disciplines: ["HCI"], lenses: ["hci-offloading-reliance"], keywords: ["trust"] });
  assert.equal(matchesUnifiedFilters(node(), f, { view: "library" }), true);
  assert.equal(matchesUnifiedFilters(node({ discipline: "NLP" }), f, { view: "library" }), false);
  assert.equal(matchesUnifiedFilters(node(), { ...f, includeInferredLens: false }, { view: "library" }), false);
  assert.equal(matchesUnifiedFilters(node(), { ...f, keywords: ["memory"] }, { view: "library" }), false);
  assert.equal(matchesUnifiedFilters(null, f, { view: "reading" }), false);
});

test("an agent filter hides unscored works", () => {
  const f = withF({ agent: { ...EMPTY_UNIFIED_FILTERS.agent, kinds: ["empirical_study"] } });
  assert.equal(matchesUnifiedFilters(node({ agent_screen: null } as Partial<PaperNode>), f, { view: "graph" }), false);
});

test("a section the view does not show has no effect there", () => {
  const f = withF({ fullText: "ingested" });
  assert.equal(matchesUnifiedFilters(node(), f, { view: "library" }), false);
  assert.equal(matchesUnifiedFilters(node(), f, { view: "screening" }), true);
  assert.equal(countUnifiedFilters(f, "library"), 1);
  assert.equal(countUnifiedFilters(f, "triage"), 0);
  assert.equal(clearUnifiedFilters(f, "triage").fullText, "ingested");
  assert.equal(clearUnifiedFilters(f, "library").fullText, "all");
});

test("the reading list filter uses the ids passed in", () => {
  const f = withF({ onReadingList: true });
  assert.equal(matchesUnifiedFilters(node(), f, { view: "library", readingListIds: new Set(["w1"]) }), true);
  assert.equal(matchesUnifiedFilters(node(), f, { view: "library", readingListIds: new Set() }), false);
});

test("the reading list tag filter keeps works whose entry carries any chosen tag", () => {
  const tags = new Map([["w1", ["Core", "methods"]], ["w2", ["reading"]]]);
  const f = withF({ readingListTags: ["core", "background"] });
  assert.equal(matchesUnifiedFilters(node(), f, { view: "graph", readingListTags: tags }), true);
  assert.equal(matchesUnifiedFilters(node({ id: "w2" }), f, { view: "graph", readingListTags: tags }), false);
  assert.equal(matchesUnifiedFilters(node({ id: "w3" }), f, { view: "graph", readingListTags: tags }), false);
  assert.equal(matchesUnifiedFilters(node({ id: "w2" }), f, { view: "reading", readingListTags: tags }), true);
  assert.equal(countUnifiedFilters(f, "graph"), 1);
  assert.equal(countUnifiedFilters(f, "reading"), 0);
  assert.deepEqual(clearUnifiedFilters(f, "graph").readingListTags, []);
  assert.deepEqual(clearUnifiedFilters(f, "reading").readingListTags, ["core", "background"]);
  assert.deepEqual(parseUnifiedFilters({ readingListTags: [" Core ", "core", 3] }).readingListTags, ["core"]);
});

test("skip leaves a section out of one test", () => {
  const f = withF({ agent: { ...EMPTY_UNIFIED_FILTERS.agent, minProximity: 8 } });
  assert.equal(matchesUnifiedFilters(node(), f, { view: "graph" }), false);
  assert.equal(matchesUnifiedFilters(node(), f, { view: "graph", skip: ["proximity"] }), true);
});

test("parse ignores malformed values", () => {
  const f = parseUnifiedFilters({ tiers: ["1", "9"], disciplines: ["HCI", "Nope"], minRelevance: "30", fullText: "odd", keywords: [" Trust "], includeInferredLens: false });
  assert.deepEqual(f.tiers, ["1"]);
  assert.deepEqual(f.disciplines, ["HCI"]);
  assert.equal(f.minRelevance, 30);
  assert.equal(f.fullText, "all");
  assert.deepEqual(f.keywords, ["trust"]);
  assert.equal(f.includeInferredLens, false);
  assert.deepEqual(parseUnifiedFilters(null), EMPTY_UNIFIED_FILTERS);
});

test("filters survive a round trip through the URL", async () => {
  const { filtersToParams, filtersFromParams } = await import("../src/utils/unifiedFilters.ts");
  const f = withF({
    agent: { ...EMPTY_UNIFIED_FILTERS.agent, minProximity: 6, kinds: ["empirical_study"], crit: { H: 2, M: 0, L: 1, S: 0 }, suggestedOnly: true },
    tiers: ["1", "2"],
    disciplines: ["HCI"],
    minRelevance: 50,
    lenses: ["a", "b"],
    includeInferredLens: false,
    fullText: "ingested",
    onReadingList: true,
    readingListTags: ["reading", "core"],
    keywords: ["trust", "ai reliance"],
  });
  const sp = new URLSearchParams();
  filtersToParams(f, sp);
  const back = filtersFromParams(new URLSearchParams(sp.toString()));
  assert.deepEqual(back, { ...f, tiers: ["1", "2"], lenses: ["a", "b"], readingListTags: ["core", "reading"], keywords: ["ai reliance", "trust"] });
  assert.equal(filtersFromParams(new URLSearchParams("tab=library")), null);
  assert.equal(filtersFromParams(new URLSearchParams("tier12=1"))?.minRelevance, 30);
});
