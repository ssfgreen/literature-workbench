// Vercel Serverless Function: /api/annotations
//
// The owner's Zotero highlights and child notes, as `lit zotero sync` copied them into the database
// (tables zotero_annotations, zotero_notes, paper_reading_state; literature-search/src/zoteroReading.ts).
// Read only: Zotero is where the owner writes; nothing here changes them.
//
//   GET ?paper_id=<id>                   -> one paper: { annotations, notes, state }
//                                           annotations in Zotero's document order; notes are the owner's
//                                           own child notes as Markdown (generated "Add Note from
//                                           Annotations" notes are left out)
//   GET ?index=blue,magenta,green,orange -> the cross-corpus indexes: the annotations of those colours,
//                                           with their paper's id, most recently edited in Zotero first,
//                                           at most 2000 per colour (`truncated` lists colours cut short)
//
// Answers { configured: false } without a database and { migrated: false } before `lit db migrate`
// has added the tables.

import { COLOUR_CLASSES } from "@lit-workbench/core/dist/highlights.js";
import { ID_PATTERN, dbConfigured, query } from "../_db.js";

const COLOURS = COLOUR_CLASSES;
const PER_COLOUR_LIMIT = 2000;
const TABLES = ["zotero_annotations", "zotero_notes", "paper_reading_state"];

const ANNOTATION_COLUMNS =
  "key, paper_id, attachment_key, type, text, comment, colour_class, page_index, page_label, sort_index";

async function migrated() {
  const rows = await query(
    `SELECT name FROM sqlite_master WHERE type = 'table' AND name IN (${TABLES.map(() => "?").join(", ")})`,
    TABLES
  );
  return rows.length === TABLES.length;
}

export default async function handler(req, res) {
  if (req.method !== "GET") {
    res.setHeader("Allow", "GET");
    return res.status(405).json({ ok: false, error: "GET only." });
  }
  if (!dbConfigured()) return res.status(200).json({ ok: true, configured: false });
  res.setHeader("Cache-Control", "no-store");
  try {
    if (!(await migrated())) return res.status(200).json({ ok: true, configured: true, migrated: false });

    const paperId = typeof req.query.paper_id === "string" ? req.query.paper_id : "";
    if (paperId) {
      if (!ID_PATTERN.test(paperId)) return res.status(400).json({ ok: false, error: "Bad paper_id." });
      const [annotations, notes, states] = await Promise.all([
        query(
          `SELECT ${ANNOTATION_COLUMNS} FROM zotero_annotations WHERE paper_id = ? ORDER BY attachment_key, sort_index, key`,
          [paperId]
        ),
        query(
          "SELECT key, markdown FROM zotero_notes WHERE paper_id = ? AND is_generated_from_annotations = 0 ORDER BY key",
          [paperId]
        ),
        query(
          "SELECT read_depth, derived_from, annotation_count, note_count, comment_count, pages_spanned, override_tag FROM paper_reading_state WHERE paper_id = ?",
          [paperId]
        ),
      ]);
      return res.status(200).json({ ok: true, configured: true, migrated: true, paper_id: paperId, annotations, notes, state: states[0] ?? null });
    }

    const rawIndex = typeof req.query.index === "string" ? req.query.index : "";
    if (rawIndex) {
      const colours = [...new Set(rawIndex.split(",").map((c) => c.trim().toLowerCase()))].filter((c) => COLOURS.has(c));
      if (!colours.length) return res.status(400).json({ ok: false, error: "index must list palette colours." });
      // One query per colour, so that a colour with many highlights cannot crowd out the others.
      const perColour = await Promise.all(
        colours.map((c) =>
          query(
            `SELECT ${ANNOTATION_COLUMNS} FROM zotero_annotations WHERE colour_class = ?
             ORDER BY date_modified DESC, paper_id, sort_index, key LIMIT ?`,
            [c, PER_COLOUR_LIMIT + 1]
          )
        )
      );
      const truncated = colours.filter((_, i) => perColour[i].length > PER_COLOUR_LIMIT);
      return res.status(200).json({
        ok: true,
        configured: true,
        migrated: true,
        colours,
        annotations: perColour.flatMap((rows) => rows.slice(0, PER_COLOUR_LIMIT)),
        truncated,
      });
    }
    return res.status(400).json({ ok: false, error: "Pass paper_id or index." });
  } catch (err) {
    return res.status(500).json({ ok: false, error: err instanceof Error ? err.message : String(err) });
  }
}
