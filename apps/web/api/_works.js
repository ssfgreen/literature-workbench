/**
 * The unified `works` table (filled by `lit db migrate-works` and kept in step by `lit db push`) as the
 * site's source of catalogue papers. Works are never deleted: a work whose paper or screening record is
 * gone is marked `retired_at`, so the live works mirror the legacy `papers` table.
 *
 * Until the database has been migrated (no `works` table, or no `retired_at` column), or while the live
 * paper works are not an exact copy of `papers` (a push whose works refresh failed, say), the site
 * reads `papers` as before.
 */

// Migrations only add, so once a warm instance has seen the column it stays.
const writableSeen = new WeakSet();

/** Whether `works` exists with `retired_at`, i.e. the site may write to it alongside `papers`. */
export async function worksWritable(queryFn) {
  if (writableSeen.has(queryFn)) return true;
  const rows = await queryFn("SELECT 1 AS ok FROM pragma_table_info('works') WHERE name = 'retired_at'");
  if (rows.length > 0) writableSeen.add(queryFn);
  return rows.length > 0;
}

/**
 * Whether the site should read catalogue papers from `works`: every paper has a live work with the
 * same `updated_at` (set on every push of the paper, copied by the works projection and by the site's
 * own writes), and there are no other live paper works. Together that is an exact one-to-one match,
 * checked without reading any JSON.
 */
export async function worksReadable(queryFn) {
  if (!(await worksWritable(queryFn))) return false;
  const [row] = await queryFn(
    `SELECT (SELECT count(*) FROM papers) AS papers,
            (SELECT count(*) FROM works WHERE legacy_paper_id IS NOT NULL AND retired_at IS NULL) AS live,
            (SELECT count(*) FROM papers p WHERE NOT EXISTS (
               SELECT 1 FROM works w
                WHERE w.legacy_paper_id = p.id AND w.retired_at IS NULL AND w.updated_at = p.updated_at)) AS unmatched`
  );
  return Boolean(row) && Number(row.papers) > 0 && Number(row.unmatched) === 0 && Number(row.live) === Number(row.papers);
}

const retiredColumn = new WeakMap();

/** The condition that leaves retired works out; empty on a database whose works have no such column yet. */
export async function liveWorksOnly(queryFn) {
  if (!retiredColumn.get(queryFn)) {
    const cols = await queryFn("PRAGMA table_info(works)");
    if (!cols.some((c) => String(c.name) === "retired_at")) return "";
    retiredColumn.set(queryFn, true);
  }
  return " AND retired_at IS NULL";
}

/** Keyset-pageable source of catalogue papers: `{ table, columns, where }` for `queryKeyset`. */
export function paperSource(fromWorks) {
  return fromWorks
    ? { table: "works", columns: "legacy_paper_id AS id, work_id, data", where: "legacy_paper_id IS NOT NULL AND retired_at IS NULL" }
    : { table: "papers", columns: "id, data", where: "" };
}

/**
 * The statement that copies a paper row onto its live work, run in the same batch right after the
 * `papers` UPDATE: the work then holds whatever `papers` holds (the new JSON, or the unchanged row
 * when the conditional paper update did not apply), with the same `updated_at`.
 */
export function workFromPaper(paperId) {
  return {
    sql: `UPDATE works SET
            data = (SELECT data FROM papers WHERE id = ?),
            zotero_item_key = (SELECT zotero_item_key FROM papers WHERE id = ?),
            zotero_pdf_key = (SELECT zotero_pdf_key FROM papers WHERE id = ?),
            updated_at = (SELECT updated_at FROM papers WHERE id = ?)
          WHERE legacy_paper_id = ? AND retired_at IS NULL AND EXISTS (SELECT 1 FROM papers WHERE id = ?)`,
    args: [paperId, paperId, paperId, paperId, paperId, paperId],
  };
}

/**
 * Resolve legacy paper ids, citekeys, screening ids, or work_ids to their live `works.work_id`.
 * Returns an empty Map when `works` has not been migrated yet.
 */
export async function resolveWorkIds(queryFn, ids, { preferScreening = false } = {}) {
  const unique = [...new Set((ids ?? []).filter((id) => typeof id === "string" && id.length > 0))];
  const out = new Map();
  if (unique.length === 0 || !(await worksWritable(queryFn))) return out;

  const byWorkId = new Map();
  const byPaperId = new Map();
  const byCitekey = new Map();
  const byScreeningId = new Map();

  for (let i = 0; i < unique.length; i += 100) {
    const chunk = unique.slice(i, i + 100);
    const ph = chunk.map(() => "?").join(", ");
    const rows = await queryFn(
      `SELECT work_id, citekey, legacy_paper_id, legacy_screening_id
       FROM works
       WHERE retired_at IS NULL AND (
         work_id IN (${ph}) OR legacy_paper_id IN (${ph}) OR citekey IN (${ph}) OR legacy_screening_id IN (${ph})
       )
       ORDER BY work_id ASC`,
      [...chunk, ...chunk, ...chunk, ...chunk]
    );
    for (const r of rows) {
      const wid = String(r.work_id);
      byWorkId.set(wid, wid);
      if (r.legacy_paper_id && !byPaperId.has(String(r.legacy_paper_id))) byPaperId.set(String(r.legacy_paper_id), wid);
      if (r.citekey && !byCitekey.has(String(r.citekey))) byCitekey.set(String(r.citekey), wid);
      if (r.legacy_screening_id && !byScreeningId.has(String(r.legacy_screening_id))) {
        byScreeningId.set(String(r.legacy_screening_id), wid);
      }
    }
  }

  for (const id of unique) {
    const resolved = preferScreening
      ? byWorkId.get(id) ?? byScreeningId.get(id) ?? byPaperId.get(id) ?? byCitekey.get(id)
      : byWorkId.get(id) ?? byPaperId.get(id) ?? byCitekey.get(id) ?? byScreeningId.get(id);
    if (resolved) out.set(id, resolved);
  }
  return out;
}

