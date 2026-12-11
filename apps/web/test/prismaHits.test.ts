// Sorting and grouping of a search run's hits on the PRISMA Log (components/prisma/hitList.ts).
import { test } from "node:test";
import assert from "node:assert/strict";
import { defaultSortAsc, groupHits, sortHits, venueKey } from "../src/components/prisma/hitList.ts";
import type { SearchRunHit } from "../src/types.ts";

const hit = (rank: number, extra: Partial<SearchRunHit> = {}): SearchRunHit =>
  ({ rank, title: `Paper ${rank}`, authors: [], year: null, status: "candidate", source: "openalex", ...extra }) as SearchRunHit;

const ranks = (list: SearchRunHit[]) => list.map((h) => h.rank);

const hits = [
  hit(3, { year: 2020, authors: ["Chen"], venue: "CHI", citation_count: 10 }),
  hit(1, { year: 2018, authors: ["Adams"], venue: "  chi ", citation_count: 50 }),
  hit(2, { year: null, authors: [], venue: undefined, citation_count: undefined }),
  hit(4, { year: 2022, authors: ["Baker"], venue: "Computers & Education", citation_count: 5 }),
];

test("venueKey folds case and whitespace, and is empty without a venue", () => {
  assert.equal(venueKey(hits[0]), "chi");
  assert.equal(venueKey(hits[1]), "chi");
  assert.equal(venueKey(hits[2]), "");
});

test("defaultSortAsc: rank, author and venue ascend; year and citations descend", () => {
  assert.deepEqual(
    (["rank", "author", "venue", "year", "citations"] as const).map(defaultSortAsc),
    [true, true, true, false, false]
  );
});

test("sortHits orders by each field and never mutates its input", () => {
  const before = ranks(hits);
  assert.deepEqual(ranks(sortHits(hits, "rank", true)), [1, 2, 3, 4]);
  assert.deepEqual(ranks(sortHits(hits, "rank", false)), [4, 3, 2, 1]);
  // Newest first, unknown year last.
  assert.deepEqual(ranks(sortHits(hits, "year", false)), [4, 3, 1, 2]);
  assert.deepEqual(ranks(sortHits(hits, "author", true)), [1, 4, 3, 2]);
  assert.deepEqual(ranks(sortHits(hits, "citations", false)), [1, 3, 4, 2]);
  // No venue sinks to the bottom whichever direction; equal venues fall back to rank.
  assert.deepEqual(ranks(sortHits(hits, "venue", true)), [1, 3, 4, 2]);
  assert.deepEqual(ranks(sortHits(hits, "venue", false)), [4, 1, 3, 2]);
  assert.deepEqual(ranks(hits), before);
});

test("groupHits keeps the sort inside groups and puts the unknown bucket last", () => {
  assert.deepEqual(groupHits(hits, "none", "rank", true), [{ key: "all", label: "", hits }]);

  const byVenue = groupHits(sortHits(hits, "rank", true), "venue", "rank", true);
  assert.deepEqual(
    byVenue.map((g) => [g.label, ranks(g.hits)]),
    [
      ["chi", [1, 3]],
      ["Computers & Education", [4]],
      ["Unknown venue", [2]],
    ]
  );

  const byYear = groupHits(hits, "year", "rank", true);
  assert.deepEqual(byYear.map((g) => g.label), ["2022", "2020", "2018", "Unknown year"]);
  const byYearAsc = groupHits(hits, "year", "year", true);
  assert.deepEqual(byYearAsc.map((g) => g.label), ["2018", "2020", "2022", "Unknown year"]);
});
