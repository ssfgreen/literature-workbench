// Vercel Serverless Function: /api/idea-cards
//
// Idea cards and the Desk view (docs/specs/idea-cards.md): one index card per quotable idea of a
// project's papers. The cards are written only by `lit cards` (tables idea_card_sets, idea_cards) and
// are reading aids labelled agent_draft. The owner's own arrangement and rings live apart from them
// in idea_card_state, which only this route writes.
//
//   GET ?project=<id>
//     -> { ok, configured, migrated,
//          set: { provenance: "agent_draft", model, created_at, vocabulary: [{ id, label }] } | null,
//          cards: [{ id, paper_id, entry_id, seq, source, page, quote, idea, keywords, weight, stale }],
//          state: { "<card_id>": { x, y, ring, hidden, liked, saved, comment } } }
//   GET ?project=<id>&card=<card_id>
//     -> { ok, card: { ...as above, start, end }, context: { before, quote, after, page } | null }
//   POST { project, save?: [{ card_id, x?, y?, ring?, hidden?, liked?, saved?, comment? }], clear?: true }
//     -> { ok, configured, state }
//
// Reads are open and never create tables: a missing table is answered as an empty result, with
// migrated: false when it is the cards that are missing. Both GET answers carry an ETag and answer
// 304 to a matching If-None-Match. Writes are gated by the optional SYNC_PASSCODE, like the reading
// list, and create idea_card_state on demand. liked, saved and comment are the Feed view's (migration
// 0008): a table made before them is given the columns on the first write, and read without them until then.

import { ID_PATTERN, dbConfigured, parseBody, passcodeOk, query, writeBatch } from "../_db.js";
import { computeEtag, matchesIfNoneMatch, parseJsonSafe } from "../_http.js";

const CARD_ID = /^[a-z0-9][a-z0-9_.:-]{0,119}$/;
/** A state row belongs to a card, or to an entry's placeholder card (`entry:<entry_id>`). */
const STATE_ID = /^(?:entry:[\w.:-]{1,120}|[a-z0-9][a-z0-9_.:-]{0,119})$/;
const WEIGHTS = new Set(["key", "support", "background"]);
const RINGS = new Set(["key", "none"]);
export const MAX_ROWS = 2000;
export const MAX_COORD = 1_000_000;
export const CONTEXT_CHARS = 900;
export const MAX_COMMENT = 4000;

const CREATE_STATE = `CREATE TABLE IF NOT EXISTS idea_card_state (
  project_id TEXT NOT NULL,
  card_id    TEXT NOT NULL,
  x          REAL,
  y          REAL,
  ring       TEXT CHECK (ring IN ('key', 'none')),
  hidden     INTEGER NOT NULL DEFAULT 0,
  updated_at TEXT NOT NULL,
  liked      INTEGER NOT NULL DEFAULT 0,
  saved      INTEGER NOT NULL DEFAULT 0,
  comment    TEXT,
  PRIMARY KEY (project_id, card_id)
)`;

const isMissingTable = (err) => /no such table/i.test(err instanceof Error ? err.message : String(err));
const isMissingColumn = (err) => /no such column|has no column named/i.test(err instanceof Error ? err.message : String(err));
const isDuplicateColumn = (err) => /duplicate column/i.test(err instanceof Error ? err.message : String(err));
/** The Feed view's columns, for a table made before migration 0008. */
const FEED_COLUMNS = ["liked INTEGER NOT NULL DEFAULT 0", "saved INTEGER NOT NULL DEFAULT 0", "comment TEXT"];

const strOrNull = (v) => (v === null || v === undefined ? null : String(v));
const intOrNull = (v) => (v === null || v === undefined || !Number.isInteger(Number(v)) ? null : Number(v));
const finiteOrNull = (v) => (v === null || v === undefined || !Number.isFinite(Number(v)) ? null : Number(v));

function notModified(req, res, etag) {
  res.setHeader("ETag", etag);
  if (!matchesIfNoneMatch(req.headers?.["if-none-match"], etag)) return false;
  const s = res.status(304);
  if (typeof s?.end === "function") s.end();
  else if (typeof res.end === "function") res.end();
  else s.json(undefined);
  return true;
}

/** The keyword ids of a card, from the JSON text the table holds. Anything else is left out. */
export function parseKeywords(raw) {
  const value = parseJsonSafe(raw, []);
  return Array.isArray(value) ? value.filter((k) => typeof k === "string" && k) : [];
}

/** A project's vocabulary, from the JSON text the table holds. Terms without an id are left out. */
export function parseVocabulary(raw) {
  const value = parseJsonSafe(raw, []);
  if (!Array.isArray(value)) return [];
  const out = [];
  for (const term of value) {
    if (!term || typeof term !== "object" || typeof term.id !== "string" || !term.id) continue;
    out.push({ id: term.id, label: typeof term.label === "string" && term.label ? term.label : term.id });
  }
  return out;
}

const COMMENT = /<!--[\s\S]*?-->/g;
// A sentence end (with any closing quote or bracket) followed by white space, or a paragraph break.
const BOUNDARY = /[.!?]["'\u201d\u2019)\]]*\s+|\n[ \t]*\n\s*/g;

function firstBoundaryEnd(text) {
  BOUNDARY.lastIndex = 0;
  const m = BOUNDARY.exec(text);
  return m ? m.index + m[0].length : -1;
}

function lastBoundary(text) {
  BOUNDARY.lastIndex = 0;
  let at = -1;
  for (let m = BOUNDARY.exec(text); m; m = BOUNDARY.exec(text)) {
    // A sentence end keeps its full stop; a paragraph break is dropped whole.
    at = m[0].startsWith("\n") ? m.index : m.index + m[0].trimEnd().length;
  }
  return at;
}

/**
 * The passage around [start, end) of a reader text: up to CONTEXT_CHARS each side. A side that does
 * not reach the end of the text is cut back to a clean edge: `before` starts after a paragraph break
 * or a sentence end, `after` stops at one. The reader text's comments (page markers) are left out.
 */
export function cutContext(body, start, end, max = CONTEXT_CHARS) {
  const from = Math.max(0, start - max);
  const to = Math.min(body.length, end + max);

  let before = body.slice(from, start).replace(COMMENT, "");
  if (from > 0) {
    // The window may open inside a comment: drop its tail. A comment stands between blocks, so what
    // follows it starts clean.
    const close = before.indexOf("-->");
    const cut = close !== -1 ? -1 : firstBoundaryEnd(before);
    if (close !== -1) before = before.slice(close + 3);
    else if (cut !== -1) before = before.slice(cut);
    else before = before.slice(before.search(/\s/) + 1);
  }

  let after = body.slice(end, to).replace(COMMENT, "");
  if (to < body.length) {
    // The window may close inside a comment: drop its head. What comes before it ends clean.
    const open = after.lastIndexOf("<!--");
    const cut = open !== -1 ? -1 : lastBoundary(after);
    if (open !== -1) after = after.slice(0, open);
    else if (cut !== -1) after = after.slice(0, cut);
    else after = after.slice(0, Math.max(0, after.search(/\s\S*$/)));
  }

  const tidy = (s) => s.replace(/\n{3,}/g, "\n\n");
  return { before: tidy(before).trimStart(), quote: body.slice(start, end), after: tidy(after).trimEnd() };
}

function cardOf(r, shaByPaper) {
  const source = r.source === "abstract" ? "abstract" : "text";
  const sha = shaByPaper.get(String(r.paper_id));
  return {
    id: String(r.card_id),
    paper_id: String(r.paper_id),
    entry_id: strOrNull(r.entry_id),
    seq: Number(r.seq),
    source,
    page: intOrNull(r.page),
    quote: String(r.quote ?? ""),
    idea: String(r.idea ?? ""),
    keywords: parseKeywords(r.keywords),
    weight: WEIGHTS.has(r.weight) ? r.weight : "support",
    // A text card is anchored in one version of the reader text: without that version it is stale.
    stale: source === "text" && (sha === undefined || r.text_sha256 === null || String(r.text_sha256) !== sha),
  };
}

/** One row of the owner's state as the database stores it, or an error message. */
function stateRow(raw) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return "Bad card state.";
  if (typeof raw.card_id !== "string" || !STATE_ID.test(raw.card_id)) return "Invalid card_id.";
  const set = {};
  for (const axis of ["x", "y"]) {
    const v = raw[axis];
    if (v === undefined) continue;
    if (v !== null && (typeof v !== "number" || !Number.isFinite(v) || Math.abs(v) > MAX_COORD))
      return `${axis} must be a number between -${MAX_COORD} and ${MAX_COORD}, or null.`;
    set[axis] = v;
  }
  if (raw.ring !== undefined) {
    if (raw.ring !== null && !RINGS.has(raw.ring)) return 'ring must be "key", "none" or null.';
    set.ring = raw.ring;
  }
  for (const flag of ["hidden", "liked", "saved"]) {
    if (raw[flag] === undefined) continue;
    if (typeof raw[flag] !== "boolean") return `${flag} must be true or false.`;
    set[flag] = raw[flag] ? 1 : 0;
  }
  if (raw.comment !== undefined) {
    if (raw.comment !== null && typeof raw.comment !== "string") return "comment must be text or null.";
    const text = typeof raw.comment === "string" ? raw.comment.trim() : "";
    if (text.length > MAX_COMMENT) return `comment must be at most ${MAX_COMMENT} characters.`;
    set.comment = text || null;
  }
  if (!Object.keys(set).length) return "Bad card state: nothing to save for a card.";
  return { card_id: raw.card_id, set };
}

/**
 * The handler, with its database calls passed in so that the tests can run it against a local libSQL
 * file. The deployed function uses the shared client in _db.js.
 */
export function createIdeaCardsHandler(deps = { dbConfigured, query, writeBatch }) {
  let ready = false;
  async function ensureStateTable() {
    if (ready) return;
    await deps.query(CREATE_STATE);
    for (const column of FEED_COLUMNS) {
      try {
        await deps.query(`ALTER TABLE idea_card_state ADD COLUMN ${column}`);
      } catch (err) {
        if (!isDuplicateColumn(err)) throw err;
      }
    }
    ready = true;
  }

  /** The owner's state for a project. Reading never creates the table: without it there is none. */
  async function stateOf(project) {
    let rows;
    try {
      rows = await deps.query("SELECT card_id, x, y, ring, hidden, liked, saved, comment FROM idea_card_state WHERE project_id = ? ORDER BY card_id", [project]);
    } catch (err) {
      if (isMissingTable(err)) return {};
      if (!isMissingColumn(err)) throw err;
      // A table from before the Feed view: nothing is liked, saved or commented on yet.
      rows = await deps.query("SELECT card_id, x, y, ring, hidden FROM idea_card_state WHERE project_id = ? ORDER BY card_id", [project]);
    }
    const state = {};
    for (const r of rows) {
      state[String(r.card_id)] = {
        x: finiteOrNull(r.x),
        y: finiteOrNull(r.y),
        ring: RINGS.has(r.ring) ? r.ring : null,
        hidden: Number(r.hidden) === 1,
        liked: Number(r.liked) === 1,
        saved: Number(r.saved) === 1,
        comment: typeof r.comment === "string" && r.comment ? r.comment : null,
      };
    }
    return state;
  }

  /** The current text hash of each paper that has a card in the project (none without the table). */
  async function textHashes(project, paperId) {
    try {
      const rows = paperId
        ? await deps.query("SELECT paper_id, sha256 FROM paper_fulltext WHERE paper_id = ?", [paperId])
        : await deps.query(
            "SELECT paper_id, sha256 FROM paper_fulltext WHERE paper_id IN (SELECT paper_id FROM idea_cards WHERE project_id = ?)",
            [project]
          );
      return new Map(rows.map((r) => [String(r.paper_id), String(r.sha256)]));
    } catch (err) {
      if (isMissingTable(err)) return new Map();
      throw err;
    }
  }

  async function list(req, res, project) {
    const state = await stateOf(project);
    let setRow;
    let rows;
    try {
      [setRow] = await deps.query("SELECT model, vocabulary, created_at FROM idea_card_sets WHERE project_id = ?", [project]);
      rows = await deps.query(
        `SELECT card_id, paper_id, entry_id, seq, source, page, quote, idea, keywords, weight, text_sha256
           FROM idea_cards WHERE project_id = ? ORDER BY paper_id, seq, card_id`,
        [project]
      );
    } catch (err) {
      if (!isMissingTable(err)) throw err;
      // The owner's arrangement of placeholder cards is still worth sending.
      const empty = { set: null, cards: [], state };
      if (notModified(req, res, computeEtag(JSON.stringify(empty)))) return;
      return res.status(200).json({ ok: true, configured: true, migrated: false, ...empty });
    }
    const shaByPaper = rows.length ? await textHashes(project) : new Map();
    const payload = {
      set: setRow
        ? {
            provenance: "agent_draft",
            model: strOrNull(setRow.model),
            created_at: String(setRow.created_at),
            vocabulary: parseVocabulary(setRow.vocabulary),
          }
        : null,
      cards: rows.map((r) => cardOf(r, shaByPaper)),
      state,
    };
    // Over what the answer holds, so a moved card or a paper whose text changed is never answered 304.
    if (notModified(req, res, computeEtag(JSON.stringify(payload)))) return;
    return res.status(200).json({ ok: true, configured: true, migrated: true, ...payload });
  }

  async function one(req, res, project, cardId) {
    const none = { ok: false, error: `No card ${cardId} in ${project}.` };
    let row;
    try {
      [row] = await deps.query(
        `SELECT card_id, paper_id, entry_id, seq, source, start, "end", page, quote, idea, keywords, weight, text_sha256
           FROM idea_cards WHERE project_id = ? AND card_id = ?`,
        [project, cardId]
      );
    } catch (err) {
      if (isMissingTable(err)) return res.status(404).json({ ...none, migrated: false });
      throw err;
    }
    if (!row) return res.status(404).json(none);

    const card = cardOf(row, await textHashes(project, String(row.paper_id)));
    card.start = intOrNull(row.start);
    card.end = intOrNull(row.end);

    let context = null;
    if (card.source === "text" && !card.stale && card.start !== null && card.end !== null) {
      const [text] = await deps.query("SELECT body FROM paper_fulltext WHERE paper_id = ?", [card.paper_id]);
      const body = text ? String(text.body) : "";
      if (card.start >= 0 && card.end > card.start && card.end <= body.length) {
        context = { ...cutContext(body, card.start, card.end), page: card.page };
      }
    }
    const payload = { card, context };
    if (notModified(req, res, computeEtag(JSON.stringify(payload)))) return;
    return res.status(200).json({ ok: true, ...payload });
  }

  async function write(req, res) {
    let body;
    try {
      body = parseBody(req);
    } catch {
      return res.status(400).json({ ok: false, error: "Body must be JSON." });
    }
    const project = body.project;
    if (typeof project !== "string" || !ID_PATTERN.test(project)) return res.status(400).json({ ok: false, error: "Invalid project." });
    if (body.save !== undefined && !Array.isArray(body.save)) return res.status(400).json({ ok: false, error: "save must be a list." });
    if (body.clear !== undefined && typeof body.clear !== "boolean") return res.status(400).json({ ok: false, error: "clear must be true." });
    const save = body.save ?? [];
    const clear = body.clear === true;
    if (!save.length && !clear) return res.status(400).json({ ok: false, error: "Nothing to save or clear." });
    if (save.length > MAX_ROWS) return res.status(400).json({ ok: false, error: `At most ${MAX_ROWS} cards at a time.` });

    const now = new Date().toISOString();
    const statements = [];
    // Tidy up first, so a request that clears and saves leaves the saved positions in place.
    if (clear) {
      statements.push({
        sql: "UPDATE idea_card_state SET x = NULL, y = NULL, updated_at = ? WHERE project_id = ? AND (x IS NOT NULL OR y IS NOT NULL)",
        args: [now, project],
      });
    }
    for (const raw of save) {
      const row = stateRow(raw);
      if (typeof row === "string") return res.status(400).json({ ok: false, error: row });
      // Only the fields the request names change: the column names come from stateRow, never from the request.
      const columns = Object.keys(row.set);
      statements.push({
        sql: `INSERT INTO idea_card_state (project_id, card_id, ${columns.join(", ")}, updated_at) VALUES (?, ?, ${columns.map(() => "?").join(", ")}, ?)
              ON CONFLICT(project_id, card_id) DO UPDATE SET ${columns.map((c) => `${c} = excluded.${c}`).join(", ")}, updated_at = excluded.updated_at`,
        args: [project, row.card_id, ...columns.map((c) => row.set[c]), now],
      });
    }
    // A row that says nothing any more (no place, no ring, not hidden, liked, saved or commented on) is not kept.
    statements.push({
      sql: "DELETE FROM idea_card_state WHERE project_id = ? AND x IS NULL AND y IS NULL AND ring IS NULL AND hidden = 0 AND liked = 0 AND saved = 0 AND comment IS NULL",
      args: [project],
    });
    await ensureStateTable();
    await deps.writeBatch(statements);
    return res.status(200).json({ ok: true, configured: true, state: await stateOf(project) });
  }

  return async function handler(req, res) {
    try {
      if (req.method === "POST") {
        res.setHeader("Cache-Control", "no-store");
        if (!deps.dbConfigured()) return res.status(200).json({ ok: true, configured: false, state: {} });
        if (!passcodeOk(req, res, "save your desk")) return;
        return await write(req, res);
      }
      if (req.method !== "GET") {
        res.setHeader("Allow", "GET, POST");
        return res.status(405).json({ ok: false, error: "Method not allowed" });
      }
      res.setHeader("Cache-Control", "private, no-cache");
      const project = req.query?.project;
      if (typeof project !== "string" || !ID_PATTERN.test(project)) return res.status(400).json({ ok: false, error: "Invalid project." });
      const cardId = req.query?.card;
      if (cardId !== undefined && cardId !== "") {
        if (typeof cardId !== "string" || !CARD_ID.test(cardId)) return res.status(400).json({ ok: false, error: "Invalid card." });
        if (!deps.dbConfigured()) return res.status(404).json({ ok: false, configured: false, error: `No card ${cardId} in ${project}.` });
        return await one(req, res, project, cardId);
      }
      if (!deps.dbConfigured()) return res.status(200).json({ ok: true, configured: false, migrated: false, set: null, cards: [], state: {} });
      return await list(req, res, project);
    } catch (err) {
      return res.status(500).json({ ok: false, error: err instanceof Error ? err.message : "Could not reach the database." });
    }
  };
}

export default createIdeaCardsHandler();
