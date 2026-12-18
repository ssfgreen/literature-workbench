import { test } from "node:test";
import assert from "node:assert/strict";
import { awardTier, bookKind, chapterSearchWork, coreChapters, formatAward, formatAwards, hasGuide, shortCite } from "../src/utils/workGuide.ts";

test("books and chapters are told apart from papers", () => {
  assert.equal(bookKind({ work_type: "book" }), "book");
  assert.equal(bookKind({ work_type: "chapter" }), "chapter");
  assert.equal(bookKind({ work_type: "paper" }), null);
  assert.equal(bookKind({}), null);
});

test("a best paper outranks an honourable mention", () => {
  assert.equal(awardTier(undefined), null);
  assert.equal(awardTier([]), null);
  assert.equal(awardTier([{ name: "Honourable Mention", tier: "mention", venue: "CHI", year: 2025 }]), "mention");
  assert.equal(
    awardTier([
      { name: "Honourable Mention", tier: "mention", venue: "CHI", year: 2025 },
      { name: "Best Paper", tier: "top", venue: "CHI", year: 2025 },
    ]),
    "top"
  );
});

test("awards read as a phrase", () => {
  assert.equal(formatAward({ name: "Best Paper", tier: "top", venue: "CHI", year: 2024 }), "Best Paper, CHI 2024");
  assert.equal(formatAward({ name: "Outstanding Paper", tier: "top", venue: "" }), "Outstanding Paper");
  assert.equal(
    formatAwards([
      { name: "Best Paper", tier: "top", venue: "DIS", year: 2023 },
      { name: "Honourable Mention", tier: "mention", venue: "CSCW", year: 2023 },
    ]),
    "Best Paper, DIS 2023\nHonourable Mention, CSCW 2023"
  );
});

test("core chapters come first, and all chapters when none is marked core", () => {
  const ch = (label: string, priority?: "core" | "optional") => ({ label, title: label, why: "", priority });
  assert.deepEqual(coreChapters({ summary: "", provenance: "agent_draft", updated_at: "", chapters: [ch("1"), ch("2", "optional")] }).map((c) => c.label), ["1"]);
  assert.deepEqual(coreChapters({ summary: "", provenance: "agent_draft", updated_at: "", chapters: [ch("1", "optional")] }).map((c) => c.label), ["1"]);
  assert.deepEqual(coreChapters(undefined), []);
});

test("a chapter search names the book and drops commas", () => {
  const w = chapterSearchWork({ title: "Contexts, Informational Norms" }, { title: "Privacy in Context", authors: ["Helen Nissenbaum"] });
  assert.equal(w.title, "Contexts Informational Norms Privacy in Context");
  assert.deepEqual(w.authors, ["Helen Nissenbaum"]);
});

test("a guide needs something to show", () => {
  assert.equal(hasGuide(undefined), false);
  assert.equal(hasGuide({ summary: " ", provenance: "agent_draft", updated_at: "" }), false);
  assert.equal(hasGuide({ summary: "Read ch. 9", provenance: "agent_draft", updated_at: "" }), true);
});

test("short citations", () => {
  assert.equal(shortCite({ authors: ["Edwin Hutchins"], year: 1995 }), "Hutchins 1995");
  assert.equal(shortCite({ authors: ["Weick, K. E.", "Sutcliffe, K. M.", "Obstfeld, D."], year: 2005 }), "Weick, Sutcliffe and Obstfeld 2005");
  assert.equal(shortCite({ authors: ["C. Nass", "J. Steuer", "E. Tauber", "X"], year: 1994 }), "Nass et al. 1994");
  assert.equal(shortCite({ authors: [], year: null }), "Unknown n.d.");
});

test("the reading list splits into books, papers and one line per chapter", async () => {
  const { splitReadingList } = await import("../src/utils/workGuide.ts");
  const guide = {
    summary: "",
    provenance: "agent_draft" as const,
    updated_at: "",
    chapters: [
      { label: "Ch. 4", title: "Relational Agency", doi: "10.1/ch4", why: "" },
      { label: "Ch. 2", title: "Expertise", doi: "10.1/ch2", why: "" },
      { label: "Ch. 3", title: "Boundaries", why: "", priority: "optional" as const },
    ],
  };
  const works = new Map([
    ["book", { id: "book", title: "Being an Expert", authors: ["Edwards"], year: 2010, work_type: "book", reading_guide: guide }],
    ["paper", { id: "paper", title: "Relational agency", authors: ["Edwards"], year: 2005, work_type: "paper" }],
    ["ch4", { id: "ch4", title: "Relational Agency", authors: ["Edwards"], year: 2010, work_type: "chapter", doi: "10.1/CH4", zotero_item_key: "Z1" }],
    ["other", { id: "other", title: "Some chapter", authors: [], year: null, work_type: "chapter" }],
  ]);
  const entries = [{ item_id: "paper" }, { item_id: "book" }, { item_id: "other" }, { item_id: "missing" }];
  const out = splitReadingList(entries, works);
  assert.deepEqual(out.books.map((e) => e.item_id), ["book"]);
  assert.deepEqual(out.papers.map((e) => e.item_id), ["paper", "missing"]);
  assert.deepEqual(
    out.chapters.map((c) => [c.label ?? null, c.title, c.inZotero, c.entry?.item_id ?? null, c.work?.id ?? null]),
    [
      [null, "Some chapter", false, "other", "other"],
      ["Ch. 4", "Relational Agency", true, null, "ch4"],
      ["Ch. 2", "Expertise", false, null, null],
    ]
  );
});

test("a listed chapter that a listed book's guide names makes one line that names the book", async () => {
  const { splitReadingList } = await import("../src/utils/workGuide.ts");
  const guide = { summary: "", provenance: "agent_draft" as const, updated_at: "", chapters: [{ label: "Ch. 4", title: "Relational Agency", doi: "10.1/ch4", pages: "63-82", why: "" }] };
  const works = new Map([
    ["book", { id: "book", title: "Being an Expert", authors: ["Edwards"], year: 2010, work_type: "book", reading_guide: guide }],
    ["ch4", { id: "ch4", title: "Relational Agency", authors: ["Edwards"], year: 2010, work_type: "chapter", doi: "10.1/CH4", zotero_item_key: "Z1" }],
  ]);
  const out = splitReadingList([{ item_id: "ch4" }, { item_id: "book" }], works);
  assert.equal(out.chapters.length, 1);
  const [line] = out.chapters;
  assert.deepEqual([line.label, line.pages, line.book?.id, line.entry?.item_id, line.inZotero], ["Ch. 4", "63-82", "book", "ch4", true]);
});
