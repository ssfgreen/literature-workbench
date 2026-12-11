// The Evidence Table: one row per paper, one column per extraction facet that the corpus defines in
// lit.config.yaml under `extraction.facets`. Domain agnostic: the corpus chooses its own columns
// (population, setting, method, duration, outcome...) and where each one lives in an extraction's
// `facets` object. Pure, so the CLI, the viewer and its API share one reading of the schema.
//
//   extraction:
//     facets:
//       - key: design                 # column id (letters, digits, _ and -)
//         label: Study design         # column heading (defaults to the key)
//         path: study_design          # dotted path inside the extraction's `facets` (defaults to the key)
//         values: [rct, quasi_experiment, survey]   # optional: the allowed values, offered as filters
//         description: How the study was run
//
// Every value in the table is an unreviewed agent draft. Nothing here judges a paper.

/** One facet as lit.config.yaml writes it, and as `lit config push` sends it to the viewer. */
export interface EvidenceFacetConfig {
  key: string;
  label?: string;
  path?: string;
  values?: string[];
  description?: string;
}

export interface EvidenceFacet {
  key: string;
  label: string;
  /** Path inside the extraction's `facets` object, already split on dots. */
  path: string[];
  /** The allowed values, when the corpus lists them. A value outside this list is still shown. */
  values?: string[];
  description?: string;
}

export const FACET_KEY_PATTERN = /^[A-Za-z][\w-]{0,63}$/;
const PATH_PATTERN = /^[A-Za-z_][\w-]*(?:\.[A-Za-z_][\w-]*)*$/;
export const MAX_EVIDENCE_FACETS = 40;
/** Keys a facet may not take: the table's own columns, and names every JavaScript object already has. */
const RESERVED_KEYS = new Set(["title", "year", "paper_id", ...Object.getOwnPropertyNames(Object.prototype)]);
const keyOk = (k: unknown): k is string => typeof k === "string" && FACET_KEY_PATTERN.test(k) && !RESERVED_KEYS.has(k);

const isObject = (v: unknown): v is Record<string, unknown> => Boolean(v) && typeof v === "object" && !Array.isArray(v);

/**
 * Check `extraction.facets` strictly, as `lit` loads lit.config.yaml: returns a message for the first
 * problem, or null when the list is valid.
 */
export function evidenceFacetsProblem(raw: unknown, ctx = "extraction.facets"): string | null {
  if (!Array.isArray(raw)) return `${ctx} must be a list`;
  if (raw.length > MAX_EVIDENCE_FACETS) return `${ctx} may define at most ${MAX_EVIDENCE_FACETS} facets`;
  const seen = new Set<string>();
  for (let i = 0; i < raw.length; i++) {
    const f = raw[i];
    const at = `${ctx}[${i}]`;
    if (!isObject(f)) return `${at} must be an object with a key`;
    if (typeof f.key !== "string" || !FACET_KEY_PATTERN.test(f.key)) {
      return `${at}.key must start with a letter and use only letters, digits, _ and - (at most 64 characters)`;
    }
    if (RESERVED_KEYS.has(f.key)) return `${at}.key "${f.key}" is reserved; choose another key (path can still point at "${f.key}")`;
    if (seen.has(f.key)) return `${at}.key "${f.key}" is defined twice`;
    seen.add(f.key);
    for (const k of ["label", "description"]) {
      if (f[k] !== undefined && typeof f[k] !== "string") return `${at}.${k} must be a string`;
    }
    if (f.path !== undefined && (typeof f.path !== "string" || !PATH_PATTERN.test(f.path))) {
      return `${at}.path must be a dotted path such as "task.type"`;
    }
    if (f.values !== undefined) {
      if (!Array.isArray(f.values) || f.values.some((v) => typeof v !== "string" || !v.trim())) {
        return `${at}.values must be a list of non-empty strings`;
      }
    }
  }
  return null;
}

/**
 * Read facet definitions leniently (the viewer and its API): entries that do not make sense are
 * dropped, not fatal, so one bad entry never hides the table.
 */
export function normalizeEvidenceFacets(raw: unknown): EvidenceFacet[] {
  if (!Array.isArray(raw)) return [];
  const out: EvidenceFacet[] = [];
  const seen = new Set<string>();
  for (const f of raw) {
    if (out.length >= MAX_EVIDENCE_FACETS) break;
    if (!isObject(f) || !keyOk(f.key) || seen.has(f.key)) continue;
    seen.add(f.key);
    const path = typeof f.path === "string" && PATH_PATTERN.test(f.path) ? f.path.split(".") : [f.key];
    const facet: EvidenceFacet = {
      key: f.key,
      label: typeof f.label === "string" && f.label.trim() ? f.label.trim() : f.key,
      path,
    };
    if (Array.isArray(f.values)) {
      const values = [...new Set(f.values.filter((v): v is string => typeof v === "string").map((v) => v.trim()).filter(Boolean))];
      if (values.length) facet.values = values;
    }
    if (typeof f.description === "string" && f.description.trim()) facet.description = f.description.trim();
    out.push(facet);
  }
  return out;
}

/** The facets in their config form, cleaned: what `lit config push` stores and the viewer keeps. */
export function evidenceFacetConfigs(raw: unknown): EvidenceFacetConfig[] {
  return normalizeEvidenceFacets(raw).map((f) => ({
    key: f.key,
    label: f.label,
    path: f.path.join("."),
    ...(f.values ? { values: f.values } : {}),
    ...(f.description ? { description: f.description } : {}),
  }));
}

/** Turn one value found in an extraction into the text values of a cell. */
function cellValues(v: unknown): string[] {
  if (v === null || v === undefined) return [];
  // "(none)" is how the table writes an empty cell, so a literal "(none)" counts as empty too.
  if (typeof v === "string") return v.trim() && v.trim() !== NO_VALUE ? [v.trim()] : [];
  if (typeof v === "number") return Number.isFinite(v) ? [String(v)] : [];
  if (typeof v === "boolean") return [v ? "yes" : "no"];
  if (Array.isArray(v)) return [...new Set(v.flatMap(cellValues))];
  if (isObject(v)) {
    // An object such as { locus, status }: its fields joined, so a list of them stays readable.
    const parts = Object.entries(v)
      .filter(([, x]) => x !== null && x !== undefined && typeof x !== "object")
      .map(([, x]) => String(x).trim())
      .filter(Boolean);
    return parts.length ? [parts.join(": ")] : [];
  }
  return [];
}

/** The values of one facet in an extraction's `facets` object: [] when the path is absent or empty. */
export function facetValues(facets: unknown, facet: Pick<EvidenceFacet, "path">): string[] {
  let cur: unknown = facets;
  for (const part of facet.path) {
    if (!isObject(cur) || !Object.hasOwn(cur, part)) return [];
    cur = cur[part];
  }
  return cellValues(cur);
}

export type EvidenceStatus = "unsealed" | "revealed";

/** One paper's extraction as the Evidence Table reads it: facet values only, never the narrative. */
export interface EvidenceRow {
  paperId: string;
  title: string;
  year: number | null;
  /** unsealed: the owner has deep-read the paper. revealed: still sealed, shown at the owner's request. */
  status: EvidenceStatus;
  quotesPassed: number;
  quotesFailed: number;
  /** Facet key to the values in its cell. */
  cells: Record<string, string[]>;
}

export function buildEvidenceRow(
  paper: { id: string; title: string; year: number | null },
  extraction: { status: EvidenceStatus; facets: unknown; quotesPassed?: number; quotesFailed?: number },
  schema: EvidenceFacet[]
): EvidenceRow {
  const cells: Record<string, string[]> = {};
  for (const f of schema) cells[f.key] = facetValues(extraction.facets, f);
  return {
    paperId: paper.id,
    title: paper.title,
    year: paper.year,
    status: extraction.status,
    quotesPassed: extraction.quotesPassed ?? 0,
    quotesFailed: extraction.quotesFailed ?? 0,
    cells,
  };
}

/** Facet key to the chosen values. A row passes when, for every facet with a choice, it has one of them. */
export type EvidenceFilter = Record<string, string[]>;

/** The value a filter uses for an empty cell. */
export const NO_VALUE = "(none)";

export function filterEvidenceRows(rows: EvidenceRow[], filter: EvidenceFilter, schema?: EvidenceFacet[]): EvidenceRow[] {
  // A filter on a facet that is no longer defined is ignored rather than hiding every row.
  const known = schema ? new Set(schema.map((f) => f.key)) : null;
  const active = Object.entries(filter).filter(([key, vs]) => Array.isArray(vs) && vs.length > 0 && (!known || known.has(key)));
  if (!active.length) return rows;
  return rows.filter((r) =>
    active.every(([key, chosen]) => {
      const cell = Object.hasOwn(r.cells, key) ? r.cells[key] : [];
      return cell.length ? cell.some((v) => chosen.includes(v)) : chosen.includes(NO_VALUE);
    })
  );
}

/** Each facet's values with how many rows hold them: the allowed values first (in their order), then any others. */
export function facetValueCounts(rows: EvidenceRow[], facet: EvidenceFacet): Array<{ value: string; count: number; allowed: boolean }> {
  const counts = new Map<string, number>();
  let empty = 0;
  for (const r of rows) {
    const cell = r.cells[facet.key] ?? [];
    if (!cell.length) empty++;
    for (const v of cell) counts.set(v, (counts.get(v) ?? 0) + 1);
  }
  const allowed = facet.values ?? [];
  const out = allowed.map((value) => ({ value, count: counts.get(value) ?? 0, allowed: true }));
  const others = [...counts.keys()].filter((v) => !allowed.includes(v)).sort((a, b) => a.localeCompare(b));
  for (const value of others) out.push({ value, count: counts.get(value)!, allowed: allowed.length === 0 });
  if (empty) out.push({ value: NO_VALUE, count: empty, allowed: true });
  return out;
}

export type EvidenceSortKey = "title" | "year" | string;

/** Sort by title, year or a facet column. Empty cells always go last; numbers compare as numbers. */
export function sortEvidenceRows(rows: EvidenceRow[], key: EvidenceSortKey, asc = true): EvidenceRow[] {
  const dir = asc ? 1 : -1;
  const builtIn = key === "title" || key === "year";
  // Each cell becomes [group, number, text]: numbers (group 0) before text (group 1), empty (group 2) last.
  const sortKey = (r: EvidenceRow): [number, number, string] => {
    const t = key === "title" ? r.title : key === "year" ? (r.year === null ? "" : String(r.year)) : (builtIn || !Object.hasOwn(r.cells, key) ? [] : r.cells[key]).join("; ");
    if (!t.trim()) return [2, 0, ""];
    const n = Number(t);
    return Number.isFinite(n) ? [0, n, t] : [1, 0, t];
  };
  const keyed = rows.map((r) => ({ r, k: sortKey(r) }));
  keyed.sort((a, b) => {
    const [ga, na, ta] = a.k;
    const [gb, nb, tb] = b.k;
    if (ga !== gb) return ga === 2 || gb === 2 ? ga - gb : (ga - gb) * dir;
    const cmp = ga === 0 ? na - nb : ga === 1 ? ta.localeCompare(tb, undefined, { sensitivity: "base" }) : 0;
    return cmp !== 0 ? cmp * dir : a.r.title.localeCompare(b.r.title);
  });
  return keyed.map((x) => x.r);
}

const STATUS_TEXT: Record<EvidenceStatus, string> = {
  unsealed: "agent_draft (deep-read)",
  revealed: "agent_draft (sealed, revealed)",
};

function exportColumns(schema: EvidenceFacet[]): Array<{ label: string; value: (r: EvidenceRow) => string }> {
  return [
    { label: "paper_id", value: (r) => r.paperId },
    { label: "Title", value: (r) => r.title },
    { label: "Year", value: (r) => (r.year === null ? "" : String(r.year)) },
    ...schema.map((f) => ({ label: f.label, value: (r: EvidenceRow) => (r.cells[f.key] ?? []).join("; ") })),
    { label: "Provenance", value: (r) => STATUS_TEXT[r.status] },
  ];
}

const csvField = (s: string): string => {
  // A leading =, +, - or @ would run as a formula when the file is opened in a spreadsheet.
  // A plain number such as -0.42 stays a number.
  const plainNumber = /^[+-]?(\d+\.?\d*|\.\d+)(e[+-]?\d+)?$/i.test(s);
  const safe = !plainNumber && /^[=+\-@\t\r]/.test(s) ? `'${s}` : s;
  return /[",\n\r]/.test(safe) ? `"${safe.replace(/"/g, '""')}"` : safe;
};

/** CSV with a byte-order mark, so Excel reads it as UTF-8. */
export function evidenceToCsv(rows: EvidenceRow[], schema: EvidenceFacet[]): string {
  const cols = exportColumns(schema);
  const lines = [cols.map((c) => csvField(c.label)).join(",")];
  for (const r of rows) lines.push(cols.map((c) => csvField(c.value(r))).join(","));
  return "\uFEFF" + lines.join("\r\n") + "\r\n";
}

const mdCell = (s: string): string => s.replace(/\\/g, "\\\\").replace(/\|/g, "\\|").replace(/\r?\n/g, " ");

export function evidenceToMarkdown(rows: EvidenceRow[], schema: EvidenceFacet[]): string {
  const cols = exportColumns(schema);
  const lines = [
    `| ${cols.map((c) => mdCell(c.label)).join(" | ")} |`,
    `| ${cols.map(() => "---").join(" | ")} |`,
    ...rows.map((r) => `| ${cols.map((c) => mdCell(c.value(r))).join(" | ")} |`),
  ];
  return lines.join("\n") + "\n\n_Every value is an unreviewed agent draft (agent_draft)._\n";
}
