// `lit cards` (src/cards.ts) against a temporary corpus and a local file: database. Invented text only.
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

People often keep reminders on small gadgets instead of in their heads. We define gadget reliance as the share of reminders stored outside memory.
Our first result is that gadget reliance grows when the list is long.

<!-- page 2 -->

## 2 Method

Checking a stored reminder took longer than recalling it. Forty volunteers took part in two sessions.
`;
const ABSTRACT = "We study how people use small gadgets to remember. Reliance on the gadget grows with the length of the list.";
const LISTS_ABSTRACT = "An invented abstract: written lists are checked more slowly than remembered ones.";

fs.mkdirSync(path.join(dir, "_markdown"), { recursive: true });
fs.writeFileSync(path.join(dir, "_markdown/gadgets.md"), MD);
const PAPERS = [
  paper("gadgets2024", { markdown_path: "_markdown/gadgets.md", abstract: ABSTRACT, doi: "10.1234/gadgets" }),
  paper("lists2023", { abstract: LISTS_ABSTRACT }),
  paper("bare2022"),
];
writePapers(dir, PAPERS);
const papersBefore = fs.readFileSync(path.join(dir, "data/papers.jsonl"));

// The project seed: three entries, one of them with no paper in the catalogue.
fs.mkdirSync(path.join(dir, "projects"), { recursive: true });
fs.writeFileSync(
  path.join(dir, "projects/example.json"),
  JSON.stringify({
    id: "example",
    title: "Example project",
    entries: [{ id: "e-gadgets", doi: "https://doi.org/10.1234/GADGETS" }, { id: "e-lists", match: { catalogue_id: "lists2023" } }, { id: "e-other" }],
  })
);

const { openDb, readSchemaSql } = await import("../src/db.ts");
const { runSchemaMigrations } = await import("../src/migrations.ts");
const cards = await import("../src/cards.ts");
const { toReaderText } = await import("@lit-workbench/core/focusReading");

const db = openDb();
await db.executeScript(readSchemaSql());
await runSchemaMigrations(db);
// The owner's own state: a ring on a card, and a moved placeholder card.
await db.execute("INSERT INTO idea_card_state (project_id, card_id, x, y, ring, hidden, updated_at) VALUES ('example', 'gadgets2024.0', 10, 20, 'key', 0, 't')");
await db.execute("INSERT INTO idea_card_state (project_id, card_id, x, y, ring, hidden, updated_at) VALUES ('example', 'entry:e-other', 5, 5, NULL, 1, 't')");

const GUARDED = ["paper_reading_state", "sealed_artifacts", "zotero_annotations", "idea_card_state", "agent_highlights", "agent_highlight_sets"];
async function snapshot(): Promise<string> {
  const out: Record<string, unknown> = {};
  for (const t of GUARDED) out[t] = (await db.execute(`SELECT * FROM ${t} ORDER BY 1, 2`)).rows;
  return JSON.stringify(out);
}
const guardedBefore = await snapshot();

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "lit-cards-out-"));
const VOCAB = [
  { id: "reliance", label: "gadget reliance" },
  { id: "checking-cost", label: "checking cost" },
];
const card = (paper_id: string, quote: string, extra: Record<string, unknown> = {}) => ({
  paper_id,
  quote,
  idea: "Says what the passage says.",
  keywords: ["reliance"],
  weight: "support",
  ...extra,
});
function modelFile(name: string, list: Array<Record<string, unknown>>, extra: Record<string, unknown> = {}): string {
  const file = path.join(tmp, name);
  fs.writeFileSync(file, JSON.stringify({ schema_version: 1, project_id: "example", model: "test-model", vocabulary: VOCAB, cards: list, ...extra }));
  return file;
}
const GOOD = [
  card("gadgets2024", "Checking a stored reminder took longer than recalling it.", { keywords: ["checking-cost"], weight: "key", entry_id: "e-gadgets" }),
  card("gadgets2024", "Our first result is that gadget reliance grows when the list is long."),
  card("gadgets2024", "Gadget reliance shrinks when the list is long, the authors report."),
  card("gadgets2024", "Reliance on the gadget grows with the length of the list.", { source: "abstract", weight: "background" }),
  card("lists2023", "written lists are checked more slowly than remembered ones", { source: "abstract", keywords: ["checking-cost"] }),
  card("lists2023", "written lists are checked more slowly than remembered ones"),
  card("bare2022", "A quote for a paper that has no abstract at all.", { source: "abstract" }),
];
const stored = () => JSON.parse(fs.readFileSync(path.join(dir, "library/idea-cards/example.json"), "utf8"));
const cardRows = async () =>
  (await db.execute('SELECT card_id, paper_id, entry_id, seq, source, start, "end", page, quote, weight, keywords, text_sha256 FROM idea_cards ORDER BY paper_id, seq')).rows;

async function capture(fn: () => Promise<void>): Promise<{ out: string; code: number | undefined }> {
  const log = console.log;
  let out = "";
  console.log = (...a: unknown[]) => void (out += a.join(" ") + "\n");
  const prev = process.exitCode;
  process.exitCode = undefined;
  try {
    await fn();
    return { out, code: process.exitCode as number | undefined };
  } finally {
    console.log = log;
    process.exitCode = prev;
  }
}

test("put refuses a file inside the repo, another project's file, a malformed input and a bad project id", async () => {
  const inside = path.join(dir, "model.json");
  fs.writeFileSync(inside, "{}");
  await assert.rejects(() => cards.cardsPut("example", inside), /inside the corpus/);
  fs.rmSync(inside);
  await assert.rejects(() => cards.cardsPut("example", modelFile("other.json", GOOD, { project_id: "another" })), /is for project another/);
  await assert.rejects(() => cards.cardsPut("example", modelFile("kw.json", [card("gadgets2024", "x".repeat(30), { keywords: ["nowhere"] })])), /not in the vocabulary/);
  await assert.rejects(() => cards.cardsPut("../escape", modelFile("ok.json", GOOD)), /not a usable project id/);
});

test("put exits 1 and stores nothing when no card can be anchored; --dry-run writes nothing", async () => {
  const none = modelFile("none.json", [GOOD[2], GOOD[6]]);
  const r = await capture(() => cards.runCardsCommand(["put", "example", none], {}));
  assert.equal(r.code, 1);
  const report = JSON.parse(r.out);
  assert.equal(report.kept, 0);
  assert.equal(report.file, null);
  assert.deepEqual(report.dropped.map((d: { reason: string }) => d.reason), ["not_found", "no_text"]);
  assert.ok(!fs.existsSync(path.join(dir, "library/idea-cards/example.json")));

  const dry = await cards.cardsPut("example", modelFile("good.json", GOOD), { dryRun: true });
  assert.equal(dry.ok, true);
  assert.equal(dry.report.kept, 4);
  assert.equal(dry.report.db, "dry run");
  assert.ok(!fs.existsSync(path.join(dir, "library/idea-cards")));
  assert.equal((await db.execute("SELECT COUNT(*) FROM idea_cards")).rows[0][0], 0);
  assert.equal((await db.execute("SELECT COUNT(*) FROM paper_fulltext")).rows[0][0], 0);
});

test("put drops a quote that is not in the paper, keeps several cards for one paper and an abstract card, and writes file and tables", async () => {
  const { report, ok } = await cards.cardsPut("example", modelFile("good.json", GOOD), { now: "2027-01-01T00:00:00.000Z" });
  assert.equal(ok, true);
  assert.equal(report.proposed, 7);
  assert.equal(report.kept, 4);
  assert.equal(report.papers, 2);
  assert.deepEqual(report.dropped.map((d) => [d.index, d.paper_id, d.reason]), [
    [2, "gadgets2024", "not_found"],
    [5, "lists2023", "no_text"],
    [6, "bare2022", "no_text"],
  ]);
  assert.deepEqual(report.without_text.map((m) => [m.paper_id, m.source]), [["lists2023", "text"], ["bare2022", "abstract"]]);
  assert.deepEqual(report.by_weight, { key: 1, support: 2, background: 1 });
  assert.deepEqual(report.by_source, { text: 2, abstract: 2 });
  assert.equal(report.file, "library/idea-cards/example.json");
  assert.equal(report.db, "written");
  // The paper cards folder, which lit db push and pull read, is not where idea cards go.
  assert.ok(!fs.existsSync(path.join(dir, "library/cards")));

  const file = stored();
  assert.equal(file.provenance, "agent_draft");
  assert.equal(file.model, "test-model");
  assert.equal(file.project_id, "example");
  assert.equal(file.proposed, 7);
  assert.deepEqual(file.vocabulary, VOCAB);
  const text = toReaderText(MD).text;
  // Three cards for one paper: two in the text in document order, then the one from the abstract.
  assert.deepEqual(file.cards.map((c: any) => [c.id, c.source, c.page, c.weight]), [
    ["gadgets2024.1", "text", 1, "support"],
    ["gadgets2024.2", "text", 2, "key"],
    ["gadgets2024.3", "abstract", null, "background"],
    ["lists2023.1", "abstract", null, "support"],
  ]);
  for (const c of file.cards.slice(0, 2)) assert.equal(text.slice(c.start, c.end), c.quote);
  assert.equal(file.cards[1].entry_id, "e-gadgets");
  assert.equal(file.cards[0].entry_id, null);
  assert.equal(file.cards[2].quote, "Reliance on the gadget grows with the length of the list.");
  assert.deepEqual([file.cards[2].start, file.cards[2].end, file.cards[2].text_sha256], [null, null, null]);

  const set = (await db.execute("SELECT project_id, provenance, schema_version, model, vocabulary, proposed, kept, created_at FROM idea_card_sets")).rows;
  assert.deepEqual(set, [["example", "agent_draft", 1, "test-model", JSON.stringify(VOCAB), 7, 4, "2027-01-01T00:00:00.000Z"]]);
  const rows = await cardRows();
  assert.equal(rows.length, 4);
  assert.deepEqual(rows.map((r) => r[0]), ["gadgets2024.1", "gadgets2024.2", "gadgets2024.3", "lists2023.1"]);
  assert.deepEqual(JSON.parse(String(rows[1][10])), ["checking-cost"]);
  // The paper of a text card has its reader text in paper_fulltext, with the hash the card carries.
  const ft = (await db.execute("SELECT paper_id, body, sha256 FROM paper_fulltext")).rows;
  assert.deepEqual(ft, [["gadgets2024", text, file.cards[0].text_sha256]]);

  const again = await cards.cardsPut("example", modelFile("good.json", GOOD));
  assert.equal(again.ok, false);
  assert.match(again.report.error ?? "", /--replace/);
});

test("put --replace keeps the id of a card that stays on its passage, so the owner's ring stays with its idea", async () => {
  const next = [
    card("gadgets2024", "People often keep reminders on small gadgets instead of in their heads."),
    GOOD[1],
    GOOD[0],
    GOOD[3],
    GOOD[4],
  ];
  const { report, ok } = await cards.cardsPut("example", modelFile("next.json", next), { replace: true, model: "other-model", now: "2027-01-02T00:00:00.000Z" });
  assert.equal(ok, true);
  assert.equal(report.replaced, true);
  const file = stored();
  assert.equal(file.model, "other-model");
  assert.deepEqual(file.cards.map((c: any) => [c.id, c.quote.slice(0, 6)]), [
    ["gadgets2024.4", "People"],
    ["gadgets2024.1", "Our fi"],
    ["gadgets2024.2", "Checki"],
    ["gadgets2024.3", "Relian"],
    ["lists2023.1", "writte"],
  ]);
  assert.equal((await db.execute("SELECT COUNT(*) FROM idea_cards WHERE project_id = 'example'")).rows[0][0], 5);
});

test("push projects the file into the tables, skips an unchanged set and re-anchors after the Markdown changes", async () => {
  await db.execute("DELETE FROM idea_cards");
  await db.execute("DELETE FROM idea_card_sets");
  await db.execute("DELETE FROM paper_fulltext");
  const dry = await cards.cardsPush(["example"], { dryRun: true });
  assert.equal(dry.projects[0].set, "written");
  assert.equal((await db.execute("SELECT COUNT(*) FROM idea_cards")).rows[0][0], 0);

  const first = await cards.cardsPush(["example", "nofile"], { now: "2027-01-03T00:00:00.000Z" });
  assert.deepEqual(first.projects, [{ project_id: "example", cards: 5, set: "written", text_written: 1, reanchored: 0, dropped: [], unverified: [] }]);
  assert.deepEqual(first.skipped, [{ project_id: "nofile", reason: "no cards file" }]);
  const file = stored();
  const rows = await cardRows();
  assert.deepEqual(
    rows.map(([card_id, paper_id, entry_id, seq, source, start, end, page, quote, weight, keywords, text_sha256]) => ({
      id: card_id, paper_id, entry_id, seq, source, quote, start, end, page, text_sha256, keywords: JSON.parse(String(keywords)), weight,
    })),
    [...file.cards].sort((a: any, b: any) => (a.paper_id + a.seq < b.paper_id + b.seq ? -1 : 1)).map(({ idea: _idea, ...c }: any) => c)
  );
  assert.deepEqual((await db.execute("SELECT kept, pushed_at FROM idea_card_sets")).rows, [[5, "2027-01-03T00:00:00.000Z"]]);
  assert.equal((await db.execute("SELECT COUNT(*) FROM paper_fulltext WHERE paper_id = 'gadgets2024'")).rows[0][0], 1);

  const second = await capture(() => cards.runCardsCommand(["push"], {}));
  const unchanged = JSON.parse(second.out).projects[0];
  assert.equal(unchanged.set, "unchanged");
  assert.equal(unchanged.text_written, 0);

  // The paper is reconverted: one sentence moves, one is reworded and its card is dropped.
  const changed = MD.replace("# Remembering With Gadgets\n", "# Remembering With Gadgets\n\nAn added opening line.\n").replace("Our first result is", "Our main result is");
  fs.writeFileSync(path.join(dir, "_markdown/gadgets.md"), changed);
  const r = await cards.cardsPush(["example"]);
  assert.equal(r.projects[0].set, "written");
  assert.equal(r.projects[0].text_written, 1);
  assert.equal(r.projects[0].reanchored, 2);
  assert.deepEqual(r.projects[0].dropped.map((d) => d.reason), ["not_found"]);
  const after = stored();
  const text = toReaderText(changed).text;
  assert.deepEqual(after.cards.map((c: any) => c.id), ["gadgets2024.4", "gadgets2024.2", "gadgets2024.3", "lists2023.1"]);
  for (const c of after.cards.filter((x: any) => x.source === "text")) assert.equal(text.slice(c.start, c.end), c.quote);
  const [[textSha]] = (await db.execute("SELECT sha256 FROM paper_fulltext WHERE paper_id = 'gadgets2024'")).rows;
  for (const [, , , , source, start, end, , quote, , , sha] of await cardRows()) {
    if (source !== "text") continue;
    assert.equal(sha, textSha);
    assert.equal(text.slice(Number(start), Number(end)), quote);
  }

  // A hand-edited offset no longer slices back to its quote: re-anchored, not pushed as it is.
  const edited = stored();
  edited.cards[0].start += 1;
  fs.writeFileSync(path.join(dir, "library/idea-cards/example.json"), JSON.stringify(edited));
  const fixed = await cards.cardsPush(["example"]);
  assert.equal(fixed.projects[0].reanchored, 1);
  assert.equal(fixed.projects[0].set, "unchanged");
  assert.deepEqual(stored().cards, after.cards);

  // A file that breaks the rules (a keyword outside the vocabulary) is skipped, and the rows stay.
  const broken = stored();
  broken.cards[0].keywords = ["nowhere"];
  fs.writeFileSync(path.join(dir, "library/idea-cards/example.json"), JSON.stringify(broken));
  const skipped = await cards.cardsPush(["example"]);
  assert.match(skipped.skipped[0].reason, /not in the vocabulary/);
  assert.equal((await db.execute("SELECT COUNT(*) FROM idea_cards")).rows[0][0], 4);
  fs.writeFileSync(path.join(dir, "library/idea-cards/example.json"), JSON.stringify(after, null, 2) + "\n");
});

test("push keeps a card whose paper lost its Markdown in the file but out of the database", async () => {
  writePapers(dir, [paper("gadgets2024", { abstract: ABSTRACT, doi: "10.1234/gadgets" }), PAPERS[1], PAPERS[2]]);
  const r = await cards.cardsPush(["example"]);
  assert.deepEqual(r.projects[0].unverified, ["gadgets2024.4", "gadgets2024.2"]);
  assert.equal(r.projects[0].cards, 2);
  assert.equal(stored().cards.length, 4);
  assert.deepEqual((await cardRows()).map((row) => row[0]), ["gadgets2024.3", "lists2023.1"]);
  writePapers(dir, PAPERS);
  const back = await cards.cardsPush(["example"]);
  assert.equal(back.projects[0].cards, 4);
  assert.deepEqual(back.projects[0].unverified, []);
});

test("status gives cards, papers with cards, entries without a card and stale anchors", async () => {
  const [row, none] = await cards.cardsStatus(["example", "nofile"]);
  assert.equal(row.has_file, true);
  assert.equal(row.cards, 4);
  assert.equal(row.papers_with_cards, 2);
  assert.deepEqual(row.by_weight, { key: 1, support: 2, background: 1 });
  assert.equal(row.entries, 3);
  // e-gadgets is linked by a card's entry_id (and by DOI), e-lists by its hand link to the catalogue.
  assert.deepEqual(row.entries_without, ["e-other"]);
  assert.deepEqual(row.stale, []);
  assert.equal(row.in_db, true);
  assert.equal(row.model, "other-model");
  assert.deepEqual([none.has_file, none.cards, none.entries, none.in_db], [false, null, null, false]);

  fs.writeFileSync(path.join(dir, "_markdown/gadgets.md"), MD);
  writePapers(dir, [PAPERS[0], paper("lists2023", { abstract: "A corrected abstract with other words." }), PAPERS[2]]);
  const stale = await capture(() => cards.runCardsCommand(["status", "example"], {}));
  assert.deepEqual(JSON.parse(stale.out).projects[0].stale, ["gadgets2024.4", "gadgets2024.2", "lists2023.1"]);
  writePapers(dir, PAPERS);
});

test("rm deletes the file and the project's rows and leaves idea_card_state alone", async () => {
  // Another project's rows must stay.
  await db.execute(
    "INSERT INTO idea_cards (project_id, card_id, paper_id, seq, source, quote, idea, keywords, weight) VALUES ('other', 'lists2023.1', 'lists2023', 1, 'abstract', 'q', 'i', '[]', 'support')"
  );
  const r = await cards.cardsRm("example");
  assert.equal(r.file_removed, true);
  assert.equal(r.db_rows_removed, 5);
  assert.ok(!fs.existsSync(path.join(dir, "library/idea-cards/example.json")));
  assert.equal((await db.execute("SELECT COUNT(*) FROM idea_cards WHERE project_id = 'example'")).rows[0][0], 0);
  assert.equal((await db.execute("SELECT COUNT(*) FROM idea_card_sets")).rows[0][0], 0);
  assert.equal((await db.execute("SELECT COUNT(*) FROM idea_cards WHERE project_id = 'other'")).rows[0][0], 1);
  assert.deepEqual((await db.execute("SELECT card_id, x, y, ring, hidden FROM idea_card_state ORDER BY card_id")).rows, [
    ["entry:e-other", 5, 5, null, 1],
    ["gadgets2024.0", 10, 20, "key", 0],
  ]);
  assert.equal((await db.execute("SELECT COUNT(*) FROM paper_fulltext WHERE paper_id = 'gadgets2024'")).rows[0][0], 1);
  const again = await cards.cardsRm("example");
  assert.deepEqual([again.file_removed, again.db_rows_removed], [false, 0]);
});

test("provenance guard: papers.jsonl, the owner's tables and focus highlights are untouched, and cards.ts never writes the owner's state", async () => {
  assert.deepEqual(fs.readFileSync(path.join(dir, "data/papers.jsonl")), papersBefore);
  assert.equal(await snapshot(), guardedBefore);
  const src = fs.readFileSync(new URL("../src/cards.ts", import.meta.url), "utf8");
  for (const t of ["idea_card_state", "paper_reading_state", "sealed_artifacts", "zotero_annotations", "read_depth"]) {
    assert.ok(!new RegExp(`(INSERT INTO|UPDATE|DELETE FROM|REPLACE INTO)\\s+${t}`, "i").test(src), t);
  }
  for (const f of ["zoteroReading.ts", "zoteroHighlights.ts", "notesRender.ts", "export.ts", "dbSync.ts"]) {
    const other = fs.readFileSync(new URL(`../src/${f}`, import.meta.url), "utf8");
    assert.ok(!other.includes("idea_card"), f);
  }
});
