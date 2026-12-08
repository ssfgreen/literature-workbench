// `lit screening scores import`: draft scores land on screening records and never change a decision.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { setupRepo } from "./helpers/repo.ts";

const dir = setupRepo();
const rec = (id: string, extra: Record<string, unknown> = {}) => ({
  id,
  title: `Title of ${id}`,
  run_id: "run-1",
  stage: "title_abstract",
  decision: "maybe",
  decided_by: "agent_draft",
  date: "2026-12-01",
  abstract: "An abstract.",
  ...extra,
});
const logFile = path.join(dir, "data/screening_log.jsonl");
fs.writeFileSync(
  logFile,
  [rec("scr-a"), rec("scr-b", { decision: "exclude", reason: "off_topic", rationale: "keyword pre-screen" }), rec("scr-c", { decision: "include", decided_by: "human_verified" }), rec("scr-d")]
    .map((r) => JSON.stringify(r))
    .join("\n") + "\n"
);
const score = (id: string, extra: Record<string, unknown> = {}) => ({
  id,
  about: "What it is about.",
  work_kind: "empirical",
  lenses: ["hci"],
  human_thinking: 2,
  model_behaviour: 1,
  lineage_role: 0,
  setting_closeness: 3,
  proximity: 6,
  counter_evidence: false,
  different_sense: false,
  cannot_judge: false,
  include: 1,
  ...extra,
});
const scoresFile = path.join(dir, "scores.jsonl");
fs.writeFileSync(
  scoresFile,
  [score("scr-a"), score("scr-b", { proximity: 8, counter_evidence: true }), score("scr-c", { include: 0, proximity: 1 }), score("scr-zzz"), score("scr-d", { proximity: 11 }), "not json"]
    .map((r) => (typeof r === "string" ? r : JSON.stringify(r)))
    .join("\n") + "\n"
);

const { importAgentScreens, agentScreenStatus, buildScreeningScores } = await import("../src/agentScreen.ts");
const run = { run_id: "haiku-test", model: "haiku", prompt: "v5", date: "2026-12-03" };
const readLog = () => fs.readFileSync(logFile, "utf8").trim().split("\n").map((l) => JSON.parse(l));

test("a dry run reports and writes nothing", () => {
  const before = fs.readFileSync(logFile, "utf8");
  const r = importAgentScreens(scoresFile, run, { dryRun: true });
  assert.equal(r.written, 3);
  assert.equal(fs.readFileSync(logFile, "utf8"), before);
});

test("scores are stored as agent_draft and decisions are untouched", () => {
  const r = importAgentScreens(scoresFile, run);
  assert.equal(r.rows, 6);
  assert.equal(r.written, 3);
  assert.deepEqual(r.unknown_ids, ["scr-zzz"]);
  assert.deepEqual(r.invalid.map((i) => i.id), ["scr-d", ""]);
  const log = readLog();
  const [a, b, c, d] = log;
  assert.equal(a.agent_screen.provenance, "agent_draft");
  assert.equal(a.agent_screen.run_id, "haiku-test");
  assert.equal(a.agent_screen.proximity, 6);
  assert.equal(a.agent_screen.counter_evidence, undefined);
  assert.equal(b.agent_screen.counter_evidence, true);
  // The model would look at scr-b and not at scr-c; neither outcome moves.
  assert.equal(b.decision, "exclude");
  assert.equal(b.reason, "off_topic");
  assert.equal(b.rationale, "keyword pre-screen");
  assert.equal(b.decided_by, "agent_draft");
  assert.equal(c.decision, "include");
  assert.equal(c.decided_by, "human_verified");
  assert.equal(d.agent_screen, undefined);
});

test("importing the same file again changes nothing; a new run replaces the score", () => {
  const again = importAgentScreens(scoresFile, run);
  assert.equal(again.written, 0);
  assert.equal(again.unchanged, 3);
  const next = importAgentScreens(scoresFile, { ...run, run_id: "haiku-test-2" });
  assert.equal(next.replaced, 3);
  assert.equal(readLog()[0].agent_screen.run_id, "haiku-test-2");
});

test("status and the viewer rows cover the scored records", () => {
  const st = agentScreenStatus();
  assert.equal(st.records, 4);
  assert.equal(st.scored, 3);
  assert.equal(st.unscored, 1);
  assert.deepEqual(st.by_decision.exclude, { scored: 1, include: 1 });
  const out = buildScreeningScores();
  assert.equal(out.count, 3);
  assert.deepEqual(out.rows.map((r) => r.id), ["scr-b", "scr-a", "scr-c"]);
  assert.equal(out.rows[0].decision, "exclude");
  assert.equal("abstract" in out.rows[0], false);
  // What a whole run shares is said once, not on every row.
  const row = out.rows[0] as { agent_screen: Record<string, unknown> };
  assert.equal(row.agent_screen.run_id, "haiku-test-2");
  assert.equal("model" in row.agent_screen, false);
  assert.deepEqual(out.runs["haiku-test-2"], { provenance: "agent_draft", model: "haiku", prompt: "v5", scored_at: "2026-12-03", count: 3 });
});

test("prompt v7: second_wave_alignment and base_proximity are kept, checked, and set the floor", async () => {
  const { parseAgentScreen, alignmentFloor } = await import("../src/agentScreen.ts");
  const v7 = { run_id: "haiku-v7", model: "haiku", prompt: "v7", date: "2026-12-04" };
  const ok = parseAgentScreen(score("x", { proximity: 7, second_wave_alignment: 3, base_proximity: 6 }), v7);
  assert.equal(typeof ok, "object");
  assert.equal((ok as { second_wave_alignment?: number }).second_wave_alignment, 3);
  assert.equal((ok as { base_proximity?: number }).base_proximity, 6);
  assert.equal(parseAgentScreen(score("x", { second_wave_alignment: 4 }), v7), "second_wave_alignment is not an integer from 0 to 3");
  const old = parseAgentScreen(score("x"), v7) as unknown as Record<string, unknown>;
  assert.equal("second_wave_alignment" in old, false);
  assert.deepEqual([0, 1, 2, 3, undefined].map(alignmentFloor), [0, 0, 6, 7, 0]);
});
