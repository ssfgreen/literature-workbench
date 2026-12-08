// Vercel Serverless Function: /api/zotero-state
//
// graph.json is a static snapshot, rebuilt only when the worker pushes new viewer data. This endpoint
// lets the viewer show the Zotero state the database holds now: it returns the Zotero fields of the
// catalogue papers whose row changed after the snapshot was generated, and the viewer lays them over
// the nodes it loaded.
//
//   GET ?since=<graph.json generated_at>  -> { ok, configured, since, papers: [{ id, zotero_status,
//                                             zotero_item_key, zotero_pdf_key, zotero_pdf_synced, markdown_path }] }
//
// One indexed-size query (the papers table has a few hundred rows), and only the changed rows are sent.

import { dbConfigured, query } from "../_db.js";

const MAX_ROWS = 2000;

export default async function handler(req, res) {
  res.setHeader("Cache-Control", "no-store");
  if (req.method !== "GET") return res.status(405).json({ ok: false, error: "Method not allowed" });
  try {
    const since = typeof req.query?.since === "string" ? req.query.since : "";
    const at = Date.parse(since);
    if (!since || Number.isNaN(at)) return res.status(400).json({ ok: false, error: "Pass ?since=<ISO timestamp> (graph.json generated_at)." });
    if (!dbConfigured()) return res.status(200).json({ ok: true, configured: false, since, papers: [] });

    // `updated_at` is written as an ISO timestamp (UTC), so comparing the strings compares the times.
    const rows = await query(
      `SELECT id, zotero_status, zotero_item_key, zotero_pdf_key, markdown_path,
              json_extract(data, '$.zotero_pdf_synced') AS pdf_synced
         FROM papers WHERE updated_at > ? ORDER BY updated_at LIMIT ?`,
      [new Date(at).toISOString(), MAX_ROWS]
    );
    const papers = rows.map((r) => ({
      id: r.id,
      zotero_status: r.zotero_status ?? "not_in_zotero",
      zotero_item_key: r.zotero_item_key ?? null,
      zotero_pdf_key: r.zotero_pdf_key ?? null,
      // Only ever stored as false (the PDF's file is not in Zotero's cloud yet); absent means uploaded or no PDF.
      zotero_pdf_synced: r.pdf_synced === 0 || r.pdf_synced === false ? false : null,
      markdown_path: r.markdown_path ?? null,
    }));
    return res.status(200).json({ ok: true, configured: true, since, papers });
  } catch (err) {
    return res.status(500).json({ ok: false, error: err instanceof Error ? err.message : String(err) });
  }
}
