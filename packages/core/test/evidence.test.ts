// Evidence Table schema and helpers (src/evidence.ts) and their place in lit.config.yaml.
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  NO_VALUE,
  buildEvidenceRow,
  evidenceFacetsProblem,
  evidenceToCsv,
  evidenceToMarkdown,
  facetValueCounts,
  facetValues,
  filterEvidenceRows,
  normalizeEvidenceFacets,
  sortEvidenceRows,
} from "../src/evidence.ts";
import { extractViewerConfig, validateLitConfig } from "../src/litConfig.ts";

const schema = normalizeEvidenceFacets([
  { key: "design", label: "Study design", path: "study_design", values: ["rct", "survey"] },
  { key: "task", label: "Task type", path: "task.type" },
  { key: "minutes", path: "session_minutes_typical" },
  { key: "countries" },
  { key: "locus", path: "intervention_locus" },
]);

const rowsFrom = () => [
  buildEvidenceRow(
    { id: "p1", title: "Alpha", year: 2020 },
    {
      status: "unsealed",
      quotesPassed: 4,
      facets: {
        study_design: "rct",
        task: { type: "essay writing" },
        session_minutes_typical: 45,
        countries: ["UK", "DE", "UK"],
        intervention_locus: [{ locus: "planning", status: "manipulated" }],
      },
    },
    schema
  ),
  buildEvidenceRow({ id: "p2", title: "Beta", year: 2023 }, { status: "revealed", facets: { study_design: "case_study", session_minutes_typical: 9 } }, schema),
  buildEvidenceRow({ id: "p3", title: "Gamma", year: null }, { status: "unsealed", facets: { study_design: "survey", countries: [] } }, schema),
];

test("normalizeEvidenceFacets fills defaults and drops entries that make no sense", () => {
  assert.deepEqual(schema[2], { key: "minutes", label: "minutes", path: ["session_minutes_typical"] });
  assert.deepEqual(schema[3].path, ["countries"]);
  assert.deepEqual(
    normalizeEvidenceFacets([{ key: "ok" }, { key: "ok" }, { key: "1bad" }, "nope", { label: "no key" }, { key: "p", path: "a..b", values: ["x", " x ", "", 3] }]),
    [
      { key: "ok", label: "ok", path: ["ok"] },
      { key: "p", label: "p", path: ["p"], values: ["x"] },
    ]
  );
  assert.deepEqual(normalizeEvidenceFacets(undefined), []);
});

test("evidenceFacetsProblem rejects malformed facet lists with a pointed message", () => {
  assert.equal(evidenceFacetsProblem([{ key: "design", path: "task.type", values: ["a"] }]), null);
  assert.match(evidenceFacetsProblem({}) ?? "", /must be a list/);
  assert.match(evidenceFacetsProblem([{ key: "has space" }]) ?? "", /\[0\]\.key/);
  assert.match(evidenceFacetsProblem([{ key: "a" }, { key: "a" }]) ?? "", /defined twice/);
  assert.match(evidenceFacetsProblem([{ key: "a", path: "x..y" }]) ?? "", /dotted path/);
  assert.match(evidenceFacetsProblem([{ key: "a", values: ["ok", 2] }]) ?? "", /values/);
  assert.match(evidenceFacetsProblem([{ key: "a", label: 5 }]) ?? "", /label must be a string/);
  for (const key of ["title", "year", "constructor", "toString"]) {
    assert.match(evidenceFacetsProblem([{ key }]) ?? "", /reserved/, key);
    assert.deepEqual(normalizeEvidenceFacets([{ key }]), [], key);
  }
});

test("lit.config.yaml: extraction.facets is validated and pushed to the viewer without anything else", () => {
  assert.throws(() => validateLitConfig({ extraction: { facets: [{ key: "bad key" }] } }, "lit.config.yaml"), /extraction\.facets\[0\]\.key/);
  assert.throws(() => validateLitConfig({ extraction: [] }, "lit.config.yaml"), /extraction must be an object/);
  const cfg = validateLitConfig(
    { project: { contact_email: "someone@example.org" }, extraction: { facets: [{ key: "design", path: "study_design", values: ["rct"] }, { key: "setting" }] } },
    "lit.config.yaml"
  );
  assert.deepEqual(extractViewerConfig(cfg), {
    evidenceFacets: [
      { key: "design", label: "design", path: "study_design", values: ["rct"] },
      { key: "setting", label: "setting", path: "setting" },
    ],
  });
  assert.deepEqual(extractViewerConfig({}), {});
});

test("facetValues reads nested paths, lists, numbers, booleans and small objects", () => {
  const facets = { a: { b: "x" }, n: 0, t: true, list: ["p", "q", "p"], objs: [{ locus: "plan", status: "on", nested: { no: 1 } }], blank: "  " };
  assert.deepEqual(facetValues(facets, { path: ["a", "b"] }), ["x"]);
  assert.deepEqual(facetValues(facets, { path: ["n"] }), ["0"]);
  assert.deepEqual(facetValues(facets, { path: ["t"] }), ["yes"]);
  assert.deepEqual(facetValues(facets, { path: ["list"] }), ["p", "q"]);
  assert.deepEqual(facetValues(facets, { path: ["objs"] }), ["plan: on"]);
  assert.deepEqual(facetValues(facets, { path: ["blank"] }), []);
  assert.deepEqual(facetValues(facets, { path: ["a", "b", "c"] }), []);
  assert.deepEqual(facetValues(null, { path: ["a"] }), []);
});

test("filterEvidenceRows: any chosen value within a facet, every facet with a choice, (none) for empty cells", () => {
  const rows = rowsFrom();
  const ids = (f: Record<string, string[]>) => filterEvidenceRows(rows, f).map((r) => r.paperId);
  assert.deepEqual(ids({}), ["p1", "p2", "p3"]);
  assert.deepEqual(ids({ design: ["rct", "survey"] }), ["p1", "p3"]);
  assert.deepEqual(ids({ design: ["rct", "survey"], countries: ["UK"] }), ["p1"]);
  assert.deepEqual(ids({ countries: [NO_VALUE] }), ["p2", "p3"]);
  assert.deepEqual(ids({ design: [] }), ["p1", "p2", "p3"]);
});

test("facetValueCounts lists allowed values first, then values outside the list, then (none)", () => {
  const counts = facetValueCounts(rowsFrom(), schema[0]);
  assert.deepEqual(counts, [
    { value: "rct", count: 1, allowed: true },
    { value: "survey", count: 1, allowed: true },
    { value: "case_study", count: 1, allowed: false },
  ]);
  assert.deepEqual(facetValueCounts(rowsFrom(), schema[3]), [
    { value: "DE", count: 1, allowed: true },
    { value: "UK", count: 1, allowed: true },
    { value: NO_VALUE, count: 2, allowed: true },
  ]);
});

test("sortEvidenceRows: numbers as numbers, text ignoring case, empty cells last either way", () => {
  const ids = (key: string, asc: boolean) => sortEvidenceRows(rowsFrom(), key, asc).map((r) => r.paperId);
  assert.deepEqual(ids("minutes", true), ["p2", "p1", "p3"]);
  assert.deepEqual(ids("minutes", false), ["p1", "p2", "p3"]);
  assert.deepEqual(ids("year", false), ["p2", "p1", "p3"]);
  assert.deepEqual(ids("title", false), ["p3", "p2", "p1"]);
  assert.deepEqual(ids("task", true), ["p1", "p2", "p3"]);
});

test("CSV and Markdown exports carry every column, provenance, and are safe to open", () => {
  const rows = rowsFrom();
  rows[1].title = 'Beta, "quoted" | piped';
  rows[2].cells.design = ["=HYPERLINK(1)"];
  const csv = evidenceToCsv(rows, schema);
  assert.equal(csv.charCodeAt(0), 0xfeff);
  const lines = csv.slice(1).trimEnd().split("\r\n");
  assert.equal(lines[0], "paper_id,Title,Year,Study design,Task type,minutes,countries,locus,Provenance");
  assert.equal(lines[1], "p1,Alpha,2020,rct,essay writing,45,UK; DE,planning: manipulated,agent_draft (deep-read)");
  assert.match(lines[2], /^p2,"Beta, ""quoted"" \| piped",2023,case_study,/);
  assert.match(lines[2], /,"agent_draft \(sealed, revealed\)"$/);
  assert.match(lines[3], /^p3,Gamma,,'=HYPERLINK\(1\),/);

  const md = evidenceToMarkdown(rows, schema);
  const mdLines = md.split("\n");
  assert.equal(mdLines[0], "| paper_id | Title | Year | Study design | Task type | minutes | countries | locus | Provenance |");
  assert.equal(mdLines[1], "| --- | --- | --- | --- | --- | --- | --- | --- | --- |");
  assert.match(mdLines[3], /Beta, "quoted" \\\| piped/);
  assert.match(md, /unreviewed agent draft/);
});

test("review fixes: numbers stay numbers in CSV, (none) is never a value, mixed columns sort consistently", () => {
  const facets = normalizeEvidenceFacets([{ key: "effect" }, { key: "setting" }]);
  const mk = (id: string, effect: unknown, setting?: unknown) =>
    buildEvidenceRow({ id, title: id, year: 2020 }, { status: "unsealed", facets: { effect, setting } }, facets);
  const csv = evidenceToCsv([mk("a", -0.42), mk("b", "-cmd"), mk("c", "+1e3")], facets);
  assert.match(csv, /\r\na,a,2020,-0\.42,,/);
  assert.match(csv, /\r\nb,b,2020,'-cmd,,/);
  assert.match(csv, /\r\nc,c,2020,\+1e3,,/);

  const rows = [mk("p", 1, "(none)"), mk("q", 2)];
  assert.deepEqual(rows[0].cells.setting, []);
  assert.deepEqual(facetValueCounts(rows, facets[1]), [{ value: NO_VALUE, count: 2, allowed: true }]);

  const mixed = [mk("r1", "n/a"), mk("r2", 10), mk("r3", 9), mk("r4", "abc"), mk("r5", null)];
  const order = (asc: boolean) => sortEvidenceRows(mixed, "effect", asc).map((r) => r.paperId);
  assert.deepEqual(order(true), ["r3", "r2", "r4", "r1", "r5"]);
  assert.deepEqual(order(false), ["r1", "r4", "r2", "r3", "r5"]);
  for (const perm of [[...mixed].reverse(), [mixed[2], mixed[0], mixed[4], mixed[1], mixed[3]]]) {
    assert.deepEqual(sortEvidenceRows(perm, "effect", true).map((r) => r.paperId), order(true));
  }

  // A filter on a facet no longer in the schema is ignored when the schema is given.
  assert.equal(filterEvidenceRows(rows, { gone: ["x"] }, facets).length, 2);
  assert.equal(filterEvidenceRows(rows, { constructor: ["x"] } as never, facets).length, 2);
  // Path segments that every object inherits are not values.
  assert.deepEqual(facetValues({}, { path: ["constructor"] }), []);
});
