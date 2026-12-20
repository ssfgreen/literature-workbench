import React, { useMemo, useState } from "react";
import { formatSearchableRef, googleSearchUrl, type MissingAbstractRecord } from "../types";
import { buildLibraryDiscoveryUrl } from "../utils/viewerConfig";
import { useViewerConfig } from "../utils/useViewerConfig";
import { OpenInZoteroLink, sourceRank } from "./FindItLinks";
import { CheckIcon, CopyIcon, DiscoverEdIcon, DoiIcon, GoogleIcon } from "./ActionIcons";
import { RelevanceBar } from "./RelevanceBadge";
import { zoteroStateOfMissing, type ZoteroJob } from "../utils/zoteroJobs";
import { ZoteroStateBadge } from "./ZoteroJobPanel";
import { RelevanceAgentHeader, ScoreStrip, useScreeningScores } from "./AgentScore";
import { compareByAgentKey } from "../utils/agentScore";
import { ColumnLabel, hasColumnIcon } from "./ColumnLabel";
import { VenueCell } from "./VenueTier";

type SortKey = "priority" | "venue" | "year" | "citations" | "ancestors" | "descendants" | "source" | "P";

interface Props {
  records: MissingAbstractRecord[];
  sortBy: SortKey;
  onSortChange?: (key: SortKey) => void;
  /** The latest Zotero import job: says which records were found in Zotero and what became of them. */
  job?: ZoteroJob | null;
}

const PAGE = 250;

/**
 * The fetch list for records no source has an abstract for. They are not screened for relevance:
 * the owner fetches the full text (into Zotero) and the record is screened once it can be read.
 */
export const MissingAbstractList: React.FC<Props> = ({ records, sortBy, onSortChange, job = null }) => {
  const viewerConfig = useViewerConfig();
  const [shown, setShown] = useState(PAGE);
  const [copiedId, setCopiedId] = useState<string | null>(null);
  const [withDoiOnly, setWithDoiOnly] = useState(false);
  // Scores for these records live only in screening_scores.json, loaded when this list opens.
  const scores = useScreeningScores(true);
  const scoreRows = scores.rows;
  const agentOf = (r: MissingAbstractRecord) => scoreRows?.get(r.id)?.agent_screen ?? null;

  // Records the owner has put in Zotero come first, whatever the sort: they are the ones in motion.
  const states = useMemo(() => new Map(records.map((r) => [r.id, zoteroStateOfMissing(r, job)])), [records, job]);
  const inZotero = useMemo(() => [...states.values()].filter(Boolean).length, [states]);

  const scoreOf = (r: MissingAbstractRecord) => r.relevance?.score ?? r.priority;

  const rows = useMemo(() => {
    const list = withDoiOnly ? records.filter((r) => r.doi || r.arxiv_id) : records;
    return [...list].sort((a, b) => {
      const za = states.get(a.id) ? 1 : 0;
      const zb = states.get(b.id) ? 1 : 0;
      if (za !== zb) return zb - za;
      if (sortBy === "P") return compareByAgentKey({ score: agentOf(a), relevance: scoreOf(a) }, { score: agentOf(b), relevance: scoreOf(b) }, "P");
      if (sortBy === "citations") return (b.citation_count ?? -1) - (a.citation_count ?? -1) || scoreOf(b) - scoreOf(a);
      if (sortBy === "ancestors") return (b.cites_included ?? 0) - (a.cites_included ?? 0) || scoreOf(b) - scoreOf(a);
      if (sortBy === "descendants") return (b.cited_by_included ?? 0) - (a.cited_by_included ?? 0) || scoreOf(b) - scoreOf(a);
      if (sortBy === "year") return (b.year ?? 0) - (a.year ?? 0) || scoreOf(b) - scoreOf(a);
      if (sortBy === "source") return sourceRank(a) - sourceRank(b) || scoreOf(b) - scoreOf(a);
      if (sortBy === "venue") {
        const va = (a.venue ?? "").trim().toLowerCase();
        const vb = (b.venue ?? "").trim().toLowerCase();
        if (!va || !vb) return va ? -1 : vb ? 1 : scoreOf(b) - scoreOf(a);
        return va.localeCompare(vb) || scoreOf(b) - scoreOf(a);
      }
      return scoreOf(b) - scoreOf(a) || (b.citation_count ?? 0) - (a.citation_count ?? 0);
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [records, sortBy, withDoiOnly, states, scoreRows]);

  const refOf = (r: MissingAbstractRecord) => ({ authors: r.authors ?? [], year: r.year, title: r.title });
  const copyRef = (r: MissingAbstractRecord) => {
    navigator.clipboard?.writeText(formatSearchableRef(refOf(r))).then(() => {
      setCopiedId(r.id);
      setTimeout(() => setCopiedId((cur) => (cur === r.id ? null : cur)), 1500);
    });
  };

  const withLinks = records.filter((r) => (r.cited_by_included ?? 0) + (r.cites_included ?? 0) > 0).length;

  const header = (key: SortKey, label: string, title: string, align: "left" | "right" = "right") => (
    <th
      className={hasColumnIcon(label) ? "th-compact" : undefined}
      style={{ cursor: onSortChange ? "pointer" : undefined, textAlign: align, whiteSpace: "nowrap" }}
      title={`${title}${onSortChange ? " Click to sort." : ""}`}
      onClick={() => onSortChange?.(key)}
    >
      <ColumnLabel label={label} /> {sortBy === key ? "▾" : ""}
    </th>
  );

  return (
    <div data-testid="missing-abstract-list">
      <div
        style={{
          background: "#fffbeb",
          border: "1px solid #fcd34d",
          borderRadius: 8,
          padding: "9px 12px",
          fontSize: 12,
          marginBottom: 10,
          display: "flex",
          gap: 12,
          alignItems: "center",
          flexWrap: "wrap",
        }}
      >
        <div style={{ flex: "1 1 420px" }}>
          <strong>{records.length.toLocaleString()} records have no abstract in any source</strong> (OpenAlex, Semantic Scholar,
          Crossref, arXiv, ERIC), so no relevance decision was made on them: they are neither excluded nor in Screening. To settle one,
          fetch its PDF and save it to Zotero, let Zotero desktop finish syncing, then click <strong>Resync Zotero</strong>. The import
          job finds the record in your library, converts the PDF, takes the abstract from it (or an excerpt of the opening text when no
          abstract can be picked out) and runs the pre-screen: the record then appears in Screening or is excluded.{" "}
          {withLinks.toLocaleString()} are linked by citation to works you have already included; the list is ordered by the same
          relevance score (citations, searches, and title terms until an abstract is recovered)
          {inZotero ? `, after the ${inZotero} found in your Zotero library` : ""}.
        </div>
        <label style={{ display: "inline-flex", gap: 5, alignItems: "center", whiteSpace: "nowrap" }}>
          <input type="checkbox" checked={withDoiOnly} onChange={(e) => setWithDoiOnly(e.target.checked)} />
          Only with a DOI or arXiv id ({records.filter((r) => r.doi || r.arxiv_id).length.toLocaleString()})
        </label>
      </div>

      <table className="queue-table work-table browse-table discover-table">
        <thead>
          <tr>
            <th style={{ width: 28 }}>#</th>
            <RelevanceAgentHeader
              relevanceActive={sortBy === "priority"}
              relevanceTitle="Unified relevance score (0 to 100), using citations, searches, and title terms until an abstract is recovered."
              onRelevance={() => onSortChange?.("priority")}
              agentKey={sortBy === "P" ? "P" : null}
              onAgentKey={() => onSortChange?.("P")}
              keys={["P"]}
            />
            <th>Work</th>
            {header("venue", "Venue", "Publication venue.", "left")}
            {header("year", "Year", "Publication year.")}
            {header("citations", "Cites", "Global citation count.")}
            {header("ancestors", "Lib-Ancestors", "Included library works this record cites.")}
            {header("descendants", "Lib-Descendants", "Included library works that cite this record.")}
            {header("source", "Source", "Whether the record has been found in your Zotero library, or links to find it. Missing links first.", "left")}
            <th className="col-kw">Keywords</th>
            <th>Actions</th>
          </tr>
        </thead>
        <tbody>
          {rows.slice(0, shown).map((r, idx) => (
            <tr key={r.id} data-missing-abstract-row={r.id}>
              <td className="mono" style={{ color: "var(--ink-faint)" }}>
                {idx + 1}
              </td>
              <td style={{ minWidth: 118 }}>
                <RelevanceBar relevance={r.relevance ?? null} fallbackScore={r.priority} />
                {scoreRows && (
                  <div className="as-strip-cell">
                    <ScoreStrip score={agentOf(r)} showKindLabel />
                  </div>
                )}
              </td>
              <td style={{ maxWidth: 380 }}>
                <div style={{ fontWeight: 600, color: "var(--ink)" }}>{r.title}</div>
                <div style={{ color: "var(--ink-faint)", fontSize: 11 }}>
                  {(r.authors ?? []).slice(0, 3).join(", ") || "Authors not recorded"}
                </div>
                {(r.searches?.length ?? 0) > 0 && (
                  <div style={{ display: "flex", gap: 4, flexWrap: "wrap", marginTop: 3 }}>
                    {(r.searches ?? []).slice(0, 4).map((s) => (
                      <span key={s} className="badge" style={{ fontSize: 10 }}>
                        {s}
                      </span>
                    ))}
                    {(r.searches?.length ?? 0) > 4 && (
                      <span style={{ fontSize: 10, color: "var(--ink-faint)" }}>+{(r.searches?.length ?? 0) - 4}</span>
                    )}
                  </div>
                )}
              </td>
              <VenueCell venue={r.venue} />
              <td className="mono" style={{ textAlign: "right" }}>
                {r.year ?? "–"}
              </td>
              <td className="mono" style={{ textAlign: "right" }}>
                {r.citation_count?.toLocaleString() ?? "–"}
              </td>
              <td className="mono" style={{ textAlign: "right", color: r.cites_included ? "#047857" : "var(--ink-faint)" }}>
                {r.cites_included ?? 0}
              </td>
              <td className="mono" style={{ textAlign: "right", color: r.cited_by_included ? "#1d4ed8" : "var(--ink-faint)" }}>
                {r.cited_by_included ?? 0}
              </td>
              <td style={{ whiteSpace: "nowrap" }}>
                <div style={{ display: "flex", flexDirection: "column", gap: 4, alignItems: "flex-start" }}>
                  {states.get(r.id) ? (
                    <ZoteroStateBadge state={states.get(r.id)!} />
                  ) : (
                    <span style={{ color: "var(--ink-faint)", fontSize: 11 }} title="Not found in your Zotero library at the last resync">
                      Not in Zotero
                    </span>
                  )}
                  <div className="link-row" style={{ flexWrap: "nowrap" }}>
                    {r.zotero_item_key ? (
                      <OpenInZoteroLink work={{ ...refOf(r), doi: r.doi, zotero_item_key: r.zotero_item_key }} compact />
                    ) : (
                      <>
                        {(() => {
                          const discoveryUrl = buildLibraryDiscoveryUrl(refOf(r), viewerConfig);
                          return discoveryUrl ? (
                            <a
                              className="ext-link icon-only"
                              href={discoveryUrl}
                              target="_blank"
                              rel="noreferrer"
                              style={{ color: "#041e42" }}
                              title={`Search Library Discovery: ${r.title}`}
                              aria-label="Search institutional library discovery"
                            >
                              <DiscoverEdIcon />
                            </a>
                          ) : null;
                        })()}
                        {r.doi ? (
                          <a className="ext-link" href={`https://doi.org/${r.doi}`} target="_blank" rel="noreferrer" title={`https://doi.org/${r.doi}`}>
                            <DoiIcon />
                            DOI
                          </a>
                        ) : (
                          <a
                            className="ext-link icon-only"
                            href={googleSearchUrl(refOf(r))}
                            target="_blank"
                            rel="noreferrer"
                            title={`Google Search: ${formatSearchableRef(refOf(r))}`}
                            aria-label="Search on Google"
                          >
                            <GoogleIcon />
                          </a>
                        )}
                      </>
                    )}
                    {r.arxiv_id && (
                      <a className="ext-link" href={`https://arxiv.org/pdf/${r.arxiv_id}.pdf`} target="_blank" rel="noreferrer">
                        arXiv
                      </a>
                    )}
                    {!r.doi && !r.arxiv_id && r.url && (
                      <a className="ext-link" href={r.url} target="_blank" rel="noreferrer">
                        Link
                      </a>
                    )}
                  </div>
                </div>
              </td>
              <td className="col-kw" style={{ fontSize: 11, color: "var(--ink-faint)", maxWidth: 170 }}>–</td>
              <td>
                <div className="link-row" style={{ flexWrap: "nowrap" }}>
                  <button
                    className="ext-link icon-only"
                    style={{ cursor: "pointer", fontFamily: "inherit", color: "var(--ink-muted)" }}
                    onClick={() => copyRef(r)}
                    title={copiedId === r.id ? "Copied!" : `Copy ref: ${formatSearchableRef(refOf(r))}`}
                    aria-label="Copy searchable reference"
                  >
                    {copiedId === r.id ? <CheckIcon /> : <CopyIcon />}
                  </button>
                </div>
              </td>
            </tr>
          ))}
        </tbody>
      </table>
      {rows.length > shown && (
        <div style={{ display: "flex", gap: 8, alignItems: "center", margin: "10px 0", fontSize: 12, color: "var(--ink-faint)" }}>
          Showing the top {shown.toLocaleString()} of {rows.length.toLocaleString()}.
          <button className="pill" onClick={() => setShown((n) => n + PAGE)}>
            Show {Math.min(PAGE, rows.length - shown)} more
          </button>
          <button className="pill" onClick={() => setShown(rows.length)}>
            Show all
          </button>
        </div>
      )}
    </div>
  );
};
