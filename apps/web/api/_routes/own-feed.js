// Vercel Serverless Function: /api/own-feed
//
// The owner's feed (apps/web/src/utils/ownFeed.ts): their highlights, and what they have been shown and
// what they answered. The feed's choices are made in the browser (feedRank.ts). Kept here is only what
// happened, one row per item, day and kind, so that the way of choosing can change and still read all
// of it. Table own_feed_events, which only this route writes; it writes nothing else.
//
//   GET
//     -> { ok, configured, highlights: [{ kind, ref, paper_id, quote, comment, colour, page, when, made, title? }],
//          events: [[item, kind, day]] }                       in the order of the days
//   GET ?events=1
//     -> { ok, configured, events }
//   POST { add?: [{ item, kind, day }], remove?: [{ item, kind, day? }] }
//     -> { ok, configured }
//
// An event sent twice is kept once. A removal without a day takes every event of that kind from the item.
// Reads are open; writes are gated by the optional SYNC_PASSCODE, like the reading list. The table is
// made on the first write, and read as empty until then.

import { addDays, isMemoryDay } from "@lit-workbench/core/dist/memory.js";
import { dbConfigured, parseBody, passcodeOk, query, writeBatch } from "../_db.js";
import { currentId } from "../_settle.js";
import { ALL_HIGHLIGHTS, readHighlights } from "../_highlights.js";

const CREATE = `CREATE TABLE IF NOT EXISTS own_feed_events (
  item_id TEXT NOT NULL,
  kind    TEXT NOT NULL,
  day     TEXT NOT NULL,
  at      TEXT NOT NULL,
  PRIMARY KEY (item_id, kind, day)
)`;

const ITEM = /^(?:abstract|zotero|text|note):[\w.:/-]{1,240}$/;
const KIND = /^[a-z][a-z_]{1,23}$/;
export const MAX_CHANGES = 500;
/** The platform refuses an answer over 4.5 MB: past this, the oldest highlights are left out. */
export const MAX_BYTES = 3_500_000;
export function withinSize(highlights, max = MAX_BYTES) {
  let size = 0;
  const end = highlights.findIndex((h) => (size += Buffer.byteLength(JSON.stringify(h)) + 1) > max);
  return end < 0 ? highlights : highlights.slice(0, end);
}
const isMissingTable = (err) => /no such table/i.test(err instanceof Error ? err.message : String(err));

export function createOwnFeedHandler(deps = { dbConfigured, query, writeBatch }) {
  let ready = false;

  async function events() {
    try {
      const rows = await deps.query("SELECT item_id, kind, day FROM own_feed_events ORDER BY day, at, item_id, kind");
      return rows.map((r) => [String(r.item_id), String(r.kind), String(r.day)]);
    } catch (err) {
      if (isMissingTable(err)) return [];
      throw err;
    }
  }

  /** Marks on a full text may still be under the screening record their paper came from. */
  async function underPapers(highlights) {
    const old = [...new Set(highlights.filter((h) => h.paper_id.startsWith("scr-")).map((h) => h.paper_id))];
    const now = new Map(await Promise.all(old.map(async (id) => [id, await currentId(deps, id)])));
    return highlights.map((h) => (now.has(h.paper_id) ? { ...h, paper_id: now.get(h.paper_id) } : h));
  }

  async function write(req, res) {
    const refuse = (error) => res.status(400).json({ ok: false, error });
    let body;
    try {
      body = parseBody(req);
    } catch {
      return refuse("Body must be JSON.");
    }
    const { add = [], remove = [] } = body;
    if (!Array.isArray(add) || !Array.isArray(remove)) return refuse("add and remove must be lists.");
    if (!add.length && !remove.length) return refuse("Nothing to save.");
    if (add.length + remove.length > MAX_CHANGES) return refuse(`At most ${MAX_CHANGES} changes at a time.`);
    // No time zone is more than a day ahead of UTC.
    const latest = addDays(new Date().toISOString().slice(0, 10), 1);
    const named = (e) => e && typeof e === "object" && typeof e.item === "string" && ITEM.test(e.item) && typeof e.kind === "string" && KIND.test(e.kind);
    if (!add.every((e) => named(e) && isMemoryDay(e.day) && e.day <= latest)) return refuse("Bad event.");
    if (!remove.every((e) => named(e) && (e.day === undefined || isMemoryDay(e.day)))) return refuse("Bad event.");

    if (!ready) await deps.query(CREATE);
    ready = true;
    const at = new Date().toISOString();
    await deps.writeBatch([
      ...remove.map((e) =>
        e.day === undefined
          ? { sql: "DELETE FROM own_feed_events WHERE item_id = ? AND kind = ?", args: [e.item, e.kind] }
          : { sql: "DELETE FROM own_feed_events WHERE item_id = ? AND kind = ? AND day = ?", args: [e.item, e.kind, e.day] },
      ),
      ...add.map((e) => ({
        sql: "INSERT INTO own_feed_events (item_id, kind, day, at) VALUES (?, ?, ?, ?) ON CONFLICT(item_id, kind, day) DO NOTHING",
        args: [e.item, e.kind, e.day, at],
      })),
    ]);
    return res.status(200).json({ ok: true, configured: true });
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
        if (!passcodeOk(req, res, "save your feed")) return;
        return await write(req, res);
      }
      if (req.query?.events === "1") return res.status(200).json({ ok: true, configured: true, events: await events() });
      const [highlights, log] = await Promise.all([readHighlights(deps.query, ALL_HIGHLIGHTS, { made: true }), events()]);
      return res.status(200).json({ ok: true, configured: true, highlights: withinSize(await underPapers(highlights)), events: log });
    } catch (err) {
      return res.status(500).json({ ok: false, error: err instanceof Error ? err.message : "Could not reach the database." });
    }
  };
}

export default createOwnFeedHandler();
