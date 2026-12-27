import { test } from "node:test";
import assert from "node:assert/strict";
import { buildProjectTagTree, childLabel, inProject, primaryTag } from "../src/utils/projectTags.ts";

const items = [
  { projects: ["Thesis", "model training", "model behaviour"] },
  { projects: ["Thesis", "model behaviour"] },
  { projects: ["Thesis", "agent design"] },
  { projects: ["METR", "METR: capabilities"] },
  { projects: ["METR", "METR: uplift"] },
  { projects: ["NeurIPS2026", "benchmarks"] },
  { projects: ["NeurIPS2026", "benchmarks"] },
  { projects: ["NeurIPS2026"] },
  { projects: ["alignment", "Thesis"] },
  { projects: ["alignment"] },
  { projects: [] },
];

test("projects hold the tags their works carry", () => {
  const tree = buildProjectTagTree(items, ["thesis", "DIS2027"]);
  const byTag = new Map(tree.projects.map((p) => [p.tag, p]));
  assert.deepEqual([...byTag.keys()], ["alignment", "METR", "NeurIPS2026", "Thesis"]);
  assert.deepEqual(byTag.get("Thesis")!.children.map((c) => `${c.tag} ${c.count}`), ["agent design 1", "model behaviour 2", "model training 1"]);
  assert.equal(byTag.get("Thesis")!.count, 4, "config's lower-case thesis and the list's Thesis are one project");
  assert.deepEqual(byTag.get("METR")!.children.map((c) => c.tag), ["METR: capabilities", "METR: uplift"]);
  assert.deepEqual(byTag.get("NeurIPS2026")!.children.map((c) => c.tag), ["benchmarks"], "an unnamed list's tags sit inside it");
  assert.equal(byTag.get("alignment")!.children.length, 0, "a tag half in Thesis stays on its own");
  assert.ok(!byTag.has("DIS2027"), "a named project with no works is left out");
  assert.equal(tree.untagged, 1);
});

test("a work's section is its first tag inside the project", () => {
  const tree = buildProjectTagTree(items, ["Thesis"]);
  assert.equal(primaryTag(items[0].projects, tree, "thesis"), "model training");
  assert.equal(primaryTag(items[8].projects, tree, "Thesis"), null);
  assert.equal(primaryTag(items[3].projects, tree, null), "METR");
  assert.equal(childLabel("METR: uplift", "METR"), "uplift");
  assert.equal(childLabel("model training", "Thesis"), "model training");
});

test("a catch-all tag on every work does not swallow the projects' tags", () => {
  const its = [
    { projects: ["reading", "Thesis", "model training"] },
    { projects: ["reading", "Thesis", "model training"] },
    { projects: ["reading", "NeurIPS2026"] },
    { projects: ["reading", "NeurIPS2026"] },
    { projects: ["reading"] },
  ];
  const tree = buildProjectTagTree(its, ["Thesis", "reading", "core"]);
  const byTag = new Map(tree.projects.map((p) => [p.tag, p]));
  assert.deepEqual(byTag.get("Thesis")!.children.map((c) => c.tag), ["model training"]);
  assert.equal(byTag.get("reading")!.children.length, 0);
  assert.ok(byTag.has("NeurIPS2026"));
});

test("a 'P: x' tag alone still puts its work in project P", () => {
  const its = [{ projects: ["METR: capabilities"] }, { projects: ["METR: uplift"] }];
  const tree = buildProjectTagTree(its);
  assert.equal(tree.projects.length, 1);
  assert.equal(tree.projects[0].tag, "METR");
  assert.equal(tree.projects[0].count, 2);
  assert.ok(inProject(its[0].projects, tree, "METR"));
});

test("a seed tag named inside a project sits under it, not beside it", () => {
  const items = [{ projects: ["DIS2027", "DIS2027: Paper 1"] }, { projects: ["DIS2027: Paper 2"] }];
  const tree = buildProjectTagTree(items, ["DIS2027", "DIS2027: Paper 1", "DIS2027: Paper 2"]);
  assert.deepEqual(tree.projects.map((p) => [p.tag, p.count, p.children.map((c) => c.tag)]), [["DIS2027", 2, ["DIS2027: Paper 1", "DIS2027: Paper 2"]]]);
});
