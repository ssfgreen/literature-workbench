// "Is this work in Zotero?" has one answer across the workbench (packages/core/src/zoteroLink.ts and
// src/utils/zoteroLink.ts). These tests hold every view to it: the answer is never "Not in Zotero" when
// Zotero or the database could not be asked, and no view makes its own Zotero link or lookup.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { createClient } from "@libsql/client";
import { checkPaperInZotero } from "../api/_zotero.js";
import { createCitedPaperHandler } from "../api/_routes/cited-paper.js";
import { askZotero, forgetZoteroAnswers, storedZoteroLink, zoteroLabel, zoteroWorkKey } from "../src/utils/zoteroLink.ts";
import { findLessonPdf } from "../src/utils/learnStore.ts";

const WORK = { title: "Why Readers Keep Notes: A Study", authors: ["Ada Example", "Ben Sample"], year: 2023, doi: "10.1234/notes.1" };

/** Answers fetch with what `answer` gives for each URL, and lists the URLs asked. */
async function withFetch<T>(answer: (url: string) => Response | Error, run: (asked: string[]) => Promise<T>): Promise<T> {
  const real = globalThis.fetch;
  const asked: string[] = [];
  globalThis.fetch = (async (input: unknown) => {
    const url = String(input);
    asked.push(url);
    const a = answer(url);
    if (a instanceof Error) throw a;
    return a;
  }) as typeof fetch;
  try {
    return await run(asked);
  } finally {
    globalThis.fetch = real;
    forgetZoteroAnswers();
  }
}
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

test("the records' own link is used as it is, and only a real item key makes one", () => {
  assert.deepEqual(storedZoteroLink({ ...WORK, zotero_item_key: "DG482FZ7", zotero_pdf_key: "XVHXJSLA" }), {
    state: "linked",
    key: "DG482FZ7",
    url: "zotero://select/library/items/DG482FZ7",
    pdfKey: "XVHXJSLA",
    from: "records",
  });
  assert.equal(storedZoteroLink({ ...WORK, zotero_item_key: "DG482FZ7", zotero_pdf_key: "XVHXJSLA", zotero_pdf_synced: false })?.pdfKey, null, "a PDF not yet uploaded cannot be read");
  assert.equal(storedZoteroLink(WORK), null);
  assert.equal(storedZoteroLink({ ...WORK, zotero_item_key: "not a key" }), null);
});

test("a work with no link in the records is asked of Zotero by DOI, title, first author and year", async () => {
  await withFetch(
    () => json({ ok: true, configured: true, found: true, hasPdf: true, pdfSyncedToCloud: true, zoteroItemKey: "DG482FZ7", zoteroPdfKey: "XVHXJSLA" }),
    async (asked) => {
      assert.deepEqual(await askZotero(WORK), { state: "linked", key: "DG482FZ7", pdfKey: "XVHXJSLA", pdfSynced: true });
      const q = new URL(asked[0], "https://site.example").searchParams;
      assert.deepEqual(Object.fromEntries(q), { title: WORK.title, doi: WORK.doi, author: "Ada Example", year: "2023" });
      // Asked once for one work, whichever view asks and however it writes the DOI.
      await askZotero({ ...WORK, doi: "https://doi.org/10.1234/NOTES.1", title: "Why readers keep notes" });
      assert.equal(asked.length, 1);
      assert.equal(zoteroWorkKey(WORK), "doi:10.1234/notes.1");
      // With no identifier, two works of one title and year are told apart by their first author.
      const intro = { title: "Introduction", year: 2020 };
      assert.notEqual(zoteroWorkKey({ ...intro, authors: ["Ada Example"] }), zoteroWorkKey({ ...intro, authors: ["Ben Sample"] }));
    },
  );
});

test("'Not in Zotero' is said only when Zotero answered that it has no such item", async () => {
  await withFetch(
    () => json({ ok: true, configured: true, found: false, hasPdf: false, pdfSyncedToCloud: false, zoteroItemKey: null, zoteroPdfKey: null }),
    async () => {
      const a = await askZotero(WORK);
      assert.deepEqual(a, { state: "absent" });
      assert.equal(zoteroLabel(a), "Not in Zotero");
    },
  );
  const failures: Array<() => Response | Error> = [
    () => json({ ok: false, error: "Zotero could not be searched (HTTP 503); try again shortly." }, 502),
    () => new Response("<html>gateway timeout</html>", { status: 504 }),
    () => new Error("network down"),
    () => json({ ok: true, configured: true, found: true, zoteroItemKey: null }),
  ];
  for (const fail of failures.slice(0, 3)) {
    await withFetch(fail, async (asked) => {
      const a = await askZotero(WORK);
      assert.equal(a.state, "unknown");
      assert.equal(zoteroLabel(a), "Zotero not checked");
      // Not kept: the next look asks again.
      await askZotero(WORK);
      assert.equal(asked.length, 2);
    });
  }
  // "Found" with no item to open is not a link.
  await withFetch(failures[3], async () => assert.equal((await askZotero(WORK)).state, "absent"));
});

test("a site with no Zotero key says what the records say, and does not claim to have checked", async () => {
  await withFetch(
    () => json({ ok: true, configured: false }),
    async () => {
      const a = await askZotero(WORK);
      assert.deepEqual(a, { state: "unknown", why: "This site is not connected to Zotero.", connected: false });
      assert.equal(zoteroLabel(a), "Not in Zotero");
    },
  );
});

test("the PDF reader finds a paper in Zotero through the same lookup", async () => {
  await withFetch(
    (url) => (url.includes("item=DG482FZ7") ? json({ ok: true, configured: true, found: true, hasPdf: true, pdfSyncedToCloud: true, zoteroItemKey: "DG482FZ7", zoteroPdfKey: "XVHXJSLA" }) : json({ ok: false, error: "item not passed" }, 400)),
    async () => {
      const pdf = await findLessonPdf({ doi: "", title: WORK.title, author: "Ada Example", year: 2023, zoteroItemKey: "DG482FZ7" });
      assert.deepEqual(pdf, { state: "ready", url: "/api/zotero-pdf?key=XVHXJSLA", zoteroItemKey: "DG482FZ7" });
    },
  );
  await withFetch(
    () => json({ ok: false, error: "Zotero could not be searched (HTTP 503); try again shortly." }, 502),
    async () => {
      const pdf = await findLessonPdf({ doi: "", title: WORK.title });
      assert.equal(pdf.state, "missing");
      assert.match((pdf as { reason: string }).reason, /could not be searched/, "a failed check is not 'not in your Zotero library'");
    },
  );
});

// --- The server side -------------------------------------------------------------------------------

const ITEM = { key: "DG482FZ7", data: { itemType: "conferencePaper", title: WORK.title, DOI: WORK.doi, creators: [{ firstName: "Ada", lastName: "Example" }], date: "2023-04-19" } };

/** Zotero's API, answered per path; `searches` decides each search by its `q`. */
async function withZotero<T>(searches: (q: string) => Response, run: () => Promise<T>): Promise<T> {
  return withFetch((url) => {
    const u = new URL(url);
    if (u.pathname.endsWith("/items/top")) return searches(u.searchParams.get("q") ?? "");
    if (u.pathname.endsWith("/children")) return json([]);
    return new Response("", { status: 404 });
  }, run);
}
const lookFor = () => checkPaperInZotero({ apiKey: "k", userId: "1", doi: WORK.doi, title: WORK.title, authors: WORK.authors, year: WORK.year });

test("Zotero is searched by DOI and by words, and an item found by any of the searches is the answer", async () => {
  const found = await withZotero((q) => json(q === WORK.doi ? [ITEM] : []), lookFor);
  assert.equal(found.found, true);
  assert.equal(found.zoteroItemKey, "DG482FZ7");
  // The DOI search has nothing (the item's DOI field is empty), a word search has it.
  const untitled = { ...ITEM, data: { ...ITEM.data, DOI: "" } };
  const byWords = await withZotero((q) => json(q === WORK.doi ? [] : [untitled]), lookFor);
  assert.equal(byWords.zoteroItemKey, "DG482FZ7");
});

test("a search Zotero refused is not 'not in Zotero': the lookup fails, so that it is tried again", async () => {
  await assert.rejects(
    withZotero((q) => (q === WORK.doi ? new Response("", { status: 500 }) : json([])), lookFor),
    /could not be searched \(HTTP 500\)/,
  );
  // Where another search found it all the same, that is the answer.
  const found = await withZotero((q) => (q === WORK.doi ? new Response("", { status: 500 }) : json([ITEM])), lookFor);
  assert.equal(found.zoteroItemKey, "DG482FZ7");
  // And every search answered with nothing is a real "not there".
  assert.deepEqual(await withZotero(() => json([]), lookFor), { found: false, hasPdf: false, pdfSyncedToCloud: false });
});

test("when Zotero asks for a pause (429), the lookup waits and asks again instead of answering 'not there'", async () => {
  let refusals = 0;
  const found = await withZotero((q) => {
    if (q === WORK.doi && refusals++ === 0) return new Response("", { status: 429, headers: { "Retry-After": "1" } });
    return json(q === WORK.doi ? [ITEM] : []);
  }, lookFor);
  assert.equal(refusals, 2, "the DOI search was asked again");
  assert.equal(found.zoteroItemKey, "DG482FZ7");
});

test("a work found by its DOI is not searched for by words as well", async () => {
  const qs: string[] = [];
  await withZotero((q) => (qs.push(q), json(q === WORK.doi ? [ITEM] : [])), lookFor);
  assert.deepEqual(qs, [WORK.doi]);
});

test("when a search by identifier was refused, the words are searched too: a preprint found by arXiv id does not stand in for the published paper", async () => {
  const preprint = { key: "PREPRINT", data: { itemType: "preprint", title: WORK.title, url: "https://arxiv.org/abs/2301.12345", creators: ITEM.data.creators, date: "2023" } };
  const found = await withZotero(
    (q) => (q === WORK.doi ? new Response("", { status: 500 }) : json(q === "2301.12345" ? [preprint] : [ITEM])),
    () => checkPaperInZotero({ apiKey: "k", userId: "1", doi: WORK.doi, arxivId: "2301.12345", title: WORK.title, authors: WORK.authors, year: WORK.year }),
  );
  assert.equal(found.zoteroItemKey, "DG482FZ7");
});

test("a title of short words is still searched for, and a work with nothing to search by is not 'not in Zotero'", async () => {
  const qs: string[] = [];
  const trust = { key: "TRUST123", data: { itemType: "book", title: "Trust", creators: [], date: "1995" } };
  const found = await withZotero((q) => (qs.push(q), json([trust])), () => checkPaperInZotero({ apiKey: "k", userId: "1", title: "Trust", authors: [], year: 1995 }));
  assert.deepEqual(qs, ["Trust"]);
  assert.equal(found.zoteroItemKey, "TRUST123");
  await assert.rejects(withZotero(() => json([]), () => checkPaperInZotero({ apiKey: "k", userId: "1", title: "  ", authors: [], year: null })), /nothing to search Zotero by/);
  // A title in another script cannot be compared: "not checked", never "not in Zotero".
  await assert.rejects(withZotero(() => json([]), () => checkPaperInZotero({ apiKey: "k", userId: "1", title: "機械学習と教育", authors: [], year: 2020 })), /cannot be compared/);
});

test("a search that cannot be made does not undo what another search found", async () => {
  const found = await withFetch(
    (url) => {
      const u = new URL(url);
      if (u.pathname.endsWith("/children")) return json([]);
      return u.searchParams.get("q") === WORK.doi ? new Error("network down") : json([ITEM]);
    },
    lookFor,
  );
  assert.equal(found.zoteroItemKey, "DG482FZ7");
});

test("the item a record is linked to is the answer even when the search for a better copy fails", async () => {
  const { default: zoteroPdf } = await import("../api/_routes/zotero-pdf.js");
  const env = { key: process.env.ZOTERO_API_KEY, user: process.env.ZOTERO_USER_ID };
  process.env.ZOTERO_API_KEY = "k";
  process.env.ZOTERO_USER_ID = "1";
  try {
    const answer = await withFetch(
      (url) => {
        const path = new URL(url).pathname;
        if (path.endsWith("/items/DG482FZ7")) return json(ITEM);
        if (path.endsWith("/children")) return json([]);
        return new Response("", { status: 500 });
      },
      () =>
        new Promise<{ status: number; body: any }>((done) => {
          const res = { setHeader() {}, status: (status: number) => ({ json: (body: any) => done({ status, body }) }) };
          void zoteroPdf({ method: "GET", query: { doi: WORK.doi, title: WORK.title, item: "DG482FZ7" }, headers: {} } as any, res as any);
        }),
    );
    assert.equal(answer.status, 200);
    assert.deepEqual([answer.body.found, answer.body.zoteroItemKey, answer.body.hasPdf], [true, "DG482FZ7", false]);
  } finally {
    for (const [name, was] of [["ZOTERO_API_KEY", env.key], ["ZOTERO_USER_ID", env.user]] as const) was === undefined ? delete process.env[name] : (process.env[name] = was);
  }
});

test("another author's paper of the same title, with another DOI, is not taken for the work", async () => {
  const other = { key: "OTHER123", data: { ...ITEM.data, DOI: "10.5678/other.2", creators: [{ firstName: "Cy", lastName: "Different" }] } };
  assert.equal((await withZotero(() => json([other]), lookFor)).found, false);
});

// --- The reference card's own records ---------------------------------------------------------------

const REF = "Ada Example and Ben Sample. 2023. Why Readers Keep Notes: A Study. In Proceedings of the Made-up Conference. 1–21. doi:10.1234/notes.1";

async function card(setup: (client: ReturnType<typeof createClient>) => Promise<void>, onQuery?: (sql: string) => void, net: (url: string) => Response = () => new Response("", { status: 404 }), ref = REF) {
  const client = createClient({ url: ":memory:" });
  await client.executeMultiple(`
    CREATE TABLE papers (id TEXT PRIMARY KEY, title TEXT, year INTEGER, venue TEXT, data TEXT);
    CREATE TABLE works (work_id TEXT PRIMARY KEY, legacy_paper_id TEXT, legacy_screening_id TEXT, title TEXT, year INTEGER, venue TEXT, data TEXT, retired_at TEXT);
    CREATE TABLE work_identifiers (scheme TEXT, value TEXT, work_id TEXT, PRIMARY KEY (scheme, value));
    CREATE TABLE screening_decisions (id TEXT PRIMARY KEY, decision TEXT, decided_at TEXT, applied_at TEXT);
  `);
  await setup(client);
  const sqls: string[] = [];
  const handler = createCitedPaperHandler({
    dbConfigured: () => true,
    query: async (sql: string, args: unknown[] = []) => {
      sqls.push(sql);
      onQuery?.(sql);
      return (await client.execute({ sql, args: args as any })).rows.map((r) => ({ ...r }));
    },
    fetch: async (url: string) => net(String(url)),
  } as any);
  const answer = await new Promise<{ status: number; body: any }>((done) => void handler({ method: "GET", query: { ref } } as any, { setHeader() {}, status: (status: number) => ({ json: (body: any) => done({ status, body }) }) } as any));
  client.close();
  return { ...answer, sqls };
}
const data = (more: object = {}) => JSON.stringify({ title: WORK.title, authors: WORK.authors, year: 2023, doi: WORK.doi, abstract: "Readers keep notes.", ...more });
const addWork = (client: ReturnType<typeof createClient>, id: string, screening: string, more: object = {}, paper: string | null = null) =>
  client.execute({ sql: "INSERT INTO works (work_id, legacy_paper_id, legacy_screening_id, title, year, data) VALUES (?, ?, ?, ?, 2023, ?)", args: [id, paper, screening, WORK.title, data({ id: screening, ...more })] });

test("a reference with a DOI finds its record, and the record's Zotero item, through the identifier index without reading every work", async () => {
  const a = await card(async (client) => {
    await addWork(client, "wrk_1", "scr-zotero-DG482FZ7", { zotero_item_key: "DG482FZ7", zotero_pdf_key: "XVHXJSLA" });
    await client.execute("INSERT INTO work_identifiers VALUES ('doi', '10.1234/notes.1', 'wrk_1')");
  });
  assert.equal(a.body.paper.zotero_item_key, "DG482FZ7");
  assert.equal(a.body.paper.zotero_pdf_key, "XVHXJSLA");
  assert.equal(a.body.paper.source, "screening");
  assert.ok(!a.body.partial);
  // (The library, some hundreds of papers, is still searched by title: it may hold the paper under another id.)
  assert.equal(a.sqls.filter((s) => /instr\(/.test(s) && /FROM works/.test(s)).length, 0, "the search that reads every one of the works is not needed");
});

test("a paper in the library is found through the index too, as the library's own record", async () => {
  const a = await card(async (client) => {
    await client.execute({ sql: "INSERT INTO papers VALUES ('example2023why', ?, 2023, null, ?)", args: [WORK.title, data({ zotero_item_key: "DG482FZ7" })] });
    await addWork(client, "wrk_1", "scr-1", {}, "example2023why");
    await client.execute("INSERT INTO work_identifiers VALUES ('doi', '10.1234/notes.1', 'wrk_1')");
  });
  assert.equal(a.body.paper.library_id, "example2023why");
  assert.equal(a.body.paper.zotero_item_key, "DG482FZ7");
});

test("of two records of the work, the one linked to Zotero is shown; a record the index does not know is still found", async () => {
  const a = await card(async (client) => {
    // No identifier rows at all: the index holds one work for a DOI, and a duplicate is not in it.
    await addWork(client, "wrk_dup", "rw-example", {});
    await addWork(client, "wrk_z", "scr-zotero-DG482FZ7", { zotero_item_key: "DG482FZ7" });
  });
  assert.equal(a.body.paper.zotero_item_key, "DG482FZ7");
});

test("a screening record found by an id does not hide the library's own paper", async () => {
  // The reference gives a preprint's arXiv id; the library holds the published paper, linked to Zotero.
  const ref = "Ada Example and Ben Sample. 2023. Why Readers Keep Notes: A Study. arXiv preprint arXiv:2301.12345";
  const a = await card(async (client) => {
    await client.execute({ sql: "INSERT INTO papers VALUES ('example2023why', ?, 2023, null, ?)", args: [WORK.title, data({ zotero_item_key: "DG482FZ7" })] });
    await addWork(client, "wrk_pre", "scr-preprint", { doi: "10.48550/arxiv.2301.12345" });
    await client.execute("INSERT INTO work_identifiers VALUES ('arxiv', '2301.12345', 'wrk_pre')");
  }, undefined, undefined, ref);
  assert.equal(a.body.paper.library_id, "example2023why");
  assert.equal(a.body.paper.zotero_item_key, "DG482FZ7");
});

test("which record is shown never depends on Zotero: a shorter-titled paper with a Zotero item does not replace the one named", async () => {
  const ref = "Ada Example. 2023. Designing feedback for student writing: a field study in schools. Journal of Synthetic Studies. doi:10.1234/full.1";
  const a = await card(async (client) => {
    const row = (id: string, title: string, more: object) => client.execute({ sql: "INSERT INTO papers VALUES (?, ?, 2023, null, ?)", args: [id, title, JSON.stringify({ title, authors: ["Ada Example"], year: 2023, abstract: "An abstract.", ...more })] });
    await row("full", "Designing feedback for student writing: a field study in schools", { doi: "10.1234/full.1" });
    await row("short", "Designing feedback for student writing", { doi: "10.1234/short.2", zotero_item_key: "SHORT123" });
  }, undefined, undefined, ref);
  assert.equal(a.body.paper.library_id, "full");
  assert.equal(a.body.paper.zotero_item_key, null, "another paper's Zotero item is not this one's");
});

test("when the records cannot be read the card is told so: what it shows of Zotero is then for Zotero to say", async () => {
  const crossref = { message: { title: [WORK.title], author: [{ given: "Ada", family: "Example" }], issued: { "date-parts": [[2023, 4, 19]] }, DOI: WORK.doi, abstract: "Readers keep notes." } };
  const a = await card(
    async (client) => void (await addWork(client, "wrk_1", "scr-zotero-DG482FZ7", { zotero_item_key: "DG482FZ7" })),
    () => {
      throw new Error("the database is busy");
    },
    (url) => (url.startsWith("https://api.crossref.org/works/10.1234") ? new Response(JSON.stringify(crossref)) : new Response("", { status: 404 })),
  );
  // The paper is shown from the indexes, marked as not the whole answer: the browser does not keep it, and
  // asks Zotero itself before it says anything about Zotero (e2e/citations.test.mjs).
  assert.equal(a.status, 200);
  assert.equal(a.body.partial, true);
  assert.equal(a.body.paper.source, "crossref");
  assert.equal(a.body.paper.zotero_item_key, null);
});

// --- No view goes its own way ------------------------------------------------------------------------

function sources(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    return statSync(path).isDirectory() ? sources(path) : /\.(ts|tsx)$/.test(name) ? [path] : [];
  });
}

test("no view builds a Zotero link or looks a paper up in Zotero by itself", () => {
  const src = join(import.meta.dirname, "..", "src");
  const own = join(src, "utils", "zoteroLink.ts");
  const offenders: string[] = [];
  for (const file of sources(src)) {
    if (file === own) continue;
    const text = readFileSync(file, "utf8");
    // An item's link is made by zoteroSelectUrl (a PDF annotation's zotero://open-pdf link is another thing).
    if (/zotero:\/\/select/.test(text)) offenders.push(`${file}: builds a zotero://select link; use zoteroSelectUrl`);
    // Where a paper is in Zotero is asked by askZotero or useZoteroLink (fetching a file by ?key= is another thing).
    if (/zotero-pdf\?(?!key=)/.test(text)) offenders.push(`${file}: asks /api/zotero-pdf where a paper is; use askZotero`);
  }
  assert.deepEqual(offenders, []);
});
