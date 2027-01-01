// The owner's note on a cited work (/api/paper-notes), run against a local libSQL file: it stays with the work
// when that joins the library, and a change never replaces one made elsewhere.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createClient } from "@libsql/client";
import { citedWorkId } from "@lit-workbench/core/citedWork";
import { createPaperNotesHandler } from "../api/_routes/paper-notes.js";

async function library() {
  const client = createClient({ url: `file:${join(mkdtempSync(join(tmpdir(), "notes-")), "t.db")}` });
  const query = async (sql: string, args: any[] = []) => (await client.execute({ sql, args })).rows as any[];
  const handler = createPaperNotesHandler({ dbConfigured: () => true, query, writeBatch: client.batch.bind(client) } as any);
  const call = (method: string, query: unknown, body?: unknown) =>
    new Promise<any>((done) => void handler({ method, query, body, headers: {} } as any, { setHeader() {}, status: (code: number) => ({ json: (b: any) => done({ code, ...b }) }) } as any));
  for (const sql of [
    "CREATE TABLE papers (id TEXT PRIMARY KEY)",
    "CREATE TABLE screening_log (id TEXT PRIMARY KEY, paper_id TEXT, decision TEXT)",
    "CREATE TABLE works (work_id TEXT PRIMARY KEY, legacy_paper_id TEXT, legacy_screening_id TEXT, retired_at TEXT)",
    "CREATE TABLE work_identifiers (scheme TEXT, value TEXT, work_id TEXT)",
  ])
    await query(sql);
  return { client, query, get: (id: string, was = "") => call("GET", { id, was }), all: () => call("GET", { all: "1" }), save: (body: unknown) => call("POST", {}, body) };
}

const work = { title: "Knowing what readers know", year: 2001, doi: "10.1234/know.1" };
const id = citedWorkId(work);

test("a note is kept under the work, moves to the paper it becomes, and is changed there from the old id too", async () => {
  const lib = await library();
  assert.equal((await lib.get(id)).note, "");
  assert.equal((await lib.save({ id, note: "Follow up", base: "", paper_title: work.title })).ok, true);
  await lib.query("INSERT INTO papers VALUES ('sample2001knowing')");
  await lib.query("INSERT INTO works (work_id, legacy_paper_id) VALUES ('wrk_1', 'sample2001knowing')");
  await lib.query("INSERT INTO work_identifiers VALUES ('doi', '10.1234/know.1', 'wrk_1')");
  assert.equal((await lib.get("sample2001knowing")).note, "Follow up");
  assert.equal((await lib.save({ id, note: "Followed", base: "Follow up" })).ok, true);
  assert.deepEqual((await lib.query("SELECT paper_id, note, paper_title FROM paper_notes")).map((r) => ({ ...r })), [{ paper_id: "sample2001knowing", note: "Followed", paper_title: work.title }]);
  await lib.save({ id: "sample2001knowing", note: " ", base: "Followed" });
  assert.equal((await lib.query("SELECT * FROM paper_notes")).length, 0);
  lib.client.close();
});

test("a note added through screening follows the paper as well", async () => {
  const lib = await library();
  const plain = citedWorkId({ title: "A book with no DOI", year: 1999 });
  await lib.save({ id: plain, note: "Borrow it", base: "" });
  await lib.query("INSERT INTO papers VALUES ('book1999')");
  await lib.query("INSERT INTO screening_log VALUES (?, 'book1999', 'include')", [plain]);
  assert.equal((await lib.get("book1999")).note, "Borrow it");
  lib.client.close();
});

test("a note on a reference nothing was found for is read with the work once it is, and two notes are both kept", async () => {
  const lib = await library();
  const printed = citedWorkId({ title: "Sample, B. 2001. Knowing what readers know." });
  await lib.save({ id: printed, note: "From the entry", base: "" });
  assert.equal((await lib.get(id, printed)).note, "From the entry");
  await lib.save({ id, note: "From the work", base: "" });
  const both = (await lib.get(id, printed)).note;
  assert.ok(both.includes("From the entry") && both.includes("From the work"));
  await lib.save({ id, was: [printed], note: "One", base: both });
  assert.deepEqual((await lib.query("SELECT paper_id, note FROM paper_notes")).map((r) => ({ ...r })), [{ paper_id: id, note: "One" }]);
  // Only ids of cited works can be named as another id of this one.
  await lib.save({ id: "someone-else", note: "Theirs", base: "" });
  assert.equal((await lib.get(id, "someone-else")).note, "One");
  // The paper has a note of its own by now: the moved one does not replace it.
  await lib.query("INSERT INTO papers VALUES ('p1')");
  await lib.save({ id: "p1", note: "The paper's", base: "" });
  await lib.query("INSERT INTO screening_log VALUES (?, 'p1', 'include')", [id]);
  const moved = (await lib.get("p1", id)).note;
  assert.ok(moved.includes("The paper's") && moved.includes("One"));
  lib.client.close();
});

test("a note is found again when the indexes give the same reference another DOI, or none", async () => {
  const lib = await library();
  const printed = citedWorkId({ title: "Sample, B. 2001. Knowing what readers know." });
  await lib.save({ id, was: [printed], note: "Follow up", base: "" });
  const other = citedWorkId({ ...work, doi: "10.1234/other.2" });
  assert.equal((await lib.get(other)).note, "");
  assert.equal((await lib.get(other, printed)).note, "Follow up");
  await lib.save({ id: other, was: [printed], note: "Followed", base: "Follow up" });
  assert.equal((await lib.get(id)).note, "Followed");
  assert.equal((await lib.query("SELECT * FROM paper_notes")).length, 1);
  lib.client.close();
});

test("a change made to an older note is refused with the newer one, and bad requests are", async () => {
  const lib = await library();
  await lib.save({ id, note: "A", base: "" });
  const r = await lib.save({ id, note: "B", base: "" });
  assert.deepEqual([r.code, r.conflict, r.note], [409, true, "A"]);
  assert.equal((await lib.save({ id, note: "A", base: "" })).ok, true, "sent twice, it is saved once");
  const two = await Promise.all(["C", "D"].map((note) => lib.save({ id, note, base: "A" })));
  assert.deepEqual(two.map((x) => x.code).sort(), [200, 409], "of two saves at one moment, one is told of the other");
  for (const bad of [{ id: "no spaces", note: "x", base: "" }, { id, note: 3, base: "" }, { id, note: "x" }, { id, note: "x".repeat(20001), base: "A" }]) assert.equal((await lib.save(bad)).code, 400);
  lib.client.close();
});

test("all notes are listed, the last changed first, with the reference they were written at, also from a table made before", async () => {
  const lib = await library();
  await lib.query("CREATE TABLE paper_notes (paper_id TEXT PRIMARY KEY, note TEXT NOT NULL, paper_title TEXT, also_ids TEXT NOT NULL DEFAULT '', created_at TEXT NOT NULL, updated_at TEXT NOT NULL)");
  await lib.query("INSERT INTO paper_notes VALUES ('p1', 'Old', 'An older paper', '', '2026-01-01', '2026-01-01')");
  await lib.save({ id, note: "Follow up", base: "", paper_title: work.title, printed: "Sample, B. 2001. Knowing what readers know." });
  // Changed on the paper's page, where no reference is printed: the one it has is kept.
  await lib.save({ id, note: "Followed", base: "Follow up" });
  assert.deepEqual(
    (await lib.all()).notes.map((n: any) => [n.id, n.note, n.title, n.printed, n.doi]),
    [[id, "Followed", work.title, "Sample, B. 2001. Knowing what readers know.", work.doi], ["p1", "Old", "An older paper", null, null]],
  );
  lib.client.close();
});

test("a library paper's note stays with it when its card is opened while the paper cannot be found", async () => {
  const lib = await library();
  const printed = citedWorkId({ title: "Sample, B. 2001. Knowing what readers know." });
  await lib.save({ id: "sample2001knowing", was: [printed], note: "One", base: "", paper_title: work.title });
  await lib.save({ id: printed, note: "Two", base: "One", paper_title: "" });
  assert.deepEqual((await lib.query("SELECT paper_id, note, paper_title FROM paper_notes")).map((r) => ({ ...r })), [{ paper_id: "sample2001knowing", note: "Two", paper_title: work.title }]);
  lib.client.close();
});
