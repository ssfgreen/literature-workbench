// Screening admission (admission.ts), agent scores on catalogue works, and the graph drift check.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { paper, setupRepo, writePapers } from "./helpers/repo.ts";

const dir = setupRepo();
const { admit, loadAdmissionConfig, summariseAdmission, DEFAULT_ADMISSION } = await import("../src/admission.ts");
const { importAgentScreens } = await import("../src/agentScreen.ts");
const { checkGraph } = await import("../src/graphSync.ts");

const score = (proximity: number, extra: Record<string, unknown> = {}) => ({
  proximity,
  include: 0 as 0 | 1,
  human_thinking: 1,
  model_behaviour: 1,
  lineage_role: 0,
  setting_closeness: 1,
  provenance: "agent_draft" as const,
  run_id: "r",
  model: "haiku",
  prompt: "v5",
  scored_at: "2026-12-04",
  ...extra,
});
const rec = (id: string, extra: Record<string, unknown> = {}): any => ({
  id,
  title: `Title ${id}`,
  run_id: "run-1",
  stage: "title_abstract",
  decision: "maybe",
  decided_by: "agent_draft",
  date: "2026-12-01",
  ...extra,
});

test("the default rule admits proximity 4+, foundations, Zotero picks and unscored records", () => {
  const c = { ...DEFAULT_ADMISSION };
  assert.deepEqual(admit(rec("a", { agent_screen: score(4) }), c), { admitted: true, rule: "v5-proximity-ge-4", reason: "proximity 4" });
  assert.deepEqual(admit(rec("b", { agent_screen: score(2) }), c), { admitted: false, rule: "v5-proximity-ge-4", reason: "proximity 2 below 4" });
  assert.equal(admit(rec("c", { agent_screen: score(3, { include: 1, lineage_role: 2 }) }), c).admitted, true);
  assert.equal(admit(rec("d", { agent_screen: score(3, { include: 0, lineage_role: 3 }) }), c).admitted, false);
  assert.equal(admit(rec("e", { agent_screen: score(0), zotero_item_key: "ABC" }), c).reason, "Zotero pick");
  assert.equal(admit(rec("f"), c).reason, "not scored yet");
  assert.equal(admit(rec("g", { agent_screen: score(0), decided_by: "human_verified" }), c).admitted, true);
});

test("the rule is configurable and can be switched off", () => {
  fs.mkdirSync(path.join(dir, "research"), { recursive: true });
  const file = path.join(dir, "research/screening_admission.json");
  fs.writeFileSync(file, JSON.stringify({ min_proximity: 6, keep_zotero_picks: false }));
  const c = loadAdmissionConfig();
  assert.equal(c.min_proximity, 6);
  assert.equal(admit(rec("a", { agent_screen: score(5), zotero_item_key: "ABC" }), c).admitted, false);
  fs.writeFileSync(file, JSON.stringify({ enabled: false }));
  assert.equal(admit(rec("b", { agent_screen: score(0) }), loadAdmissionConfig()).admitted, true);
  fs.writeFileSync(file, JSON.stringify({ min_proximity: 12 }));
  assert.throws(() => loadAdmissionConfig());
  fs.rmSync(file);
});

test("summary counts admitted and held back candidates", () => {
  const s = summariseAdmission([rec("a", { agent_screen: score(7) }), rec("b", { agent_screen: score(1) }), rec("c")], { ...DEFAULT_ADMISSION }, { excluded: 5, needs_abstract: 2 });
  assert.deepEqual(s.counts, { admitted: 2, held_back: 1, excluded: 5, needs_abstract: 2 });
  assert.deepEqual(s.admitted_by, { proximity: 1, "not scored yet": 1 });
});

test("scores keyed by a catalogue work's id land on the work, and nothing else on it changes", () => {
  writePapers(dir, [paper("p1", { notes: "mine" }), paper("p2")]);
  fs.writeFileSync(path.join(dir, "data/screening_log.jsonl"), JSON.stringify(rec("scr-1")) + "\n");
  const f = path.join(dir, "paper-scores.jsonl");
  const line = (id: string, p: number) => JSON.stringify({ id, proximity: p, include: 1, human_thinking: 2, model_behaviour: 0, lineage_role: 1, setting_closeness: 2 });
  fs.writeFileSync(f, [line("p1", 6), line("scr-1", 3), line("nope", 1)].join("\n") + "\n");
  const r = importAgentScreens(f, { run_id: "haiku-v5-test", model: "haiku", prompt: "v5", date: "2026-12-04" });
  assert.equal(r.written, 2);
  assert.equal(r.papers_written, 1);
  assert.deepEqual(r.unknown_ids, ["nope"]);
  const papers = fs.readFileSync(path.join(dir, "data/papers.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l));
  const p1 = papers.find((p) => p.id === "p1");
  assert.equal(p1.agent_screen.proximity, 6);
  assert.equal(p1.agent_screen.provenance, "agent_draft");
  assert.equal(p1.notes, "mine");
  assert.equal(papers.find((p) => p.id === "p2").agent_screen, undefined);
});

test("graph check finds catalogue works and edges missing from graph.json", () => {
  writePapers(dir, [paper("p1"), paper("p2"), paper("p3")]);
  fs.writeFileSync(path.join(dir, "data/citations.jsonl"), JSON.stringify({ source_id: "p1", target_id: "p2", edge_type: "cites", origin: "openalex" }) + "\n");
  fs.writeFileSync(path.join(dir, "data/graph.json"), JSON.stringify({ nodes: [{ id: "p1" }, { id: "p2" }], pipeline: [{ stage: 3, in_graph: 2 }], edges: [] }));
  const c = checkGraph();
  assert.deepEqual(c.missing_from_graph, ["p3"]);
  assert.equal(c.edges_missing_from_graph, 1);
  assert.equal(c.without_edges, 1);
  assert.equal(c.included_count_behind, 1);
  assert.equal(c.in_sync, false);
});

test("export counts every library work in the graph, with or without an abstract", async () => {
  writePapers(dir, [paper("p1", { abstract: "x".repeat(200) }), paper("p2")]);
  fs.writeFileSync(path.join(dir, "data/citations.jsonl"), "");
  fs.writeFileSync(path.join(dir, "data/screening_log.jsonl"), "");
  const { exportUiGraph } = await import("../src/export.ts");
  exportUiGraph();
  const g = JSON.parse(fs.readFileSync(path.join(dir, "data/graph.json"), "utf8"));
  const stage3 = g.pipeline.find((p: { stage: number }) => p.stage === 3);
  assert.equal(stage3.count, 2);
  assert.equal(stage3.in_graph, 2);
  assert.equal(checkGraph().included_count_behind, 0);
});
