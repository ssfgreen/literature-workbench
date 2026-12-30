// The paper behind a reading list's own id of a work. Invented papers only.
import { test } from "node:test";
import assert from "node:assert/strict";
import { entryPapers } from "../src/components/memory/entryPapers.ts";

const node = { id: "okafor2021gadgets", title: "Gadgets and recall", authors: ["Ada Okafor"], year: 2021, doi: "10.1/x", stage: 4 };
const seed = {
  id: "list",
  entries: [
    { id: "okafor-entry-7", authors: "Okafor, A.", year: 2021, title: "Gadgets and recall", doi: "10.1/X" },
    { id: "sato-entry", authors: "Sato, K., and Berg, M.", year: 2020, title: "Widgets at work" },
    { id: "unasked", authors: "Lind, P.", year: 2019, title: "Unasked" },
  ],
};

test("an entry's id stands for the catalogue's paper, or carries the list's own name for it", () => {
  const got = entryPapers(["okafor-entry-7", "sato-entry", "nowhere"], [seed as any], [node as any]);
  assert.deepEqual([...got], [
    ["okafor-entry-7", { paper_id: "okafor2021gadgets", paper_label: "Okafor 2021", paper_title: "Gadgets and recall" }],
    ["sato-entry", { paper_id: "sato-entry", paper_label: "Sato and Berg 2020", paper_title: "Widgets at work" }],
  ]);
});
