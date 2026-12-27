// /api/idea-cards against a local libSQL file. Invented papers only.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createClient } from "@libsql/client";
import { createIdeaCardsHandler, cutContext, parseKeywords, parseVocabulary } from "../api/_routes/idea-cards.js";

const FULLTEXT = readFileSync(new URL("../../../packages/cli/db/migrations/0005_focus_reading.sql", import.meta.url), "utf8");

// The card tables of docs/specs/idea-cards.md, section 3.2. The route makes idea_card_state itself.
const CARD_TABLES = `
CREATE TABLE IF NOT EXISTS idea_card_sets (
  project_id     TEXT PRIMARY KEY,
  provenance     TEXT NOT NULL DEFAULT 'agent_draft' CHECK (provenance = 'agent_draft'),
  schema_version INTEGER NOT NULL,
  model          TEXT,
  vocabulary     TEXT NOT NULL,
  proposed       INTEGER NOT NULL,
  kept           INTEGER NOT NULL,
  created_at     TEXT NOT NULL,
  pushed_at      TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS idea_cards (
  project_id  TEXT NOT NULL,
  card_id     TEXT NOT NULL,
  paper_id    TEXT NOT NULL,
  entry_id    TEXT,
  seq         INTEGER NOT NULL,
  source      TEXT NOT NULL CHECK (source IN ('text', 'abstract')),
  start       INTEGER,
  "end"       INTEGER,
  page        INTEGER,
  quote       TEXT NOT NULL,
  idea        TEXT NOT NULL,
  keywords    TEXT NOT NULL,
  weight      TEXT NOT NULL CHECK (weight IN ('key', 'support', 'background')),
  text_sha256 TEXT,
  PRIMARY KEY (project_id, card_id)
);
CREATE INDEX IF NOT EXISTS idea_cards_paper ON idea_cards (paper_id);
`;

const QUOTE = "Checking a generated plan can cost more time than writing one.";
const BODY = `<!-- page 1 -->\n\n# An Invented Study of Gadgets\n\nGadgets are small devices. Teachers in our invented sample used them daily.\n\n<!-- page 2 -->\n\nWe asked what the gadgets cost. ${QUOTE} This held in every invented school. Later sections say why.\n\n## Limits\n\nThe sample is made up.\n`;
const START = BODY.indexOf(QUOTE);
const END = START + QUOTE.length;

type Client = ReturnType<typeof createClient>;
type Answer = { status: number; body: Record<string, any> | undefined; headers: Map<string, string> };
type Call = (method: string, query?: Record<string, string>, headers?: Record<string, string>, body?: unknown) => Promise<Answer>;

function makeCall(handler: (req: any, res: any) => Promise<unknown>): Call {
  return (method, query = {}, headers = {}, body = undefined) =>
    new Promise((resolve) => {
      const h = new Map<string, string>();
      const res = {
        setHeader: (k: string, v: string) => h.set(k.toLowerCase(), v),
        status: (status: number) => ({
          json: (b: Record<string, any> | undefined) => resolve({ status, body: b, headers: h }),
          end: () => resolve({ status, body: undefined, headers: h }),
        }),
      };
      void handler({ method, query, headers, body }, res);
    });
}

async function withDb(fn: (client: Client, call: Call) => Promise<void>, migrate = true) {
  const dir = mkdtempSync(join(tmpdir(), "idea-cards-"));
  const client = createClient({ url: `file:${join(dir, "state.db")}` });
  if (migrate) {
    await client.executeMultiple(FULLTEXT);
    await client.executeMultiple(CARD_TABLES);
  }
  const handler = createIdeaCardsHandler({
    dbConfigured: () => true,
    query: async (sql: string, args: unknown[] = []) => (await client.execute({ sql, args: args as any })).rows.map((r) => ({ ...r })),
    writeBatch: async (statements: { sql: string; args: unknown[] }[]) => client.batch(statements as any, "write"),
  });
  try {
    await fn(client, makeCall(handler));
  } finally {
    client.close();
    rmSync(dir, { recursive: true, force: true });
  }
}

/** Project "demo": two text cards and an abstract card of paper a, and a text card of paper b whose text has changed since. */
async function seed(client: Client) {
  await client.execute({ sql: "INSERT INTO paper_fulltext VALUES ('smith2020gadgets', 1, 'sha-a', 'src-a', ?, 2, ?, 't')", args: [BODY.length, BODY] });
  await client.execute("INSERT INTO paper_fulltext VALUES ('jones2021widgets', 1, 'sha-b-new', 'src-b', 30, NULL, 'Widgets are not gadgets at all.', 't')");
  await client.execute({
    sql: "INSERT INTO idea_card_sets VALUES ('demo', 'agent_draft', 1, 'test-model', ?, 5, 4, '2027-01-05T10:00:00.000Z', 't')",
    args: [JSON.stringify([{ id: "verification-cost", label: "verification cost" }, { id: "devices", label: "devices" }, { nonsense: true }])],
  });
  const card = "INSERT INTO idea_cards VALUES ('demo', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)";
  await client.execute({
    sql: card,
    args: ["smith2020gadgets.1", "smith2020gadgets", "entry-smith", 1, "text", START, END, 2, QUOTE, "Checking generated plans can cost more time than writing them.", '["verification-cost"]', "key", "sha-a"],
  });
  await client.execute({
    sql: card,
    args: ["smith2020gadgets.2", "smith2020gadgets", null, 2, "abstract", null, null, null, "An invented abstract sentence about gadgets.", "Gadgets are studied.", '["devices","verification-cost"]', "support", null],
  });
  await client.execute({
    sql: card,
    args: ["jones2021widgets.1", "jones2021widgets", "jones2021widgets", 1, "text", 0, 20, 1, "Widgets are gadgets.", "Widgets are a kind of gadget.", "not json", "background", "sha-b-old"],
  });
  // A card of another project never shows in this one.
  await client.execute({ sql: card, args: ["other.1", "smith2020gadgets", null, 1, "text", START, END, 2, QUOTE, "x", "[]", "support", "sha-a"] });
  await client.execute({ sql: "UPDATE idea_cards SET project_id = 'elsewhere' WHERE card_id = ?", args: ["other.1"] });
}

test("no database configured: an empty desk, no card, and a write that says it was not kept", async () => {
  const off = makeCall(createIdeaCardsHandler({ dbConfigured: () => false, query: async () => [], writeBatch: async () => undefined }));
  assert.deepEqual((await off("GET", { project: "demo" })).body, { ok: true, configured: false, migrated: false, set: null, cards: [], state: {} });
  const one = await off("GET", { project: "demo", card: "smith2020gadgets.1" });
  assert.equal(one.status, 404);
  assert.equal(one.body?.configured, false);
  const post = await off("POST", {}, {}, { project: "demo", save: [{ card_id: "smith2020gadgets.1", x: 1, y: 2 }] });
  assert.deepEqual(post.body, { ok: true, configured: false, state: {} });
  assert.equal((await off("GET")).status, 400);
});

test("missing tables answer an empty, unmigrated result, and the owner's state can still be saved", async () => {
  await withDb(async (client, call) => {
    const a = await call("GET", { project: "demo" });
    assert.equal(a.status, 200);
    assert.deepEqual(a.body, { ok: true, configured: true, migrated: false, set: null, cards: [], state: {} });
    // Reading made no table.
    assert.deepEqual((await client.execute("SELECT name FROM sqlite_master WHERE type = 'table'")).rows, []);
    const one = await call("GET", { project: "demo", card: "smith2020gadgets.1" });
    assert.equal(one.status, 404);
    assert.equal(one.body?.migrated, false);
    assert.equal((await call("DELETE", { project: "demo" })).status, 405);

    // A desk of placeholder cards works before any cards exist.
    const post = await call("POST", {}, {}, { project: "demo", save: [{ card_id: "entry:smith2020gadgets", x: 10, y: -20.5 }] });
    assert.equal(post.status, 200);
    const state = { "entry:smith2020gadgets": { x: 10, y: -20.5, ring: null, hidden: false, liked: false, saved: false, comment: null } };
    assert.deepEqual(post.body, { ok: true, configured: true, state });
    assert.deepEqual((await call("GET", { project: "demo" })).body, { ok: true, configured: true, migrated: false, set: null, cards: [], state });
  }, false);
});

test("the list gives the set, the project's cards without their offsets, and marks a card of a changed text stale", async () => {
  await withDb(async (client, call) => {
    await seed(client);
    const a = await call("GET", { project: "demo" });
    assert.equal(a.status, 200);
    assert.equal(a.headers.get("cache-control"), "private, no-cache");
    assert.deepEqual(a.body, {
      ok: true,
      configured: true,
      migrated: true,
      set: {
        provenance: "agent_draft",
        model: "test-model",
        created_at: "2027-01-05T10:00:00.000Z",
        vocabulary: [{ id: "verification-cost", label: "verification cost" }, { id: "devices", label: "devices" }],
      },
      cards: [
        {
          id: "jones2021widgets.1", paper_id: "jones2021widgets", entry_id: "jones2021widgets", seq: 1, source: "text", page: 1,
          quote: "Widgets are gadgets.", idea: "Widgets are a kind of gadget.", keywords: [], weight: "background", stale: true,
        },
        {
          id: "smith2020gadgets.1", paper_id: "smith2020gadgets", entry_id: "entry-smith", seq: 1, source: "text", page: 2,
          quote: QUOTE, idea: "Checking generated plans can cost more time than writing them.", keywords: ["verification-cost"], weight: "key", stale: false,
        },
        {
          id: "smith2020gadgets.2", paper_id: "smith2020gadgets", entry_id: null, seq: 2, source: "abstract", page: null,
          quote: "An invented abstract sentence about gadgets.", idea: "Gadgets are studied.", keywords: ["devices", "verification-cost"], weight: "support", stale: false,
        },
      ],
      state: {},
    });

    // A text card whose paper has no text row any more is stale too; an abstract card never is.
    await client.execute("DELETE FROM paper_fulltext WHERE paper_id = 'smith2020gadgets'");
    const gone = await call("GET", { project: "demo" });
    assert.deepEqual(gone.body?.cards.map((c: any) => [c.id, c.stale]), [["jones2021widgets.1", true], ["smith2020gadgets.1", true], ["smith2020gadgets.2", false]]);

    // A project without a set or cards is an empty, migrated desk.
    assert.deepEqual((await call("GET", { project: "empty" })).body, { ok: true, configured: true, migrated: true, set: null, cards: [], state: {} });
  });
});

test("one card comes with its passage in context; an abstract card and a stale card have none", async () => {
  await withDb(async (client, call) => {
    await seed(client);
    const a = await call("GET", { project: "demo", card: "smith2020gadgets.1" });
    assert.equal(a.status, 200);
    assert.equal(a.body?.card.start, START);
    assert.equal(a.body?.card.end, END);
    assert.equal(a.body?.card.stale, false);
    assert.equal(a.body?.card.weight, "key");
    assert.deepEqual(a.body?.context, {
      before:
        "# An Invented Study of Gadgets\n\nGadgets are small devices. Teachers in our invented sample used them daily.\n\nWe asked what the gadgets cost. ",
      quote: QUOTE,
      after: " This held in every invented school. Later sections say why.\n\n## Limits\n\nThe sample is made up.",
      page: 2,
    });

    const abstract = await call("GET", { project: "demo", card: "smith2020gadgets.2" });
    assert.equal(abstract.status, 200);
    assert.equal(abstract.body?.card.source, "abstract");
    assert.equal(abstract.body?.card.start, null);
    assert.equal(abstract.body?.context, null);

    const stale = await call("GET", { project: "demo", card: "jones2021widgets.1" });
    assert.equal(stale.body?.card.stale, true);
    assert.equal(stale.body?.context, null);

    // An anchor that does not fit the text gives no context.
    await client.execute({ sql: 'UPDATE idea_cards SET "end" = ? WHERE card_id = ?', args: [BODY.length + 5, "smith2020gadgets.1"] });
    assert.equal((await call("GET", { project: "demo", card: "smith2020gadgets.1" })).body?.context, null);

    assert.equal((await call("GET", { project: "demo", card: "nope.1" })).status, 404);
    assert.equal((await call("GET", { project: "elsewhere", card: "smith2020gadgets.2" })).status, 404);
    assert.equal((await call("GET", { project: "demo", card: "Bad Id!" })).status, 400);
    assert.equal((await call("GET", { project: "bad id!" })).status, 400);
  });
});

test("the context is cut to whole sentences within its limit, and comments are left out", () => {
  const filler = "This is an invented filler sentence about gadgets. ".repeat(30);
  const body = `Cut off start. ${filler}\n\n<!-- page 3 -->\n\nA lead in. THE QUOTE. A follow up.\n\n${filler}Trailing words that never end`;
  const start = body.indexOf("THE QUOTE.");
  const c = cutContext(body, start, start + 10);
  assert.equal(c.quote, "THE QUOTE.");
  assert.ok(c.before.length <= 900 && c.after.length <= 900);
  assert.ok(c.before.startsWith("This is an invented filler sentence"), c.before.slice(0, 60));
  assert.ok(c.before.endsWith("gadgets. \n\nA lead in. "), JSON.stringify(c.before.slice(-40)));
  assert.ok(c.after.startsWith(" A follow up.\n\nThis is"));
  assert.ok(c.after.endsWith("about gadgets."), JSON.stringify(c.after.slice(-40)));
  assert.ok(!/<!--|-->/.test(c.before + c.after));

  // A window that opens or closes inside a comment drops the part of it that it holds.
  const marked = `${"x".repeat(40)}<!-- page 2 -->First. QUOTE Second.<!-- page 3 -->${"y".repeat(40)}`;
  const at = marked.indexOf("QUOTE");
  const cut = cutContext(marked, at, at + 5, 12);
  assert.deepEqual(cut, { before: "First. ", quote: "QUOTE", after: " Second." });

  // A short text is given whole.
  assert.deepEqual(cutContext("One. Two. Three.", 5, 9), { before: "One. ", quote: "Two.", after: " Three." });
});

test("keywords and vocabulary are read defensively", () => {
  assert.deepEqual(parseKeywords('["a", 3, "", "b"]'), ["a", "b"]);
  assert.deepEqual(parseKeywords("{"), []);
  assert.deepEqual(parseKeywords('{"a":1}'), []);
  assert.deepEqual(parseKeywords(null), []);
  assert.deepEqual(parseVocabulary('[{"id":"a","label":"A"},{"id":"b"},null,"c",{"label":"no id"}]'), [{ id: "a", label: "A" }, { id: "b", label: "b" }]);
  assert.deepEqual(parseVocabulary("nonsense"), []);
});

test("POST saves the owner's positions, rings and hidden cards, changes only what it names, and clear drops positions alone", async () => {
  await withDb(async (client, call) => {
    await seed(client);
    const first = await call("POST", {}, {}, {
      project: "demo",
      save: [
        { card_id: "smith2020gadgets.1", x: 120.5, y: -40, ring: "key" },
        { card_id: "smith2020gadgets.2", x: 300, y: 80 },
        { card_id: "entry:jones2021widgets", hidden: true },
        { card_id: "jones2021widgets.1", ring: "none" },
      ],
    });
    assert.equal(first.status, 200);
    assert.equal(first.headers.get("cache-control"), "no-store");
    assert.deepEqual(first.body, {
      ok: true,
      configured: true,
      state: {
        "entry:jones2021widgets": { x: null, y: null, ring: null, hidden: true, liked: false, saved: false, comment: null },
        "jones2021widgets.1": { x: null, y: null, ring: "none", hidden: false, liked: false, saved: false, comment: null },
        "smith2020gadgets.1": { x: 120.5, y: -40, ring: "key", hidden: false, liked: false, saved: false, comment: null },
        "smith2020gadgets.2": { x: 300, y: 80, ring: null, hidden: false, liked: false, saved: false, comment: null },
      },
    });
    // The list gives the same state, and the body may arrive as a JSON string.
    assert.deepEqual((await call("GET", { project: "demo" })).body?.state, first.body?.state);
    const moved = await call("POST", {}, {}, JSON.stringify({ project: "demo", save: [{ card_id: "smith2020gadgets.1", x: 5 }, { card_id: "jones2021widgets.1", ring: null }] }));
    // Moving a card keeps its ring; a ring set back to null with nothing else leaves no row.
    assert.deepEqual(moved.body?.state["smith2020gadgets.1"], { x: 5, y: -40, ring: "key", hidden: false, liked: false, saved: false, comment: null });
    assert.equal("jones2021widgets.1" in moved.body?.state, false);

    // Another project's desk is its own.
    await call("POST", {}, {}, { project: "elsewhere", save: [{ card_id: "other.1", x: 1, y: 1 }] });

    const cleared = await call("POST", {}, {}, { project: "demo", clear: true });
    assert.deepEqual(cleared.body, {
      ok: true,
      configured: true,
      state: {
        "entry:jones2021widgets": { x: null, y: null, ring: null, hidden: true, liked: false, saved: false, comment: null },
        "smith2020gadgets.1": { x: null, y: null, ring: "key", hidden: false, liked: false, saved: false, comment: null },
      },
    });
    assert.deepEqual((await call("GET", { project: "elsewhere" })).body?.state, { "other.1": { x: 1, y: 1, ring: null, hidden: false, liked: false, saved: false, comment: null } });

    // Clearing and saving in one request leaves the saved position.
    const both = await call("POST", {}, {}, { project: "elsewhere", clear: true, save: [{ card_id: "other.2", x: 7, y: 8 }] });
    assert.deepEqual(both.body?.state, { "other.2": { x: 7, y: 8, ring: null, hidden: false, liked: false, saved: false, comment: null } });

    // The cards themselves are never written.
    assert.equal(Number((await client.execute("SELECT COUNT(*) AS n FROM idea_cards")).rows[0].n), 4);
  });
});

test("POST saves the Feed's like, save and comment beside the Desk's state, and a row that says nothing is not kept", async () => {
  await withDb(async (client, call) => {
    await seed(client);
    await call("POST", {}, {}, { project: "demo", save: [{ card_id: "smith2020gadgets.1", x: 3, y: 4, ring: "key" }] });
    const first = await call("POST", {}, {}, {
      project: "demo",
      save: [
        { card_id: "smith2020gadgets.1", liked: true, comment: "  An invented comment.  " },
        { card_id: "smith2020gadgets.2", saved: true },
      ],
    });
    assert.equal(first.status, 200);
    // Only the named fields change: the place and the ring stay, and the comment is trimmed.
    assert.deepEqual(first.body?.state, {
      "smith2020gadgets.1": { x: 3, y: 4, ring: "key", hidden: false, liked: true, saved: false, comment: "An invented comment." },
      "smith2020gadgets.2": { x: null, y: null, ring: null, hidden: false, liked: false, saved: true, comment: null },
    });
    assert.deepEqual((await call("GET", { project: "demo" })).body?.state, first.body?.state);

    // A Tidy up keeps them; taking them all back leaves no row; an empty comment is none.
    await call("POST", {}, {}, { project: "demo", clear: true });
    const back = await call("POST", {}, {}, {
      project: "demo",
      save: [
        { card_id: "smith2020gadgets.1", liked: false, comment: "   " },
        { card_id: "smith2020gadgets.2", saved: false },
      ],
    });
    assert.deepEqual(back.body?.state, { "smith2020gadgets.1": { x: null, y: null, ring: "key", hidden: false, liked: false, saved: false, comment: null } });
  });
});

test("a state table from before the Feed view is read as it is, and given the new columns on the first write", async () => {
  await withDb(async (client, call) => {
    await seed(client);
    await client.execute(
      "CREATE TABLE idea_card_state (project_id TEXT NOT NULL, card_id TEXT NOT NULL, x REAL, y REAL, ring TEXT, hidden INTEGER NOT NULL DEFAULT 0, updated_at TEXT NOT NULL, PRIMARY KEY (project_id, card_id))"
    );
    await client.execute("INSERT INTO idea_card_state VALUES ('demo', 'smith2020gadgets.1', 1, 2, 'key', 0, 't')");
    const before = await call("GET", { project: "demo" });
    assert.deepEqual(before.body?.state, { "smith2020gadgets.1": { x: 1, y: 2, ring: "key", hidden: false, liked: false, saved: false, comment: null } });
    const after = await call("POST", {}, {}, { project: "demo", save: [{ card_id: "smith2020gadgets.1", saved: true }] });
    assert.equal(after.status, 200);
    assert.deepEqual(after.body?.state, { "smith2020gadgets.1": { x: 1, y: 2, ring: "key", hidden: false, liked: false, saved: true, comment: null } });
  });
});

test("a write needs the passcode when one is set; reads stay open", async () => {
  const before = process.env.SYNC_PASSCODE;
  process.env.SYNC_PASSCODE = "invented-passcode";
  try {
    await withDb(async (client, call) => {
      await seed(client);
      const body = { project: "demo", save: [{ card_id: "smith2020gadgets.1", x: 1, y: 2 }] };
      const refused = await call("POST", {}, {}, body);
      assert.equal(refused.status, 401);
      assert.equal(refused.body?.passcodeRequired, true);
      assert.equal((await call("POST", {}, { "x-sync-passcode": "wrong" }, body)).status, 401);
      const read = await call("GET", { project: "demo" });
      assert.equal(read.status, 200);
      assert.deepEqual(read.body?.state, {});
      const allowed = await call("POST", {}, { "x-sync-passcode": "invented-passcode" }, body);
      assert.equal(allowed.status, 200);
      assert.deepEqual(allowed.body?.state, { "smith2020gadgets.1": { x: 1, y: 2, ring: null, hidden: false, liked: false, saved: false, comment: null } });
    });
  } finally {
    if (before === undefined) delete process.env.SYNC_PASSCODE;
    else process.env.SYNC_PASSCODE = before;
  }
});

test("bad input is refused with a plain message and nothing is written", async () => {
  await withDb(async (client, call) => {
    const ok = { card_id: "smith2020gadgets.1", x: 1, y: 2 };
    const bad: unknown[] = [
      "{not json",
      {},
      { project: "bad id!", save: [ok] },
      { project: "demo" },
      { project: "demo", save: [] },
      { project: "demo", save: "all" },
      { project: "demo", clear: "yes" },
      { project: "demo", save: [null] },
      { project: "demo", save: [{ card_id: "Bad Id!", x: 1 }] },
      { project: "demo", save: [{ card_id: "entry:bad id", x: 1 }] },
      { project: "demo", save: [{ x: 1, y: 2 }] },
      { project: "demo", save: [{ card_id: "a.1" }] },
      { project: "demo", save: [{ card_id: "a.1", x: "12" }] },
      { project: "demo", save: [{ card_id: "a.1", x: 1_000_001 }] },
      { project: "demo", save: [{ card_id: "a.1", y: -1_000_001 }] },
      { project: "demo", save: [{ card_id: "a.1", x: 1e400 }] },
      { project: "demo", save: [{ card_id: "a.1", ring: "red" }] },
      { project: "demo", save: [{ card_id: "a.1", hidden: 1 }] },
      { project: "demo", save: [{ card_id: "a.1", liked: "yes" }] },
      { project: "demo", save: [{ card_id: "a.1", saved: 1 }] },
      { project: "demo", save: [{ card_id: "a.1", comment: 4 }] },
      { project: "demo", save: [{ card_id: "a.1", comment: "x".repeat(4001) }] },
      // One bad row refuses the whole request.
      { project: "demo", save: [ok, { card_id: "a.1", ring: "maybe" }] },
      { project: "demo", save: Array.from({ length: 2001 }, (_, i) => ({ card_id: `a.${i}`, x: i, y: i })) },
    ];
    for (const body of bad) {
      const a = await call("POST", {}, {}, body);
      assert.equal(a.status, 400, JSON.stringify(body).slice(0, 80));
      assert.equal(a.body?.ok, false);
      assert.equal(typeof a.body?.error, "string");
    }
    assert.deepEqual((await call("GET", { project: "demo" })).body?.state, {});

    // The limits themselves are allowed.
    const edge = await call("POST", {}, {}, { project: "demo", save: Array.from({ length: 2000 }, (_, i) => ({ card_id: `a.${i}`, x: 1_000_000, y: -1_000_000 })) });
    assert.equal(edge.status, 200);
    assert.equal(Object.keys(edge.body?.state).length, 2000);
  });
});

test("both reads carry an ETag and answer 304 until something they hold changes", async () => {
  await withDb(async (client, call) => {
    await seed(client);
    const list = await call("GET", { project: "demo" });
    const etag = list.headers.get("etag")!;
    assert.ok(etag);
    const again = await call("GET", { project: "demo" }, { "if-none-match": etag });
    assert.equal(again.status, 304);
    assert.equal(again.body, undefined);

    // A moved card changes the list.
    await call("POST", {}, {}, { project: "demo", save: [{ card_id: "smith2020gadgets.1", x: 3, y: 4 }] });
    const moved = await call("GET", { project: "demo" }, { "if-none-match": etag });
    assert.equal(moved.status, 200);
    assert.notEqual(moved.headers.get("etag"), etag);
    // So does a paper whose text changed under its cards.
    await client.execute("UPDATE paper_fulltext SET sha256 = 'sha-a-2' WHERE paper_id = 'smith2020gadgets'");
    assert.equal((await call("GET", { project: "demo" }, { "if-none-match": moved.headers.get("etag")! })).status, 200);

    const one = await call("GET", { project: "demo", card: "smith2020gadgets.2" });
    const cardTag = one.headers.get("etag")!;
    assert.ok(cardTag);
    assert.equal((await call("GET", { project: "demo", card: "smith2020gadgets.2" }, { "if-none-match": cardTag })).status, 304);
    const other = await call("GET", { project: "demo", card: "smith2020gadgets.1" }, { "if-none-match": cardTag });
    assert.equal(other.status, 200);
  });
});
