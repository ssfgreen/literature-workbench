// End to end: `lit zotero push-notes` against the in-memory Turso stand-in and a small stub of Zotero's
// write API. No live Zotero calls.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { paper, setupRepo, writePapers } from "./helpers/repo.ts";
import { startFakeTurso } from "./helpers/fakeTurso.ts";

const dir = setupRepo();
const turso = await startFakeTurso();
process.env.TURSO_DATABASE_URL = turso.url;

const items = new Map<string, { version: number; data: Record<string, any> }>();
const calls: string[] = [];
let libraryVersion = 100;
let readOnly = false;
const zotero = http.createServer((req, res) => {
  let body = "";
  req.on("data", (c) => (body += c));
  req.on("end", () => {
    const url = new URL(req.url ?? "/", "http://x");
    calls.push(`${req.method} ${url.pathname}`);
    const send = (status: number, json?: unknown, headers: Record<string, string> = {}) => {
      res.writeHead(status, { "Content-Type": "application/json", ...headers });
      res.end(json === undefined ? "" : JSON.stringify(json));
    };
    if (url.pathname === "/keys/current") return send(200, { userID: 1, username: "sam" });
    const kids = url.pathname.match(/^\/users\/1\/items\/(\w+)\/children$/);
    if (kids) {
      const tag = url.searchParams.get("tag");
      return send(
        200,
        [...items].filter(([, it]) => it.data.parentItem === kids[1] && (!tag || it.data.tags?.some((t: any) => t.tag === tag))).map(([key, it]) => ({ key, version: it.version, data: it.data }))
      );
    }
    if (readOnly && req.method !== "GET") return send(403, "Write access denied");
    const m = url.pathname.match(/^\/users\/1\/items(?:\/(\w+))?$/);
    if (!m) return send(404);
    const key = m[1];
    if (req.method === "POST" && !key) {
      const [item] = JSON.parse(body);
      const k = `NOTE${String(items.size + 1).padStart(4, "0")}`;
      libraryVersion++;
      items.set(k, { version: libraryVersion, data: item });
      return send(200, { successful: { "0": { key: k, version: libraryVersion } }, success: { "0": k }, failed: {} }, { "Last-Modified-Version": String(libraryVersion) });
    }
    if (req.method === "GET" && !key) {
      const want = (url.searchParams.get("itemKey") ?? "").split(",");
      return send(200, want.filter((k) => items.has(k)).map((k) => ({ key: k, version: items.get(k)!.version, data: items.get(k)!.data })), { "Total-Results": String(want.length) });
    }
    const it = key ? items.get(key) : undefined;
    if (!it) return send(404);
    const want = Number(req.headers["if-unmodified-since-version"]);
    if (req.method === "GET") return send(200, { key, version: it.version, data: it.data }, { "Last-Modified-Version": String(it.version) });
    if (want && want !== it.version) return send(412);
    libraryVersion++;
    if (req.method === "PATCH") {
      Object.assign(it.data, JSON.parse(body));
      it.version = libraryVersion;
      return send(204, undefined, { "Last-Modified-Version": String(libraryVersion) });
    }
    if (req.method === "DELETE") {
      items.delete(key!);
      return send(204, undefined, { "Last-Modified-Version": String(libraryVersion) });
    }
    send(405);
  });
});
await new Promise<void>((r) => zotero.listen(0, "127.0.0.1", r));
process.env.ZOTERO_API_BASE = `http://127.0.0.1:${(zotero.address() as { port: number }).port}`;
process.env.ZOTERO_API_KEY = "test-key-not-real";
process.env.ZOTERO_USER_ID = "1";
after(async () => {
  zotero.close();
  await turso.close();
});

writePapers(dir, [paper("inzotero2024", { zotero_item_key: "ITEM0001" }), paper("notinzotero2023")]);
fs.writeFileSync(path.join(dir, "data/screening_log.jsonl"), JSON.stringify({ id: "scr-abc", title: "A record", zotero_item_key: "ITEM0002" }) + "\n");

const { runPushNotes, noteHtml, compileLearnNote } = await import("../src/zoteroNotes.ts");
turso.db.exec(`CREATE TABLE reading_list (item_id TEXT PRIMARY KEY, added_at TEXT NOT NULL, position REAL NOT NULL,
  status TEXT NOT NULL DEFAULT 'to_read', note TEXT, projects TEXT NOT NULL DEFAULT '[]')`);
const add = (id: string, note: string | null) =>
  turso.db.prepare("INSERT INTO reading_list (item_id, added_at, position, note) VALUES (?, '2026-12-14T10:00:00Z', 1, ?)").run(id, note);
const setNote = (id: string, note: string | null) => turso.db.prepare("UPDATE reading_list SET note = ? WHERE item_id = ?").run(note, id);
const sync = (id: string) => turso.db.prepare("SELECT * FROM zotero_note_sync WHERE item_id = ?").get(id) as Record<string, any> | undefined;
const writes = () => calls.filter((c) => /^(POST|PATCH|DELETE)/.test(c));

test("a first run makes one tagged child note per paper that has a note and a Zotero item", async () => {
  add("inzotero2024", "Shows very few studies look at **behaviour** in practice. Gap.");
  add("scr-abc", "A screening record's note.");
  add("notinzotero2023", "Not in Zotero yet.");
  add("nonote2022", null);

  const res = await runPushNotes();
  assert.equal(res.created, 2);
  assert.deepEqual(res.skipped, { no_zotero_item: 1 });
  const r = sync("inzotero2024")!;
  assert.equal(r.zotero_status, "synced");
  const made = items.get(r.zotero_key)!.data;
  assert.equal(made.itemType, "note");
  assert.equal(made.parentItem, "ITEM0001");
  assert.deepEqual(made.tags, [{ tag: "lit-reading-note" }]);
  assert.match(made.note, /<h1>Reading note<\/h1>/);
  assert.match(made.note, /<strong>behaviour<\/strong>/);
  assert.equal(items.get(sync("scr-abc")!.zotero_key)!.data.parentItem, "ITEM0002");
  assert.equal(sync("notinzotero2023")!.zotero_status, "no_zotero_item");
  assert.equal(sync("nonote2022"), undefined);
});

test("a second run with nothing changed writes nothing; an edited note is patched in place", async () => {
  calls.length = 0;
  const quiet = await runPushNotes();
  assert.equal(quiet.checked, 0);
  assert.deepEqual(writes(), []);

  setNote("inzotero2024", "Their framework is something to push back against or build on.");
  const res = await runPushNotes();
  assert.equal(res.updated, 1);
  const r = sync("inzotero2024")!;
  assert.equal(items.get(r.zotero_key)!.data.note, noteHtml("Their framework is something to push back against or build on."));
  assert.equal([...items.values()].filter((it) => it.data.parentItem === "ITEM0001").length, 1, "still one note");
});

test("a Zotero version bump that left the words alone does not block an update", async () => {
  const r = sync("inzotero2024")!;
  items.get(r.zotero_key)!.version = 900;
  items.get(r.zotero_key)!.data.note = `<div data-schema-version="10">${items.get(r.zotero_key)!.data.note}</div>`;
  setNote("inzotero2024", "Updated after Zotero touched it.");
  const res = await runPushNotes();
  assert.equal(res.updated, 1);
  assert.match(items.get(r.zotero_key)!.data.note, /Updated after Zotero touched it\./);
});

/** An edit the owner makes to a note in Zotero. */
const editInZotero = (id: string, change: (html: string) => string, at: string) => {
  const it = items.get(sync(id)!.zotero_key)!;
  it.version = ++libraryVersion;
  it.data.note = change(it.data.note);
  it.data.dateModified = at;
};
const listNote = (id: string) => (turso.db.prepare("SELECT note FROM reading_list WHERE item_id = ?").get(id) as { note: string }).note;
const inZotero = (id: string) => items.get(sync(id)!.zotero_key)!.data.note as string;

test("a note edited in Zotero comes into the viewer, under the planning note where there is one", async () => {
  setNote("inzotero2024", "[B1 · Skim] Overview.\n\nMy **own** <u>thought</u>.");
  await runPushNotes();
  editInZotero("inzotero2024", (h) => h.replace("thought", "second thought").replace("</div>", "<ul><li><p>One</p><ul><li>Two</li></ul></li></ul></div>"), "2026-12-12T10:00:00Z");
  calls.length = 0;
  assert.equal((await runPushNotes({ dryRun: true })).pulled, 1);
  const res = await runPushNotes();
  assert.deepEqual([res.pulled, res.updated], [1, 0]);
  assert.equal(listNote("inzotero2024"), "[B1 · Skim] Overview.\n\nMy **own** <u>second thought</u>.\n\n- One\n  - Two");
  assert.deepEqual(writes(), [], "nothing is written back to Zotero");
  assert.equal((await runPushNotes()).pulled, 0);
  const saved = turso.db.prepare("SELECT data FROM zotero_overwritten WHERE item_id = 'inzotero2024' AND side = 'viewer'").get() as { data: string };
  assert.equal(JSON.parse(saved.data).note, "My **own** <u>thought</u>.");
});

test("a note with several parts is settled part by part, and the later edit of one part wins", async () => {
  turso.db.exec("CREATE TABLE project_entry_state (project_id TEXT, entry_id TEXT, status TEXT, priority TEXT, notes TEXT, notes_rev INTEGER NOT NULL DEFAULT 0, updated_at TEXT NOT NULL)");
  turso.db.exec("INSERT INTO project_entry_state (project_id, entry_id, notes, notes_rev, updated_at) VALUES ('dis2027', 'inzotero2024', '# Motivation\n\n- Project one', 3, '2026-12-13T10:00:00.000Z')");
  const project = () => turso.db.prepare("SELECT notes, notes_rev, updated_at FROM project_entry_state").get() as { notes: string; notes_rev: number; updated_at: string };
  const setProject = (note: string, at: string) => turso.db.prepare("UPDATE project_entry_state SET notes = ?, notes_rev = notes_rev + 1, updated_at = ?, notes_updated_at = ?").run(note, at, at);
  setNote("inzotero2024", "List one");
  await runPushNotes();
  assert.match(inZotero("inzotero2024"), /<h2>DIS2027<\/h2>/);

  // One part changed on each side: both stand.
  editInZotero("inzotero2024", (h) => h.replace("Project one", "Project two"), "2026-12-14T10:00:00Z");
  setNote("inzotero2024", "List two");
  await runPushNotes();
  assert.deepEqual([listNote("inzotero2024"), project().notes, project().notes_rev], ["List two", "# Motivation\n\n- Project two", 4]);
  assert.match(inZotero("inzotero2024"), /List two[\s\S]*Project two/);

  // The same part changed on both: the later one.
  editInZotero("inzotero2024", (h) => h.replace("Project two", "Zotero early"), "2026-12-15T10:00:00Z");
  setProject("Viewer late", "2026-12-15T11:00:00.000Z");
  await runPushNotes();
  assert.equal(project().notes, "Viewer late");
  assert.match(inZotero("inzotero2024"), /Viewer late/);
  editInZotero("inzotero2024", (h) => h.replace("Viewer late", "Zotero late"), "2026-12-16T11:00:00Z");
  setProject("Viewer early", "2026-12-16T10:00:00.000Z");
  await runPushNotes();
  assert.equal(project().notes, "Zotero late");
  const lost = (turso.db.prepare("SELECT data FROM zotero_overwritten").all() as Array<{ data: string }>).map((r) => JSON.parse(r.data).note);
  assert.ok(lost.includes("- Zotero early") || lost.some((n) => String(n).includes("Zotero early")));
  assert.ok(lost.includes("Viewer early"));

  // A part added here while the other was edited in Zotero.
  setNote("inzotero2024", null);
  await runPushNotes();
  editInZotero("inzotero2024", (h) => h.replace("Zotero late", "Zotero again"), "2026-12-17T11:00:00Z");
  setNote("inzotero2024", "List is back");
  await runPushNotes();
  assert.deepEqual([listNote("inzotero2024"), project().notes], ["List is back", "Zotero again"]);
  assert.match(inZotero("inzotero2024"), /List is back[\s\S]*Zotero again/);

  // A part heading renamed in Zotero: which part is which cannot be told, so nothing is written over.
  editInZotero("inzotero2024", (h) => h.replace("<h2>DIS2027</h2>", "<h2>My project</h2>"), "2026-12-18T11:00:00Z");
  const res = await runPushNotes();
  assert.equal(res.pulled, 0);
  assert.match(res.details[0].outcome, /could not be told apart/);
  assert.deepEqual([listNote("inzotero2024"), project().notes], ["List is back", "Zotero again"]);
  turso.db.exec("DROP TABLE project_entry_state");
  await runPushNotes({ force: true });
});

test("two entries of one project on one paper, and a part taken off the list, each keep their own text", async () => {
  turso.db.exec("CREATE TABLE project_entry_state (project_id TEXT, entry_id TEXT, status TEXT, priority TEXT, notes TEXT, notes_rev INTEGER NOT NULL DEFAULT 0, updated_at TEXT NOT NULL)");
  const put = turso.db.prepare("INSERT INTO project_entry_state (project_id, entry_id, notes, notes_rev, updated_at) VALUES ('my_proj', ?, ?, 1, '2026-12-10T10:00:00.000Z')");
  fs.mkdirSync(path.join(dir, "projects"), { recursive: true });
  fs.writeFileSync(path.join(dir, "projects/my_proj.json"), JSON.stringify({ entries: [{ id: "other", title: paper("inzotero2024").title }] }));
  put.run("inzotero2024", "First entry");
  put.run("other", "Second entry");
  const notes = () => Object.fromEntries((turso.db.prepare("SELECT entry_id, notes FROM project_entry_state").all() as Array<{ entry_id: string; notes: string }>).map((r) => [r.entry_id, r.notes]));
  setNote("inzotero2024", "On the list");
  await runPushNotes({ force: true });
  editInZotero("inzotero2024", (h) => h.replace("Second entry", "Second, edited"), "2026-12-19T10:00:00Z");
  await runPushNotes();
  assert.deepEqual(notes(), { inzotero2024: "First entry", other: "Second, edited" });

  turso.db.exec("DELETE FROM reading_list WHERE item_id = 'inzotero2024'");
  editInZotero("inzotero2024", (h) => h.replace("On the list", "List, edited").replace("First entry", "First, edited"), "2026-12-19T11:00:00Z");
  await runPushNotes();
  assert.deepEqual(notes(), { inzotero2024: "First, edited", other: "Second, edited" });
  const saved = turso.db.prepare("SELECT data FROM zotero_overwritten").all() as Array<{ data: string }>;
  assert.ok(saved.some((r) => JSON.parse(r.data).note === "List, edited"), "the part with no place left is kept");
  turso.db.exec("DROP TABLE project_entry_state");
  fs.rmSync(path.join(dir, "projects"), { recursive: true });
  add("inzotero2024", "On the list");
  await runPushNotes({ force: true });
});

test("a note with an image, table or citation is neither brought in nor written over", async () => {
  editInZotero("inzotero2024", (h) => h.replace("</div>", '<p><img data-attachment-key="ABCD1234"></p></div>'), "2026-12-19T12:00:00Z");
  setNote("inzotero2024", "On the list, and more");
  const res = await runPushNotes();
  assert.deepEqual([res.pulled, res.updated], [0, 0]);
  assert.match(inZotero("inzotero2024"), /<img/);
  assert.equal(listNote("inzotero2024"), "On the list, and more");
  await runPushNotes({ force: true });
  const saved = turso.db.prepare("SELECT data FROM zotero_overwritten ORDER BY id DESC").get() as { data: string };
  assert.match(JSON.parse(saved.data).html, /<img/, "--force keeps what it writes over");
});

test("formulas and task boxes on lines not edited in Zotero stay as they were written", async () => {
  setNote("inzotero2024", "$$\nx_1 = \\frac{a}{b}\n$$\n\n- [ ] Read it\n- One word");
  await runPushNotes();
  editInZotero("inzotero2024", (h) => h.replace("One word", "Two words"), "2026-12-19T13:00:00Z");
  assert.equal((await runPushNotes()).pulled, 1);
  assert.equal(listNote("inzotero2024"), "$$\nx_1 = \\frac{a}{b}\n$$\n\n- [ ] Read it\n- Two words");
  assert.equal((await runPushNotes()).checked, 0);
});

test("a note edited here while its paper had no Zotero item does not go back to the older text", async () => {
  setNote("inzotero2024", "Older");
  await runPushNotes();
  writePapers(dir, [paper("inzotero2024"), paper("notinzotero2023")]);
  setNote("inzotero2024", "Newer");
  await runPushNotes();
  editInZotero("inzotero2024", (h) => h, "2026-12-19T14:00:00Z");
  writePapers(dir, [paper("inzotero2024", { zotero_item_key: "ITEM0001" }), paper("notinzotero2023")]);
  await runPushNotes();
  assert.equal(listNote("inzotero2024"), "Newer");
  assert.match(inZotero("inzotero2024"), /Newer/);
});

test("copied before its parts were kept, then edited on both sides: the later edit wins", async () => {
  turso.db.exec("UPDATE zotero_note_sync SET parts = NULL, zotero_status = 'changed_in_zotero', refused_note = 'Typed here' WHERE item_id = 'inzotero2024'");
  setNote("inzotero2024", "Typed here");
  turso.db.exec("UPDATE reading_list SET note_updated_at = '2026-12-19T15:00:00.000Z'");
  editInZotero("inzotero2024", (h) => h.replace("Newer", "Typed later there"), "2026-12-19T16:00:00Z");
  assert.equal((await runPushNotes()).pulled, 1);
  assert.equal(listNote("inzotero2024"), "Typed later there");
});

test("a change in Zotero that leaves the words alone does not hold up later copies", async () => {
  editInZotero("inzotero2024", (h) => h.replace("Typed later there", "- a dash line, typed</p><p>1. and a number"), "2026-12-19T17:00:00Z");
  await runPushNotes();
  editInZotero("inzotero2024", (h) => h, "2026-12-19T18:00:00Z");
  setNote("inzotero2024", "Written after that");
  assert.equal((await runPushNotes()).updated, 1);
  assert.match(inZotero("inzotero2024"), /Written after that/);
});

test("a note that cannot be brought back is left alone, not retried, and --force overwrites it", async () => {
  editInZotero("inzotero2024", () => `<h1>Reading note</h1><p>${"Too long. ".repeat(300)}</p>`, "2026-12-21T10:00:00Z");
  setNote("inzotero2024", "Changed in the viewer.");
  const res = await runPushNotes();
  assert.equal(res.skipped.changed_in_zotero, 1);
  assert.match(inZotero("inzotero2024"), /Too long/);
  assert.equal(sync("inzotero2024")!.zotero_status, "changed_in_zotero");

  calls.length = 0;
  assert.equal((await runPushNotes()).checked, 0, "not tried again until the note changes");
  assert.deepEqual(writes(), []);

  const forced = await runPushNotes({ force: true });
  assert.equal(forced.updated, 1);
  assert.match(inZotero("inzotero2024"), /Changed in the viewer/);
});

test("a note deleted or emptied in Zotero stays in the viewer", async () => {
  editInZotero("inzotero2024", () => "", "2026-12-22T10:00:00Z");
  assert.equal((await runPushNotes()).pulled, 0);
  items.get(sync("inzotero2024")!.zotero_key)!.data.deleted = 1;
  assert.equal((await runPushNotes()).pulled, 0);
  assert.equal(listNote("inzotero2024"), "Changed in the viewer.");
  delete items.get(sync("inzotero2024")!.zotero_key)!.data.deleted;
  await runPushNotes({ force: true, item: "inzotero2024" });
});

test("a paper that gets a Zotero item later has its note copied then", async () => {
  writePapers(dir, [paper("inzotero2024", { zotero_item_key: "ITEM0001" }), paper("notinzotero2023", { zotero_item_key: "ITEM0003" })]);
  const res = await runPushNotes({ item: "notinzotero2023" });
  assert.equal(res.created, 1);
  assert.equal(items.get(sync("notinzotero2023")!.zotero_key)!.data.parentItem, "ITEM0003");
});

test("a note emptied in the viewer is deleted from Zotero", async () => {
  const key = sync("scr-abc")!.zotero_key;
  setNote("scr-abc", "  ");
  const res = await runPushNotes();
  assert.equal(res.deleted, 1);
  assert.equal(items.has(key), false);
  assert.equal(sync("scr-abc")!.zotero_key, null);
  calls.length = 0;
  await runPushNotes({ item: "scr-abc" });
  assert.deepEqual(writes(), [], "not deleted twice");
});

test("a note an earlier run made but never recorded is taken over, not made twice", async () => {
  items.set("NOTELOST", { version: 500, data: { itemType: "note", parentItem: "ITEM0002", note: "<p>old</p>", tags: [{ tag: "lit-reading-note" }] } });
  setNote("scr-abc", "Back again.");
  const res = await runPushNotes({ item: "scr-abc" });
  assert.ok(res.details.some((d) => d.item_id === "scr-abc" && d.outcome === "found_again"));
  assert.equal(res.taken_over, 1);
  assert.equal(res.created, 0);
  assert.equal(sync("scr-abc")!.zotero_key, "NOTELOST");
  assert.match(items.get("NOTELOST")!.data.note, /Back again\./);
});

test("a reading note under the item that cannot be taken over is reported, not duplicated", async () => {
  add("dup2020", "Second paper on an item that has a stray note.");
  writePapers(dir, [paper("inzotero2024", { zotero_item_key: "ITEM0001" }), paper("notinzotero2023", { zotero_item_key: "ITEM0003" }), paper("dup2020", { zotero_item_key: "ITEM0005" })]);
  // Listed at one version, but at another when written: edited in Zotero between the two.
  items.set("NOTESTRAY", { version: 700, data: { itemType: "note", parentItem: "ITEM0005", note: "<p>Owner's own words</p>", tags: [{ tag: "lit-reading-note" }] } });
  const realGet = items.get.bind(items);
  let bumped = false;
  (items as any).get = (k: string) => {
    const v = realGet(k);
    if (k === "NOTESTRAY" && v && !bumped && calls.at(-1)?.startsWith("PATCH")) {
      bumped = true;
      v.version = 701;
    }
    return v;
  };
  const res = await runPushNotes({ item: "dup2020" });
  (items as any).get = realGet;
  assert.equal(res.created, 0);
  assert.equal([...items.values()].filter((it) => it.data.parentItem === "ITEM0005").length, 1, "no second note");
  assert.equal(res.skipped.changed_in_zotero, 1);
});

test("--dry-run and a read-only key write nothing", async () => {
  add("late2021", "Late note.");
  writePapers(dir, [paper("inzotero2024", { zotero_item_key: "ITEM0001" }), paper("notinzotero2023", { zotero_item_key: "ITEM0003" }), paper("late2021", { zotero_item_key: "ITEM0004" })]);
  calls.length = 0;
  const dry = await runPushNotes({ dryRun: true });
  assert.ok(dry.details.some((d) => d.item_id === "late2021" && d.outcome === "would_create"));
  readOnly = true;
  const ro = await runPushNotes();
  readOnly = false;
  assert.match(ro.stopped ?? "", /write access/);
  assert.ok(![...items.values()].some((it) => it.data.parentItem === "ITEM0004"));
  assert.equal(sync("late2021"), undefined);
});

test("the Learn view's step notes go to Zotero as one note per lesson, in step order, and follow later edits", async () => {
  turso.db.exec(`CREATE TABLE learn_notes (lesson_id TEXT NOT NULL, step_id TEXT NOT NULL, position INTEGER NOT NULL DEFAULT 0,
    heading TEXT, note TEXT, feedback TEXT, zotero_item_key TEXT, citation TEXT, updated_at TEXT NOT NULL, PRIMARY KEY (lesson_id, step_id))`);
  const put = (lesson: string, step: string, position: number, heading: string, note: string, key: string | null, feedback: string | null = null) =>
    turso.db
      .prepare("INSERT OR REPLACE INTO learn_notes (lesson_id, step_id, position, heading, note, feedback, zotero_item_key, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, '2026-12-14T10:00:00Z')")
      .run(lesson, step, position, heading, note, feedback, key);
  put("lee-2025", "method", 4, "4. Method", "Survey of 319 knowledge workers, self report.", "ITEM0009");
  put("lee-2025", "orient", 1, "1. Orient", "Confidence in the tool goes with **less** reported critical thinking.", "ITEM0009", '{"verdict":"on_track"}');
  put("lee-2025", "claims", 6, "6. Claims and limits", "  ", "ITEM0009");
  put("unmatched-2024", "orient", 1, "1. Orient", "A lesson whose paper is not in Zotero.", null);

  assert.equal(compileLearnNote([{ position: 2, heading: null, note: "b" }, { position: 1, heading: "1. Orient", note: " a " }, { position: 3, heading: "x", note: "" }]), "## 1. Orient\n\na\n\n## Step 2\n\nb");

  const res = await runPushNotes();
  assert.ok(res.details.some((d) => d.item_id === "learn:lee-2025" && d.outcome === "created"));
  assert.equal(sync("learn:unmatched-2024")!.zotero_status, "no_zotero_item");
  const r = sync("learn:lee-2025")!;
  assert.equal(r.zotero_status, "synced");
  const made = items.get(r.zotero_key)!.data;
  assert.equal(made.parentItem, "ITEM0009");
  assert.deepEqual(made.tags, [{ tag: "lit-learning-note" }]);
  assert.match(made.note, /<h1>Critical reading notes<\/h1>/);
  assert.ok(made.note.indexOf("1. Orient") < made.note.indexOf("4. Method"), "steps in order");
  assert.match(made.note, /<strong>less<\/strong>/);
  assert.doesNotMatch(made.note, /Claims and limits|on_track/, "empty steps and the model's feedback are left out");

  calls.length = 0;
  assert.equal((await runPushNotes()).checked, 0);
  assert.deepEqual(writes(), []);

  put("lee-2025", "claims", 6, "6. Claims and limits", "Self report, so effort is perceived effort.", "ITEM0009");
  const again = await runPushNotes({ item: "learn:lee-2025" });
  assert.equal(again.updated, 1);
  assert.match(items.get(r.zotero_key)!.data.note, /perceived effort/);
  assert.equal([...items.values()].filter((it) => it.data.parentItem === "ITEM0009").length, 1, "still one note for the lesson");

  turso.db.prepare("UPDATE learn_notes SET note = '' WHERE lesson_id = 'lee-2025'").run();
  assert.equal((await runPushNotes({ item: "learn:lee-2025" })).deleted, 1);
  assert.equal(items.has(r.zotero_key), false);
});
