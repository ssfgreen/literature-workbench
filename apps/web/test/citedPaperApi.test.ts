// /api/cited-paper with a local libSQL file and answers made up for the open indexes. Invented papers only.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createClient } from "@libsql/client";
import { citedWorkId, doiOfCitedWork, isCitedWorkId } from "@lit-workbench/core/citedWork";
import { createPaperMarksHandler } from "../api/_routes/paper-marks.js";
import { createAbstractHighlightsHandler } from "../api/_routes/abstract-highlights.js";
import { arxivIn, createCitedPaperHandler, doisIn, namedBy, titleGuess } from "../api/_routes/cited-paper.js";
import { citedDate, readDetails } from "../src/utils/citedPaper.ts";

const REF = "Ada Example and Ben Sample. 2019. Readers and Their Notes: A Study. Journal of Synthetic Studies 1, 1 (2019), 1–9. doi:10.1234/notes.1";
const CROSSREF = {
  message: {
    title: ["Readers and their notes"],
    subtitle: ["A study"],
    author: [{ given: "Ada", family: "Example" }, { given: "Ben", family: "Sample" }],
    issued: { "date-parts": [[2019, 5, 11]] },
    "container-title": ["Journal of Synthetic Studies"],
    DOI: "10.1234/notes.1",
    abstract: "<jats:p>Readers keep notes.</jats:p>",
  },
};

type Call = { status: number; body: any; cache?: string };
async function ask(ref: string | undefined, opts: { net?: (url: string) => unknown; query?: (sql: string, args: unknown[]) => Promise<any[]>; method?: string } = {}) {
  const urls: string[] = [];
  const handler = createCitedPaperHandler({
    dbConfigured: () => !!opts.query,
    query: opts.query ?? (async () => []),
    fetch: async (url: string) => {
      urls.push(url);
      const a = opts.net?.(url);
      if (a instanceof Error) throw a;
      return a === undefined ? new Response("", { status: 404 }) : new Response(typeof a === "string" ? a : JSON.stringify(a));
    },
  } as any);
  const headers = new Map<string, string>();
  const res = await new Promise<Call>((done) => {
    void handler({ method: opts.method ?? "GET", query: { ref } } as any, { setHeader: (k: string, v: string) => headers.set(k, v), status: (status: number) => ({ json: (body: any) => done({ status, body, cache: headers.get("Cache-Control") }) }) } as any);
  });
  return { ...res, urls };
}

test("a reference with a DOI is answered with its title, authors, venue, date and abstract", async () => {
  const a = await ask(REF, { net: (u) => (u.startsWith("https://api.crossref.org/works/10.1234") ? CROSSREF : undefined) });
  assert.equal(a.status, 200);
  assert.deepEqual(a.body.paper, {
    title: "Readers and their notes: A study",
    authors: ["Ada Example", "Ben Sample"],
    year: 2019,
    date: "2019-05-11",
    venue: "Journal of Synthetic Studies",
    doi: "10.1234/notes.1",
    url: "https://doi.org/10.1234/notes.1",
    abstract: "Readers keep notes.",
    source: "crossref",
    library_id: null,
    zotero_item_key: null,
    zotero_pdf_key: null,
    highlight_id: "scr-doi:10.1234:notes.1",
  });
  assert.equal(a.cache, "no-store", "an answer kept by the browser would hide that the paper was added, or is in Zotero now");
});

test("the owner's own record comes first, and nothing is asked of the indexes", async () => {
  const client = createClient({ url: ":memory:" });
  await client.execute("CREATE TABLE papers (id TEXT, title TEXT, year INTEGER, venue TEXT, data TEXT)");
  const data = { title: "Readers and their notes: a study", authors: ["Ada Example", "Ben Sample"], year: 2019, venue: "JSS", abstract: "From the library." };
  await client.execute({ sql: "INSERT INTO papers VALUES ('example2019readers', ?, 2019, 'JSS', ?)", args: [data.title, JSON.stringify(data)] });
  const query = async (sql: string, args: unknown[]) => (await client.execute({ sql, args: args as any })).rows.map((r) => ({ ...r }));
  const a = await ask(REF, { query });
  assert.equal(a.body.paper.library_id, "example2019readers");
  assert.equal(a.body.paper.abstract, "From the library.");
  assert.deepEqual(a.urls, []);
  client.close();
});

test("a wrong paper is never shown: what the DOI or the search finds must be the one the entry names", async () => {
  const other = { message: { ...CROSSREF.message, title: ["Gadgets in the library"], subtitle: [] } };
  const a = await ask(REF, { net: (u) => (u.includes("/works?") ? { message: { items: [other.message] } } : other) });
  assert.deepEqual(a.body, { ok: true, found: false });
  assert.equal(a.cache, "no-store");
  const paper = (title: string, authors: string[], year: number) => ({ title, authors, year });
  assert.ok(namedBy("Example, A. (2009). Trust. Nowhere Press.", paper("Trust", ["Ada Example"], 1966)), "another edition of a book");
  assert.ok(!namedBy("Example, A. (2009). Trust in automation. Nowhere Press.", paper("Trust", ["Ada Example"], 2009)), "a title inside a longer one");
  assert.ok(!namedBy(REF, paper("Readers and Their Notes: A Study", ["Cy Placeholder"], 2019)), "another author");
  assert.ok(!namedBy(REF, paper("Ada Example and Ben Sample", [], 2019)), "a record whose title is the authors");
});

test("one index being down or slow does not hide what another has, and a missing database is not an error", async () => {
  const openalex = { title: "Readers and Their Notes: A Study", authorships: [{ author: { display_name: "Ada Example" } }], publication_year: 2019, abstract_inverted_index: { Readers: [0], keep: [1], "notes.": [2] } };
  const a = await ask(REF, { net: (u) => (u.startsWith("https://api.openalex.org/works/") ? openalex : new Error("down")) });
  assert.equal(a.body.paper.abstract, "Readers keep notes.");
  assert.equal((await ask(REF, { net: () => undefined, query: async () => Promise.reject(new Error("no database")) })).body.found, false);
});

test("an outage is an error to try again, not an answer to keep", async () => {
  const a = await ask(REF, { net: () => new Error("down") });
  assert.deepEqual([a.status, a.body.ok, a.cache], [503, false, "no-store"]);
  // Found, but the service that may have the abstract is down.
  const bare = { message: { ...CROSSREF.message, abstract: undefined } };
  const b = await ask(REF, { net: (u) => (u.includes("crossref") ? bare : new Error("down")) });
  assert.deepEqual([b.body.found, b.body.partial, b.cache], [true, true, "no-store"]);
});

test("a broken record with the authors as its title is passed over for the real one", async () => {
  const ref = "Ada Example, Ben Sample, Cy Placeholder, and Dee Mock. 2021. Scaling up the checking of facts. Journal of Nothing 7, 36.";
  const query = async () => [{ id: "w1", title: "Cy Placeholder and Dee Mock", year: 2021, data: "{}" }];
  const real = { title: ["Scaling up the checking of facts"], author: [{ given: "Ada", family: "Example" }], issued: { "date-parts": [[2021]] } };
  const a = await ask(ref, { query, net: (u) => (u.includes("crossref") ? { message: { items: [real] } } : undefined) });
  assert.equal(a.body.paper.title, "Scaling up the checking of facts");
  assert.ok(namedBy(ref, { title: "Scaling up the checking of facts", authors: [], year: 2021 }), "no authors, but the right title");
});

test("ids are read from an entry though a line break cut them, and a title from either style", () => {
  assert.deepEqual(doisIn("doi: 10.1234/abc.2410. 09024. URL"), ["10.1234/abc.2410", "10.1234/abc.2410.09024"]);
  assert.equal(arxivIn("arXiv preprint, arXiv:2410. 09024, 2024."), "2410.09024");
  assert.equal(arxivIn("Journal 2410.09024"), null);
  assert.equal(titleGuess(REF), "Readers and Their Notes: A Study");
  assert.equal(titleGuess("Example, A., & Sample, B. (2016). Cognitive gadgets. Trends, 20(9)."), "Cognitive gadgets");
  assert.equal(titleGuess("Example, J. A Pattern of Notes. Nowhere Press, 1938."), "A Pattern of Notes");
});

test("a bad request is refused", async () => {
  assert.equal((await ask(undefined)).status, 400);
  assert.equal((await ask("x".repeat(1501))).status, 400);
  assert.equal((await ask(REF, { method: "PUT" })).status, 405);
});

test("dates are written out, and only web links are kept", () => {
  assert.equal(citedDate({ date: "2024-05-11", year: 2024 }), "11 May 2024");
  assert.equal(citedDate({ date: "2025-03", year: 2025 }), "March 2025");
  assert.equal(citedDate({ date: "2022-01-01", year: 2022 }), "2022");
  assert.equal(citedDate({ date: null, year: 2001 }), "2001");
  assert.equal(readDetails({ title: "T", url: "javascript:alert(1)" })?.url, null);
});

test("a cited work's id is the same each time and gives its DOI back", () => {
  for (const doi of ["10.1234/notes.1", "10.1016/s0742-051x(98)00025-0", "10.1234/a_b/c:1"]) {
    const id = citedWorkId({ title: "Anything", doi: doi.toUpperCase() });
    assert.match(id, /^[\w.:-]{1,120}$/);
    assert.ok(isCitedWorkId(id));
    assert.equal(doiOfCitedWork(id), doi);
  }
  const bare = citedWorkId({ title: "Readers, and Their Notes", year: 2019 });
  assert.equal(bare, citedWorkId({ title: "Readers and their notes", year: 2019 }));
  assert.notEqual(bare, citedWorkId({ title: "Readers and their notes", year: 2020 }));
  assert.match(citedWorkId({ title: "\u8aad\u66f8" }), /^[\w.:-]{1,120}$/);
  assert.equal(doiOfCitedWork(bare), null);
});

/** A database with the tables that adding a paper touches, and the endpoints that use it. */
async function library({ retired = true } = {}) {
  const client = createClient({ url: ":memory:" });
  await client.executeMultiple(`
    CREATE TABLE papers (id TEXT PRIMARY KEY, title TEXT, year INTEGER, venue TEXT, data TEXT);
    CREATE TABLE works (work_id TEXT PRIMARY KEY, citekey TEXT, legacy_paper_id TEXT, legacy_screening_id TEXT, title TEXT, year INTEGER, venue TEXT, data TEXT${retired ? ", retired_at TEXT" : ""});
    CREATE TABLE work_identifiers (scheme TEXT, value TEXT, work_id TEXT, PRIMARY KEY (scheme, value));
    CREATE TABLE memory_prompts (id TEXT, paper_id TEXT);
    CREATE TABLE search_runs (id TEXT PRIMARY KEY, date TEXT, channel TEXT, lens_id TEXT, source TEXT, query TEXT, data TEXT NOT NULL);
    CREATE TABLE screening_log (id TEXT PRIMARY KEY, paper_id TEXT, run_id TEXT, stage TEXT, decision TEXT, reason TEXT, decided_by TEXT, date TEXT, title TEXT, doi TEXT, has_abstract INTEGER NOT NULL DEFAULT 0, data TEXT NOT NULL);
    CREATE TABLE screening_decisions (id TEXT PRIMARY KEY, work_id TEXT, decision TEXT NOT NULL, note TEXT, decided_at TEXT NOT NULL, applied_at TEXT);
  `);
  const query = async (sql: string, args: unknown[] = []) => (await client.execute({ sql, args: args as any })).rows.map((r) => ({ ...r })) as any[];
  const writeBatch = (statements: any[]) => client.batch(statements, "write");
  let runs = 0;
  let apply: () => unknown = () => ({ status: 200, body: { ok: true } });
  const call = (handler: any, method: string, body: unknown, q: unknown = {}) =>
    new Promise<Call>((done) => void handler({ method, body, query: q, headers: {} }, { setHeader() {}, status: (status: number) => ({ json: (b: any) => done({ status, body: b }) }) }));
  const db = { dbConfigured: () => true, query, writeBatch };
  const cited = createCitedPaperHandler({
    ...db,
    passcodeOk: () => true,
    startApply: async () => (runs++, apply()),
    fetch: async (u: string) => (String(u).includes("crossref.org/works/10.1234") ? new Response(JSON.stringify(CROSSREF)) : new Response("", { status: 404 })),
  } as any);
  const marks = createAbstractHighlightsHandler(db as any);
  return {
    client,
    query,
    runs: () => runs,
    onApply: (f: () => unknown) => (apply = f),
    look: () => call(cited, "GET", undefined, { ref: REF }),
    add: (paper: unknown, ref = REF) => call(cited, "POST", { ref, paper }),
    marks: (body?: unknown) => call(marks, body ? "POST" : "GET", body),
  };
}

test("adding a cited paper saves a screening record with the owner's Include, starts the apply step, and is safe to repeat", async () => {
  const lib = await library();
  const found = (await lib.look()).body.paper;
  assert.equal(found.adding, undefined);
  assert.deepEqual((await lib.add(found)).body, { ok: true, adding: true, started: true });
  const [rec] = await lib.query("SELECT * FROM screening_log");
  const data = JSON.parse(rec.data);
  assert.deepEqual([rec.id, rec.decision, rec.has_abstract, data.title, data.doi, data.abstract], [found.highlight_id, "maybe", 1, found.title, found.doi, found.abstract]);
  const [decision] = await lib.query("SELECT * FROM screening_decisions");
  assert.deepEqual([decision.id, decision.decision, decision.applied_at], [rec.id, "include", null]);
  const [run] = await lib.query("SELECT * FROM search_runs");
  assert.deepEqual([run.id, run.channel, JSON.parse(run.data).records_returned], [rec.run_id, "citation_snowball", 1]);
  assert.equal((await lib.look()).body.paper.adding, true);

  lib.onApply(() => ({ status: 502, body: { error: "GitHub is down" } }));
  assert.deepEqual((await lib.add(found)).body, { ok: true, adding: true, started: false, error: "GitHub is down" });
  assert.equal((await lib.query("SELECT * FROM screening_log")).length, 1);
  assert.equal(lib.runs(), 2);
  lib.client.close();
});

for (const retired of [true, false])
  test(`adding a paper that is there says so, and one that was screened uses its record (works ${retired ? "with" : "without"} retired_at)`, async () => {
  const lib = await library({ retired });
  const found = (await lib.look()).body.paper;
  const { abstract: _, ...bare } = { ...found, zotero_item_key: undefined };
  await lib.query("INSERT INTO works (work_id, legacy_screening_id, title, year, data) VALUES ('wrk_1', 'scr-old-1', ?, 2019, ?)", [found.title, JSON.stringify(bare)]);
  await lib.query("INSERT INTO screening_log (id, decision, title, data) VALUES ('scr-old-1', 'needs_abstract', ?, ?)", [found.title, JSON.stringify({ ...bare, id: "scr-old-1", decision: "needs_abstract" })]);
  assert.equal((await lib.look()).body.paper.highlight_id, "scr-old-1");
  assert.equal((await lib.add(found)).body.adding, true);
  const [rec] = await lib.query("SELECT * FROM screening_log");
  const data = JSON.parse(rec.data);
  assert.deepEqual([rec.id, rec.decision, data.decision, rec.has_abstract, data.abstract], ["scr-old-1", "maybe", "maybe", 1, found.abstract], "apply takes an Include only on a record that is open");
  assert.equal((await lib.query("SELECT work_id FROM screening_decisions WHERE id = 'scr-old-1'"))[0].work_id, retired ? "wrk_1" : null);

  await lib.query("INSERT INTO papers VALUES ('example2019readers', ?, 2019, 'JSS', ?)", [found.title, JSON.stringify(bare)]);
  const runs = lib.runs();
  assert.deepEqual((await lib.add(found)).body, { ok: true, library_id: "example2019readers" });
  assert.equal(lib.runs(), runs);
  // Details that are not those of the reference are refused.
  assert.equal((await lib.add({ ...found, title: "Something else altogether" })).status, 400);
  assert.equal((await lib.add(null)).status, 400);
  lib.client.close();
});

test("a database that fails while a paper is being added is said to have failed, not that nothing is being added", async () => {
  const lib = await library();
  await lib.add((await lib.look()).body.paper);
  await lib.query("ALTER TABLE screening_decisions RENAME COLUMN decided_at TO broken");
  const a = (await lib.look()).body;
  assert.deepEqual([a.partial, a.paper.adding], [true, undefined]);
  lib.client.close();
});

test("a page saved to Zotero without authors is shown with them, and joins the library with them", async () => {
  const lib = await library();
  const bare = { title: "Readers and their notes", authors: [], year: null, doi: "10.1234/notes.1", abstract: "The owner's own copy of the abstract, which is long enough to be one and is kept as it is.", zotero_item_key: "ABCD2345" };
  await lib.query("INSERT INTO works (work_id, legacy_screening_id, title, data) VALUES ('wrk_1', 'scr-zotero-1', ?, ?)", [bare.title, JSON.stringify(bare)]);
  await lib.query("INSERT INTO screening_log (id, decision, title, has_abstract, data) VALUES ('scr-zotero-1', 'maybe', ?, 1, ?)", [bare.title, JSON.stringify(bare)]);
  const found = (await lib.look()).body.paper;
  assert.ok(found.authors.length && found.year && found.venue);
  assert.deepEqual([found.abstract, found.zotero_item_key, found.source], [bare.abstract, "ABCD2345", "screening"]);
  await lib.add(found);
  const data = JSON.parse((await lib.query("SELECT data FROM screening_log"))[0].data);
  assert.deepEqual([data.authors, data.year, data.venue, data.abstract], [found.authors, found.year, found.venue, bare.abstract]);
  lib.client.close();
});

test("marks on the text of a paper opened from a reference move to it once it is in the library", async () => {
  const lib = await library();
  const handler = createPaperMarksHandler({ dbConfigured: () => true, query: lib.query, writeBatch: lib.client.batch.bind(lib.client) } as any);
  const call = (method: string, query: unknown, body?: unknown) =>
    new Promise<any>((done) => void handler({ method, query, body, headers: {} } as any, { setHeader() {}, status: () => ({ json: done }) } as any));
  await lib.query("CREATE TABLE reading_list (item_id TEXT PRIMARY KEY)");
  await lib.query("INSERT INTO reading_list VALUES ('scr-listed')");
  const old = citedWorkId({ title: "Readers", doi: "10.1234/notes.1" });
  const mark = { id: "m1", page: 1, quote: "a few words", color: "yellow" };
  for (const work of [old, "scr-listed"]) await call("POST", {}, { work, save: [mark] });
  assert.equal((await call("GET", { work: old })).marks.length, 1);
  await lib.query("INSERT INTO papers VALUES ('example2019readers', 'Readers', 2019, '', '{}'), ('listed', 'Listed', 2019, '', '{}')");
  await lib.query("INSERT INTO screening_log (id, paper_id, decision, title, data) VALUES ('scr-listed', 'listed', 'include', 'Listed', '{}')");
  await lib.query("INSERT INTO works (work_id, legacy_paper_id, title, data) VALUES ('wrk_1', 'example2019readers', 'Readers', '{}')");
  await lib.query("INSERT INTO work_identifiers VALUES ('doi', '10.1234/notes.1', 'wrk_1')");
  assert.equal((await call("GET", { work: "example2019readers" })).marks.length, 1);
  // Changed in a browser that still has the old id: the change is kept, once.
  await call("POST", {}, { work: old, save: [{ ...mark, comment: "later" }] });
  assert.deepEqual((await call("GET", { work: "example2019readers" })).marks.map((m: any) => m.comment), ["later"]);
  // Seen and removed there too.
  assert.equal((await call("GET", { work: old })).marks.length, 1);
  await call("POST", {}, { work: old, remove: ["m1"] });
  assert.equal((await call("GET", { work: "example2019readers" })).marks.length, 0);
  assert.equal((await call("GET", { work: "scr-listed" })).marks.length, 1, "a reading list entry's marks stay under its id");
  lib.client.close();
});

test("a retired work is not taken for the cited one, and a work whose screening record is gone gets a new one", async () => {
  const lib = await library();
  const found = (await lib.look()).body.paper;
  await lib.query("INSERT INTO works (work_id, legacy_screening_id, title, year, data, retired_at) VALUES ('wrk_1', 'scr-gone', ?, 2019, ?, '2026-12-01')", [found.title, JSON.stringify({ ...found, source: undefined })]);
  assert.equal((await lib.look()).body.paper.highlight_id, found.highlight_id);
  await lib.query("UPDATE works SET retired_at = NULL");
  await lib.add(found);
  assert.deepEqual((await lib.query("SELECT id, decision FROM screening_log")), [{ id: "scr-gone", decision: "maybe" }]);
  lib.client.close();
});

test("an Include that no run has taken for a while is said to be late, so that it can be sent again", async () => {
  const lib = await library();
  const found = (await lib.look()).body.paper;
  await lib.add(found);
  assert.equal((await lib.look()).body.paper.late, undefined);
  await lib.query("UPDATE screening_decisions SET decided_at = '2026-12-01T00:00:00.000Z'");
  assert.equal((await lib.look()).body.paper.late, true);
  await lib.add(found);
  assert.equal((await lib.look()).body.paper.late, undefined, "sent again, it has its time again");
  lib.client.close();
});

test("highlights on a screened work move to the paper it became, and an arXiv paper is found by its arXiv id", async () => {
  const lib = await library({ retired: false });
  await lib.query("INSERT INTO papers VALUES ('sample2018gadgets', 'Gadgets', 2018, '', '{}')");
  await lib.query("INSERT INTO screening_log (id, paper_id, decision, title, data) VALUES ('scr-old-7', 'sample2018gadgets', 'include', 'Gadgets', '{}'), ('scr-old-8', NULL, 'maybe', 'Other', '{}')");
  await lib.query("INSERT INTO works (work_id, legacy_paper_id, title, data) VALUES ('wrk_2', 'mock2024arxiv', 'Preprint', '{}')");
  await lib.query("INSERT INTO work_identifiers VALUES ('arxiv', '2410.09024', 'wrk_2')");
  const mark = (id: string, paper_id: string) => ({ id, paper_id, start: 0, end: 7, quote: "Gadgets", colour: "yellow" });
  const rows = (await lib.marks({ upsert: [mark("mark-0001", "scr-old-7"), mark("mark-0002", "scr-old-8"), mark("mark-0003", citedWorkId({ title: "Preprint", doi: "10.48550/arXiv.2410.09024" }))] })).body.rows;
  assert.deepEqual(Object.fromEntries(rows.map((r: any) => [r.id, r.paper_id])), { "mark-0001": "sample2018gadgets", "mark-0002": "scr-old-8", "mark-0003": "mock2024arxiv" });
  // The same words highlighted on both records stay two, as the copy to Zotero expects.
  const twice = (await lib.marks({ upsert: [mark("mark-0004", "scr-old-7")] })).body.rows;
  assert.equal(twice.find((r: any) => r.id === "mark-0004").paper_id, "scr-old-7");
  lib.client.close();
});

test("highlights and prompts on a cited paper move to the paper once it is in the library, however it got there", async () => {
  const lib = await library();
  const id = citedWorkId({ title: "Readers", doi: "10.1234/notes.1" });
  const mark = { id: "mark-0001", paper_id: id, paper_title: "Readers and their notes", start: 0, end: 7, quote: "Readers", colour: "yellow" };
  const first = (await lib.marks({ upsert: [mark] })).body.rows[0];
  assert.deepEqual([first.paper_id, first.paper_title], [id, "Readers and their notes"]);
  await lib.query("INSERT INTO memory_prompts VALUES ('p1', ?)", [id]);
  await lib.query("INSERT INTO works (work_id, legacy_paper_id, legacy_screening_id, title, data) VALUES ('wrk_1', 'example2019readers', 'scr-zotero-1', 'Readers', '{}')");
  await lib.query("INSERT INTO work_identifiers VALUES ('doi', '10.1234/notes.1', 'wrk_1')");
  assert.equal((await lib.marks()).body.rows[0].paper_id, "example2019readers");
  assert.equal((await lib.query("SELECT paper_id FROM memory_prompts"))[0].paper_id, "example2019readers");
  // One written with Prompt alone, which leaves no highlight, moves too.
  await lib.query("DELETE FROM abstract_highlights");
  await lib.query("INSERT INTO memory_prompts VALUES ('p2', ?)", [id]);
  await lib.marks();
  assert.equal((await lib.query("SELECT COUNT(*) AS n FROM memory_prompts WHERE paper_id = 'example2019readers'"))[0].n, 2);
  // A browser that still has the old id does not undo it.
  assert.equal((await lib.marks({ upsert: [{ ...mark, colour: "blue" }] })).body.rows[0].paper_id, "example2019readers");
  lib.client.close();
});

test("a book that Crossref has no authors for is shown with its editors, or with the authors another index has", async () => {
  const bare = { message: { ...CROSSREF.message, author: undefined, subtitle: undefined, title: ["Readers and Their Notes: A Study"] } };
  const openalex = { title: "Readers and Their Notes: A Study", authorships: [{ author: { display_name: "Synthetic Council" } }], publication_year: 2019 };
  const a = await ask(REF, { net: (u) => (u.startsWith("https://api.crossref.org/works/10.1234") ? bare : u.startsWith("https://api.openalex.org/works/") ? openalex : undefined) });
  assert.deepEqual([a.body.paper.authors, a.body.paper.source], [["Synthetic Council"], "crossref"]);
  const edited = { message: { ...bare.message, editor: [{ given: "Ed", family: "Itor" }] } };
  const b = await ask(REF, { net: (u) => (u.startsWith("https://api.crossref.org/works/10.1234") ? edited : undefined) });
  assert.deepEqual(b.body.paper.authors, ["Ed Itor"]);
});
