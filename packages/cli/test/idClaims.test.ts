import { test } from "node:test";
import assert from "node:assert/strict";
import { IdClaims } from "@lit-workbench/core/idClaims";
import type { Paper } from "@lit-workbench/core/schema";

const paper = (id: string, over: Partial<Paper> = {}): Paper => ({ id, title: id, authors: [], ...over }) as Paper;

// The case that happened: a preprint (ELEPHANT) and a different published paper (Science) by the same
// authors, merged by OpenAlex and Semantic Scholar, so a hit for the preprint carries the Science DOI.
const science = paper("cheng2026sycophantic", { doi: "10.1126/science.aec8352", openalex_id: "W7140705274" });
const elephant = paper("cheng2025elephant", { arxiv_id: "2505.13995" });

test("a hit carrying another record's DOI or id is refused and logged", () => {
  const claims = new IdClaims([science, elephant]);
  const lines: string[] = [];
  const hit = { doi: "10.1126/SCIENCE.AEC8352", arxiv_id: "2505.13995", s2_id: "a2e2" };
  assert.deepEqual(claims.conflictOf(elephant, hit), { field: "doi", value: hit.doi, owners: ["cheng2026sycophantic"] });
  assert.equal(claims.allow(elephant, hit, "s2-enrich", (l) => lines.push(l)), false);
  assert.match(lines[0], /skipped hit for cheng2025elephant: doi .* already belongs to cheng2026sycophantic/);
  assert.equal(claims.allow(elephant, { openalex_id: "https://openalex.org/w7140705274" }, "openalex", () => {}), false);
});

test("a hit with only the record's own or unclaimed ids is allowed", () => {
  const claims = new IdClaims([science, elephant]);
  assert.equal(claims.allow(elephant, { arxiv_id: "2505.13995v2", s2_id: "a2e2" }, "x", () => assert.fail()), true);
  assert.equal(claims.allow(science, { doi: "10.1126/science.aec8352", openalex_id: "W7140705274" }, "x", () => assert.fail()), true);
  assert.equal(claims.allow(elephant, {}, "x", () => assert.fail()), true);
});

test("ids filled during a run are claimed once recorded", () => {
  const a = paper("a");
  const b = paper("b");
  const claims = new IdClaims([a, b]);
  assert.equal(claims.allow(a, { s2_id: "S1" }, "x", () => {}), true);
  a.s2_id = "S1";
  claims.record(a);
  assert.equal(claims.allow(b, { s2_id: "s1" }, "x", () => {}), false);
});

test("an existing shared DOI is not a new conflict for either holder", () => {
  const a = paper("a", { doi: "10.1/x" });
  const b = paper("b", { doi: "10.1/x" });
  const claims = new IdClaims([a, b]);
  assert.equal(claims.conflictOf(a, { doi: "10.1/x" }), null);
  assert.deepEqual(claims.ownersOf("doi", "https://doi.org/10.1/X"), ["a", "b"]);
});
