// Vercel Serverless Function: /api/write
//
// The drafts of the Write tab and the record of every step that made them (docs/specs/write.md). Tables
// write_docs and write_steps, which `lit write` also uses; the rows are made by @lit-workbench/core/write.
//
//   GET                  -> { ok, configured, docs: [{ id, title, share, rev, created_at, updated_at }] }
//   GET ?doc=ID          -> { ok, configured, doc: { id, title, blocks, settings, rev, updated_at }, steps }
//   GET ?doc=ID&rev=N    -> { ok, configured, unchanged: true } while the draft is still at revision N
//   POST { doc: { id, title, blocks, settings }, base_rev, steps: [new or changed steps] }
//                        -> { ok, rev, updated_at }; base_rev 0 makes the draft
//                        -> 409 { conflict: true, doc, steps } when it was saved elsewhere since base_rev
//   POST { remove: ID }  -> { ok }; the rows stay in the database, marked as removed
//
// Nothing is overwritten unseen: the save is refused and the viewer makes its steps again on top of what is
// there. Reads are open; writes are gated by the optional SYNC_PASSCODE. The tables are made on first use.

import { randomUUID } from "node:crypto";
import { WRITE_ID, WRITE_LIMITS, WRITE_TABLES, cleanBlocks, cleanSettings, cleanStep, saveStatements } from "@lit-workbench/core/dist/write.js";
import { parseJsonSafe } from "../_http.js";
import { dbConfigured, parseBody, passcodeOk, query, writeBatch } from "../_db.js";

export function createWriteHandler(deps = { dbConfigured, query, writeBatch }) {
  let ready = false;
  async function ensureTables() {
    if (ready) return;
    await deps.writeBatch(WRITE_TABLES.map((sql) => ({ sql, args: [] })));
    ready = true;
  }

  async function load(id) {
    const [row] = await deps.query("SELECT id, title, blocks, settings, rev, updated_at FROM write_docs WHERE id = ? AND removed_at IS NULL", [id]);
    if (!row) return null;
    const steps = await deps.query("SELECT data FROM write_steps WHERE doc_id = ? ORDER BY seq, at", [id]);
    return {
      doc: {
        id: String(row.id),
        title: String(row.title),
        blocks: parseJsonSafe(row.blocks, []),
        settings: cleanSettings(parseJsonSafe(row.settings, {})),
        rev: Number(row.rev),
        updated_at: String(row.updated_at),
      },
      steps: steps.map((s) => parseJsonSafe(s.data)).filter(Boolean),
    };
  }

  return async function handler(req, res) {
    res.setHeader("Cache-Control", "no-store");
    const refuse = (error, status = 400) => res.status(status).json({ ok: false, error });
    try {
      if (req.method === "GET") {
        if (!deps.dbConfigured()) return res.status(200).json({ ok: true, configured: false });
        await ensureTables();
        const id = req.query?.doc;
        if (id === undefined) {
          const rows = await deps.query("SELECT id, title, share, rev, created_at, updated_at FROM write_docs WHERE removed_at IS NULL ORDER BY updated_at DESC LIMIT 500");
          return res.status(200).json({ ok: true, configured: true, docs: rows.map((r) => ({ ...r, rev: Number(r.rev), share: parseJsonSafe(r.share, null) })) });
        }
        if (typeof id !== "string" || !WRITE_ID.test(id)) return refuse("That is not a draft's id.");
        if (req.query.rev !== undefined) {
          const [row] = await deps.query("SELECT rev FROM write_docs WHERE id = ? AND removed_at IS NULL", [id]);
          if (row && Number(row.rev) === Number(req.query.rev)) return res.status(200).json({ ok: true, configured: true, unchanged: true });
        }
        const found = await load(id);
        // Not a 404: the viewer reads that as a site with no database.
        return res.status(200).json({ ok: true, configured: true, ...(found ?? { missing: true }) });
      }
      if (req.method !== "POST") return refuse("Method not allowed", 405);

      let body;
      try {
        body = parseBody(req);
      } catch {
        return refuse("The request body is not valid JSON.");
      }
      if (!passcodeOk(req, res, "change your drafts")) return;
      if (!deps.dbConfigured()) return res.status(503).json({ ok: false, configured: false, error: "TURSO_DATABASE_URL is not set on this deployment." });
      await ensureTables();

      if (body.remove !== undefined) {
        if (typeof body.remove !== "string" || !WRITE_ID.test(body.remove)) return refuse("That is not a draft's id.");
        await deps.query("UPDATE write_docs SET removed_at = ? WHERE id = ? AND removed_at IS NULL", [new Date().toISOString(), body.remove]);
        return res.status(200).json({ ok: true });
      }

      const d = body.doc && typeof body.doc === "object" ? body.doc : {};
      if (typeof d.id !== "string" || !WRITE_ID.test(d.id)) return refuse("A draft needs an id.");
      const blocks = cleanBlocks(d.blocks);
      if (!blocks) return refuse(`A draft is a list of at most ${WRITE_LIMITS.blocks} blocks and ${WRITE_LIMITS.chars} characters.`);
      if (!Number.isInteger(body.base_rev) || body.base_rev < 0) return refuse("base_rev is required.");
      if (!Array.isArray(body.steps) || body.steps.length > WRITE_LIMITS.steps) return refuse(`steps must be a list of at most ${WRITE_LIMITS.steps}.`);
      const steps = body.steps.map(cleanStep);
      if (steps.some((s) => !s)) return refuse("A step is not in the form this site keeps.");
      const doc = { id: d.id, title: String(d.title ?? "").slice(0, WRITE_LIMITS.title), blocks, settings: cleanSettings(d.settings) };
      const now = new Date().toISOString();
      const [saved] = await deps.writeBatch(saveStatements(doc, body.base_rev, steps, now, randomUUID()));
      if (Number(saved?.rowsAffected ?? 0) > 0) return res.status(200).json({ ok: true, rev: body.base_rev + 1, updated_at: now });
      const current = await load(doc.id);
      if (!current) return res.status(410).json({ ok: false, gone: true, error: "This draft was removed elsewhere." });
      return res.status(409).json({ ok: false, conflict: true, error: "The draft was saved elsewhere.", ...current });
    } catch (err) {
      return refuse(err instanceof Error ? err.message : String(err), 500);
    }
  };
}

export default createWriteHandler();
