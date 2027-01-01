// /api/cited-paper with a local libSQL file and answers made up for the open indexes. Invented papers only.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createClient } from "@libsql/client";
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
  });
  assert.match(a.cache!, /max-age/);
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
  assert.equal((await ask(REF, { method: "POST" })).status, 405);
});

test("dates are written out, and only web links are kept", () => {
  assert.equal(citedDate({ date: "2024-05-11", year: 2024 }), "11 May 2024");
  assert.equal(citedDate({ date: "2025-03", year: 2025 }), "March 2025");
  assert.equal(citedDate({ date: "2022-01-01", year: 2022 }), "2022");
  assert.equal(citedDate({ date: null, year: 2001 }), "2001");
  assert.equal(readDetails({ title: "T", url: "javascript:alert(1)" })?.url, null);
});
