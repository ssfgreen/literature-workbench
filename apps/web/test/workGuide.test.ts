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
