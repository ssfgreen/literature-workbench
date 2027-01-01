// Vercel Serverless Function: /api/zotero-strays
//
// PDFs in the owner's Zotero library with no parent item (packages/core/src/zoteroStray.ts). The worker
// (`lit zotero strays`) finds them, works out what paper each is, and lists them in table zotero_strays;
// here the owner settles the ones it was not sure of, and can undo what was done.
//
//   GET                                -> { ok, configured, auto, strays: [...] }
//   POST { do: "attach", key, target } -> files the PDF under the entry proposed (`target`: the one that was shown)
//   POST { do: "create", key, item }   -> files it under a new entry with these details, or under the one Zotero
//                                         has for them already (`existing: true`)
//   POST { do: "bin", key, target }    -> moves the PDF to Zotero's bin: only for a second copy of a filed one
//   POST { do: "leave" | "reopen", key }
//   POST { do: "undo", key }           -> puts everything back; the PDF is then left alone
//   POST { do: "find", text }          -> { ok, records } for a DOI, an arXiv id or a title
//   POST { do: "auto", on }            -> whether the worker files the sure ones without asking
//
// Only the attachment's parent is changed in Zotero: the file and the highlights on it stay as they are.
// Writes are gated by the optional SYNC_PASSCODE.

import { normalizeTitle } from "@lit-workbench/core/dist/normalize.js";
import { formatCreators, parseYear, zoteroItemArxivId, zoteroItemDoi } from "@lit-workbench/core/dist/zoteroItem.js";
import { STRAY_MODE_KEY, StrayGoneError, cleanItem, fileStray, findRecords, sameFirstAuthor, sameTitle, undoStray } from "@lit-workbench/core/dist/zoteroStray.js";
import { dbConfigured, parseBody, passcodeOk, query } from "../_db.js";
import { parseJsonSafe } from "../_http.js";
import { checkPaperInZotero, resolveZoteroUserId, zoteroCall } from "../_zotero.js";

const KEY_PATTERN = /^[A-Z0-9]{8}$/;
/** How long what was done stays on the list, to be undone. */
const DONE_DAYS = 30;

class SettledError extends Error {}

const noTable = (err) => /no such table/i.test(err instanceof Error ? err.message : String(err));

const sources = {
  async getJson(url) {
    const r = await fetch(url, { headers: { Accept: "application/json" }, signal: AbortSignal.timeout(15_000) });
    if (r.status === 404) return null;
    if (!r.ok) throw new Error(`${new URL(url).hostname} did not answer (HTTP ${r.status}); try again shortly.`);
    return r.json();
  },
  async getText(url) {
    const r = await fetch(url, { signal: AbortSignal.timeout(15_000) });
    if (r.status === 404) return null;
    if (!r.ok) throw new Error(`${new URL(url).hostname} did not answer (HTTP ${r.status}); try again shortly.`);
    return r.text();
  },
};

async function list() {
  const since = new Date(Date.now() - DONE_DAYS * 86_400_000).toISOString();
  let rows;
  try {
    rows = await query(
      `SELECT attachment_key, state, name, json_extract(evidence, '$.pages[0]') AS page, json_extract(evidence, '$.pageCount') AS page_count, proposal, done, decided_by, updated_at
         FROM zotero_strays WHERE state = 'open' OR (state IN ('filed', 'binned', 'left') AND updated_at >= ?)
        ORDER BY created_at DESC, attachment_key LIMIT 200`,
      [since]
    );
  } catch (err) {
    // The worker makes the table the first time it runs.
    if (noTable(err)) return [];
    throw err;
  }
  return rows.map((r) => {
    const p = parseJsonSafe(r.proposal, {}) ?? {};
    return {
      key: String(r.attachment_key),
      state: String(r.state),
      name: String(r.name),
      opening: String(r.page ?? "").replace(/\s+/g, " ").trim().slice(0, 240),
      pages: r.page_count == null ? null : Number(r.page_count),
      action: p.action ?? null,
      sure: Boolean(p.sure),
      reasons: p.reasons ?? [],
      target: p.target ?? null,
      item: p.item ?? null,
      options: p.options ?? [],
      decided_by: r.decided_by ?? null,
      under: parseJsonSafe(r.done, null)?.title ?? null,
      updated_at: String(r.updated_at),
    };
  });
}

const settle = (key, state, done) =>
  query("UPDATE zotero_strays SET state = ?, done = ?, decided_by = 'owner', updated_at = ? WHERE attachment_key = ?", [state, done ? JSON.stringify(done) : null, new Date().toISOString(), key]);

/** The entry Zotero has for these details already, if any: the library may have changed since the worker looked. */
async function existingEntry(zotero, item) {
  const doi = zoteroItemDoi(item);
  const arxivId = zoteroItemArxivId(item);
  // A title in another script cannot be compared; with no identifier either there is nothing to go by.
  if (!doi && !arxivId && !normalizeTitle(item.title)) return null;
  const hit = await checkPaperInZotero({ ...zotero, doi, arxivId, title: item.title, authors: formatCreators(item.creators), year: parseYear(item.date) });
  if (!hit.found) return null;
  // The same work by identifier, or by its title with none that differs. Anything less like it is another
  // work or version: the owner has said which this is, and may just have turned that one down.
  const same = (a, b) => Boolean(a && b) && String(a).toLowerCase() === String(b).toLowerCase();
  const differ = (a, b) => Boolean(a && b) && !same(a, b);
  // (Many works are called "Introduction": by title the author has to agree too, where the owner named one.)
  const by = !item.creators?.length || sameFirstAuthor(hit.authors.map((name) => ({ creatorType: "author", name })), item.creators);
  const is = same(hit.doi, doi) || same(hit.arxivId, arxivId) || (by && sameTitle(hit.title, item.title) && !differ(hit.doi, doi) && !differ(hit.arxivId, arxivId));
  return is ? { key: hit.zoteroItemKey, title: hit.title } : null;
}

export default async function handler(req, res) {
  res.setHeader("Cache-Control", "no-store");
  const apiKey = process.env.ZOTERO_API_KEY;
  const configured = Boolean(apiKey) && dbConfigured();
  const bad = (status, error) => res.status(status).json({ ok: false, error });
  try {
    if (req.method === "GET") {
      if (!configured) return res.status(200).json({ ok: true, configured: false, auto: false, strays: [] });
      const [strays, mode] = await Promise.all([list(), query("SELECT value FROM meta WHERE key = ?", [STRAY_MODE_KEY])]);
      return res.status(200).json({ ok: true, configured: true, auto: mode[0]?.value === "auto", strays });
    }
    if (req.method !== "POST") {
      res.setHeader("Allow", "GET, POST");
      return bad(405, "GET or POST only.");
    }
    if (!passcodeOk(req, res, "change your Zotero library")) return undefined;
    if (!configured) return bad(503, "Zotero or the database is not set up on this deployment.");
    let body;
    try {
      body = parseBody(req);
    } catch {
      return bad(400, "The request is not valid JSON.");
    }

    if (body.do === "find") {
      const text = typeof body.text === "string" ? body.text.trim().slice(0, 400) : "";
      if (!text) return bad(400, "Type a DOI, an arXiv id or a title.");
      return res.status(200).json({ ok: true, records: await findRecords(text, sources) });
    }
    if (body.do === "auto") {
      if (typeof body.on !== "boolean") return bad(400, "Say on: true or false.");
      await query("INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value", [STRAY_MODE_KEY, body.on ? "auto" : "ask"]);
      return res.status(200).json({ ok: true, auto: body.on });
    }

    const key = body.key;
    if (typeof key !== "string" || !KEY_PATTERN.test(key)) return bad(400, "Bad key.");
    const [row] = await query("SELECT state, proposal, done FROM zotero_strays WHERE attachment_key = ?", [key]).catch((err) => {
      if (noTable(err)) return [];
      throw err;
    });
    if (!row) return bad(404, "This PDF is not on the list.");
    const wants = { attach: ["open"], create: ["open"], bin: ["open"], leave: ["open"], reopen: ["left"], undo: ["filed", "binned"] }[body.do];
    if (!wants) return bad(400, "Unknown action.");
    if (!wants.includes(row.state)) return bad(409, "This PDF has been dealt with already.");

    if (body.do === "leave" || body.do === "reopen") {
      const state = body.do === "leave" ? "left" : "open";
      const set = await query("UPDATE zotero_strays SET state = ?, done = NULL, decided_by = 'owner', updated_at = ? WHERE attachment_key = ? AND state = ? RETURNING state", [state, new Date().toISOString(), key, row.state]);
      if (!set.length) return bad(409, "This PDF has been dealt with already.");
      return res.status(200).json({ ok: true, state });
    }

    const zotero = { apiKey, userId: await resolveZoteroUserId(apiKey, process.env.ZOTERO_USER_ID) };
    const call = zoteroCall(zotero);
    try {
      if (body.do === "undo") {
        const { entryKept } = await undoStray(call, key, parseJsonSafe(row.done, {}));
        await settle(key, "left", null);
        return res.status(200).json({ ok: true, state: "left", entryKept });
      }
      const proposal = parseJsonSafe(row.proposal, {}) ?? {};
      // Written down before Zotero is changed: if this request is cut short, the worker finds out what was done.
      const before = (title) => async (intent) => {
        const set = await query("UPDATE zotero_strays SET done = ?, updated_at = ? WHERE attachment_key = ? AND state = 'open' RETURNING state", [JSON.stringify({ ...intent, title, by: "owner" }), new Date().toISOString(), key]);
        if (!set.length) throw new SettledError("This PDF has been dealt with already.");
      };
      // The worker may have thought again since the page was loaded.
      if ((body.do === "attach" || body.do === "bin") && proposal.target?.key && body.target !== proposal.target.key) return bad(409, "What is proposed for this PDF has changed. Look again.");
      if (body.do === "bin") {
        if (proposal.action !== "duplicate" || !proposal.copyOf) return bad(400, "Only a second copy of a filed PDF is moved to the bin from here.");
        const done = await fileStray(call, key, { kind: "bin", copyOf: proposal.copyOf }, before(proposal.target?.title));
        await settle(key, "binned", { ...done, title: proposal.target?.title });
        return res.status(200).json({ ok: true, state: "binned", under: proposal.target?.title ?? null });
      }
      let action;
      let title;
      let existing = false;
      if (body.do === "attach") {
        if (!proposal.target?.key) return bad(400, "No entry was found for this PDF.");
        action = { kind: "attach", itemKey: proposal.target.key };
        title = proposal.target.title;
      } else {
        const item = cleanItem(body.item);
        if (!item) return bad(400, "An entry needs a title and a type.");
        const has = await existingEntry(zotero, item);
        existing = Boolean(has);
        action = has ? { kind: "attach", itemKey: has.key } : { kind: "create", item };
        title = has?.title ?? item.title;
      }
      const done = await fileStray(call, key, action, before(title));
      await settle(key, "filed", { ...done, title });
      return res.status(200).json({ ok: true, state: "filed", under: title, existing });
    } catch (err) {
      if (err instanceof SettledError) return bad(409, err.message);
      if (!(err instanceof StrayGoneError)) throw err;
      await query("UPDATE zotero_strays SET state = 'gone', updated_at = ? WHERE attachment_key = ? AND state = ?", [new Date().toISOString(), key, row.state]);
      return res.status(409).json({ ok: false, gone: true, error: err.message });
    }
  } catch (err) {
    return bad(502, err instanceof Error ? err.message : String(err));
  }
}
