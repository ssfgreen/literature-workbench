import React, { useEffect, useMemo, useState } from "react";
import {
  NO_VALUE,
  buildEvidenceRow,
  evidenceToCsv,
  evidenceToMarkdown,
  facetValueCounts,
  filterEvidenceRows,
  normalizeEvidenceFacets,
  sortEvidenceRows,
  type EvidenceFilter,
  type EvidenceRow,
} from "@lit-workbench/core/evidence";
import type { PaperNode } from "../types";
import { useViewerConfig } from "../utils/useViewerConfig";
import { loadEvidence, type EvidenceLoad } from "../utils/evidenceStore";

// The Evidence Table: one row per library paper with an agent extraction, one column per facet the
// corpus defines in lit.config.yaml (`extraction.facets`). Every cell is an unreviewed agent draft.
// Only facet values are shown: an extraction's claims, quotes and other narrative stay on the paper
// page, behind its seal.

interface Props {
  nodes: PaperNode[];
  onOpenPage: (id: string) => void;
}

const today = () => new Date().toISOString().slice(0, 10);

function download(text: string, type: string, name: string) {
  const url = URL.createObjectURL(new Blob([text], { type }));
  const a = document.createElement("a");
  a.href = url;
  a.download = name;
  a.click();
  URL.revokeObjectURL(url);
}

/** The values chosen for a facet (own keys only: the filter is a plain object). */
const chosenFor = (filter: EvidenceFilter, key: string): string[] => (Object.hasOwn(filter, key) ? filter[key] : []);

const note: React.CSSProperties = { fontSize: 12, color: "var(--ink-faint)", margin: "4px 0 12px", maxWidth: 820 };

export const EvidenceTable: React.FC<Props> = ({ nodes, onOpenPage }) => {
  const config = useViewerConfig();
  const schema = useMemo(() => normalizeEvidenceFacets(config.evidenceFacets), [config.evidenceFacets]);
  const [reveal, setReveal] = useState(false);
  const [load, setLoad] = useState<EvidenceLoad | null>(null);
  const [filter, setFilter] = useState<EvidenceFilter>({});
  const [search, setSearch] = useState("");
  const [sort, setSort] = useState<{ key: string; asc: boolean }>({ key: "title", asc: true });

  useEffect(() => {
    let live = true;
    setLoad(null);
    loadEvidence(reveal).then((r) => live && setLoad(r));
    return () => {
      live = false;
    };
  }, [reveal]);

  const byId = useMemo(() => new Map(nodes.map((n) => [n.id, n])), [nodes]);
  const allRows = useMemo<EvidenceRow[]>(() => {
    if (!load?.ok) return [];
    const out: EvidenceRow[] = [];
    for (const r of load.rows) {
      const paper = byId.get(r.paper_id);
      if (!paper) continue;
      out.push(
        buildEvidenceRow(
          paper,
          { status: r.sealed ? "revealed" : "unsealed", facets: r.facets, quotesPassed: r.quotes_passed, quotesFailed: r.quotes_failed },
          schema
        )
      );
    }
    return out;
  }, [load, byId, schema]);
  const outsideLibrary = load?.ok ? load.rows.length - allRows.length : 0;

  const searched = useMemo(() => {
    const q = search.trim().toLowerCase();
    if (!q) return allRows;
    return allRows.filter((r) => r.title.toLowerCase().includes(q) || Object.values(r.cells).some((vs) => vs.some((v) => v.toLowerCase().includes(q))));
  }, [allRows, search]);
  const shown = useMemo(() => sortEvidenceRows(filterEvidenceRows(searched, filter, schema), sort.key, sort.asc), [searched, filter, schema, sort]);
  const activeFilters = schema.reduce((n, f) => n + chosenFor(filter, f.key).length, 0);

  const toggleValue = (key: string, value: string) =>
    setFilter((f) => {
      const cur = chosenFor(f, key);
      return { ...f, [key]: cur.includes(value) ? cur.filter((v) => v !== value) : [...cur, value] };
    });
  const sortBy = (key: string) => setSort((s) => (s.key === key ? { key, asc: !s.asc } : { key, asc: key !== "year" }));
  const arrow = (key: string) => (sort.key === key ? (sort.asc ? " ↑" : " ↓") : "");

  return (
    <div className="queue-view" data-testid="evidence-table">
      <h2 style={{ margin: 0, fontFamily: "var(--font-serif)", fontSize: 20 }}>Evidence Table</h2>
      <p style={note}>
        Extraction facets compared across the library. Every value is an <strong>unreviewed agent draft</strong>; a paper's claims, quotes
        and summaries stay on its own page. Columns come from <code>extraction.facets</code> in <code>lit.config.yaml</code>.
      </p>

      {schema.length === 0 ? (
        <div className="evidence-empty" style={{ fontSize: 13, maxWidth: 760 }}>
          <p>
            No facets are defined yet. Add <code>extraction.facets</code> to the corpus's <code>lit.config.yaml</code>, one entry per column,
            then run <code>lit config push</code>:
          </p>
          <pre style={{ background: "var(--panel)", border: "1px solid var(--border)", borderRadius: 6, padding: 10, fontSize: 12 }}>
            {`extraction:
  facets:
    - key: design
      label: Study design
      path: study_design        # where the value sits in the extraction's facets
      values: [rct, quasi_experiment, survey]
    - key: setting
      label: Setting`}
          </pre>
        </div>
      ) : !load ? (
        <p style={note}>Loading extractions…</p>
      ) : !load.ok ? (
        <p style={{ ...note, color: load.failed ? "#b91c1c" : undefined }}>{load.message}</p>
      ) : (
        <>
          <div style={{ display: "flex", gap: 10, alignItems: "center", flexWrap: "wrap", marginBottom: 10 }}>
            <input
              type="search"
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              placeholder="Search titles and values"
              aria-label="Search the Evidence Table"
              style={{ minWidth: 220 }}
            />
            <label style={{ fontSize: 12, display: "flex", gap: 5, alignItems: "center" }} title="Sealed extractions are for papers not yet deep-read in Zotero">
              <input type="checkbox" checked={reveal} onChange={(e) => setReveal(e.target.checked)} />
              Include sealed extractions{load.sealedCount ? ` (${load.sealedCount})` : ""}
            </label>
            <span className="mono" style={{ fontSize: 12, color: "var(--ink-faint)" }}>
              {shown.length} of {allRows.length} papers
              {outsideLibrary > 0 ? ` · ${outsideLibrary} extraction${outsideLibrary === 1 ? "" : "s"} outside the library` : ""}
            </span>
            {activeFilters > 0 && (
              <button className="pill" onClick={() => setFilter({})}>
                Clear {activeFilters} filter{activeFilters === 1 ? "" : "s"}
              </button>
            )}
            <span style={{ marginLeft: "auto", display: "flex", gap: 6 }}>
              <button className="pill" disabled={!shown.length} onClick={() => download(evidenceToCsv(shown, schema), "text/csv;charset=utf-8", `evidence-table-${today()}.csv`)}>
                Export CSV
              </button>
              <button
                className="pill"
                disabled={!shown.length}
                onClick={() => download(evidenceToMarkdown(shown, schema), "text/markdown;charset=utf-8", `evidence-table-${today()}.md`)}
              >
                Export Markdown
              </button>
            </span>
          </div>

          <div style={{ display: "flex", gap: 14, flexWrap: "wrap", marginBottom: 12 }} aria-label="Facet filters">
            {schema.map((f) => {
              const chosen = chosenFor(filter, f.key);
              const counts = facetValueCounts(searched, f);
              // A chosen value stays visible (count 0) even when the search hides every row that has it.
              for (const value of chosen) if (!counts.some((c) => c.value === value)) counts.push({ value, count: 0, allowed: true });
              if (!counts.length || (counts.length > 30 && !chosen.length)) return null;
              return (
                <fieldset key={f.key} style={{ border: "1px solid var(--border)", borderRadius: 6, padding: "4px 8px", margin: 0 }}>
                  <legend style={{ fontSize: 11, fontWeight: 700, color: "var(--ink-muted)" }} title={f.description}>
                    {f.label}
                  </legend>
                  <div style={{ display: "flex", gap: 4, flexWrap: "wrap" }}>
                    {counts.map((c) => (
                      <button
                        key={c.value}
                        className={`pill ${chosen.includes(c.value) ? "active" : ""}`}
                        style={{ fontSize: 11, padding: "1px 7px", fontStyle: c.value === NO_VALUE ? "italic" : undefined }}
                        onClick={() => toggleValue(f.key, c.value)}
                        title={c.allowed ? undefined : "Not one of the values lit.config.yaml lists for this facet"}
                      >
                        {c.value}
                        {c.allowed ? "" : " ⚠"} <span className="mono">{c.count}</span>
                      </button>
                    ))}
                  </div>
                </fieldset>
              );
            })}
          </div>

          {allRows.length === 0 ? (
            <p style={note}>
              {load.sealedCount && !reveal
                ? `No unsealed extractions yet. ${load.sealedCount} sealed extraction${load.sealedCount === 1 ? " waits" : "s wait"} for a deep read; tick "Include sealed extractions" to see their facets now.`
                : "No library paper has an extraction yet."}
            </p>
          ) : (
            <div style={{ overflowX: "auto" }}>
              <table className="queue-table">
                <thead>
                  <tr>
                    <th style={{ cursor: "pointer" }} onClick={() => sortBy("title")}>
                      Paper{arrow("title")}
                    </th>
                    <th style={{ cursor: "pointer" }} onClick={() => sortBy("year")}>
                      Year{arrow("year")}
                    </th>
                    {schema.map((f) => (
                      <th key={f.key} style={{ cursor: "pointer" }} onClick={() => sortBy(f.key)} title={f.description}>
                        {f.label}
                        {arrow(f.key)}
                      </th>
                    ))}
                    <th>Provenance</th>
                  </tr>
                </thead>
                <tbody>
                  {shown.map((r) => (
                    <tr key={r.paperId}>
                      <td>
                        <a
                          href={`?tab=paper&paper=${encodeURIComponent(r.paperId)}`}
                          onClick={(e) => {
                            e.preventDefault();
                            onOpenPage(r.paperId);
                          }}
                        >
                          {r.title}
                        </a>
                      </td>
                      <td className="mono">{r.year ?? "—"}</td>
                      {schema.map((f) => (
                        <td key={f.key} style={{ fontSize: 12 }}>
                          {(r.cells[f.key] ?? []).length ? r.cells[f.key].join("; ") : <span style={{ color: "var(--ink-faint)" }}>—</span>}
                        </td>
                      ))}
                      <td style={{ whiteSpace: "nowrap" }}>
                        <span className="badge agent" title="Written by an agent and not reviewed">
                          agent draft
                        </span>{" "}
                        {r.status === "revealed" ? (
                          <span className="badge" title="Sealed until the paper is deep-read in Zotero; shown because you asked">
                            sealed
                          </span>
                        ) : (
                          <span className="badge human" title="Unsealed: the paper has been deep-read">
                            deep-read
                          </span>
                        )}
                        {r.quotesPassed + r.quotesFailed > 0 && (
                          <span className="mono" style={{ fontSize: 10.5, color: "var(--ink-faint)", marginLeft: 4 }} title="Supporting quotes found verbatim in the PDF">
                            {r.quotesPassed}/{r.quotesPassed + r.quotesFailed} quotes
                          </span>
                        )}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </>
      )}
    </div>
  );
};
