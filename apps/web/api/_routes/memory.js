// Vercel Serverless Function: /api/memory
//
// Memory (docs/specs/memory.md): the owner's own questions and answers about what they read, and when
// each one comes back. Tables memory_prompts and memory_reviews, which only this route writes; it
// writes nothing else.
//
//   GET
//     -> { ok, configured, prompts: [{ id, paper_id, paper_label, paper_title, question, answer,
//          source_kind, source_ref, quote, page, at, origin, state, level, due_on, anchor_on, reviews,
//          lapses, created_at, updated_at }], stats: { counted_30, remembered_30 } }
//   GET ?highlights=1
//     -> { ok, configured, highlights: [{ kind, ref, paper_id, quote, comment, colour, page, when, title? }] }
//        the owner's latest highlights, newest first, to write prompts from
//   POST { save?: [{ id, paper_id, paper_label, paper_title?, question, answer, source_kind,
//                    source_ref?, quote?, page?, at?, state?, day?, edit?: true }],
//          grade?: [{ review_id, id, grade: "remembered" | "forgotten", day, at }], remove?: [id] }
//     -> { ok, configured, prompts, stats, graded: [{ review_id, counted, reason }] }
//
// Saves run first, then grades in the order they were given, then removals. A save never moves the
// schedule of a prompt that exists. A grade that changes nothing (sent twice, too soon, prompt paused
// or gone) is answered with its reason and is not an error, so a queue made offline always drains.
// A save marked `edit` changes a prompt that exists and never makes one, so an edit made offline does not
// bring back a prompt deleted elsewhere.
// `day` is the owner's study day, worked out in the browser: the server does not guess a time zone.
// Reads are open; writes are gated by the optional SYNC_PASSCODE, like the reading list.

import {
  MEMORY_ID,
  MEMORY_LIMITS,
  MEMORY_SOURCE_KINDS,
  addDays,
  gradeSchedule,
  isMemoryDay,
  isReviewable,
  newSchedule,
} from "@lit-workbench/core/dist/memory.js";
import { ID_PATTERN, dbConfigured, parseBody, passcodeOk, query, writeBatch } from "../_db.js";

const CREATE = [
  `CREATE TABLE IF NOT EXISTS memory_prompts (
  id          TEXT PRIMARY KEY,
  paper_id    TEXT NOT NULL,
  paper_label TEXT NOT NULL DEFAULT '',
  paper_title TEXT NOT NULL DEFAULT '',
  question    TEXT NOT NULL,
  answer      TEXT NOT NULL,
  source_kind TEXT NOT NULL CHECK (source_kind IN ('abstract', 'text', 'zotero', 'idea_card', 'paper')),
  source_ref  TEXT,
  quote       TEXT NOT NULL DEFAULT '',
  page        INTEGER,
  text_at     INTEGER,
  origin      TEXT NOT NULL DEFAULT 'owner' CHECK (origin IN ('owner', 'agent_draft')),
  accepted_at TEXT,
  state       TEXT NOT NULL DEFAULT 'active' CHECK (state IN ('active', 'paused', 'draft')),
  level       INTEGER NOT NULL DEFAULT 0,
  due_on      TEXT NOT NULL,
  anchor_on   TEXT NOT NULL,
  reviews     INTEGER NOT NULL DEFAULT 0,
  lapses      INTEGER NOT NULL DEFAULT 0,
  created_at  TEXT NOT NULL,
  updated_at  TEXT NOT NULL,
  CHECK (origin = 'owner' OR state = 'draft' OR accepted_at IS NOT NULL)
)`,
  "CREATE INDEX IF NOT EXISTS memory_prompts_paper ON memory_prompts (paper_id)",
  `CREATE TABLE IF NOT EXISTS memory_reviews (
  review_id    TEXT PRIMARY KEY,
  prompt_id    TEXT NOT NULL,
  grade        TEXT NOT NULL CHECK (grade IN ('remembered', 'forgotten')),
  day          TEXT NOT NULL,
  reviewed_at  TEXT NOT NULL,
  counted      INTEGER NOT NULL,
  level_before INTEGER NOT NULL,
  level_after  INTEGER NOT NULL,
  due_after    TEXT NOT NULL
)`,
  "CREATE INDEX IF NOT EXISTS memory_reviews_prompt ON memory_reviews (prompt_id)",
];

// An existing row takes the owner's words, the passage and the state. Its schedule, origin and
// created_at stay, and a draft stays a draft: only accepting it, which v1 has no way to do, ends that.
const SAVE = `INSERT INTO memory_prompts
  (id, paper_id, paper_label, paper_title, question, answer, source_kind, source_ref, quote, page, text_at,
   origin, state, level, due_on, anchor_on, reviews, lapses, created_at, updated_at)
  VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'owner', ?, ?, ?, ?, ?, ?, ?, ?)
  ON CONFLICT(id) DO UPDATE SET
    paper_id = excluded.paper_id, paper_label = excluded.paper_label, paper_title = excluded.paper_title,
    question = excluded.question, answer = excluded.answer, source_kind = excluded.source_kind,
    source_ref = excluded.source_ref, quote = excluded.quote, page = excluded.page, text_at = excluded.text_at,
    state = CASE WHEN memory_prompts.state = 'draft' THEN 'draft' ELSE excluded.state END,
    updated_at = excluded.updated_at`;

const SOURCE_KINDS = new Set(MEMORY_SOURCE_KINDS);
const GRADES = new Set(["remembered", "forgotten"]);
const STATES = new Set(["active", "paused"]);
/** What the server alone decides: a save that names one of these is refused. */
const NOT_THE_VIEWERS = ["origin", "level", "due_on", "anchor_on", "reviews", "lapses"];
const INSTANT = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d{1,9})?)?(Z|[+-]\d{2}:\d{2})$/;
const STATS_DAYS = 30;

const BAD_PROMPT = "Bad prompt.";
const BAD_GRADE = "Bad grade.";
const BAD_DAY = "This device's date looks wrong.";

const isMissing = (err) => /no such (table|column)/i.test(err instanceof Error ? err.message : String(err));
const isId = (v) => typeof v === "string" && MEMORY_ID.test(v);
const utcDay = () => new Date().toISOString().slice(0, 10);
/** No time zone is more than a day ahead of UTC. */
const plausibleDay = (day) => isMemoryDay(day) && day <= addDays(utcDay(), 1);
const strOrNull = (v) => (v === null || v === undefined || v === "" ? null : String(v));
const intOrNull = (v) => (v === null || v === undefined ? null : Number(v));

/** An optional text of at most `max` characters, "" when missing; undefined when it is not one. */
function textOf(value, max) {
  if (value === undefined || value === null) return "";
  return typeof value === "string" && value.length <= max ? value : undefined;
}

/** An optional whole number from `min`, null when missing; undefined when it is not one. */
function wholeOf(value, min) {
  if (value === undefined || value === null) return null;
  return Number.isSafeInteger(value) && value >= min ? value : undefined;
}

/** One prompt to save, checked and trimmed, or an error message. */
function cleanSave(raw) {
  if (!raw || typeof raw !== "object") return BAD_PROMPT;
  if (NOT_THE_VIEWERS.some((key) => raw[key] !== undefined)) return BAD_PROMPT;
  if (!isId(raw.id) || typeof raw.paper_id !== "string" || !ID_PATTERN.test(raw.paper_id)) return BAD_PROMPT;
  if (!SOURCE_KINDS.has(raw.source_kind)) return BAD_PROMPT;
  if (raw.state !== undefined && !STATES.has(raw.state)) return BAD_PROMPT;
  if (typeof raw.question !== "string" || typeof raw.answer !== "string") return BAD_PROMPT;
  const item = {
    id: raw.id,
    paper_id: raw.paper_id,
    paper_label: textOf(raw.paper_label, MEMORY_LIMITS.label),
    paper_title: textOf(raw.paper_title, MEMORY_LIMITS.title),
    question: textOf(raw.question.trim(), MEMORY_LIMITS.question),
    answer: textOf(raw.answer.trim(), MEMORY_LIMITS.answer),
    source_kind: raw.source_kind,
    source_ref: textOf(raw.source_ref, MEMORY_LIMITS.ref),
    quote: textOf(raw.quote, MEMORY_LIMITS.quote),
    page: wholeOf(raw.page, 1),
    at: wholeOf(raw.at, 0),
    state: raw.state ?? "active",
  };
  if (Object.values(item).includes(undefined) || !item.question || !item.answer) return BAD_PROMPT;
  // A prompt about the paper as a whole has no passage.
  if (item.source_kind === "paper" && item.quote) return BAD_PROMPT;
  if (raw.day !== undefined && raw.day !== null && !plausibleDay(raw.day)) return BAD_DAY;
  if (raw.edit !== undefined && typeof raw.edit !== "boolean") return BAD_PROMPT;
  return { ...item, edit: raw.edit === true, source_ref: item.source_ref || null, day: raw.day ?? utcDay() };
}

/** One grade, checked, or an error message. */
function cleanGrade(raw) {
  if (!raw || typeof raw !== "object") return BAD_GRADE;
  if (!isId(raw.review_id) || !isId(raw.id) || !GRADES.has(raw.grade)) return BAD_GRADE;
  if (typeof raw.at !== "string" || !INSTANT.test(raw.at)) return BAD_GRADE;
  const at = Date.parse(raw.at);
  if (!Number.isFinite(at)) return BAD_GRADE;
  if (!plausibleDay(raw.day)) return BAD_DAY;
  return { review_id: raw.review_id, id: raw.id, grade: raw.grade, day: raw.day, at };
}

const scheduleOf = (r) => ({
  level: Number(r.level),
  due_on: String(r.due_on),
  anchor_on: String(r.anchor_on),
  reviews: Number(r.reviews),
  lapses: Number(r.lapses),
});

const promptOut = (r) => ({
  id: String(r.id),
  paper_id: String(r.paper_id),
  paper_label: String(r.paper_label),
  paper_title: String(r.paper_title),
  question: String(r.question),
  answer: String(r.answer),
  source_kind: String(r.source_kind),
  source_ref: strOrNull(r.source_ref),
  quote: String(r.quote),
  page: intOrNull(r.page),
  at: intOrNull(r.text_at),
  origin: String(r.origin),
  state: String(r.state),
  ...scheduleOf(r),
  created_at: String(r.created_at),
  updated_at: String(r.updated_at),
});

const zoteroHighlights = (where) => `SELECT 'zotero' AS kind, attachment_key || '/' || key AS ref, paper_id, text AS quote, comment, colour_class AS colour,
          page_index + 1 AS page, date_modified AS at
     FROM zotero_annotations WHERE type IN ('highlight', 'underline') AND length(text) >= 12 ${where}
     ORDER BY date_modified DESC, key LIMIT 300`;

// The owner's highlights, a query for each place they are made in, with one to fall back on. A highlight
// made on an abstract here and pushed to Zotero comes back as a Zotero row: it is listed once, as the
// abstract's. Without that table (or its zotero_key) there is nothing to leave out.
const HIGHLIGHTS = [
  // Without the title column (the highlights API adds it), no title.
  ["paper_title", "NULL"].map((title) => `SELECT 'abstract' AS kind, id AS ref, paper_id, quote, comment, colour, NULL AS page, updated_at AS at, ${title} AS title
     FROM abstract_highlights WHERE deleted_at IS NULL ORDER BY updated_at DESC, id LIMIT 200`),
  [
    zoteroHighlights("AND key NOT IN (SELECT zotero_key FROM abstract_highlights WHERE zotero_key IS NOT NULL AND deleted_at IS NULL)"),
    zoteroHighlights(""),
  ],
  [`SELECT 'text' AS kind, id AS ref, work_id AS paper_id, quote, comment, color AS colour, page, updated_at AS at
     FROM paper_marks ORDER BY updated_at DESC, id LIMIT 100`],
];

const highlightOut = (r) => ({
  kind: String(r.kind),
  ref: String(r.ref),
  paper_id: String(r.paper_id),
  quote: String(r.quote),
  comment: strOrNull(r.comment),
  colour: String(r.colour),
  page: intOrNull(r.page),
  when: String(r.at ?? ""),
  ...(r.title ? { title: String(r.title) } : {}),
});

/**
 * The handler, with its database calls passed in so that the tests can run it against a local libSQL
 * file. The deployed function uses the shared client in _db.js.
 */
export function createMemoryHandler(deps = { dbConfigured, query, writeBatch }) {
  let ready = false;
  async function ensureTables() {
    if (ready) return;
    for (const sql of CREATE) await deps.query(sql);
    ready = true;
  }

  async function everything() {
    const rows = await deps.query("SELECT * FROM memory_prompts ORDER BY created_at, id");
    const [counts] = await deps.query(
      "SELECT COUNT(*) AS counted, COALESCE(SUM(grade = 'remembered'), 0) AS remembered FROM memory_reviews WHERE counted = 1 AND day > ?",
      [addDays(utcDay(), -STATS_DAYS)],
    );
    return {
      prompts: rows.map(promptOut),
      stats: { counted_30: Number(counts.counted), remembered_30: Number(counts.remembered) },
    };
  }

  /** Titles from the screening log, by its record ids; none without that table. */
  async function titlesOf(ids) {
    if (!ids.length) return new Map();
    try {
      const rows = await deps.query(`SELECT id, title FROM screening_log WHERE title <> '' AND id IN (${ids.map(() => "?").join(", ")})`, ids);
      return new Map(rows.map((r) => [String(r.id), String(r.title)]));
    } catch (err) {
      if (isMissing(err)) return new Map();
      throw err;
    }
  }

  async function highlights() {
    const lists = await Promise.all(
      HIGHLIGHTS.map(async (queries) => {
        for (const sql of queries) {
          try {
            return (await deps.query(sql)).map(highlightOut);
          } catch (err) {
            if (!isMissing(err)) throw err;
          }
        }
        return [];
      }),
    );
    const time = (h) => Date.parse(h.when) || 0;
    const all = lists.flat().sort((a, b) => time(b) - time(a));
    // A work set aside in screening is not in the graph, so the page would only have its id to show.
    const titles = await titlesOf([...new Set(all.map((h) => h.paper_id))]);
    return all.map((h) => (titles.has(h.paper_id) ? { ...h, title: titles.get(h.paper_id) } : h));
  }

  /** The rows of `table` whose `column` is one of `ids`, by that column. */
  async function rowsById(table, column, ids) {
    const list = [...new Set(ids)];
    if (!list.length) return new Map();
    const rows = await deps.query(`SELECT * FROM ${table} WHERE ${column} IN (${list.map(() => "?").join(", ")})`, list);
    return new Map(rows.map((r) => [String(r[column]), r]));
  }

  async function write(req, res) {
    const refuse = (error) => res.status(400).json({ ok: false, error });
    let body;
    try {
      body = parseBody(req);
    } catch {
      return refuse("Body must be JSON.");
    }
    const { save = [], grade = [], remove = [] } = body;
    if (![save, grade, remove].every(Array.isArray)) return refuse("save, grade and remove must be lists.");
    const changes = save.length + grade.length + remove.length;
    if (!changes) return refuse("Nothing to save.");
    if (changes > MEMORY_LIMITS.changes) return refuse(`At most ${MEMORY_LIMITS.changes} changes at a time.`);

    const saves = save.map(cleanSave);
    const grades = grade.map(cleanGrade);
    const wrong = [...saves, ...grades].find((item) => typeof item === "string");
    if (wrong) return refuse(wrong);
    if (!remove.every(isId)) return refuse("Bad prompt id.");
    grades.sort((a, b) => a.at - b.at);

    await ensureTables();
    // The prompts this request touches, as they stand after each step of it.
    const prompts = await rowsById("memory_prompts", "id", [...saves, ...grades].map((item) => item.id));
    const seen = new Set((await rowsById("memory_reviews", "review_id", grades.map((g) => g.review_id))).keys());

    const added = new Set(saves.filter((s) => !s.edit).map((s) => s.id).filter((id) => !prompts.has(id))).size;
    if (added) {
      const [{ n }] = await deps.query("SELECT COUNT(*) AS n FROM memory_prompts");
      if (Number(n) + added > MEMORY_LIMITS.prompts) return refuse(`At most ${MEMORY_LIMITS.prompts} prompts are kept.`);
    }

    const now = new Date().toISOString();
    const statements = [];
    for (const s of saves) {
      const old = prompts.get(s.id);
      if (!old && s.edit) continue;
      const schedule = newSchedule(s.day);
      statements.push({
        sql: SAVE,
        args: [
          s.id, s.paper_id, s.paper_label, s.paper_title, s.question, s.answer, s.source_kind, s.source_ref, s.quote, s.page, s.at,
          s.state, schedule.level, schedule.due_on, schedule.anchor_on, schedule.reviews, schedule.lapses, now, now,
        ],
      });
      prompts.set(s.id, old ? { ...old, state: old.state === "draft" ? "draft" : s.state } : { ...schedule, origin: "owner", state: s.state });
    }

    const graded = [];
    for (const g of grades) {
      const answer = (counted, reason) => graded.push({ review_id: g.review_id, counted, reason });
      const prompt = prompts.get(g.id);
      if (seen.has(g.review_id)) {
        answer(false, "duplicate");
        continue;
      }
      if (!prompt) {
        answer(false, "gone");
        continue;
      }
      if (!isReviewable(prompt)) {
        answer(false, "paused");
        continue;
      }
      seen.add(g.review_id);
      const before = scheduleOf(prompt);
      const { next, counted, reason } = gradeSchedule(before, g.grade, g.day);
      if (counted) {
        statements.push({
          sql: "UPDATE memory_prompts SET level = ?, due_on = ?, anchor_on = ?, reviews = ?, lapses = ?, updated_at = ? WHERE id = ?",
          args: [next.level, next.due_on, next.anchor_on, next.reviews, next.lapses, now, g.id],
        });
        prompts.set(g.id, { ...prompt, ...next });
      }
      statements.push({
        // The same request may have arrived twice at once: the second one changes nothing.
        sql: `INSERT INTO memory_reviews (review_id, prompt_id, grade, day, reviewed_at, counted, level_before, level_after, due_after)
              VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(review_id) DO NOTHING`,
        args: [g.review_id, g.id, g.grade, g.day, new Date(g.at).toISOString(), counted ? 1 : 0, before.level, next.level, next.due_on],
      });
      answer(counted, reason);
    }

    for (const id of remove) {
      statements.push({ sql: "DELETE FROM memory_reviews WHERE prompt_id = ?", args: [id] });
      statements.push({ sql: "DELETE FROM memory_prompts WHERE id = ?", args: [id] });
    }
    if (statements.length) await deps.writeBatch(statements);
    return res.status(200).json({ ok: true, configured: true, ...(await everything()), graded });
  }

  return async function handler(req, res) {
    res.setHeader("Cache-Control", "no-store");
    if (req.method !== "GET" && req.method !== "POST") {
      res.setHeader("Allow", "GET, POST");
      return res.status(405).json({ ok: false, error: "Method not allowed" });
    }
    if (!deps.dbConfigured()) return res.status(200).json({ ok: true, configured: false });
    try {
      if (req.method === "POST") {
        if (!passcodeOk(req, res, "save your prompts")) return;
        return await write(req, res);
      }
      await ensureTables();
      if (req.query?.highlights === "1") return res.status(200).json({ ok: true, configured: true, highlights: await highlights() });
      return res.status(200).json({ ok: true, configured: true, ...(await everything()) });
    } catch (err) {
      return res.status(500).json({ ok: false, error: err instanceof Error ? err.message : "Could not reach the database." });
    }
  };
}

export default createMemoryHandler();
