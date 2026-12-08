// Pure helpers of the paper page (src/utils/extraction.ts). Run with `npm test`.
import { test } from "node:test";
import assert from "node:assert/strict";
import { asExtraction, claimsByKind, directionCounts, directionOf, groupTags, refLabel, type Extraction } from "../src/utils/extraction.ts";

const x: Extraction = {
  claims: [
    { cid: "c1", kind: "finding", subject: { type: "condition_group", id: "cff", text: null }, relation: "decreases", object: { type: "construct", id: "overreliance", text: null }, direction: "negative" },
    { cid: "c2", kind: "null_finding", subject: { type: "measure", id: "m1", text: null }, relation: "no_difference", object: null, direction: "positive" },
    { cid: "c3", kind: "argument", subject: { type: "free", id: null, text: "GenAI systems" }, relation: "requires", object: null, direction: "na" },
  ],
  quotes: [],
  measures: [{ measure_id: "m1", label: "Trust" }],
  studies: [{ study_id: "S1", condition_groups: [{ group_id: "cff", label: "Cognitive forcing functions", members: ["wait"] }] }],
};

test("a null finding or no-difference relation reads as null, whatever its direction field says", () => {
  assert.equal(directionOf(x.claims![1]), "null");
  assert.equal(directionOf(x.claims![0]), "negative");
  assert.deepEqual(directionCounts(x.claims!), { positive: 0, null: 1, negative: 1, na: 1 });
});

test("subjects and objects resolve to readable labels", () => {
  assert.equal(refLabel(x, x.claims![0].subject), "Cognitive forcing functions");
  assert.equal(refLabel(x, x.claims![0].object), "overreliance");
  assert.equal(refLabel(x, x.claims![1].subject), "Trust");
  assert.equal(refLabel(x, x.claims![2].subject), "GenAI systems");
});

test("claims group in reading order: findings, nulls, then arguments", () => {
  assert.deepEqual(claimsByKind(x.claims!).map((g) => g.kind), ["finding", "null_finding", "argument"]);
});

test("only a body with claims and quotes counts as a v3 extraction", () => {
  assert.ok(asExtraction(x));
  assert.equal(asExtraction({ text: "old prose" }), null);
  assert.equal(asExtraction("x"), null);
});

test("library tags split into topic, method, research questions, lists and status", () => {
  assert.deepEqual(groupTags(["overreliance", "method-user-study", "rq2", "list:reading", "correction-needed"]), [
    { label: "Topic", tags: ["overreliance"] },
    { label: "Method", tags: ["user-study"] },
    { label: "Research questions", tags: ["RQ2"] },
    { label: "Lists", tags: ["reading"] },
    { label: "Status", tags: ["correction-needed"] },
  ]);
});
