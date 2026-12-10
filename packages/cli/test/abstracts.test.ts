import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { paper, setupRepo, writePapers } from "./helpers/repo.ts";

const dir = setupRepo();
process.env.LIT_ABSTRACT_CACHE_DIR = path.join(dir, ".abstract-cache");

const { extendsAbstract, looksTruncated, storedAbstract, MAX_STORED_ABSTRACT_CHARS } = await import("@lit-workbench/core/abstractPolicy");
const { runAbstractBackfill, takeLongerLocalCopies, lengthenHitAbstracts, continuesAbstract } = await import("../src/abstracts.ts");

// A real abstract longer than every old cut, with no keyword-screen terms in its first 600 characters.
const sentence = (i: number) => `Sentence ${i} of a long abstract about process control operators and alarm systems in a plant. `;
const FULL = Array.from({ length: 12 }, (_, i) => sentence(i)).join("").trim() + " Implications for the design of AI tools that support teachers and their metacognition are discussed.";

test("abstracts are stored whole, up to the safety bound", () => {
  assert.ok(FULL.length > 1000);
  assert.equal(storedAbstract(FULL), FULL);
  assert.equal(storedAbstract("x ".repeat(20_000))!.length, MAX_STORED_ABSTRACT_CHARS);
});

test("an abstract of exactly an old cut length looks truncated", () => {
  assert.equal(looksTruncated(FULL.slice(0, 600)), true);
  assert.equal(looksTruncated(FULL.slice(0, 900)), true);
  assert.equal(looksTruncated(FULL.slice(0, 601)), false);
  assert.equal(looksTruncated(undefined), false);
});

test("a fuller copy extends a cut abstract; a different or shorter text does not", () => {
  const cut = FULL.slice(0, 600);
  assert.equal(extendsAbstract(cut, FULL), true);
  // Sources differ in markup and whitespace.
  assert.equal(extendsAbstract(cut, `<p>${FULL.replace(/ /g, "  ")}</p>`), true);
  assert.equal(extendsAbstract(cut, cut), false);
  assert.equal(extendsAbstract(FULL, cut), false);
  assert.equal(extendsAbstract(cut, "A different abstract entirely. ".repeat(40)), false);
});

test("a looked-up abstract replaces a cut one only when it continues the same text", () => {
  const cut = FULL.slice(0, 600);
  assert.equal(continuesAbstract(cut, FULL), true);
  assert.equal(continuesAbstract(`Abstract ${cut}`, FULL), true, "a leading label is ignored");
  assert.equal(continuesAbstract(cut, `<p>Background: ${FULL}</p>`), true);
  assert.equal(continuesAbstract(cut, "Tujuan: Artikel ini mengkaji peluang dan tantangan. ".repeat(30)), false, "a translation is not taken");
  assert.equal(continuesAbstract(cut, cut.slice(0, 500)), false, "nor a shorter text");
});

test("local copies: a 900-character hit lengthens a 600-character screening record", () => {
  const screening: any[] = [{ id: "scr-1", title: "T", abstract: FULL.slice(0, 600), stage: "title_abstract", decision: "exclude" }];
  const hits: any = { run: [{ rank: 1, screening_id: "scr-1", title: "T", abstract: FULL.slice(0, 900) }] };
  const res = takeLongerLocalCopies(screening, hits, []);
  assert.deepEqual(res, { screening_records: 1, catalogue_papers: 0 });
  assert.equal(screening[0].abstract, FULL.slice(0, 900));
});

test("hits take the whole abstract of their record", () => {
  const screening: any[] = [{ id: "scr-1", title: "T", abstract: FULL }];
  const hits: any = { run: [{ rank: 1, screening_id: "scr-1", title: "T", abstract: FULL.slice(0, 900) }, { rank: 2, title: "U", abstract: "Other." }] };
  assert.equal(lengthenHitAbstracts(screening, hits, []), 1);
  assert.equal(hits.run[0].abstract, FULL);
  assert.equal(hits.run[1].abstract, "Other.");
});

test("lit abstracts untruncate: looks up cut abstracts, stores them whole, and reopens a keyword exclusion", async () => {
  const doi = "10.1177/154193120805201906";
  const title = "Misuse of Diagnostic Aids in Process Control";
  writePapers(dir, [paper("p1", { title, doi: "10.1234/cat.2024.1", abstract: FULL.slice(0, 600) })]);
  const screening = [
    {
      id: "scr-S03-1",
      title,
      year: 2008,
      doi,
      abstract: FULL.slice(0, 600),
      source: "CROSSREF",
      run_id: "S03",
      stage: "title_abstract",
      decision: "exclude",
      reason: "off_topic",
      rationale: "Auto-excluded on title + abstract: 0 domain/AI/teaching context terms matched.",
      decided_by: "agent_draft",
      date: "2026-12-01",
    },
    // A human decision keeps its outcome, but still gets the whole abstract.
    { id: "scr-S03-2", title: "Other work", year: 2008, doi: "10.1234/other.2008.2", abstract: "Short and whole. ".repeat(12).trim(), stage: "title_abstract", decision: "exclude", decided_by: "human_verified", date: "2026-12-01" },
  ];
  fs.writeFileSync(path.join(dir, "data/screening_log.jsonl"), screening.map((s) => JSON.stringify(s)).join("\n") + "\n");
  fs.writeFileSync(
    path.join(dir, "data/search_run_hits.json"),
    JSON.stringify({ S03: [{ rank: 1, status: "rejected", screening_id: "scr-S03-1", source: "CROSSREF", title, doi, abstract: FULL.slice(0, 900), reason: "off_topic" }] })
  );

  const asked: string[] = [];
  const realFetch = globalThis.fetch;
  globalThis.fetch = (async (input: any) => {
    const url = String(input);
    asked.push(url);
    if (url.startsWith("https://api.openalex.org/works")) {
      const words = FULL.split(" ");
      const idx: Record<string, number[]> = {};
      words.forEach((w, i) => (idx[w] ??= []).push(i));
      const works = [
        { id: "https://openalex.org/W1", doi: `https://doi.org/${doi}`, title, publication_year: 2008, abstract_inverted_index: idx },
        { id: "https://openalex.org/W2", doi: "https://doi.org/10.1234/cat.2024.1", title, publication_year: 2024, abstract_inverted_index: idx },
      ];
      return new Response(JSON.stringify({ meta: { count: works.length }, results: works }), { status: 200 });
    }
    return new Response("{}", { status: 404 });
  }) as typeof fetch;
  try {
    const res = await runAbstractBackfill({ truncated: true, sources: ["openalex"], noTitle: true, quiet: true });
    assert.equal(res.targets.screening_records, 1, "only the cut record is a target");
    assert.equal(res.targets.catalogue_papers, 1);
    assert.equal(res.recovered.screening_records, 1);
    assert.equal(res.recovered.catalogue_papers, 1);
    assert.equal(res.untruncate!.from_local_copies.screening_records, 1);
    assert.equal(res.untruncate!.reopened_by_full_abstract, 1);
    assert.deepEqual(res.untruncate!.still_cut, { screening_records: 0, catalogue_papers: 0 });
  } finally {
    globalThis.fetch = realFetch;
  }
  assert.ok(asked.every((u) => u.startsWith("https://api.openalex.org/")));

  const log = fs.readFileSync(path.join(dir, "data/screening_log.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l));
  assert.equal(log[0].abstract, FULL);
  assert.equal(log[0].abstract_source, "openalex");
  assert.equal(log[0].decision, "maybe", "the whole abstract names teachers and metacognition");
  assert.equal(log[0].reason, undefined);
  assert.match(log[0].rationale, /cut short/);
  assert.equal(log[1].decision, "exclude");
  const hits = JSON.parse(fs.readFileSync(path.join(dir, "data/search_run_hits.json"), "utf8"));
  assert.equal(hits.S03[0].abstract, FULL);
  assert.equal(hits.S03[0].status, "candidate");
  const papers = fs.readFileSync(path.join(dir, "data/papers.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l));
  assert.equal(papers[0].abstract, FULL);
});
