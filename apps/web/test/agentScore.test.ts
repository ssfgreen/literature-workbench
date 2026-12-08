// Agent score accessors, sort and filter logic (src/utils/agentScore.ts). No browser.
import { test } from "node:test";
import assert from "node:assert/strict";
import { agentScreenOf, isAdmitted, type AgentScreen } from "../src/types.ts";
import {
  EMPTY_AGENT_FILTERS,
  compareByAgentKey,
  countAgentFilters,
  describeScore,
  isFoundation,
  matchesAgentFilters,
  nextCriterionLevel,
  parseAgentFilters,
  provenanceOf,
  proximityAnchor,
  proximityTier,
  type AgentFilters,
} from "../src/utils/agentScore.ts";

const score = (o: Partial<AgentScreen> = {}): AgentScreen => ({
  proximity: 5,
  include: 1,
  human_thinking: 1,
  model_behaviour: 1,
  lineage_role: 1,
  setting_closeness: 1,
  work_kind: "empirical_study",
  about: "x",
  ...o,
});
const f = (o: Partial<AgentFilters>): AgentFilters => ({ ...EMPTY_AGENT_FILTERS, ...o });

test("agentScreenOf reads the library field first, then the candidate", () => {
  const a = score({ proximity: 7 });
  const b = score({ proximity: 2 });
  assert.equal(agentScreenOf({ agent_screen: a, candidate: { agent_screen: b } }), a);
  assert.equal(agentScreenOf({ candidate: { agent_screen: b } }), b);
  assert.equal(agentScreenOf({}), null);
  assert.equal(agentScreenOf({ agent_screen: null, candidate: {} }), null);
});

test("isAdmitted treats a missing admission as admitted", () => {
  assert.equal(isAdmitted({}), true);
  assert.equal(isAdmitted({ candidate: {} }), true);
  assert.equal(isAdmitted({ candidate: { admission: { admitted: false, rule: "r" } } }), false);
  assert.equal(isAdmitted({ candidate: { admission: { admitted: true, rule: "r" } } }), true);
});

test("matchesAgentFilters: each control", () => {
  const s = score({ proximity: 6, human_thinking: 2, work_kind: "system_or_design", counter_evidence: true });
  assert.ok(matchesAgentFilters(s, EMPTY_AGENT_FILTERS));
  assert.ok(matchesAgentFilters(s, f({ minProximity: 6 })));
  assert.ok(!matchesAgentFilters(s, f({ minProximity: 8 })));
  assert.ok(matchesAgentFilters(s, f({ crit: { H: 2, M: 0, L: 0, S: 0 } })));
  assert.ok(!matchesAgentFilters(s, f({ crit: { H: 3, M: 0, L: 0, S: 0 } })));
  assert.ok(!matchesAgentFilters(s, f({ crit: { H: 0, M: 2, L: 0, S: 0 } })));
  assert.ok(matchesAgentFilters(s, f({ kinds: ["system_or_design", "other"] })));
  assert.ok(!matchesAgentFilters(s, f({ kinds: ["empirical_study"] })));
  assert.ok(matchesAgentFilters(s, f({ ceOnly: true })));
  assert.ok(!matchesAgentFilters(score(), f({ ceOnly: true })));
  assert.ok(!matchesAgentFilters(score({ different_sense: true }), f({ hideDifferentSense: true })));
  assert.ok(!matchesAgentFilters(score({ cannot_judge: true }), f({ hideCannotJudge: true })));
  assert.ok(matchesAgentFilters(score({ cannot_judge: true }), f({ hideDifferentSense: true })));
  assert.ok(!matchesAgentFilters(score({ include: 0 }), f({ suggestedOnly: true })));
});

test("foundations: lineage role 3 is a must read, and the filter ignores the proximity minimum", () => {
  assert.ok(isFoundation(score({ lineage_role: 3, proximity: 4 })));
  assert.ok(!isFoundation(score({ lineage_role: 2, proximity: 8 })));
  assert.ok(!isFoundation(null));
  assert.match(describeScore(score({ lineage_role: 3 })), /foundation, must read/);
  assert.ok(matchesAgentFilters(score({ lineage_role: 3, proximity: 3 }), f({ foundationsOnly: true, minProximity: 6 })));
  assert.ok(!matchesAgentFilters(score({ lineage_role: 2, proximity: 8 }), f({ foundationsOnly: true })));
  assert.ok(!matchesAgentFilters(score({ lineage_role: 3, different_sense: true }), f({ foundationsOnly: true, hideDifferentSense: true })));
  assert.ok(!matchesAgentFilters(null, f({ foundationsOnly: true })));
  assert.equal(countAgentFilters(f({ foundationsOnly: true })), 1);
  assert.equal(parseAgentFilters({ foundationsOnly: true }).foundationsOnly, true);
});

test("matchesAgentFilters: unscored works pass only with no agent filter set", () => {
  assert.ok(matchesAgentFilters(null, EMPTY_AGENT_FILTERS));
  assert.ok(!matchesAgentFilters(null, f({ minProximity: 2 })));
  assert.ok(!matchesAgentFilters(null, f({ kinds: ["other"] })));
  assert.ok(!matchesAgentFilters(null, f({ hideCannotJudge: true })));
});

test("compareByAgentKey: proximity, ties, unscored last", () => {
  const items = [
    { name: "unscored-high-rel", score: null, relevance: 99 },
    { name: "p5-rel10", score: score({ proximity: 5 }), relevance: 10 },
    { name: "p8", score: score({ proximity: 8 }), relevance: 1 },
    { name: "p5-rel40", score: score({ proximity: 5 }), relevance: 40 },
    { name: "unscored-low-rel", score: null, relevance: 3 },
  ];
  const byP = [...items].sort((a, b) => compareByAgentKey(a, b, "P")).map((x) => x.name);
  assert.deepEqual(byP, ["p8", "p5-rel40", "p5-rel10", "unscored-high-rel", "unscored-low-rel"]);

  const crit = [
    { name: "h1-p9", score: score({ human_thinking: 1, proximity: 9 }), relevance: 0 },
    { name: "h3-p2", score: score({ human_thinking: 3, proximity: 2 }), relevance: 0 },
    { name: "h3-p4", score: score({ human_thinking: 3, proximity: 4 }), relevance: 0 },
    { name: "none", score: null, relevance: 100 },
  ];
  const byH = [...crit].sort((a, b) => compareByAgentKey(a, b, "H")).map((x) => x.name);
  assert.deepEqual(byH, ["h3-p4", "h3-p2", "h1-p9", "none"]);
});

test("filter helpers: counting, cycling, parsing", () => {
  assert.equal(countAgentFilters(EMPTY_AGENT_FILTERS), 0);
  assert.equal(countAgentFilters(f({ minProximity: 4, crit: { H: 1, M: 2, L: 0, S: 0 }, ceOnly: true })), 4);
  assert.deepEqual([0, 1, 2, 3].map(nextCriterionLevel), [1, 2, 3, 0]);
  const parsed = parseAgentFilters({ minProximity: "6", kinds: ["other", "nonsense"], crit: { H: 9 }, ceOnly: "yes" });
  assert.equal(parsed.minProximity, 6);
  assert.deepEqual(parsed.kinds, ["other"]);
  assert.equal(parsed.crit.H, 3);
  assert.equal(parsed.ceOnly, false);
  assert.deepEqual(parseAgentFilters(null), EMPTY_AGENT_FILTERS);
});

test("words: anchors, provenance and size tiers", () => {
  assert.equal(proximityAnchor(6), "direct evidence or method");
  assert.equal(proximityAnchor(5), "between foundation the thesis builds on and direct evidence or method");
  assert.equal(provenanceOf(score({ run_id: "haiku-v5-20261203" })), "Haiku, prompt v5, scored 3 Dec 2026 from title and abstract.");
  assert.equal(proximityTier(null), 0);
  assert.equal(proximityTier(score({ proximity: 0 })), 0);
  assert.equal(proximityTier(score({ proximity: 10 })), 9);
});
