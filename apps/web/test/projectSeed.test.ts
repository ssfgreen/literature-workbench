// The project seed parser and empty public project index check.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { parseReadingList, parseCitation } from "../scripts/lib/parseReadingList.mjs";
import { ID_PATTERN } from "../api/_db.js";
import type { ProjectSeed } from "../src/utils/projectTypes.ts";

const SYNTHETIC_SOURCE = `---
Example Reading Project
1 Dec 2026

The list in brief
A compact synthetic reading list for parser verification.

Where it is used
B1. Core Theory
1
1
0
2
Set aside
1

Reading order. Read B1 items in numbered order.
Tags. [NOT IN STORE] means pending; unflagged means already ingested.
I have not read every paper in full yet.

What the cluster structure changes
Intro line.
Change
Works
Reason
Promoted
Alpha 2024
Core framing

B1. Core Theory (2)
One-line intro.

Read in full (1)
1. Alpha, A. (2024). Reflective workflows in design. Proceedings of ExampleConf 2024. https://doi.org/10.1145/1234.5678
◦ Why: Establishes the main conceptual model.
◦ Use: Background framing.

Skim: abstract and one section (1)
Citation
What it does
[NOT IN STORE] Beta, B. (2025). Measuring workflow calibration. Journal of Methods. arXiv:2501.01234
Proposes a calibration metric.

Set aside (1)
Citation
Why set aside
Comes back if
[NOT IN STORE] Gamma, C. (2023). Peripheral survey on tooling. https://example.org/gamma
Outside primary scope.
If scope expands to surveys.

Verification
Intro line one.
Intro line two.
Work
Used in
Not confirmed
Alpha 2024
Background
Exact page numbers.
`;

test("public/projects/index.json is an empty open-source template", () => {
  const index = JSON.parse(fs.readFileSync(new URL("../public/projects/index.json", import.meta.url), "utf8"));
  assert.deepEqual(index, { projects: [] });
});

test("parseReadingList parses themes, priorities, notes, and stable entry ids", () => {
  const seed = parseReadingList(SYNTHETIC_SOURCE, {
    id: "example-project",
    title: "Example Project",
    readingListTag: "reading",
    overrides: { alpha2024reflective: "alpha2024reflective" },
  }) as ProjectSeed;

  assert.equal(seed.id, "example-project");
  assert.equal(seed.entries.length, 3);
  assert.deepEqual(seed.themes.map((t) => t.id), ["b1", "set-aside"]);
  for (const e of seed.entries) assert.match(e.id, ID_PATTERN);

  assert.equal(seed.entries[0].doi, "10.1145/1234.5678");
  assert.equal(seed.entries[0].match?.catalogue_id, "alpha2024reflective");
  assert.equal(seed.entries[1].arxiv, "2501.01234");
  assert.equal(seed.entries[1].source_tag, "not_in_store");
  assert.equal(seed.entries[2].notes[1].text, "scope expands to surveys.");

  const reParsed = parseReadingList(
    SYNTHETIC_SOURCE.replace("Reflective workflows in design.", "Reflective workflows reconsidered."),
    { previous: seed, id: "example-project", title: "Example Project", readingListTag: "reading" }
  ) as ProjectSeed;
  assert.equal(reParsed.entries[0].id, seed.entries[0].id);
});

test("parseCitation: initialisms and vs. do not end the title", () => {
  const a = parseCitation("Shao, Y. (2025). Work across the U.S. workforce. No publisher DOI. arXiv:2506.06576.");
  assert.equal(a.title, "Work across the U.S. workforce");
  const b = parseCitation("Xu, X. (2025). Productive vs. reflective: How it works. Proceedings of CHI 2025. https://doi.org/10.1145/3706598.3713649");
  assert.equal(b.title, "Productive vs. reflective: How it works");
  assert.equal(b.container, "Proceedings of CHI 2025");
});

test("a changed count in the source is refused", () => {
  assert.throws(() => parseReadingList(SYNTHETIC_SOURCE.replace("Read in full (1)", "Read in full (2)"), {}), /heading says 2/);
});
