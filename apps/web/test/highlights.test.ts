// Pure helpers of the Highlights tab and the sealed-artifact guard of /api/extractions.
// Run with `npm test` (Node's test runner; no database, no network).
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  authorYearCitations,
  buildFollowUpIndex,
  buildSections,
  colourOf,
  groupByColour,
  matchFollowUp,
  type Annotation,
} from "../src/utils/highlights.ts";
import { presentArtifact } from "../api/_routes/extractions.js";

const a = (key: string, colour: Annotation["colour_class"], sort: string, over: Partial<Annotation> = {}): Annotation => ({
  key,
  paper_id: "p1",
  attachment_key: "PDF1",
  type: "highlight",
  text: `text ${key}`,
  comment: null,
  colour_class: colour,
  page_index: 0,
  page_label: "1",
  sort_index: sort,
  ...over,
});

const anns = [
  a("Y2", "yellow", "00002|000010|00000"),
  a("H1", "purple", "00001|000001|00000", { text: "Methods" }),
  a("Y0", "yellow", "00000|000001|00000"),
  a("B1", "blue", "00001|000050|00000"),
  a("H2", "purple", "00002|000001|00000", { text: "Results" }),
  a("S1", "green", "00000|000001|00000", { attachment_key: "SUPP" }),
];

test("document order nests highlights under the Purple heading before them", () => {
  const s = buildSections(anns, "PDF1");
  assert.deepEqual(
    s.map((x) => [x.heading?.text ?? null, x.items.map((i) => i.key)]),
    [
      [null, ["Y0"]],
      ["Methods", ["B1"]],
      ["Results", ["Y2"]],
      [null, ["S1"]],
    ]
  );
});

test("colour filters keep the headings and drop emptied sections", () => {
  const s = buildSections(anns, "PDF1", new Set(["purple", "blue"]));
  assert.deepEqual(
    s.map((x) => [x.heading?.text ?? null, x.items.map((i) => i.key)]),
    [
      ["Methods", ["B1"]],
      ["Results", []],
    ]
  );
  assert.deepEqual(buildSections(anns, "PDF1", new Set(["blue"])).map((x) => x.items.map((i) => i.key)), [["B1"]]);
});

test("grouped by colour follows the palette order, each group in document order", () => {
  assert.deepEqual(
    groupByColour(anns, "PDF1").map((g) => [g.cls, g.items.map((i) => i.key)]),
    [
      ["purple", ["H1", "H2"]],
      ["yellow", ["Y0", "Y2"]],
      ["green", ["S1"]],
      ["blue", ["B1"]],
    ]
  );
});

test("author-year citations are read from highlight text and comments", () => {
  assert.deepEqual(authorYearCitations("as shown by Smith (2020) and Lee et al., 2019a; Bjork & Bjork 2011"), [
    { surname: "smith", year: 2020 },
    { surname: "lee", year: 2019 },
    { surname: "bjork", year: 2011 },
  ]);
});

test("Blue follow-ups: only DOI, arXiv id or title claim a match; author and year is likely or ambiguous", () => {
  const nodes = [
    { id: "smith2020", title: "Offloading and memory in the classroom", authors: ["Jane Smith", "Raj Patel"], year: 2020, doi: "10.1000/abc", stage: 4 },
    { id: "lee2019", title: "Trust calibration in automation", authors: ["Lee, John"], year: 2019, stage: 2 },
    { id: "wang2025a", title: "One study", authors: ["Wei Wang"], year: 2025, stage: 4 },
    { id: "wang2025b", title: "Another study", authors: ["Li Wang"], year: 2025, stage: 4 },
  ] as never[];
  const idx = buildFollowUpIndex(nodes);
  const isLibrary = (n: { stage?: number }) => (n.stage ?? 0) >= 3;
  assert.deepEqual(matchFollowUp({ text: "see doi 10.1000/ABC.", comment: null }, idx, isLibrary), { status: "in_library", ids: ["smith2020"], by: "doi" });
  assert.deepEqual(matchFollowUp({ text: "as in \u201cTrust Calibration in Automation\u201d", comment: null }, idx, isLibrary), { status: "candidate", ids: ["lee2019"], by: "title" });
  assert.deepEqual(matchFollowUp({ text: "Smith (2020) argues", comment: null }, idx, isLibrary), { status: "likely", ids: ["smith2020"], by: "author_year" });
  assert.equal(matchFollowUp({ text: "prior work", comment: "Follow up Patel (2020)" }, idx, isLibrary).status, "missing", "second authors do not match");
  assert.deepEqual(matchFollowUp({ text: "Wang et al., 2025", comment: null }, idx, isLibrary), { status: "ambiguous", ids: ["wang2025a", "wang2025b"], by: "author_year" });
  assert.deepEqual(matchFollowUp({ text: "Nobody (1999)", comment: "read this" }, idx, isLibrary), { status: "missing", ids: [] });
});

test("an unknown colour class falls back to grey", () => {
  const odd = [a("X1", "teal" as never, "00000|000001|00000")];
  assert.equal(colourOf("teal").cls, "grey");
  assert.deepEqual(groupByColour(odd).map((g) => g.cls), ["grey"]);
  assert.deepEqual(buildSections(odd, "PDF1", new Set(["grey"]))[0].items.map((i) => i.key), ["X1"]);
});

test("/api/extractions never returns anything of a sealed artifact", () => {
  const sealed = presentArtifact({ kind: "extraction", unsealed_at: null, body: '{"secret":1}', model: "m", quotes_passed: 3, created_at: "x" });
  assert.deepEqual(sealed, { kind: "extraction", sealed: true });
  const open = presentArtifact({ kind: "extraction", unsealed_at: "2026-12-03", body: '{"claims":[]}', quotes_passed: 2, quotes_failed: 0, created_at: "x" });
  assert.equal(open.sealed, false);
  assert.deepEqual(open.body, { claims: [] });
  assert.equal(open.provenance, "agent_draft");
});
test("/api/extractions shows a sealed artifact only when the owner asks with reveal", () => {
  const row = { kind: "extraction", unsealed_at: null, body: '{"claims":[1]}', model: "m", quotes_passed: 3, quotes_failed: 0, created_at: "x" };
  assert.deepEqual(presentArtifact(row, { reveal: false }), { kind: "extraction", sealed: true });
  const shown = presentArtifact(row, { reveal: true });
  assert.equal(shown.sealed, true);
  assert.equal(shown.revealed, true);
  assert.deepEqual(shown.body, { claims: [1] });
  assert.equal("unsealed_at" in shown, false);
  const open = presentArtifact({ ...row, unsealed_at: "2026-12-03" }, { reveal: true });
  assert.equal(open.sealed, false);
  assert.equal(open.revealed, undefined);
});


test("override tags are read like the CLI reads them", async () => {
  const { overrideTagOf } = await import("../api/_zotero.js");
  assert.equal(overrideTagOf([{ tag: "#Skimmed" }, { tag: "#deep" }]), "#deep");
  assert.equal(overrideTagOf([{ tag: "deep" }]), null);
  assert.equal(overrideTagOf(undefined), null);
});
