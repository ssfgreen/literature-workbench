// Prints how a project's entries link to the catalogue in public/graph.json.
//
//   node scripts/project-match-report.mjs [project-id] [path/to/graph.json]
//
// Counts by rule and availability, every placeholder with its DOI or URL, every DOI carried by more than one node,
// and near misses (a placeholder whose title shares 60% or more of its words with a node's title) for a person to
// turn into OVERRIDES in scripts/build-project-seed.mjs.
import fs from "node:fs";
import path from "node:path";
import { resolveEntries, duplicateDois, availabilityOf, entryIdentifier, normaliseTitle } from "../src/utils/projectMatch.ts";

const root = path.resolve(path.dirname(new URL(import.meta.url).pathname), "..");
const projectId = process.argv[2] ?? "example-project";
const graphPath = process.argv[3] ?? path.join(root, "public/graph.json");

const seed = JSON.parse(fs.readFileSync(path.join(root, "public/projects", `${projectId}.json`), "utf8"));
const graph = JSON.parse(fs.readFileSync(graphPath, "utf8"));
const nodes = graph.nodes;
const links = resolveEntries(seed, nodes);

const tally = (f) => {
  const t = {};
  for (const e of seed.entries) {
    const k = f(e);
    t[k] = (t[k] ?? 0) + 1;
  }
  return t;
};
const fmt = (t) => Object.entries(t).map(([k, v]) => `${k} ${v}`).join(", ");

console.log(`${seed.title}: ${seed.entries.length} works, catalogue snapshot ${graph.generated_at ?? "unknown date"} (${nodes.length} works)`);
console.log(`Linked ${links.size}, placeholders ${seed.entries.length - links.size}`);
console.log(`By rule: ${fmt(tally((e) => links.get(e.id)?.how ?? "none"))}`);
console.log(`Availability: ${fmt(tally((e) => availabilityOf(links.get(e.id))))}`);
console.log(`Linked by stage: ${fmt(tally((e) => (links.has(e.id) ? `stage ${links.get(e.id).node.stage ?? 3}` : "-")))}`);

const placeholders = seed.entries.filter((e) => !links.has(e.id));
console.log(`\nPlaceholders (${placeholders.length}), with their identifiers`);
for (const e of placeholders) console.log(`  ${e.id}\t${entryIdentifier(e)}`);

console.log("\nDOIs carried by more than one node");
const dups = duplicateDois(nodes);
if (!dups.length) console.log("  none");
for (const d of dups) console.log(`  ${d.doi}: ${d.nodes.map((n) => `${n.id} (stage ${n.stage ?? 3})`).join(", ")}`);

console.log("\nNear misses: placeholders sharing 60% or more of their title words with a node");
const words = (s) => new Set(normaliseTitle(s).split(" ").filter((w) => w.length > 2));
const nodeWords = nodes.map((n) => ({ n, w: words(n.title ?? "") }));
let near = 0;
for (const e of placeholders) {
  const ew = words(e.title);
  if (!ew.size) continue;
  const hits = [];
  for (const { n, w } of nodeWords) {
    if (!w.size) continue;
    let shared = 0;
    for (const x of ew) if (w.has(x)) shared++;
    const score = shared / Math.min(ew.size, w.size);
    if (score >= 0.6) hits.push({ n, score });
  }
  hits.sort((a, b) => b.score - a.score);
  for (const h of hits.slice(0, 3)) {
    near++;
    console.log(`  ${e.id} (${e.year}) ~ ${h.n.id} (stage ${h.n.stage ?? 3}, ${h.n.year}): ${h.n.title}  [${Math.round(h.score * 100)}%]`);
  }
}
if (!near) console.log("  none");
