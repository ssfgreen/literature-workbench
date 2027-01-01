// End to end: `lit zotero strays` against a small stand-in for Zotero's API, with Crossref answered from
// made-up records and the database in memory. No live calls.
import { test, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { paper, setupRepo, writePapers } from "./helpers/repo.ts";
import { startFakeTurso } from "./helpers/fakeTurso.ts";

const dir = setupRepo();
const turso = await startFakeTurso();
after(() => turso.close());
process.env.TURSO_DATABASE_URL = turso.url;
process.env.ZOTERO_API_KEY = "test-key-not-real";
process.env.ZOTERO_API_BASE = "https://zotero.example";

/** A one page PDF of Helvetica lines, the first of them larger. */
function textPdf(lines: string[]): string {
  const content = `BT /F1 11 Tf 60 720 Td 14 TL\n${lines.map((l, i) => `/F1 ${i ? 11 : 18} Tf (${l.replace(/[\\()]/g, "\\$&")}) Tj T*`).join("\n")}\nET`;
  const objects = [
    "<< /Type /Catalog /Pages 2 0 R >>",
    "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
    "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 5 0 R >> >> /Contents 4 0 R >>",
    `<< /Length ${content.length} >>\nstream\n${content}\nendstream`,
    "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
  ];
  let out = "%PDF-1.4\n";
  const at = objects.map((o, i) => {
    const start = out.length;
    out += `${i + 1} 0 obj\n${o}\nendobj\n`;
    return start;
  });
  const xref = out.length;
  out += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n${at.map((o) => `${String(o).padStart(10, "0")} 00000 n \n`).join("")}`;
  return `${out}trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
}

const KNOWN = {
  DOI: "10.1234/notes.1",
  type: "journal-article",
  title: ["Why readers keep notes in the margin"],
  author: [{ given: "Ada", family: "Example" }, { given: "Ben", family: "Sample" }],
  "container-title": ["Journal of Synthetic Studies"],
  issued: { "date-parts": [[2019, 5]] },
};
const filler = "These words stand for the body of the paper and say nothing that matters to anyone who may read them here.";
const FILES: Record<string, string> = {
  STRAY001: textPdf(["Why readers keep notes in the margin", "Ada Example and Ben Sample", "https://doi.org/10.1234/notes.1", filler, filler]),
  STRAY002: textPdf(["A talk nobody published", "Cy Placeholder", filler, filler]),
};

interface Item {
  version: number;
  data: Record<string, any>;
}
let items: Map<string, Item>;
let version: number;
let log: string[];
let crossrefDown: boolean;
/** Called with every request to Zotero, before it is answered. */
let meanwhile: (request: string) => void = () => undefined;
const attachment = (filename: string, over = {}) => ({ itemType: "attachment", linkMode: "imported_file", contentType: "application/pdf", title: filename, filename, md5: filename, tags: [], collections: ["COLL0001"], ...over });
const add = (key: string, data: Record<string, any>) => items.set(key, { version: ++version, data: { key, ...data } });
const writes = () => log.filter((l) => !l.startsWith("GET"));

beforeEach(() => {
  items = new Map();
  version = 10;
  log = [];
  crossrefDown = false;
  meanwhile = () => undefined;
  add("STRAY001", attachment("one.pdf"));
  add("STRAY002", attachment("two.pdf"));
  turso.db.exec("DROP TABLE IF EXISTS zotero_strays; CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT); DELETE FROM meta;");
});

const realFetch = globalThis.fetch;
after(() => void (globalThis.fetch = realFetch));
globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
  const url = new URL(String(input));
  const json = (body: unknown, status = 200, headers: Record<string, string> = {}) =>
    new Response(status === 204 ? null : JSON.stringify(body), { status, headers: { "Content-Type": "application/json", "Last-Modified-Version": String(version), ...headers } });
  if (url.hostname === "api.crossref.org") {
    if (crossrefDown) return json({}, 400);
    if (url.pathname === "/works") return json({ message: { items: [KNOWN] } });
    return decodeURIComponent(url.pathname).endsWith(KNOWN.DOI) ? json({ message: KNOWN }) : json({}, 404);
  }
  if (url.hostname !== "zotero.example") return realFetch(input, init);
  const method = init?.method ?? "GET";
  log.push(`${method} ${url.pathname}`);
  meanwhile(`${method} ${url.pathname}${url.search}`);
  if (url.pathname === "/keys/current") return json({ userID: 1 });
  const [, key, sub] = url.pathname.match(/^\/users\/1\/items(?:\/(\w+))?(?:\/(\w+))?$/) ?? [];
  const shown = ([k, i]: [string, Item]) => ({ key: k, version: i.version, data: i.data, meta: { numChildren: [...items.values()].filter((c) => c.data.parentItem === k).length } });
  const list = (keep: (i: Item) => boolean) => {
    const all = [...items].filter(([, i]) => !i.data.deleted && keep(i)).map(shown);
    return json(all, 200, { "Total-Results": String(all.length) });
  };
  if (method === "POST") {
    const [data] = JSON.parse(String(init!.body));
    add("MADE0001", data);
    return json({ successful: { "0": { key: "MADE0001", version } } });
  }
  if (!key) return list((i) => (url.searchParams.get("itemType") === "attachment" ? i.data.itemType === "attachment" : true));
  if (key === "top") return list((i) => !i.data.parentItem && i.data.itemType !== "attachment");
  if (sub === "file") return FILES[key] ? new Response(FILES[key]) : json({}, 404);
  if (sub === "children") return list((i) => i.data.parentItem === key);
  const it = items.get(key);
  if (!it) return json({}, 404);
  if (method === "GET") return json(shown([key, it]));
  if (Number(new Headers(init?.headers).get("If-Unmodified-Since-Version")) !== it.version) return json({}, 412);
  Object.assign(it.data, JSON.parse(String(init!.body)));
  it.version = ++version;
  return json(null, 204);
}) as typeof fetch;

const { runStrays, undoStrayRun } = await import("../src/zoteroStrays.ts");
const rows = () => Object.fromEntries((turso.db.prepare("SELECT attachment_key, state FROM zotero_strays").all() as any[]).map((r) => [r.attachment_key, r.state]));

test("by default it lists what it found and changes nothing in Zotero; a PDF is read once", async () => {
  const res = await runStrays();
  assert.deepEqual(res.failed, []);
  assert.deepEqual(res.open.map((o) => [o.key, o.action, o.sure]), [["STRAY001", "create", true], ["STRAY002", null, false]]);
  assert.deepEqual(rows(), { STRAY001: "open", STRAY002: "open" });
  assert.deepEqual(writes(), []);

  log = [];
  const again = await runStrays();
  assert.equal(again.identified, 0);
  assert.equal(log.some((l) => l.endsWith("/file")), false);

  // The entry it lacked has been added in Zotero since: it goes there now, not under a second one.
  add("ENTRY001", { itemType: "journalArticle", title: "Why readers keep notes in the margin", DOI: "10.1234/notes.1", creators: [{ creatorType: "author", firstName: "Ada", lastName: "Example" }] });
  const third = await runStrays();
  assert.equal(third.open[0].action, "attach");
});

test("--dry-run writes nothing here either", async () => {
  await runStrays({ dryRun: true, fileSure: true });
  assert.deepEqual(writes(), []);
  assert.equal(turso.db.prepare("SELECT count(*) AS n FROM sqlite_master WHERE name = 'zotero_strays'").get()!.n, 0);
});

test("with the owner's setting on, only the sure one is filed; undone, it is never filed again", async () => {
  turso.db.exec("INSERT INTO meta VALUES ('zotero_stray_filing', 'auto')");
  const res = await runStrays();
  assert.deepEqual(res.filed.map((f) => [f.key, f.created]), [["STRAY001", true]]);
  assert.equal(items.get("STRAY001")!.data.parentItem, "MADE0001");
  assert.equal(items.get("MADE0001")!.data.DOI, "10.1234/notes.1");
  assert.deepEqual(rows(), { STRAY001: "filed", STRAY002: "open" });
  assert.equal(items.get("STRAY002")!.data.parentItem, undefined);

  assert.deepEqual(await undoStrayRun("STRAY001"), { undone: "STRAY001", entry_kept: false });
  assert.deepEqual(items.get("STRAY001")!.data.collections, ["COLL0001"]);
  assert.equal(items.get("MADE0001")!.data.deleted, 1);
  log = [];
  assert.deepEqual((await runStrays()).filed, []);
  assert.deepEqual(writes(), []);
  assert.equal(rows().STRAY001, "left");
});

test("taken out of its entry by hand in Zotero, it is left alone; filed by hand, it leaves the list", async () => {
  await runStrays({ fileSure: true });
  items.get("STRAY001")!.data.parentItem = false;
  items.get("STRAY002")!.data.parentItem = "MADE0001";
  await runStrays({ fileSure: true });
  assert.deepEqual(rows(), { STRAY001: "left", STRAY002: "gone" });
});

test("what the owner does on the site during a run stands", async () => {
  // Filed on the site just before the library is read: the undo it needs is kept.
  await runStrays();
  const done = JSON.stringify({ kind: "attach", itemKey: "ENTRY001", collections: ["COLL0001"] });
  add("ENTRY001", { itemType: "book", title: "Notes" });
  meanwhile = (r) => {
    if (!r.includes("itemType=attachment") || items.get("STRAY002")!.data.parentItem) return;
    items.get("STRAY002")!.data.parentItem = "ENTRY001";
    turso.db.prepare("UPDATE zotero_strays SET state = 'filed', done = ?, updated_at = '2027' WHERE attachment_key = 'STRAY002'").run(done);
  };
  await runStrays();
  assert.deepEqual({ ...turso.db.prepare("SELECT state, done FROM zotero_strays WHERE attachment_key = 'STRAY002'").get() }, { state: "filed", done });

  // "Leave it as it is", pressed while it is about to be filed.
  meanwhile = (r) => {
    if (r === "GET /users/1/items/STRAY001") turso.db.exec("UPDATE zotero_strays SET state = 'left', updated_at = '2027' WHERE attachment_key = 'STRAY001'");
  };
  log = [];
  assert.deepEqual((await runStrays({ fileSure: true })).filed, []);
  assert.deepEqual(writes(), []);
  assert.equal(rows().STRAY001, "left");
});

test("filed, but the run was stopped before it was written down: the next one finds it, and it can be undone", async () => {
  await runStrays({ fileSure: true });
  const { itemKey, created, itemVersion, ...intent } = JSON.parse(String(turso.db.prepare("SELECT done FROM zotero_strays WHERE attachment_key = 'STRAY001'").get()!.done));
  turso.db.prepare("UPDATE zotero_strays SET state = 'open', done = ? WHERE attachment_key = 'STRAY001'").run(JSON.stringify(intent));
  await runStrays();
  assert.equal(rows().STRAY001, "filed");
  await undoStrayRun("STRAY001");
  assert.equal(items.get("STRAY001")!.data.parentItem, false);
});

test("an undo that was cut short is finished by the next run; a recovery Zotero does not answer waits", async () => {
  await runStrays({ fileSure: true });
  items.get("STRAY001")!.data.parentItem = false;
  await runStrays({ fileSure: true });
  assert.equal(items.get("MADE0001")!.data.deleted, 1);
  assert.equal(rows().STRAY001, "left");

  turso.db.prepare("UPDATE zotero_strays SET done = ? WHERE attachment_key = 'STRAY002'").run(JSON.stringify({ kind: "attach", itemKey: "ENTRY001", collections: [] }));
  items.get("STRAY002")!.data.parentItem = "ENTRY001";
  meanwhile = (r) => {
    if (r === "GET /users/1/items/STRAY002") throw new Error("no answer");
  };
  await runStrays();
  assert.equal(rows().STRAY002, "open");
  meanwhile = () => undefined;
  await runStrays();
  assert.equal(rows().STRAY002, "filed");
});

test("when an index does not answer, the PDF is a failure to try again, not one that is not known", async () => {
  crossrefDown = true;
  add("STRAY003", attachment("three.pdf"));
  FILES.STRAY003 = textPdf(["Another paper of some length on notes", "Ada Example", "doi:10.1234/other.2", filler, filler]);
  const res = await runStrays({ only: "STRAY003" });
  assert.equal(res.failed.length, 1);
  // It is on the list with the reason, and looked up again next time.
  assert.match(String(turso.db.prepare("SELECT proposal FROM zotero_strays").get()!.proposal), /tried again/);
  crossrefDown = false;
  assert.equal((await runStrays({ only: "STRAY003" })).identified, 1);
});

test("a second PDF filed under an entry does not replace the one the paper was converted from", async () => {
  const { runZoteroSync } = await import("../src/zotero.ts");
  const { loadPapers } = await import("../src/store.ts");
  const { writeZoteroSyncState } = await import("../src/zoteroSyncState.ts");
  items.clear();
  add("ENTRY001", { itemType: "journalArticle", title: "Paper in use", collections: [] });
  add("INUSE001", attachment("used.pdf", { parentItem: "ENTRY001" }));
  add("STRAY001", attachment("one.pdf", { parentItem: "ENTRY001" }));
  const link = { title: "Paper in use", zotero_item_key: "ENTRY001", zotero_pdf_key: "INUSE001", zotero_status: "in_zotero_pdf" };
  const pdfAfterSync = async (extra: Record<string, unknown>) => {
    writePapers(dir, [paper("used2024", { ...link, ...extra })]);
    writeZoteroSyncState({ userId: "1", libraryVersion: 1, syncedAt: "2026-01-01T00:00:00Z" });
    // Zotero lists what changed last first.
    items = new Map([...items].reverse());
    if ([...items.keys()].indexOf("STRAY001") > [...items.keys()].indexOf("INUSE001")) items = new Map([...items].reverse());
    await runZoteroSync({ screenMissing: false, skipReading: true });
    return loadPapers()[0].zotero_pdf_key;
  };
  assert.equal(await pdfAfterSync({ markdown_path: "_markdown/used.md" }), "INUSE001");
  // One marked as the wrong PDF does give way.
  assert.equal(await pdfAfterSync({ markdown_path: "_markdown/used.md", wrong_pdf: { zotero_pdf_key: "INUSE001", reason: "another paper", at: "2026-01-01" } }), "STRAY001");
});
