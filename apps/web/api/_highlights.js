// The owner's highlights from every place they are made in (an abstract, Zotero, a full text), read
// as one list. Read only. Used by /api/memory (the latest ones) and /api/own-feed (all of them).

const isMissing = (err) => /no such (table|column)/i.test(err instanceof Error ? err.message : String(err));
const textOrNull = (v) => (v === null || v === undefined || v === "" ? null : String(v));

/** The latest, for a list to write prompts from. */
const RECENT = { abstract: 200, zotero: 300, text: 100 };
/** Every one, within reason. */
export const ALL_HIGHLIGHTS = { abstract: 5000, zotero: 10000, text: 5000 };

const zotero = (limit, where) => `SELECT 'zotero' AS kind, attachment_key || '/' || key AS ref, paper_id, text AS quote, comment, colour_class AS colour,
          page_index + 1 AS page, date_modified AS at
     FROM zotero_annotations WHERE type IN ('highlight', 'underline') AND length(text) >= 12 ${where}
     ORDER BY date_modified DESC, key LIMIT ${limit}`;

// A query for each place, with one to fall back on. A highlight made on an abstract here and pushed to
// Zotero comes back as a Zotero row: it is listed once, as the abstract's. Without that table (or its
// zotero_key) there is nothing to leave out.
const queriesFor = (limits, made) => [
  // Without the title column (the highlights API adds it), no title.
  ["paper_title", "NULL"].map((title) => `SELECT 'abstract' AS kind, id AS ref, paper_id, quote, comment, colour, NULL AS page, updated_at AS at${made}, ${title} AS title
     FROM abstract_highlights WHERE deleted_at IS NULL ORDER BY updated_at DESC, id LIMIT ${limits.abstract}`),
  [
    zotero(limits.zotero, "AND key NOT IN (SELECT zotero_key FROM abstract_highlights WHERE zotero_key IS NOT NULL AND deleted_at IS NULL)"),
    zotero(limits.zotero, ""),
  ],
  [`SELECT 'text' AS kind, id AS ref, work_id AS paper_id, quote, comment, color AS colour, page, updated_at AS at${made}
     FROM paper_marks ORDER BY updated_at DESC, id LIMIT ${limits.text}`],
];

const out = (r, withMade) => ({
  kind: String(r.kind),
  ref: String(r.ref),
  paper_id: String(r.paper_id),
  quote: String(r.quote),
  comment: textOrNull(r.comment),
  colour: String(r.colour),
  page: r.page === null || r.page === undefined ? null : Number(r.page),
  when: String(r.at ?? ""),
  // Zotero's copy has only the time of the last change.
  ...(withMade ? { made: String(r.made ?? r.at ?? "") } : {}),
  ...(r.title ? { title: String(r.title) } : {}),
});

/** Titles from the screening log, by its record ids; none without that table. */
async function titlesOf(query, ids) {
  if (!ids.length) return new Map();
  try {
    const rows = await query(`SELECT id, title FROM screening_log WHERE title <> '' AND id IN (${ids.map(() => "?").join(", ")})`, ids);
    return new Map(rows.map((r) => [String(r.id), String(r.title)]));
  } catch (err) {
    if (isMissing(err)) return new Map();
    throw err;
  }
}

/** The highlights, newest first. `made: true` adds when each was made, where that is known. */
export async function readHighlights(query, limits = RECENT, { made = false } = {}) {
  const lists = await Promise.all(
    queriesFor(limits, made ? ", created_at AS made" : "").map(async (queries) => {
      for (const sql of queries) {
        try {
          return (await query(sql)).map((r) => out(r, made));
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
  const titles = await titlesOf(query, [...new Set(all.map((h) => h.paper_id))]);
  return all.map((h) => (titles.has(h.paper_id) ? { ...h, title: titles.get(h.paper_id) } : h));
}
