import React, { useMemo, useState } from "react";
import { formatSearchableRef, type AgentScreen, type SearchRun, type SearchRunHit } from "../../types";
import { sourceLabel } from "../../utils/sourceLabel";
import { ProximityHistogram, useScreeningScores } from "../AgentScore";
import { HitRow } from "./HitRow";
import { defaultSortAsc, groupHits, sortHits, type HitGroupBy, type HitSortField } from "./hitList";
import { useRunHits } from "./useRunHits";

const CHANNEL_LABELS: Record<string, { label: string; cls: string }> = {
  database_search: { label: "Database Search", cls: "human" },
  citation_snowball: { label: "Citation Snowball", cls: "bridge" },
  counter_hypothesis: { label: "Counter-Hypothesis", cls: "tier1" },
  hand_import: { label: "Other Methods", cls: "agent" },
};

/** How a run's hits are sorted and grouped. Kept by the page, so it survives switching section. */
export interface HitView {
  field: HitSortField;
  asc: boolean;
  groupBy: HitGroupBy;
  toggleSort: (field: HitSortField) => void;
  setGroupBy: (groupBy: HitGroupBy) => void;
}

export function useHitView(): HitView {
  const [field, setField] = useState<HitSortField>("rank");
  const [asc, setAsc] = useState(true);
  const [groupBy, setGroupBy] = useState<HitGroupBy>("none");
  const toggleSort = (next: HitSortField) => {
    if (next === field) setAsc((prev) => !prev);
    else {
      setField(next);
      setAsc(defaultSortAsc(next));
    }
  };
  return { field, asc, groupBy, toggleSort, setGroupBy };
}

interface Props {
  runs: SearchRun[];
  expandedRunId: string | null;
  onToggleRun: (runId: string) => void;
  view: HitView;
  onFilterByRun: (runId: string) => void;
  onSelectPaper: (id: string) => void;
}

/** The PRISMA-S search run log: one row per run, expanding to every record it returned. */
export const RunTable: React.FC<Props> = ({ runs, expandedRunId, onToggleRun, view, onFilterByRun, onSelectPaper }) => {
  // Agent scores for search hits; this table only exists while the Log is open.
  const scores = useScreeningScores(true);
  const scoreByPaper = useMemo(() => {
    const m = new Map<string, AgentScreen>();
    for (const r of scores.rows?.values() ?? []) if (r.paper_id && r.agent_screen) m.set(r.paper_id, r.agent_screen);
    return m;
  }, [scores.rows]);
  const scoreOfHit = (h: SearchRunHit): AgentScreen | null =>
    (h.screening_id ? scores.rows?.get(h.screening_id)?.agent_screen : null) ?? (h.paper_id ? scoreByPaper.get(h.paper_id) : null) ?? null;

  const { runHitsMap, loadingHits, isLive, failedRuns, retryRun } = useRunHits(expandedRunId);
  const [expandedHitKey, setExpandedHitKey] = useState<string | null>(null);
  const [copiedKey, setCopiedKey] = useState<string | null>(null);

  const copyRefText = (key: string, hit: SearchRunHit) => {
    navigator.clipboard?.writeText(formatSearchableRef({ title: hit.title, authors: hit.authors, year: hit.year })).then(() => {
      setCopiedKey(key);
      window.setTimeout(() => setCopiedKey((cur) => (cur === key ? null : cur)), 1500);
    });
  };

  const renderHitRow = (run: SearchRun, hit: SearchRunHit) => {
    const hitKey = `${run.id}::${hit.rank}::${hit.title.slice(0, 24)}`;
    return (
      <HitRow
        key={hitKey}
        run={run}
        hit={hit}
        expanded={expandedHitKey === hitKey}
        onToggle={() => setExpandedHitKey((cur) => (cur === hitKey ? null : hitKey))}
        copied={copiedKey === hitKey}
        onCopy={() => copyRefText(hitKey, hit)}
        showScore={Boolean(scores.rows)}
        score={scoreOfHit(hit)}
        onSelectPaper={onSelectPaper}
      />
    );
  };

  const renderHitGroups = (r: SearchRun, list: SearchRunHit[]) =>
    view.groupBy === "none"
      ? list.map((hit) => renderHitRow(r, hit))
      : groupHits(list, view.groupBy, view.field, view.asc).map((g) => (
          <div key={g.key || "unknown"} style={{ marginBottom: 6 }}>
            <div
              style={{
                fontSize: 11.5,
                fontWeight: 700,
                color: "var(--ink-muted)",
                padding: "6px 0 4px",
                borderBottom: "1px solid var(--border)",
                marginBottom: 4,
                display: "flex",
                gap: 6,
                alignItems: "baseline",
              }}
            >
              <span style={{ fontStyle: g.key ? undefined : "italic" }}>{g.label}</span>
              <span style={{ fontWeight: 500, color: "var(--ink-faint)" }}>({g.hits.length})</span>
            </div>
            {g.hits.map((hit) => renderHitRow(r, hit))}
          </div>
        ));

  return (
    <table className="queue-table">
      <thead>
        <tr>
          <th>Run ID &amp; Date</th>
          <th>Channel</th>
          <th>Databases / Source</th>
          <th>Lens</th>
          <th>Query &amp; Rationale</th>
          <th>Breakdown (✓ / ? / ✕ / ∅)</th>
          <th title="Agent proximity score of this run's hits, 0 to 10 (agent draft)">Proximity of hits</th>
          <th>Actions</th>
        </tr>
      </thead>
      <tbody>
        {runs.map((r) => {
          const meta = CHANNEL_LABELS[r.channel] ?? { label: r.channel, cls: "" };
          const isOpen = expandedRunId === r.id;
          const hits = runHitsMap?.[r.id] ?? r.hits ?? [];
          const rawTop = hits.filter((h) => h.status === "in_corpus" || h.status === "candidate");
          const rawRejected = hits.filter((h) => h.status === "rejected");
          const rawNoAbstract = hits.filter((h) => h.status === "needs_abstract");
          const topGroup = sortHits(rawTop, view.field, view.asc);
          const rejectedGroup = sortHits(rawRejected, view.field, view.asc);
          const noAbstractGroup = sortHits(rawNoAbstract, view.field, view.asc);
          const hc = r.hit_counts ?? {
            in_corpus: rawTop.filter((h) => h.status === "in_corpus").length,
            candidate: rawTop.filter((h) => h.status === "candidate").length,
            rejected: rawRejected.length,
            needs_abstract: rawNoAbstract.length,
          };
          const hcNoAbstract = hc.needs_abstract ?? 0;

          return (
            <React.Fragment key={r.id}>
              <tr
                id={`prisma-run-${r.id}`}
                onClick={() => onToggleRun(r.id)}
                style={{
                  cursor: "pointer",
                  background: isOpen ? "#f5f5f4" : undefined,
                }}
                title="Click to inspect all returned responses and pipeline metadata"
              >
                <td>
                  <div style={{ display: "flex", alignItems: "center", gap: 5 }}>
                    <span style={{ fontSize: 11, color: "var(--ink-muted)" }}>{isOpen ? "▾" : "▸"}</span>
                    <strong className="mono" style={{ fontSize: 11.5 }}>
                      {r.id}
                    </strong>
                  </div>
                  <div className="mono" style={{ color: "var(--ink-faint)", fontSize: 10, paddingLeft: 14 }}>
                    {r.date}
                  </div>
                </td>
                <td>
                  <span className={`badge ${meta.cls}`}>{meta.label}</span>
                </td>
                <td style={{ fontSize: 11.5 }}>{sourceLabel(r.source)}</td>
                <td className="mono" style={{ fontSize: 11 }}>
                  {r.lens_id ?? "—"}
                </td>
                <td>
                  <div style={{ fontWeight: 600 }}>{r.query}</div>
                  {r.filters?.request && (
                    <a
                      href={r.filters.request}
                      target="_blank"
                      rel="noreferrer"
                      onClick={(e) => e.stopPropagation()}
                      style={{ fontSize: 10.5 }}
                    >
                      Reproduce this query in OpenAlex ↗
                    </a>
                  )}
                  {r.notes && <div style={{ color: "var(--ink-faint)", fontSize: 11 }}>{r.notes}</div>}
                </td>
                <td className="mono" style={{ whiteSpace: "nowrap" }}>
                  <span style={{ color: "#065f46" }} title="Matched in corpus">
                    ✓{hc.in_corpus}
                  </span>{" "}
                  ·{" "}
                  <span style={{ color: "#3730a3" }} title="Candidates passing pre-screen">
                    ?{hc.candidate}
                  </span>{" "}
                  ·{" "}
                  <span style={{ color: "#991b1b" }} title="Rejected by pre-screen, with an abstract in hand">
                    ✕{hc.rejected}
                  </span>
                  {hcNoAbstract > 0 && (
                    <>
                      {" "}
                      ·{" "}
                      <span style={{ color: "#92400e" }} title="No abstract found: not screened, on the fetch list">
                        ∅{hcNoAbstract}
                      </span>
                    </>
                  )}
                  <div style={{ fontSize: 10, color: "var(--ink-faint)" }}>({r.records_returned} total)</div>
                </td>
                <td style={{ whiteSpace: "nowrap" }}>
                  {(() => {
                    if (!scores.rows) return <span style={{ color: "var(--ink-faint)", fontSize: 10.5 }}>{scores.error ? "–" : "…"}</span>;
                    if (!runHitsMap?.[r.id] && !r.hits) {
                      return (
                        <span style={{ color: "var(--ink-faint)", fontSize: 10.5 }} title={isLive ? "Expand run to load hits" : undefined}>
                          {isLive && !isOpen ? "–" : "…"}
                        </span>
                      );
                    }
                    const bins = new Array(11).fill(0);
                    let high = 0;
                    let scored = 0;
                    for (const h of hits) {
                      const sc = scoreOfHit(h);
                      if (!sc) continue;
                      scored++;
                      bins[Math.max(0, Math.min(10, Math.round(sc.proximity)))]++;
                      if (sc.proximity >= 6) high++;
                    }
                    if (!scored) return <span style={{ color: "var(--ink-faint)", fontSize: 10.5 }}>no scored hits</span>;
                    return (
                      <>
                        <ProximityHistogram bins={bins} title="Hits by proximity" />{" "}
                        <span className="mono" style={{ color: "var(--ink-faint)", fontSize: 10.5 }}>
                          {high} at 6+
                        </span>
                      </>
                    );
                  })()}
                </td>
                <td onClick={(e) => e.stopPropagation()}>
                  <div style={{ display: "flex", gap: 5, flexWrap: "wrap" }}>
                    <button
                      className={`pill ${isOpen ? "active" : ""}`}
                      onClick={() => onToggleRun(r.id)}
                    >
                      {isOpen ? "Hide" : "Inspect"}
                    </button>
                    {hc.in_corpus > 0 && (
                      <button
                        className="pill"
                        onClick={() => onFilterByRun(r.id)}
                        title={`Show the ${hc.in_corpus} corpus works from this run on the Ancestry Graph`}
                      >
                        Graph ({hc.in_corpus}) →
                      </button>
                    )}
                  </div>
                </td>
              </tr>

              {isOpen && (
                <tr>
                  <td colSpan={8} style={{ background: "#fafaf9", padding: "14px 18px", borderBottom: "2px solid var(--border)" }}>
                    {failedRuns[r.id] && hits.length === 0 ? (
                  <div style={{ color: "#b91c1c", fontSize: 12, display: "flex", gap: 8, alignItems: "baseline" }}>
                    This run's responses could not be loaded ({failedRuns[r.id]}).
                    <button className="pill" style={{ fontSize: 11, padding: "1px 8px" }} onClick={retryRun}>
                      Retry
                    </button>
                  </div>
                ) : loadingHits && hits.length === 0 ? (
                      <div style={{ color: "var(--ink-faint)", fontSize: 12 }}>Loading full run responses...</div>
                    ) : hits.length === 0 ? (
                      <div style={{ color: "var(--ink-faint)", fontSize: 12 }}>No response records stored for this run.</div>
                    ) : (
                      <div style={{ display: "flex", flexDirection: "column", gap: 16 }}>
                        {/* Top Group: Included Corpus Works + Candidates */}
                        <div>
                          <div
                            style={{
                              display: "flex",
                              justifyContent: "space-between",
                              alignItems: "center",
                              flexWrap: "wrap",
                              gap: 8,
                              marginBottom: 8,
                            }}
                          >
                            <div style={{ fontWeight: 700, fontSize: 12.5, color: "#1e1b4b" }}>
                              Candidates &amp; Corpus Matches ({topGroup.length}) —{" "}
                              <span style={{ fontWeight: 500, color: "var(--ink-faint)" }}>
                                {hc.in_corpus} already in corpus · {hc.candidate} new candidates passing pre-screen (click any item to inspect metadata)
                              </span>
                            </div>

                            <div style={{ display: "flex", alignItems: "center", gap: 5, flexWrap: "wrap" }}>
                              <span style={{ fontSize: 11, color: "var(--ink-faint)", fontWeight: 600 }}>Sort:</span>
                              <button
                                className={`pill ${view.field === "rank" ? "active" : ""}`}
                                style={{ padding: "2px 8px", fontSize: 11 }}
                                onClick={() => view.toggleSort("rank")}
                                title="Sort by API return / relevance rank (#1 to #N)"
                              >
                                Relevance {view.field === "rank" ? (view.asc ? "↑" : "↓") : ""}
                              </button>
                              <button
                                className={`pill ${view.field === "year" ? "active" : ""}`}
                                style={{ padding: "2px 8px", fontSize: 11 }}
                                onClick={() => view.toggleSort("year")}
                                title="Sort by publication year"
                              >
                                Year {view.field === "year" ? (view.asc ? "↑" : "↓") : ""}
                              </button>
                              <button
                                className={`pill ${view.field === "author" ? "active" : ""}`}
                                style={{ padding: "2px 8px", fontSize: 11 }}
                                onClick={() => view.toggleSort("author")}
                                title="Sort alphabetically by first author"
                              >
                                Author {view.field === "author" ? (view.asc ? "A–Z" : "Z–A") : ""}
                              </button>
                              <button
                                className={`pill ${view.field === "citations" ? "active" : ""}`}
                                style={{ padding: "2px 8px", fontSize: 11 }}
                                onClick={() => view.toggleSort("citations")}
                                title="Sort by global citation count"
                              >
                                Citations {view.field === "citations" ? (view.asc ? "↑" : "↓") : ""}
                              </button>
                              <button
                                className={`pill ${view.field === "venue" ? "active" : ""}`}
                                style={{ padding: "2px 8px", fontSize: 11 }}
                                onClick={() => view.toggleSort("venue")}
                                title="Sort alphabetically by venue (journal, conference or repository)"
                              >
                                Venue {view.field === "venue" ? (view.asc ? "A–Z" : "Z–A") : ""}
                              </button>
                              <span style={{ fontSize: 11, color: "var(--ink-faint)", fontWeight: 600, marginLeft: 8 }}>
                                Group:
                              </span>
                              {(["none", "year", "venue"] as const).map((g) => (
                                <button
                                  key={g}
                                  className={`pill ${view.groupBy === g ? "active" : ""}`}
                                  style={{ padding: "2px 8px", fontSize: 11 }}
                                  onClick={() => view.setGroupBy(g)}
                                  title={
                                    g === "none"
                                      ? "Show one flat list"
                                      : `Group every list in this run by ${g}, keeping the chosen sort inside each group`
                                  }
                                >
                                  {g === "none" ? "None" : g === "year" ? "Year" : "Venue"}
                                </button>
                              ))}
                            </div>
                          </div>
                          {topGroup.length === 0 ? (
                            <div style={{ fontSize: 12, color: "var(--ink-faint)" }}>
                              No candidates passed pre-screening in this run.
                            </div>
                          ) : (
                            renderHitGroups(r, topGroup)
                          )}
                        </div>

                        {/* Middle Group: no abstract, so no relevance decision */}
                        {noAbstractGroup.length > 0 && (
                          <div>
                            <div
                              style={{
                                fontWeight: 700,
                                fontSize: 12.5,
                                color: "#92400e",
                                marginBottom: 8,
                                paddingTop: 8,
                                borderTop: "1px dashed var(--border)",
                              }}
                            >
                              Missing Abstract, Not Screened ({noAbstractGroup.length}):{" "}
                              <span style={{ fontWeight: 500, color: "var(--ink-faint)" }}>
                                no source has an abstract for these, so no relevance decision was made; they are on the fetch list
                              </span>
                            </div>
                            {renderHitGroups(r, noAbstractGroup)}
                          </div>
                        )}

                        {/* Bottom Group: Rejected */}
                        {rejectedGroup.length > 0 && (
                          <div>
                            <div
                              style={{
                                fontWeight: 700,
                                fontSize: 12.5,
                                color: "#991b1b",
                                marginBottom: 8,
                                paddingTop: 8,
                                borderTop: "1px dashed var(--border)",
                              }}
                            >
                              Rejected by Automated Pre-Screen ({rejectedGroup.length}) —{" "}
                              <span style={{ fontWeight: 500, color: "var(--ink-faint)" }}>
                                click any item to inspect pulled metadata &amp; why it was excluded
                              </span>
                            </div>
                            {renderHitGroups(r, rejectedGroup)}
                          </div>
                        )}
                      </div>
                    )}
                  </td>
                </tr>
              )}
            </React.Fragment>
          );
        })}
      </tbody>
    </table>
  );
};
