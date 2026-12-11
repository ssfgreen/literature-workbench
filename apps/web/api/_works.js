/**
 * The unified `works` table (filled by `lit db migrate-works` and kept in step by `lit db push`) as the
 * site's source of catalogue papers. Works are never deleted: a work whose paper or screening record is
 * gone is marked `retired_at`, so the live works mirror the legacy `papers` table.
 *
 * Until the database has been migrated (no `works` table, or no `retired_at` column), or while the live
 * paper works and `papers` disagree in number (a push whose works refresh failed, say), the site reads
 * `papers` as before.
 */

/** Whether `works` exists with `retired_at`, i.e. the site may write to it alongside `papers`. */
export async function worksWritable(queryFn) {
  const rows = await queryFn("SELECT 1 AS ok FROM pragma_table_info('works') WHERE name = 'retired_at'");
  return rows.length > 0;
}

/** Whether the site should read catalogue papers from `works`. */
export async function worksReadable(queryFn) {
  if (!(await worksWritable(queryFn))) return false;
  const [row] = await queryFn(
    `SELECT (SELECT count(*) FROM papers) AS papers,
            (SELECT count(*) FROM works WHERE legacy_paper_id IS NOT NULL AND retired_at IS NULL) AS works`
  );
  return Boolean(row) && Number(row.works) > 0 && Number(row.works) === Number(row.papers);
}

/** Keyset-pageable source of catalogue papers: `{ table, columns, where }` for `queryKeyset`. */
export function paperSource(fromWorks) {
  return fromWorks
    ? { table: "works", columns: "legacy_paper_id AS id, work_id, data", where: "legacy_paper_id IS NOT NULL AND retired_at IS NULL" }
    : { table: "papers", columns: "id, data", where: "" };
}

/**
 * The statement that copies a paper's new JSON onto its live work, run in the same batch right after
 * the `papers` UPDATE. It applies only if `papers` now holds exactly that JSON, so it follows the
 * conditional paper update (a paper changed in between is left alone in both tables).
 */
export function workDataUpdate(paperId, data, zoteroItemKey, zoteroPdfKey, now) {
  return {
    sql: `UPDATE works SET data = ?, zotero_item_key = ?, zotero_pdf_key = ?, updated_at = ?
          WHERE legacy_paper_id = ? AND retired_at IS NULL AND EXISTS (SELECT 1 FROM papers WHERE id = ? AND data = ?)`,
    args: [data, zoteroItemKey, zoteroPdfKey, now, paperId, paperId, data],
  };
}
