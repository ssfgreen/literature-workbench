// Vercel Serverless Function: /api/cited-paper
//
// What a reference in a paper's reference list is: its title, authors, venue, date and abstract, for the
// overlay that opens when a citation in the full text is tapped.
//
//   GET ?ref=<the entry as printed>  -> { ok, found: true, paper: { title, authors, year, date, venue, doi, url,
//                                         abstract, source, library_id, zotero_item_key, zotero_pdf_key,
//                                         highlight_id, adding, late } }
//                                     | { ok, found: false }
//                                       (`partial: true` when a service failed and the abstract may be there, or the
//                                        database did, and it may be in the library or on its way;
//                                        503 when nothing was found and a service failed)
//
// Looked up in the owner's own records first (papers, then screened works), then by the entry's DOI or
// arXiv id, then by its words, in Crossref, OpenAlex, arXiv and Semantic Scholar. Whatever is found must
// be named by the entry (its title, and its first author or year), so a near miss is answered as not
// found rather than shown as the wrong paper. Only the entry's own text goes to those services.
// Nothing is stored by a GET. `highlight_id` is what the highlights on the abstract are kept under: the
// record's own id, or one made from the work (packages/core/src/citedWork.ts). `adding`: it is on its way in;
// `late`: for so long that the workflow must have failed, and it can be sent again. Never cached, as all of this
// changes when the library does.
//
//   POST { ref, paper }              -> { ok, library_id } it is in the library already
//                                     | { ok, adding: true, started, error? }
//
// Adds the work to the library the way Screening does: a screening record (unless it has one) with the
// owner's Include on it, and then the apply workflow, which makes the catalogue paper. `started: false`:
// saved, but the workflow could not be started, so it joins at the next Apply in Screening. Safe to
// repeat. Gated by the optional SYNC_PASSCODE, like the other writes.

import { cleanAbstract } from "@lit-workbench/core/dist/abstractPolicy.js";
import { CITED_RUN_PREFIX, citedWorkId } from "@lit-workbench/core/dist/citedWork.js";
import { firstSurname, surnameMatches, titleTokens } from "@lit-workbench/core/dist/match.js";
import { normalizeArxivId, normalizeDoi } from "@lit-workbench/core/dist/normalize.js";
import { workIdentityKeys } from "@lit-workbench/core/dist/zoteroLink.js";
import { dbConfigured, parseBody, passcodeOk, query, writeBatch } from "../_db.js";
import { parseJsonSafe } from "../_http.js";
import { liveWorksOnly } from "../_works.js";
import { decisionStatements, startApply } from "./screening.js";

export const MAX_REF = 1500;
const TIMEOUT_MS = 7000;
/** For the whole answer: well inside the browser's own 40 seconds. */
const BUDGET_MS = 25_000;

/** An apply run takes a few minutes: an Include still open after this was not taken. */
const LATE_MS = 15 * 60_000;

const text = (v) => (typeof v === "string" && v.trim() ? v.trim() : null);
const decode = (s) =>
  s
    .replace(/<[^>]+>/g, "")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#0?39;|&apos;/g, "'")
    .replace(/&amp;/g, "&")
    .replace(/\s+/g, " ")
    .trim();

/** Characters a title and the entry quoting it may differ in: left out on both sides before comparing. */
const LOOSE = [" ", ":", "-", ",", ".", "?", "!", "'", "’", "‘", '"', "“", "”", "‐", "–", "—", "/", "(", ")", "&", ";"];
const loosen = (s) => LOOSE.reduce((t, c) => t.split(c).join(""), s.toLowerCase());
const SQL_LOOSE_TITLE = LOOSE.reduce((sql, c) => `replace(${sql}, '${c === "'" ? "''" : c}', '')`, "lower(title)");

/** The DOIs an entry may hold: as printed, and joined to the next word where a line break cut it. */
export function doisIn(ref) {
  const out = [];
  for (const m of ref.matchAll(/10\.\d{4,9}\/\S+/g)) {
    const rest = ref.slice(m.index + m[0].length).match(/^\s(\S+)/)?.[1];
    const cut = rest && /[./_-]$|\d$/.test(m[0]) && /^[\w.()/-]*\d[\w.()/-]*$/.test(rest) ? m[0] + rest : null;
    for (const d of [m[0], cut]) {
      const n = d && normalizeDoi(d);
      if (n && !out.includes(n)) out.push(n);
    }
  }
  return out.slice(0, 3);
}

/** An arXiv id named as one: "arXiv:2410.09024", "arXiv preprint arXiv:...", "arxiv.org/abs/...". */
export function arxivIn(ref) {
  const m = /arxiv[^\d]{0,24}(\d{4}\.)\s?(\d{4,5})(?!\d)/i.exec(ref);
  return m ? (normalizeArxivId(`arXiv:${m[1]}${m[2]}`) ?? null) : null;
}

const words = (s) =>
  s
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase();

/** The title stands in the entry as a title: after a full stop, a year or a quote mark, and ended by one. */
function standsAsTitle(ref, title) {
  const toks = words(title).match(/[a-z0-9]+/g);
  return !!toks && new RegExp(`(?:^|[.)?!"“”'‘’,]\\s*|\\b(?:19|20)\\d\\d[a-z]?\\s+)${toks.join("[^a-z0-9]+")}\\s*(?:[.?!:,;"”’(]|$)`).test(words(ref));
}

/** Nine in ten of the title's words, close together in the entry: a spelling or a hyphen differs, not the paper. */
function nearlyQuotes(ref, tokens) {
  const said = titleTokens(ref);
  const room = Math.ceil(tokens.length * 1.25);
  for (let i = 0; i < said.length; i++) {
    const near = new Set(said.slice(i, i + room));
    if (tokens.filter((t) => near.has(t)).length >= tokens.length * 0.9) return true;
  }
  return false;
}

/** Whether an entry names this paper. `byId`: it was found by an id in the entry, so its title may differ a little. */
export function namedBy(ref, paper, byId = false) {
  const tokens = [...new Set(titleTokens(paper.title))];
  if (!tokens.length) return false;
  // A record with no authors may have them as its title (a broken one): it must be where the title is.
  if (!paper.authors?.length) {
    const [guess, title] = [loosen(titleGuess(ref)), loosen(paper.title)];
    if (!guess || !(guess.startsWith(title) || title.startsWith(guess))) return false;
  }
  const whole = loosen(ref).includes(loosen(paper.title));
  if (byId) {
    // Papers print wrong DOIs: the title still has to be the one printed, give or take a subtitle.
    const have = new Set(titleTokens(ref));
    const main = loosen(paper.title.split(/[:?]\s/)[0]);
    return whole || (main.length >= 10 && loosen(ref).includes(main)) || tokens.filter((t) => have.has(t)).length >= tokens.length * 0.75;
  }
  if (!whole && (tokens.length < 4 || !nearlyQuotes(ref, tokens))) return false;
  const years = [...ref.matchAll(/\b(?:19|20)\d\d(?!\d)/g)].map((m) => Number(m[0]));
  const yearFits = !paper.year || !years.length || years.some((y) => Math.abs(y - paper.year) <= 2);
  const surname = firstSurname(paper.authors);
  const authorFits = surname ? surnameMatches(surname, [ref.slice(0, 400).replace(/[,;]/g, " ")]) || loosen(ref.slice(0, 400)).includes(loosen(surname)) : null;
  if (authorFits === null) return yearFits && whole && tokens.length >= 4;
  if (!authorFits) return false;
  // A short title ("Trust") can be a phrase of a longer one, and a book is cited by any of its editions.
  return yearFits && tokens.length >= 4 ? true : standsAsTitle(ref, paper.title);
}

// --- The owner's own records ---------------------------------------------------------------------

function fromRow(row, library) {
  const d = parseJsonSafe(row.data, {}) ?? {};
  const title = text(d.title) ?? text(row.title);
  if (!title) return null;
  const doi = normalizeDoi(d.doi) ?? null;
  return {
    title,
    authors: Array.isArray(d.authors) ? d.authors.filter((a) => typeof a === "string") : [],
    year: Number(d.year ?? row.year) || null,
    date: null,
    venue: text(d.venue) ?? text(row.venue),
    doi,
    url: text(d.url),
    abstract: cleanAbstract(d.abstract) ?? null,
    source: library ? "library" : "screening",
    library_id: library ? String(row.id) : null,
    zotero_item_key: text(d.zotero_item_key),
    zotero_pdf_key: d.zotero_pdf_synced === false ? null : text(d.zotero_pdf_key),
    screening_id: library ? null : text(row.screening_id),
    [ARXIV]: text(d.arxiv_id),
  };
}

/** Two records of one work: they share a DOI or arXiv id, or are titled alike. */
const identity = (p) => workIdentityKeys({ doi: p.doi, arxiv_id: p[ARXIV] });
const sameWork = (a, b) => loosen(a.title) === loosen(b.title) || identity(a).some((k) => identity(b).includes(k));
/** A record's arXiv id, for `sameWork` only: it is not part of the answer. */
const ARXIV = Symbol("arxiv_id");

/** Gives a record with no Zotero item the item of another record of the same work. */
const withLinkOf = (p, twin) => (p.zotero_item_key || !twin?.zotero_item_key || !sameWork(p, twin) ? p : { ...p, zotero_item_key: twin.zotero_item_key, zotero_pdf_key: twin.zotero_pdf_key });

/**
 * Of the records an entry names, the one to show: the first, as the rows come (the longest title named is the
 * paper itself, not a shorter one inside it). Where it has no Zotero item and another record of the same work
 * has, it is shown with that item: which record is shown never depends on Zotero.
 */
function pick(ref, rows, library, ids) {
  const named = rows.map((row) => fromRow(row, library)).filter((p) => p && namedBy(ref, p, !!p.doi && ids.includes(p.doi)));
  return named.length ? withLinkOf(named[0], named.find((p) => p.zotero_item_key && sameWork(p, named[0]))) : null;
}

/**
 * The record of the work an entry gives a DOI or arXiv id for, through the identifier index: a lookup by key,
 * where the search below reads every record. Null when the index has none, or is not there.
 */
async function byIdentifier(deps, ref, ids, arxiv) {
  if (!ids.length) return null;
  let works;
  try {
    works = await deps.query(
      `SELECT w.work_id AS id, w.legacy_paper_id AS paper_id, w.legacy_screening_id AS screening_id, w.title, w.year, w.venue, w.data
         FROM work_identifiers i JOIN works w ON w.work_id = i.work_id
        WHERE ((i.scheme = 'doi' AND i.value IN (${ids.map(() => "?").join(", ")})) OR (i.scheme = 'arxiv' AND i.value = ?))${await liveWorksOnly(deps.query)}`,
      [...ids, arxiv ?? ""],
    );
  } catch (err) {
    if (/no such (table|column)/i.test(err instanceof Error ? err.message : String(err))) return null;
    throw err;
  }
  const inLibrary = works.filter((w) => w.paper_id).map((w) => String(w.paper_id));
  if (inLibrary.length) {
    const rows = await deps.query(`SELECT id, title, year, venue, data FROM papers WHERE id IN (${inLibrary.map(() => "?").join(", ")})`, inLibrary);
    const paper = pick(ref, rows, true, ids);
    if (paper) return paper;
  }
  return pick(ref, works.filter((w) => !w.paper_id), false, ids);
}

async function inRecords(deps, ref, dois, arxiv) {
  const loose = loosen(ref);
  const arxivDoi = arxiv ? `10.48550/arxiv.${arxiv}` : null;
  const ids = [...dois, ...(arxivDoi ? [arxivDoi] : [])];
  // A paper in the library is the answer. A screening record is kept for after the library has been searched by
  // title: a reference may give a preprint's arXiv id while the library holds the published paper.
  const known = await byIdentifier(deps, ref, ids, arxiv);
  if (known?.library_id) return known;
  const slots = ids.map(() => "?").join(", ") || "NULL";
  for (const [table, columns, library] of [
    ["papers", "id", true],
    ["works", "work_id AS id, legacy_screening_id AS screening_id", false],
  ]) {
    if (!library && known) return known;
    let rows;
    try {
      rows = await deps.query(
        `SELECT ${columns}, title, year, venue, data FROM ${table}
          WHERE (lower(json_extract(data, '$.doi')) IN (${slots})
             OR (length(title) >= 12 AND instr(?, ${SQL_LOOSE_TITLE}) > 0))${library ? "" : await liveWorksOnly(deps.query)}
          ORDER BY length(title) DESC LIMIT 8`,
        [...ids, loose],
      );
    } catch (err) {
      if (/no such table/i.test(err instanceof Error ? err.message : String(err))) continue;
      throw err;
    }
    const p = pick(ref, rows, library, ids);
    if (p) return known ? withLinkOf(p, known) : p;
  }
  return known;
}

// --- The open indexes ----------------------------------------------------------------------------

/** Full date when the index has the day or month ("2024-05-11", "2024-05"), else null. */
const dateOf = (parts) => (Array.isArray(parts) && parts.length > 1 ? parts.map((n) => String(n).padStart(2, "0")).join("-") : null);

export function fromCrossref(m) {
  const main = text(m?.title?.[0]);
  if (!main) return null;
  const title = decode(main);
  const sub = text(m.subtitle?.[0]);
  const parts = m.issued?.["date-parts"]?.[0] ?? m.published?.["date-parts"]?.[0];
  const doi = normalizeDoi(m.DOI) ?? null;
  return {
    title: sub && !title.toLowerCase().includes(decode(sub).toLowerCase()) ? `${title}: ${decode(sub)}` : title,
    // An edited book has editors and no authors.
    authors: (m.author?.length ? m.author : (m.editor ?? [])).map((a) => a.name ?? [a.given, a.family].filter(Boolean).join(" ")).filter(Boolean),
    year: Number(parts?.[0]) || null,
    date: dateOf(parts),
    venue: m["container-title"]?.[0] ? decode(m["container-title"][0]) : text(m.publisher),
    doi,
    url: doi ? `https://doi.org/${doi}` : text(m.URL),
    abstract: cleanAbstract(m.abstract) ?? null,
    source: "crossref",
    library_id: null,
  };
}

export function fromOpenAlex(w) {
  const title = text(w?.title);
  if (!title) return null;
  const words = [];
  for (const [word, at] of Object.entries(w.abstract_inverted_index ?? {})) for (const i of at) words[i] = word;
  const doi = normalizeDoi(w.doi) ?? null;
  return {
    title: decode(title),
    authors: (w.authorships ?? []).map((a) => a.author?.display_name).filter(Boolean),
    year: Number(w.publication_year) || null,
    date: text(w.publication_date),
    venue: text(w.primary_location?.source?.display_name),
    doi,
    url: doi ? `https://doi.org/${doi}` : text(w.primary_location?.landing_page_url),
    abstract: cleanAbstract(words.filter(Boolean).join(" ")) ?? null,
    source: "openalex",
    library_id: null,
  };
}

export function fromArxiv(xml) {
  const entry = /<entry>([\s\S]*?)<\/entry>/.exec(xml)?.[1];
  const tag = (name) => (entry ? text(new RegExp(`<${name}>([\\s\\S]*?)</${name}>`).exec(entry)?.[1]) : null);
  const title = tag("title");
  if (!title || title === "Error") return null;
  const id = normalizeArxivId(tag("id"));
  const date = tag("published")?.slice(0, 10) ?? null;
  return {
    title: decode(title),
    authors: [...entry.matchAll(/<name>([\s\S]*?)<\/name>/g)].map((m) => decode(m[1])),
    year: Number(date?.slice(0, 4)) || null,
    date,
    venue: "arXiv",
    doi: id ? `10.48550/arxiv.${id}` : null,
    url: id ? `https://arxiv.org/abs/${id}` : null,
    abstract: cleanAbstract(tag("summary")) ?? null,
    source: "arxiv",
    library_id: null,
  };
}

/** The entry without links and numbers that only get in the way of a word search. */
const searchWords = (ref) =>
  ref
    .replace(/https?:\s?\/\/\S+|(?:doi:\s*)?10\.\d{4,9}\/\S+|\burl\b/gi, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 400);

/** "Dewey, J. ", "Gaver, W., Boucher, A. & ": authors with their initials, before a title. */
const INITIALLED = /^(?:(?:and\s|&\s)?\p{Lu}[\p{L}'’-]+,\s?(?:\p{Lu}(?:\.|(?=,|\s&))[\s-]?){1,3}(?:,\s?|\s?&\s?|\s?and\s)?)+/u;

/** The part of an entry most likely to be its title: what follows the authors' year, or else the authors. */
export function titleGuess(ref) {
  const clean = searchWords(ref);
  const sentence = (s) => s.trim().split(/(?<=[\p{Ll}\d)?!]{2})\.\s+|(?<=[\p{Ll}]{2}[?!])\s+/u)[0].replace(/^[\s.,"“]+|[\s.,"”]+$/g, "");
  const dated = /(?:[.)]\s+|\()(?:19|20)\d\d[a-z]?\)?[.,]\s+(.{8,})/.exec(clean);
  if (dated && dated.index < clean.length * 0.7) return sentence(dated[1]);
  const named = clean.replace(INITIALLED, "");
  if (named !== clean) return sentence(named);
  // "Erving Goffman. On face-work: ...", "Gemini Team, Petko Georgiev, et al. Gemini 1.5: ...".
  const rest = clean.split(/(?<=[\p{Ll}]{2})\.\s+/u);
  return sentence(rest[1] ?? rest[0] ?? "");
}

/** The indexes, for one request: they share its time, and it knows afterwards whether one of them failed. */
function indexes(deps, until) {
  let failed = false;
  /** A service's answer, or null when it is down, slow or has nothing: the others may still know. */
  async function get(url, kind = "json", headers = {}) {
    const left = () => Math.min(TIMEOUT_MS, until - Date.now());
    if (left() <= 0) {
      failed = true;
      return null;
    }
    const ask = () => deps.fetch(url, { headers: { Accept: kind === "json" ? "application/json" : "*/*", ...headers }, signal: AbortSignal.timeout(Math.max(1, left())) });
    try {
      let r = await ask();
      if (r.status === 429) {
        await new Promise((go) => setTimeout(go, 700));
        r = await ask();
      }
      if (r.status === 429 || r.status >= 500) failed = true;
      return r.ok ? await r[kind]() : null;
    } catch {
      failed = true;
      return null;
    }
  }
  const crossrefDoi = async (doi) => fromCrossref((await get(`https://api.crossref.org/works/${encodeURIComponent(doi)}`))?.message);
  const openAlexDoi = async (doi) => fromOpenAlex(await get(`https://api.openalex.org/works/https://doi.org/${encodeURIComponent(doi)}`));
  const arxivPaper = async (id) => {
    const xml = await get(`https://export.arxiv.org/api/query?id_list=${encodeURIComponent(id)}&max_results=1`, "text");
    return xml ? fromArxiv(xml) : null;
  };
  const crossrefWords = async (ref) =>
    ((await get(`https://api.crossref.org/works?rows=4&query.bibliographic=${encodeURIComponent(searchWords(ref))}`))?.message?.items ?? []).map(fromCrossref);
  const openAlexWords = async (ref) => {
    const title = titleGuess(ref);
    if (!title) return [];
    const q = title.replace(/[,:|!?*"()]/g, " ").replace(/\s+/g, " ").trim();
    return ((await get(`https://api.openalex.org/works?per-page=5&filter=title.search:${encodeURIComponent(q)}`))?.results ?? []).map(fromOpenAlex);
  };
  const semanticScholar = async (doi) => {
    const key = process.env.SEMANTIC_SCHOLAR_API_KEY;
    const id = /^10\.48550\/arxiv\.(.+)$/i.exec(doi);
    const d = await get(`https://api.semanticscholar.org/graph/v1/paper/${id ? `ARXIV:${id[1]}` : `DOI:${encodeURIComponent(doi)}`}?fields=abstract`, "json", key ? { "x-api-key": key } : {});
    return cleanAbstract(d?.abstract) ?? null;
  };

  async function byId(ref, dois, arxiv) {
    for (const doi of dois) {
      if (/^10\.48550\/arxiv\./i.test(doi)) continue;
      const [cr, oa] = await Promise.all([crossrefDoi(doi), openAlexDoi(doi)]);
      const hit = [cr, oa].find((p) => p && namedBy(ref, p, true));
      if (hit) return { ...hit, authors: hit.authors.length ? hit.authors : (oa?.authors ?? []), abstract: hit.abstract ?? oa?.abstract ?? null, date: hit.date ?? oa?.date ?? null, venue: hit.venue ?? oa?.venue ?? null };
    }
    const ax = arxiv ? await arxivPaper(arxiv) : null;
    if (ax && namedBy(ref, ax, true)) return ax;
    return null;
  }

  async function byWords(ref) {
    const [cr, oa] = await Promise.all([crossrefWords(ref), openAlexWords(ref)]);
    const fits = [...cr, ...oa].filter((p) => p && namedBy(ref, p));
    // The longest title named is the paper itself, not a shorter one inside it; then one with an abstract.
    const near = (p) => Number(!!p.year && ref.includes(String(p.year)));
    fits.sort((a, b) => titleTokens(b.title).length - titleTokens(a.title).length || near(b) - near(a) || Number(!!b.abstract) - Number(!!a.abstract));
    const hit = fits[0];
    if (!hit) return null;
    const twins = fits.filter((p) => loosen(p.title) === loosen(hit.title));
    return { ...hit, authors: hit.authors.length ? hit.authors : (twins.find((p) => p.authors.length)?.authors ?? []), abstract: hit.abstract ?? twins.find((p) => p.abstract)?.abstract ?? null };
  }

  return { byId, byWords, openAlexDoi, semanticScholar, failed: () => failed };
}

const within = (promise, ms) => {
  let timer;
  const late = new Promise((_, no) => (timer = setTimeout(() => no(new Error("The database took too long.")), ms)));
  return Promise.race([promise, late]).finally(() => clearTimeout(timer));
};

// --- Adding to the library -----------------------------------------------------------------------

/** The details of a work as the overlay sends them back, checked; null when they are not usable. */
export function cleanPaper(raw) {
  const title = text(raw?.title);
  if (!title || title.length > 500) return null;
  const short = (v, max) => text(v)?.slice(0, max) ?? null;
  const year = Number.isInteger(raw.year) && raw.year > 0 && raw.year <= new Date().getUTCFullYear() + 2 ? raw.year : null;
  const url = short(raw.url, 1000);
  return {
    title,
    authors: Array.isArray(raw.authors) ? raw.authors.map((a) => short(a, 200)).filter(Boolean).slice(0, 200) : [],
    year,
    venue: short(raw.venue, 300),
    doi: normalizeDoi(text(raw.doi) ?? undefined) ?? null,
    url: url && /^https?:\/\//i.test(url) ? url : null,
    abstract: cleanAbstract(typeof raw.abstract === "string" ? raw.abstract.slice(0, 20_000) : null) ?? null,
  };
}

/** The screening record of a work found in a reference list, and the day's run it belongs to. */
function newRecord(id, paper, today) {
  const runId = `${CITED_RUN_PREFIX}${today.replace(/-/g, "")}`;
  const arxiv = /^10\.48550\/arxiv\.(.+)$/i.exec(paper.doi ?? "")?.[1];
  const filled = Object.fromEntries(Object.entries(paper).filter(([, v]) => v !== null));
  const record = {
    id,
    ...filled,
    ...(arxiv ? { arxiv_id: arxiv } : {}),
    source: "CITED",
    query: "Reference lists of papers being read",
    hit_count: 1,
    run_id: runId,
    stage: "title_abstract",
    decision: "maybe",
    rationale: "Added to the library from a reference list while reading.",
    decided_by: "agent_draft",
    date: today,
  };
  const run = {
    id: runId,
    date: today,
    channel: "citation_snowball",
    source: "Reference lists",
    query: "Works added to the library one at a time from the reference lists of papers being read",
    records_returned: 0,
    duplicates_removed: 0,
    new_records_added: 0,
  };
  const count = "(SELECT COUNT(*) FROM screening_log WHERE run_id = ?)";
  return [
    { sql: "INSERT INTO search_runs (id, date, channel, source, query, data) VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT(id) DO NOTHING", args: [run.id, run.date, run.channel, run.source, run.query, JSON.stringify(run)] },
    {
      sql: `INSERT INTO screening_log (id, run_id, stage, decision, decided_by, date, title, doi, has_abstract, data)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(id) DO NOTHING`,
      args: [id, runId, record.stage, record.decision, record.decided_by, today, paper.title, paper.doi, paper.abstract ? 1 : 0, JSON.stringify(record)],
    },
    { sql: `UPDATE search_runs SET data = json_set(data, '$.records_returned', ${count}, '$.new_records_added', ${count}) WHERE id = ?`, args: [runId, runId, runId] },
  ];
}

/** When the owner's Include on this record was made, while it waits for the apply workflow; else null. */
async function beingAdded(deps, id) {
  try {
    const [row] = await deps.query("SELECT decided_at FROM screening_decisions WHERE id = ? AND decision = 'include' AND applied_at IS NULL", [id]);
    return row ? String(row.decided_at) : null;
  } catch (err) {
    // No decisions yet. Any other failure leaves it unknown, which is for the caller to say.
    if (/no such table/i.test(err instanceof Error ? err.message : String(err))) return null;
    throw err;
  }
}

const REAL = { dbConfigured, query, writeBatch, passcodeOk, startApply, fetch: (...a) => fetch(...a) };

async function add(deps, req, res) {
  let body;
  try {
    body = parseBody(req);
  } catch {
    return res.status(400).json({ ok: false, error: "The request body is not valid JSON." });
  }
  if (!deps.passcodeOk(req, res, "add a paper to the library")) return;
  const ref = cleanRef(body.ref);
  const paper = cleanPaper(body.paper);
  if (!ref || !paper || !namedBy(ref, paper, true)) return res.status(400).json({ ok: false, error: "Pass ref, the reference as printed, and paper, the details found for it." });
  if (!deps.dbConfigured()) return res.status(503).json({ ok: false, error: "The library's database is not set up on this deployment." });
  try {
    const own = await inRecords(deps, ref, [...new Set([...(paper.doi ? [paper.doi] : []), ...doisIn(ref)])], arxivIn(ref));
    if (own?.library_id) return res.status(200).json({ ok: true, library_id: own.library_id });
    const id = own?.screening_id ?? citedWorkId(paper);
    const now = new Date().toISOString();
    if (await beingAdded(deps, id)) {
      // Sent again: it is late only when this run has had its time too.
      await deps.writeBatch([{ sql: "UPDATE screening_decisions SET decided_at = ? WHERE id = ? AND decision = 'include' AND applied_at IS NULL", args: [now, id] }]);
    } else {
      const screened = own?.screening_id && (await deps.query("SELECT 1 AS yes FROM screening_log WHERE id = ?", [id])).length > 0;
      const record = screened
        ? // Apply takes no decision on a record that was set aside for want of an abstract: the owner has decided without.
          [
            { sql: "UPDATE screening_log SET decision = 'maybe', data = json_set(data, '$.decision', 'maybe') WHERE id = ? AND decision = 'needs_abstract'", args: [id] },
            // The abstract that was shown, and perhaps highlighted, goes with it where the record has none.
            ...(paper.abstract && !own.abstract ? [{ sql: "UPDATE screening_log SET has_abstract = 1, data = json_set(data, '$.abstract', ?) WHERE id = ? AND has_abstract = 0", args: [paper.abstract, id] }] : []),
            // So do the details it lacks, or the library would have a paper by nobody.
            ...["authors", "year", "venue"]
              .filter((k) => (Array.isArray(paper[k]) ? paper[k].length && !own[k].length : paper[k] && !own[k]))
              .map((k) => ({ sql: `UPDATE screening_log SET data = json_set(data, '$.${k}', json(?)) WHERE id = ?`, args: [JSON.stringify(paper[k]), id] })),
          ]
        : newRecord(id, paper, now.slice(0, 10));
      await deps.writeBatch([...record, ...(await decisionStatements(deps.query, [{ id, decision: "include", decided_at: now }]))]);
    }
    // Also when it was saved before: a run that failed, or never started, is started again.
    const run = await deps.startApply().catch((err) => ({ status: 502, body: { error: err instanceof Error ? err.message : String(err) } }));
    return res.status(200).json({ ok: true, adding: true, started: run.status === 200, ...(run.status === 200 ? {} : { error: run.body.error }) });
  } catch (err) {
    return res.status(500).json({ ok: false, error: err instanceof Error ? err.message : String(err) });
  }
}

/** The entry as printed, in one line; null when it is too short or too long to be one. */
function cleanRef(raw) {
  const ref = typeof raw === "string" ? raw.replace(/\s+/g, " ").trim() : "";
  return ref.length < 12 || ref.length > MAX_REF ? null : ref;
}

/** The handler, with its database and network calls passed in so that tests can answer them. */
export function createCitedPaperHandler(given = {}) {
  const deps = { ...REAL, ...given };
  return async function handler(req, res) {
    res.setHeader("Cache-Control", "no-store");
    if (req.method === "POST") return add(deps, req, res);
    if (req.method !== "GET") {
      res.setHeader("Allow", "GET, POST");
      return res.status(405).json({ ok: false, error: "GET or POST only." });
    }
    const ref = cleanRef(req.query?.ref);
    if (!ref) return res.status(400).json({ ok: false, error: `Pass ref, the reference as printed (12 to ${MAX_REF} characters).` });
    const { byId, byWords, openAlexDoi, semanticScholar, failed } = indexes(deps, Date.now() + BUDGET_MS);
    try {
      const dois = doisIn(ref);
      const arxiv = arxivIn(ref) ?? normalizeArxivId(dois.find((d) => /^10\.48550\//.test(d))) ?? null;
      // A database that cannot be reached is not a reason to show nothing.
      let unread = false;
      const notRead = () => {
        unread = true;
        return null;
      };
      const own = deps.dbConfigured() ? await within(inRecords(deps, ref, dois, arxiv), TIMEOUT_MS).catch(notRead) : null;
      let paper = own;
      // A page saved to Zotero from the web often has neither abstract nor authors: the indexes fill what is missing.
      if (!own?.abstract || !own.authors.length) {
        const ids = own?.doi && !dois.includes(own.doi) ? [own.doi, ...dois] : dois;
        const found = (await byId(ref, ids, arxiv)) ?? (await byWords(ref));
        paper = own
          ? { ...own, authors: own.authors.length ? own.authors : (found?.authors ?? []), year: own.year ?? found?.year ?? null, abstract: own.abstract ?? found?.abstract ?? null, date: found?.date ?? null, venue: own.venue ?? found?.venue ?? null, doi: own.doi ?? found?.doi ?? null, url: own.url ?? found?.url ?? null }
          : found;
        if (paper?.doi && !(paper.abstract && paper.authors.length)) {
          const same = await openAlexDoi(paper.doi);
          if (!paper.authors.length) paper.authors = same?.authors ?? [];
          paper.abstract ??= same?.abstract ?? (await semanticScholar(paper.doi));
        }
      }
      // A service that failed may have had it: that is not "no such paper", nor "no abstract" for good.
      if (!paper && failed()) return res.status(503).json({ ok: false, error: "The paper indexes could not be reached." });
      if (paper) {
        const { screening_id, ...shown } = paper;
        const highlight_id = paper.library_id ?? screening_id ?? citedWorkId(paper);
        const adding = !paper.library_id && deps.dbConfigured() && (await within(beingAdded(deps, highlight_id), TIMEOUT_MS).catch(notRead));
        const late = adding && Date.now() - Date.parse(adding) > LATE_MS;
        paper = { ...shown, zotero_item_key: paper.zotero_item_key ?? null, zotero_pdf_key: paper.zotero_pdf_key ?? null, highlight_id, ...(adding ? { adding: true, ...(late ? { late } : {}) } : {}) };
      }
      if (paper && (unread || ((!paper.abstract || !paper.authors.length) && failed()))) return res.status(200).json({ ok: true, found: true, partial: true, paper });
      return res.status(200).json(paper ? { ok: true, found: true, paper } : { ok: true, found: false });
    } catch (err) {
      return res.status(502).json({ ok: false, error: err instanceof Error ? err.message : String(err) });
    }
  };
}

export default createCitedPaperHandler();
