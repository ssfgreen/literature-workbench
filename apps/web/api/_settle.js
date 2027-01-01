import { doiOfCitedWork, isCitedWorkId } from "@lit-workbench/core/dist/citedWork.js";
import { liveWorksOnly } from "./_works.js";

/**
 * Moves what the owner wrote about a work to the record the database now has of it: from a screening record to
 * the paper it became, and from a work known only from a reference list to its paper or screening record,
 * however that came in. `column` is the one that names the work, and `where` what is left where it is. `keepBoth`: a row whose new id is taken stays under its old one.
 */
export async function settleTable(deps, table, { column = "paper_id", where = "", keepBoth = false } = {}) {
  try {
    const rows = await deps.query(
      `SELECT t.old, p.id AS now
         FROM (SELECT DISTINCT ${column} AS old FROM ${table} WHERE ${column} LIKE 'scr-%'${where}) t
         LEFT JOIN screening_log s ON s.id = t.old AND s.decision = 'include'
         LEFT JOIN papers p ON p.id = s.paper_id`,
    );
    const moves = new Map(rows.filter((r) => r.now).map((r) => [String(r.old), String(r.now)]));
    const cited = rows.filter((r) => !r.now && isCitedWorkId(String(r.old))).map((r) => String(r.old));
    for (const [old, now] of await recordsByIdentifier(deps, cited)) moves.set(old, now);
    if (!moves.size) return;
    // Words highlighted on both stay two: `lit zotero push-highlights` sends only the newer of such a pair to
    // Zotero, and knows it for a pair by its two ids.
    const apart =
      table === "abstract_highlights"
        ? ` AND NOT EXISTS (SELECT 1 FROM abstract_highlights x WHERE x.paper_id = ? AND x.deleted_at IS NULL AND x.start < abstract_highlights."end" AND x."end" > abstract_highlights.start)`
        : keepBoth
          ? ` AND NOT EXISTS (SELECT 1 FROM ${table} x WHERE x.${column} = ?)`
          : "";
    // OR REPLACE: a mark changed in a browser that still had the old id is the newer of the two.
    await deps.writeBatch([...moves].map(([old, now]) => ({ sql: `UPDATE OR REPLACE ${table} SET ${column} = ? WHERE ${column} = ?${apart}`, args: [now, old, ...(apart ? [now] : [])] })));
  } catch (err) {
    // Without one of the tables there is nothing to move. Any other failure is tried again at the next read.
    const why = err instanceof Error ? err.message : String(err);
    if (!/no such (table|column)/i.test(why)) console.error(`Rows of ${table} were not moved to their papers:`, why);
  }
}

/** As currentId, for many at once: only those that have moved on. */
export async function currentIds(deps, ids) {
  const out = new Map();
  try {
    for (let i = 0; i < ids.length; i += 400) {
      const some = ids.slice(i, i + 400);
      const rows = await deps.query(`SELECT s.id, p.id AS now FROM screening_log s JOIN papers p ON p.id = s.paper_id WHERE s.decision = 'include' AND s.id IN (${some.map(() => "?").join(", ")})`, some);
      for (const r of rows) out.set(String(r.id), String(r.now));
      const cited = some.filter((id) => !out.has(id) && isCitedWorkId(id));
      if (cited.length) for (const [old, now] of await recordsByIdentifier(deps, cited)) out.set(old, now);
    }
  } catch {
    // As for one: the rest stay under the id they have.
  }
  return out;
}

/** The id of the record the database now has of one work, by the same rules; its own id when there is no other. */
export async function currentId(deps, id) {
  if (!id.startsWith("scr-")) return id;
  try {
    const [row] = await deps.query("SELECT p.id FROM screening_log s JOIN papers p ON p.id = s.paper_id WHERE s.id = ? AND s.decision = 'include'", [id]);
    if (row) return String(row.id);
    return (isCitedWorkId(id) && (await recordsByIdentifier(deps, [id])).get(id)) || id;
  } catch {
    return id;
  }
}

/** The record of each cited work the database knows by its DOI or arXiv id. */
async function recordsByIdentifier(deps, ids) {
  const byValue = new Map();
  for (const id of ids) {
    const doi = doiOfCitedWork(id);
    if (!doi) continue;
    byValue.set(doi, id);
    const arxiv = /^10\.48550\/arxiv\.(.+?)(?:v\d+)?$/.exec(doi);
    if (arxiv) byValue.set(arxiv[1], id);
  }
  if (!byValue.size) return new Map();
  const rows = await deps.query(
    `SELECT i.value, COALESCE(w.legacy_paper_id, w.legacy_screening_id) AS now
       FROM work_identifiers i JOIN works w ON w.work_id = i.work_id
      WHERE i.scheme IN ('doi', 'arxiv') AND i.value IN (${[...byValue].map(() => "?").join(", ")})${await liveWorksOnly(deps.query)}`,
    [...byValue.keys()],
  );
  const found = rows.map((r) => [byValue.get(String(r.value)), r.now && String(r.now)]);
  return new Map(found.filter(([old, now]) => old && now && old !== now));
}
