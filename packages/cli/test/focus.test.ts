// `lit focus` (src/focus.ts) against a temporary corpus and a local file: database. Invented text only.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { paper, setupRepo, writePapers } from "./helpers/repo.ts";

const dir = setupRepo();
process.env.TURSO_DATABASE_URL = "file:.lit/lit.sqlite";

const MD = `---
title: 'Invented Paper'
---

<!-- page 1 -->

# Remembering With Gadgets

## 1 Introduction

People often keep reminders on small gadgets instead of in their heads. We define gadget reliance as the share of reminders stored outside memory.
Our first result is that gadget reliance grows when the list is long.

<!-- figure p.1 | diagram | PDF text layer -->
**[Figure content, p. 1 (diagram, PDF text layer)]**

\`\`\`text
BOX -> BOX
\`\`\`

<!-- page 2 -->

## 2 Method

Prior work showed that lists are easier to recall when written down (Doe and Roe, 2018). Forty volunteers took part in two sessions.
`;

fs.mkdirSync(path.join(dir, "_markdown"), { recursive: true });
fs.writeFileSync(path.join(dir, "_markdown/gadgets.md"), MD);
writePapers(dir, [paper("gadgets2024", { markdown_path: "_markdown/gadgets.md" }), paper("nomd2024")]);
const papersBefore = fs.readFileSync(path.join(dir, "data/papers.jsonl"));

const { openDb, readSchemaSql } = await import("../src/db.ts");
const { runSchemaMigrations } = await import("../src/migrations.ts");
const focus = await import("../src/focus.ts");
const { toReaderText } = await import("@lit-workbench/core/focusReading");

const db = openDb();
await db.executeScript(readSchemaSql());
await runSchemaMigrations(db);
await db.execute(
  "CREATE TABLE IF NOT EXISTS abstract_highlights (id TEXT PRIMARY KEY, paper_id TEXT, start INTEGER, \"end\" INTEGER, quote TEXT, colour TEXT, comment TEXT, created_at TEXT, updated_at TEXT)"
);
await db.execute("INSERT INTO abstract_highlights VALUES ('h1', 'gadgets2024', 0, 4, 'Peop', 'green', NULL, 't', 't')");

const GUARDED = ["paper_reading_state", "sealed_artifacts", "zotero_annotations", "abstract_highlights"];
async function snapshot(): Promise<string> {
  const out: Record<string, unknown> = {};
  for (const t of GUARDED) out[t] = (await db.execute(`SELECT * FROM ${t} ORDER BY 1`)).rows;
  return JSON.stringify(out);
}
const guardedBefore = await snapshot();

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "lit-focus-out-"));
function modelFile(name: string, passages: Array<Record<string, unknown>>, extra: Record<string, unknown> = {}): string {
  const file = path.join(tmp, name);
  fs.writeFileSync(file, JSON.stringify({ schema_version: 1, paper_id: "gadgets2024", model: "test-model", passages, ...extra }));
  return file;
}
const GOOD = [
  { quote: "1 Introduction", colour: "purple", page: 1 },
  { quote: "We define gadget reliance as the share of reminders stored outside memory.", colour: "orange", page: 1, why: "Defines the main measure." },
  { quote: "Our first result is that gadget reliance grows when the list is long.", colour: "yellow", page: 1 },
  { quote: "Prior work showed that lists are easier to recall when written down (Doe and Roe, 2018).", colour: "blue", page: 2 },
  { quote: "Forty volunteers took part in three sessions.", colour: "yellow", page: 2 },
];

async function capture(fn: () => Promise<void>): Promise<{ out: string; err: string; code: number | undefined }> {
  const log = console.log;
  const error = console.error;
  const write = process.stdout.write.bind(process.stdout);
  let out = "";
  let err = "";
  console.log = (...a: unknown[]) => void (out += a.join(" ") + "\n");
  console.error = (...a: unknown[]) => void (err += a.join(" ") + "\n");
  process.stdout.write = ((chunk: string) => ((out += chunk), true)) as typeof process.stdout.write;
  const prev = process.exitCode;
  process.exitCode = undefined;
  try {
    await fn();
    return { out, err, code: process.exitCode as number | undefined };
  } finally {
    console.log = log;
    console.error = error;
    process.stdout.write = write;
    process.exitCode = prev;
  }
}

test("prompt prints the instructions and the reader text, and refuses a paper without Markdown", async () => {
  const r = await capture(() => focus.runFocusCommand(["prompt", "gadgets2024"], {}));
  assert.ok(r.out.startsWith("You are preparing a reading aid"));
  assert.ok(r.out.includes('"paper_id": "gadgets2024"'));
  assert.ok(r.out.includes(`<paper id="gadgets2024">\n${toReaderText(MD).text}\n</paper>`));
  assert.ok(!r.out.includes("BOX -> BOX"));
  await assert.rejects(() => focus.runFocusCommand(["prompt", "nomd2024"], {}), /no markdown_path/);
  await assert.rejects(() => focus.runFocusCommand(["prompt", "unknown2024"], {}), /No paper unknown2024/);
  await assert.rejects(() => focus.runFocusCommand(["prompt", "gadgets2024"], { out: path.join(dir, "p.txt") }), /inside the corpus/);
  const over = await capture(() => focus.runFocusCommand(["prompt", "gadgets2024"], { "max-tokens": "10" }));
  assert.equal(over.out, "");
  assert.equal(over.code, 1);
  assert.match(over.err, /est_tokens/);
  const out = path.join(tmp, "g.prompt.md");
  const written = await capture(() => focus.runFocusCommand(["prompt", "gadgets2024"], { out }));
  assert.equal(JSON.parse(written.out).est_tokens > 0, true);
  assert.ok(fs.readFileSync(out, "utf8").includes("Forty volunteers"));
});

test("prompt --estimate gives the papers, those without Markdown and the token estimate", async () => {
  const manifest = path.join(tmp, "list.json");
  fs.writeFileSync(manifest, JSON.stringify({ items: [{ item_id: "gadgets2024" }, { item_id: "nomd2024" }] }));
  const r = await capture(() => focus.runFocusCommand(["prompt"], { estimate: true, list: manifest }));
  const est = JSON.parse(r.out);
  assert.equal(est.papers, 1);
  assert.deepEqual(est.without_markdown, ["nomd2024"]);
  assert.ok(est.est_input_tokens > 0);
  assert.equal(est.largest.paper_id, "gadgets2024");
});

test("put refuses a file inside the repo and refuses below --min-kept", async () => {
  const inside = path.join(dir, "model.json");
  fs.writeFileSync(inside, "{}");
  await assert.rejects(() => focus.focusPut("gadgets2024", inside), /inside the corpus/);
  const bad = modelFile("bad.json", [
    { quote: "Something the model made up entirely here.", colour: "yellow" },
    { quote: "Another paraphrase that is not in the text.", colour: "yellow" },
    GOOD[2],
  ]);
  const { report, ok } = await focus.focusPut("gadgets2024", bad);
  assert.equal(ok, false);
  assert.equal(report.kept, 1);
  assert.equal(report.file, null);
  assert.ok(!fs.existsSync(path.join(dir, "library/focus/gadgets2024.json")));
  await assert.rejects(() => focus.focusPut("gadgets2024", modelFile("other.json", GOOD, { paper_id: "x" })), /is for x/);
});

test("put writes the file and the three tables, reports dropped quotes and needs --replace", async () => {
  const file = modelFile("good.json", GOOD);
  const { report, ok } = await focus.focusPut("gadgets2024", file, { now: "2027-01-01T00:00:00.000Z" });
  assert.equal(ok, true);
  assert.equal(report.proposed, 5);
  assert.equal(report.kept, 4);
  assert.deepEqual(report.dropped.map((d) => d.reason), ["not_found"]);
  assert.deepEqual(report.by_colour, { purple: 1, yellow: 1, orange: 1, blue: 1 });
  assert.equal(report.db, "written");
  assert.equal(report.file, "library/focus/gadgets2024.json");

  const stored = JSON.parse(fs.readFileSync(path.join(dir, "library/focus/gadgets2024.json"), "utf8"));
  assert.equal(stored.provenance, "agent_draft");
  assert.equal(stored.model, "test-model");
  const text = toReaderText(MD).text;
  for (const p of stored.passages) assert.equal(text.slice(p.start, p.end), p.quote);

  const ft = (await db.execute("SELECT chars, pages, body, sha256 FROM paper_fulltext WHERE paper_id = 'gadgets2024'")).rows;
  assert.equal(ft[0][2], text);
  assert.equal(ft[0][3], stored.text_sha256);
  const set = (await db.execute("SELECT provenance, kept, text_sha256 FROM agent_highlight_sets")).rows;
  assert.deepEqual(set, [["agent_draft", 4, stored.text_sha256]]);
  assert.equal((await db.execute("SELECT COUNT(*) FROM agent_highlights")).rows[0][0], 4);

  const again = await focus.focusPut("gadgets2024", file);
  assert.equal(again.ok, false);
  assert.match(again.report.error ?? "", /--replace/);
  const replaced = await focus.focusPut("gadgets2024", file, { replace: true, now: "2027-01-02T00:00:00.000Z" });
  assert.equal(replaced.ok, true);
  assert.equal(replaced.report.replaced, true);
});

test("push skips unchanged rows, re-anchors after the Markdown changes, and --text-only sends text without a focus file", async () => {
  const first = await focus.focusPush(["gadgets2024"]);
  assert.equal(first.text_unchanged, 1);
  assert.equal(first.sets_unchanged, 1);

  const before = JSON.parse(fs.readFileSync(path.join(dir, "library/focus/gadgets2024.json"), "utf8"));
  const changed = MD.replace("## 1 Introduction\n", "## 1 Introduction\n\nAn added opening line.\n").replace("Our first result is", "Our main result is");
  fs.writeFileSync(path.join(dir, "_markdown/gadgets.md"), changed);
  const r = await focus.focusPush(["gadgets2024"]);
  assert.equal(r.text_written, 1);
  assert.equal(r.sets_written, 1);
  assert.equal(r.reanchored.length, 1);
  assert.equal(r.reanchored[0].kept, 3);
  assert.deepEqual(r.reanchored[0].dropped.map((d) => d.reason), ["not_found"]);
  const after = JSON.parse(fs.readFileSync(path.join(dir, "library/focus/gadgets2024.json"), "utf8"));
  const text = toReaderText(changed).text;
  for (const p of after.passages) assert.equal(text.slice(p.start, p.end), p.quote);
  assert.notEqual(after.text_sha256, before.text_sha256);
  const [[setSha]] = (await db.execute("SELECT text_sha256 FROM agent_highlight_sets WHERE paper_id = 'gadgets2024'")).rows;
  const [[textSha]] = (await db.execute("SELECT sha256 FROM paper_fulltext WHERE paper_id = 'gadgets2024'")).rows;
  assert.equal(setSha, textSha);

  // A hand-edited file whose offsets no longer slice back to the quote is re-anchored, not pushed as it is.
  const edited = JSON.parse(fs.readFileSync(path.join(dir, "library/focus/gadgets2024.json"), "utf8"));
  edited.passages[0].start += 1;
  fs.writeFileSync(path.join(dir, "library/focus/gadgets2024.json"), JSON.stringify(edited));
  const fixed = await focus.focusPush(["gadgets2024"]);
  assert.equal(fixed.reanchored.length, 1);
  const rows = (await db.execute(`SELECT start, "end", quote FROM agent_highlights WHERE paper_id = 'gadgets2024'`)).rows;
  for (const [s0, e0, q] of rows) assert.equal(text.slice(Number(s0), Number(e0)), q);

  // A verified hand edit (another colour, another reason) changes no set-level field and is still pushed.
  const recoloured = JSON.parse(fs.readFileSync(path.join(dir, "library/focus/gadgets2024.json"), "utf8"));
  recoloured.passages[0].colour = recoloured.passages[0].colour === "blue" ? "orange" : "blue";
  recoloured.passages[0].why = "Edited by hand.";
  fs.writeFileSync(path.join(dir, "library/focus/gadgets2024.json"), JSON.stringify(recoloured));
  const repushed = await focus.focusPush(["gadgets2024"]);
  assert.equal(repushed.reanchored.length, 0);
  assert.equal(repushed.sets_written, 1);
  const [[colour, why]] = (await db.execute("SELECT colour, why FROM agent_highlights WHERE paper_id = 'gadgets2024' AND seq = ?", [recoloured.passages[0].seq])).rows;
  assert.equal(colour, recoloured.passages[0].colour);
  assert.equal(why, "Edited by hand.");
  assert.equal((await focus.focusPush(["gadgets2024"])).sets_unchanged, 1);

  // A second paper with Markdown and no focus file.
  fs.writeFileSync(path.join(dir, "_markdown/plain.md"), "<!-- page 1 -->\n\nJust some invented text for a plain paper.\n");
  writePapers(dir, [paper("gadgets2024", { markdown_path: "_markdown/gadgets.md" }), paper("nomd2024"), paper("plain2024", { markdown_path: "_markdown/plain.md" })]);
  const skip = await focus.focusPush(["plain2024"]);
  assert.equal(skip.text_written, 0);
  assert.equal(skip.skipped.length, 1);
  const textOnly = await focus.focusPush(["plain2024"], { textOnly: true });
  assert.equal(textOnly.text_written, 1);
  assert.equal(textOnly.sets_written, 0);
  // push --text-only with no selection takes every paper with Markdown, not only those with a focus file.
  await db.execute("DELETE FROM paper_fulltext WHERE paper_id = 'plain2024'");
  const all = await capture(() => focus.runFocusCommand(["push"], { "text-only": true }));
  const allReport = JSON.parse(all.out);
  assert.equal(allReport.text_written, 1);
  assert.equal(allReport.text_unchanged, 1);
  writePapers(dir, [paper("gadgets2024", { markdown_path: "_markdown/gadgets.md" }), paper("nomd2024")]);
});

test("status --pending lists papers with Markdown and no focus file; status reports the database", async () => {
  fs.writeFileSync(path.join(dir, "_markdown/second.md"), "<!-- page 1 -->\n\nA second invented paper.\n");
  writePapers(dir, [
    paper("gadgets2024", { markdown_path: "_markdown/gadgets.md" }),
    paper("nomd2024"),
    paper("second2024", { markdown_path: "_markdown/second.md" }),
  ]);
  const pending = await capture(() => focus.runFocusCommand(["status"], { pending: true }));
  assert.deepEqual(JSON.parse(pending.out), ["second2024"]);
  const rows = await focus.focusStatus(["gadgets2024", "nomd2024"]);
  assert.equal(rows[0].has_file, true);
  assert.equal(rows[0].in_db, true);
  assert.equal(rows[0].stale, false);
  assert.equal(rows[1].has_markdown, false);
  writePapers(dir, [paper("gadgets2024", { markdown_path: "_markdown/gadgets.md" }), paper("nomd2024")]);
});

test("provenance guard: papers.jsonl and the owner's tables are untouched, and the reading code never mentions agent highlights", async () => {
  assert.deepEqual(fs.readFileSync(path.join(dir, "data/papers.jsonl")), papersBefore);
  assert.equal(await snapshot(), guardedBefore);
  for (const f of ["zoteroReading.ts", "zoteroHighlights.ts", "notesRender.ts", "export.ts"]) {
    const src = fs.readFileSync(new URL(`../src/${f}`, import.meta.url), "utf8");
    assert.ok(!src.includes("agent_highlight"), f);
  }
});

test("rm deletes the file and the highlight rows but keeps the reader text", async () => {
  const r = await focus.focusRm("gadgets2024");
  assert.equal(r.file_removed, true);
  assert.ok((r.db_rows_removed ?? 0) > 0);
  assert.equal((await db.execute("SELECT COUNT(*) FROM agent_highlights")).rows[0][0], 0);
  assert.equal((await db.execute("SELECT COUNT(*) FROM agent_highlight_sets")).rows[0][0], 0);
  assert.equal((await db.execute("SELECT COUNT(*) FROM paper_fulltext WHERE paper_id = 'gadgets2024'")).rows[0][0], 1);
});
