// Vercel Serverless Function: /api/thesis-idea
//
// The owner's current thesis idea: one Markdown text, kept with its full history in the database
// (table `thesis_idea_versions`, one row per saved version; the highest version is the current one).
// It is the text a screening prompt can later read as <thesis_idea>:
//
//   SELECT text FROM thesis_idea_versions ORDER BY version DESC LIMIT 1
//
//   GET                         -> { text, version, saved_at, history: [{ version, saved_at, chars, source }] }
//   GET ?version=N              -> that version's text (to look at or restore an earlier one)
//   POST { text, base_version } -> saves `text` as a new version. `base_version` is the version the
//                                  editor started from; when someone saved in between, the answer is
//                                  409 with the current version so nothing is overwritten unseen.
//
// The table is created on first use and seeded with the text in _thesisIdeaSeed.js, so the database
// always holds a thesis idea. Reads are open; writes are gated by the optional SYNC_PASSCODE.

import { dbConfigured, parseBody, passcodeOk, query, writeBatch } from "../_db.js";
import { THESIS_IDEA_SEED } from "../_thesisIdeaSeed.js";

export const MAX_TEXT = 20000;
const HISTORY_LIMIT = 50;

let tableReady = false;

async function ensureTable() {
  if (tableReady) return;
  await writeBatch([
    {
      sql: `CREATE TABLE IF NOT EXISTS thesis_idea_versions (
              version INTEGER PRIMARY KEY,
              text TEXT NOT NULL,
              saved_at TEXT NOT NULL,
              source TEXT NOT NULL
            )`,
      args: [],
    },
    // Version 1 is the seed; INSERT OR IGNORE keeps this safe when two instances start at once.
    {
      sql: "INSERT OR IGNORE INTO thesis_idea_versions (version, text, saved_at, source) VALUES (1, ?, ?, 'seed')",
      args: [THESIS_IDEA_SEED, new Date().toISOString()],
    },
  ]);
  tableReady = true;
}

/** Normalise line endings and trailing space; null when the text cannot be stored. */
export function cleanText(raw) {
  if (typeof raw !== "string") return null;
  const text = raw.replace(/\r\n?/g, "\n").replace(/\s+$/, "");
  if (!text.trim() || text.length > MAX_TEXT) return null;
  return text;
}

async function current() {
  const [row] = await query("SELECT version, text, saved_at FROM thesis_idea_versions ORDER BY version DESC LIMIT 1");
  const history = await query(
    "SELECT version, saved_at, source, length(text) AS chars FROM thesis_idea_versions ORDER BY version DESC LIMIT ?",
    [HISTORY_LIMIT]
  );
  return {
    text: String(row.text),
    version: Number(row.version),
    saved_at: String(row.saved_at),
    history: history.map((h) => ({
      version: Number(h.version),
      saved_at: String(h.saved_at),
      source: String(h.source),
      chars: Number(h.chars),
    })),
  };
}

export default async function handler(req, res) {
  res.setHeader("Cache-Control", "no-store");
  const passcodeRequired = Boolean(process.env.SYNC_PASSCODE);

  try {
    if (req.method === "GET") {
      if (!dbConfigured()) return res.status(200).json({ ok: true, configured: false, passcodeRequired });
      await ensureTable();
      const wanted = req.query?.version;
      if (wanted !== undefined) {
        const version = Number(wanted);
        if (!Number.isInteger(version) || version < 1) return res.status(400).json({ ok: false, error: "version must be a whole number from 1." });
        const [row] = await query("SELECT version, text, saved_at, source FROM thesis_idea_versions WHERE version = ?", [version]);
        if (!row) return res.status(404).json({ ok: false, error: `There is no version ${version}.` });
        return res.status(200).json({
          ok: true,
          configured: true,
          version: Number(row.version),
          text: String(row.text),
          saved_at: String(row.saved_at),
          source: String(row.source),
        });
      }
      return res.status(200).json({ ok: true, configured: true, passcodeRequired, ...(await current()) });
    }

    if (req.method !== "POST") return res.status(405).json({ ok: false, error: "Method not allowed" });

    let body;
    try {
      body = parseBody(req);
    } catch {
      return res.status(400).json({ ok: false, error: "The request body is not valid JSON." });
    }
    if (!passcodeOk(req, res, "change the thesis idea")) return;
    if (!dbConfigured()) {
      return res.status(503).json({ ok: false, configured: false, error: "TURSO_DATABASE_URL is not set on this deployment." });
    }

    const text = cleanText(body.text);
    if (text === null) {
      return res.status(400).json({ ok: false, error: `The thesis idea must be non-empty text of at most ${MAX_TEXT} characters.` });
    }
    const base = Number(body.base_version);
    if (!Number.isInteger(base) || base < 1) return res.status(400).json({ ok: false, error: "base_version is required." });

    await ensureTable();
    const latest = await current();
    if (latest.version !== base) {
      return res.status(409).json({
        ok: false,
        conflict: true,
        error: `The thesis idea was saved elsewhere (version ${latest.version}) after you started editing.`,
        ...latest,
      });
    }
    if (latest.text === text) return res.status(200).json({ ok: true, unchanged: true, ...latest });

    // The primary key makes a concurrent save of the same next version fail rather than overwrite.
    await query(
      "INSERT INTO thesis_idea_versions (version, text, saved_at, source) VALUES (?, ?, ?, 'viewer')",
      [base + 1, text, new Date().toISOString()]
    );
    return res.status(200).json({ ok: true, ...(await current()) });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    if (/UNIQUE|PRIMARY KEY/i.test(message)) {
      return res.status(409).json({ ok: false, conflict: true, error: "The thesis idea was saved elsewhere at the same moment. Reload and try again." });
    }
    return res.status(500).json({ ok: false, error: message });
  }
}
