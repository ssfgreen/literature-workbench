// Tests for src/utils/urlRouter.ts: round-trip URL parsing & serialization across tabs, paper deep links, filters, and ?source=live.
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  DEFAULT_STAGE,
  TAB_LABELS,
  VALID_TABS,
  buildSearchString,
  displayOf,
  isLibraryTab,
  isReadTab,
  tabOfDisplay,
  navKeyOf,
  parseUrlState,
  type Tab,
  type UrlState,
} from "../src/utils/urlRouter.ts";
import { EMPTY_UNIFIED_FILTERS } from "../src/utils/unifiedFilters.ts";
import { DEFAULT_AUTHOR_OPTIONS } from "../src/utils/authorGraph.ts";

function canonicalizeState(s: UrlState): Record<string, unknown> {
  return {
    ...s,
    depth: [...s.depth].sort(),
    venues: [...s.venues].sort(),
  };
}

test("parseUrlState returns clean defaults on empty query string", () => {
  const s = parseUrlState("");
  assert.equal(s.live, true);
  assert.equal(s.tab, "reading");
  assert.equal(s.paper, null);
  assert.equal(s.reader, false);
  assert.equal(s.run, null);
  assert.equal(s.filters, null);
  assert.equal(s.depth.size, 0);
  assert.equal(s.venues.size, 0);
  assert.equal(s.prismaFilter, "all");
  assert.equal(s.size, "local");
  assert.equal(s.admittedOnly, true);
  assert.equal(s.q, "");
  assert.equal(s.stage, DEFAULT_STAGE);
  assert.equal(s.stageOnly, false);
  assert.equal(s.view, "papers");
  assert.equal(s.author, null);
  assert.equal(s.with, null);
  assert.equal(s.atop, null);
  assert.equal(s.apapers, DEFAULT_AUTHOR_OPTIONS.minPapers);
  assert.equal(s.alinks, DEFAULT_AUTHOR_OPTIONS.linksPerAuthor);
  assert.equal(s.aminw, DEFAULT_AUTHOR_OPTIONS.minWeight);
  assert.equal(buildSearchString(s, { phone: false }), "");
});

test("round-trips every valid tab and preserves ?source=static", () => {
  for (const tab of VALID_TABS) {
    assert.ok(TAB_LABELS[tab]);
    const base = parseUrlState("");
    const state: UrlState = { ...base, tab, live: false };
    const search = buildSearchString(state, { phone: false });
    assert.ok(search.includes("source=static"), `expected source=static in ${search}`);
    if (tab === "reading") {
      assert.equal(search.includes("tab="), false);
    } else {
      assert.ok(search.includes(`tab=${tab}`), `expected tab=${tab} in ${search}`);
    }
    const reparsed = parseUrlState(search);
    assert.deepEqual(canonicalizeState(reparsed), canonicalizeState(state));
  }
});

test("round-trips paper deep links, run filters, and ?source=static", () => {
  const urls = [
    "?tab=paper&paper=smith2024offloading",
    "?source=static&tab=paper&paper=doe2025bridge",
    "?paper=smith2024offloading&run=S01-20261201&source=static",
    "?tab=highlights&paper=smith2024offloading",
  ];
  for (const url of urls) {
    const parsed = parseUrlState(url);
    const rebuilt = buildSearchString(parsed, { phone: false });
    const reparsed = parseUrlState(rebuilt);
    assert.deepEqual(canonicalizeState(reparsed), canonicalizeState(parsed));
  }
  assert.equal(parseUrlState("?source=live&tab=paper&paper=doe2025bridge").live, true);
});

test("round-trips unified filters, depth, venues, stage, size, and graph search", () => {
  const input: UrlState = {
    live: false,
    tab: "graph",
    paper: "p1",
    reader: false,
    run: "S02-20261201",
    filters: {
      ...EMPTY_UNIFIED_FILTERS,
      disciplines: ["CogPsy", "HCI"],
      tiers: ["1", "2"],
      minRelevance: 50,
      lenses: ["hci-offloading-reliance"],
      includeInferredLens: false,
      fullText: "ingested",
      onReadingList: true,
      keywords: ["cognitive offloading"],
      agent: {
        ...EMPTY_UNIFIED_FILTERS.agent,
        minProximity: 6,
        kinds: ["empirical_study"],
        ceOnly: true,
        foundationsOnly: true,
        crit: { H: 2, M: 0, L: 1, S: 0 },
      },
    },
    depth: new Set(["human_read_deep", "human_skimmed"]),
    venues: new Set(["CHI", "CSCW"]),
    prismaFilter: "verified",
    size: "prox",
    admittedOnly: false,
    q: "offloading",
    stage: 5,
    stageOnly: true,
    view: "papers",
    author: null,
    with: null,
    atop: null,
    apapers: DEFAULT_AUTHOR_OPTIONS.minPapers,
    alinks: DEFAULT_AUTHOR_OPTIONS.linksPerAuthor,
    aminw: DEFAULT_AUTHOR_OPTIONS.minWeight,
    acredit: "full",
  };

  const search = buildSearchString(input, { phone: false });
  assert.ok(search.includes("source=static"));
  assert.ok(search.includes("held=1"));
  assert.ok(search.includes("only=1"));
  assert.ok(search.includes("stage=5"));
  assert.ok(search.includes("q=offloading"));

  const roundTripped = parseUrlState(search);
  assert.deepEqual(canonicalizeState(roundTripped), canonicalizeState(input));
});

test("round-trips authors view parameters including alinks=all and pair partner", () => {
  const input: UrlState = {
    ...parseUrlState(""),
    view: "authors",
    author: "auth:alice-smith",
    with: "auth:bob-jones",
    atop: 300,
    apapers: 3,
    alinks: Infinity,
    aminw: 4,
    acredit: "split",
  };
  const search = buildSearchString(input, { phone: false });
  assert.ok(search.includes("view=authors"));
  assert.ok(search.includes("acredit=split"));
  assert.ok(search.includes("alinks=all"));
  assert.ok(search.includes("atop=300"));
  const roundTripped = parseUrlState(search);
  assert.deepEqual(canonicalizeState(roundTripped), canonicalizeState(input));
});

test("ignores malformed params and omits the search q outside the Library view", () => {
  const s = parseUrlState("?tab=invalid&stage=99&prisma=bogus&with=orphan&depth=bogus,human_read_deep&aminw=99");
  assert.equal(s.tab, "graph" satisfies Tab);
  assert.equal(s.stage, 7);
  assert.equal(s.prismaFilter, "all");
  assert.equal(s.with, null);
  assert.deepEqual([...s.depth], ["human_read_deep"]);
  assert.equal(s.aminw, 10);

  const nonLibrarySearch = buildSearchString({ ...parseUrlState(""), tab: "screen", q: "hello" }, { phone: false });
  assert.equal(nonLibrarySearch, "?tab=screen");
  // Library and Graph are one view: its table display keeps the search too.
  const tableSearch = buildSearchString({ ...parseUrlState(""), tab: "library", q: "hello" }, { phone: false });
  assert.equal(tableSearch, "?tab=library&q=hello");
});

test("navKeyOf ignores search q and numeric author controls, and scopes filters to the Library view", () => {
  const base = parseUrlState("?source=static&view=authors&author=a1");
  const withTypingAndSliders: UrlState = {
    ...base,
    q: "typing",
    atop: 300,
    apapers: 5,
    alinks: Infinity,
    aminw: 7,
  };
  assert.equal(navKeyOf(base, { phone: false }), navKeyOf(withTypingAndSliders, { phone: false }));

  const readingWithFilters: UrlState = {
    ...parseUrlState("?tab=reading"),
    filters: { ...EMPTY_UNIFIED_FILTERS, disciplines: ["HCI"] },
  };
  const readingWithoutFilters: UrlState = {
    ...parseUrlState("?tab=reading"),
    filters: null,
  };
  assert.equal(navKeyOf(readingWithFilters, { phone: false }), navKeyOf(readingWithoutFilters, { phone: false }));
  // The table display of the Library view pushes filter changes, as the graph does.
  const tableWithFilters: UrlState = { ...parseUrlState("?tab=library"), filters: { ...EMPTY_UNIFIED_FILTERS, disciplines: ["HCI"] } };
  const tableWithoutFilters: UrlState = { ...parseUrlState("?tab=library"), filters: EMPTY_UNIFIED_FILTERS };
  assert.notEqual(navKeyOf(tableWithFilters, { phone: false }), navKeyOf(tableWithoutFilters, { phone: false }));
});

test("Library and Graph are one view with two displays", () => {
  assert.equal(displayOf(parseUrlState("?tab=library").tab), "table");
  assert.equal(parseUrlState("").tab, "reading");
  assert.equal(displayOf(parseUrlState("?tab=graph").tab), "graph");
  // An old graph link (no tab, graph parameters) still opens the graph.
  assert.equal(parseUrlState("?paper=p1").tab, "graph");
  assert.equal(parseUrlState("?view=authors&author=a1").tab, "graph");
  assert.equal(buildSearchString({ ...parseUrlState(""), tab: tabOfDisplay("table") }, { phone: false }), "?tab=library");
  assert.equal(buildSearchString({ ...parseUrlState(""), tab: tabOfDisplay("graph") }, { phone: false }), "?tab=graph");
  // Read is home: no tab, unless a parameter would make the URL read as a graph link.
  assert.equal(buildSearchString({ ...parseUrlState(""), tab: "reading" }, { phone: false }), "");
  assert.equal(buildSearchString({ ...parseUrlState(""), tab: "reading", paper: "p1" }, { phone: false }), "?tab=reading&paper=p1");
  assert.equal(parseUrlState("?tab=reading&paper=p1").tab, "reading");
  assert.ok(isLibraryTab("library") && isLibraryTab("graph") && !isLibraryTab("reading"));
  // Authors in the table display round-trip.
  const s = parseUrlState("?tab=library&view=authors&author=a1");
  assert.equal(s.view, "authors");
  assert.equal(buildSearchString(s, { phone: false }), "?tab=library&view=authors&author=a1");
});

test("reader=1 round-trips on the paper page and is ignored on other tabs", () => {
  const s = parseUrlState("?tab=paper&paper=doe2025bridge&reader=1");
  assert.equal(s.tab, "paper");
  assert.equal(s.paper, "doe2025bridge");
  assert.equal(s.reader, true);
  const search = buildSearchString(s, { phone: false });
  assert.ok(search.includes("reader=1"), search);
  assert.deepEqual(canonicalizeState(parseUrlState(search)), canonicalizeState(s));
  // The paper page without it, and another tab with it, have no reader.
  assert.equal(parseUrlState("?tab=paper&paper=doe2025bridge").reader, false);
  assert.equal(parseUrlState("?tab=reading&reader=1").reader, false);
  assert.equal(buildSearchString({ ...parseUrlState("?tab=reading"), reader: true }, { phone: false }).includes("reader"), false);
  // Leaving the reader is a different history entry from the reader itself.
  assert.notEqual(navKeyOf(s, { phone: false }), navKeyOf({ ...s, reader: false }, { phone: false }));
});

test("at=<offset> opens the reader at a place in the text, and only with reader=1", () => {
  const s = parseUrlState("?tab=paper&paper=doe2025bridge&reader=1&at=1520");
  assert.equal(s.reader, true);
  assert.equal(s.at, 1520);
  const search = buildSearchString(s, { phone: false });
  assert.equal(search, "?tab=paper&paper=doe2025bridge&reader=1&at=1520");
  assert.equal(parseUrlState(search).at, 1520);
  // Not a whole number, or no reader: no offset.
  assert.equal(parseUrlState("?tab=paper&paper=p&reader=1&at=abc").at ?? null, null);
  assert.equal(parseUrlState("?tab=paper&paper=p&reader=1&at=-4").at ?? null, null);
  assert.equal(parseUrlState("?tab=paper&paper=p&at=10").at ?? null, null);
  assert.equal(parseUrlState("?tab=reading&reader=1&at=10").at ?? null, null);
  assert.equal(buildSearchString({ ...s, reader: false }, { phone: false }).includes("at="), false);
  assert.equal(buildSearchString({ ...s, at: null }, { phone: false }).includes("at="), false);
  // Offset 0 is a place too, and a different offset is a different history entry.
  assert.equal(parseUrlState("?tab=paper&paper=p&reader=1&at=0").at, 0);
  assert.notEqual(navKeyOf(s, { phone: false }), navKeyOf({ ...s, at: 90 }, { phone: false }));
});

test("the Learn tab keeps the open lesson in the URL, and only there", () => {
  const open = parseUrlState("?tab=learn&lesson=lee-2025");
  assert.equal(open.tab, "learn");
  assert.equal(open.lesson, "lee-2025");
  assert.equal(navKeyOf(open) === navKeyOf(parseUrlState("?tab=learn")), false, "opening a lesson is a step in the history");
  assert.equal(parseUrlState(buildSearchString(open, { phone: false })).lesson, "lee-2025");
  assert.equal(parseUrlState("?tab=learn").lesson ?? null, null);
  assert.equal(parseUrlState("?tab=highlights&lesson=lee-2025").lesson ?? null, null);
  assert.equal(buildSearchString({ ...open, tab: "reading" }, { phone: false }).includes("lesson"), false);
});

test("the Memory tab keeps an open review session in the URL, and only there", () => {
  const open = parseUrlState("?tab=memory&review=1");
  assert.equal(open.tab, "memory");
  assert.equal(open.review, true);
  assert.ok(isReadTab(open.tab));
  const search = buildSearchString(open, { phone: false });
  assert.equal(search, "?tab=memory&review=1");
  assert.deepEqual(canonicalizeState(parseUrlState(search)), canonicalizeState(open));
  assert.notEqual(navKeyOf(open, { phone: false }), navKeyOf({ ...open, review: false }, { phone: false }), "opening a session is a step in the history");
  assert.equal(parseUrlState("?tab=memory").review ?? false, false);
  assert.equal(parseUrlState("?tab=memory&review=yes").review ?? false, false);
  assert.equal(parseUrlState("?tab=highlights&review=1").review ?? false, false);
  assert.equal(buildSearchString({ ...open, tab: "learn" }, { phone: false }), "?tab=learn");
});
