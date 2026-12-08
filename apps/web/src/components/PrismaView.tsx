import React, { useCallback, useEffect, useMemo, useState } from "react";
import {
  formatSearchableRef,
  googleSearchUrl,
  type PipelineStage,
  type PrismaSummary,
  type SearchRun,
  type SearchRunHit,
} from "../types";
import { buildLibraryDiscoveryUrl } from "../utils/viewerConfig";
import { useViewerConfig } from "../utils/useViewerConfig";
import { CheckIcon, CopyIcon, DiscoverEdIcon, DoiIcon, GoogleIcon } from "./ActionIcons";
import { requestQueueView } from "../utils/queueView";
import { NewSearchModal, SearchJobsList } from "./NewSearchPanel";
import { PlusIcon } from "./ActionIcons";
import { isActiveJob, useJobs } from "../utils/jobs";
import type { SearchJob } from "../utils/searchJobs";
import { sourceLabel } from "../utils/sourceLabel";
import { ProximityHistogram, ScoreStrip, useScreeningScores } from "./AgentScore";
import type { AgentScreen } from "../types";
import { VenueTierBadge } from "./VenueTier";
import { isLiveDataSource } from "../utils/dataSource";

const liveRunHitsCache = new Map<string, SearchRunHit[]>();

interface Props {
  prisma?: PrismaSummary;
  onFilterByRun: (runId: string) => void;
  onFilterUnverified: () => void;
  onSelectPaper: (id: string) => void;
  onOpenQueue: () => void;
  pipeline?: PipelineStage[];
  onOpenStage?: (stage: number) => void;
  onOpenScreening?: () => void;
}

const CHANNEL_LABELS: Record<string, { label: string; cls: string }> = {
  database_search: { label: "Database Search", cls: "human" },
  citation_snowball: { label: "Citation Snowball", cls: "bridge" },
  counter_hypothesis: { label: "Counter-Hypothesis", cls: "tier1" },
  hand_import: { label: "Other Methods", cls: "agent" },
};

type PrismaSection = "log" | "pipeline" | "coverage";
type HitSortField = "rank" | "year" | "author" | "citations" | "venue";
type HitGroupBy = "none" | "year" | "venue";

/** A case and whitespace insensitive venue key; "" when the work has no venue. */
const venueKey = (h: SearchRunHit): string => (h.venue ?? "").trim().replace(/\s+/g, " ").toLowerCase();

export const PrismaView: React.FC<Props> = ({
  prisma,
  onFilterByRun,
  onFilterUnverified,
  onSelectPaper,
  onOpenQueue,
  pipeline,
  onOpenStage,
  onOpenScreening,
}) => {
  const viewerConfig = useViewerConfig();
  const [section, setSection] = useState<PrismaSection>("log");
  // Agent scores for search hits, loaded only while the run log is open.
  const scores = useScreeningScores(section === "log");
  const scoreByPaper = useMemo(() => {
    const m = new Map<string, AgentScreen>();
    for (const r of scores.rows?.values() ?? []) if (r.paper_id && r.agent_screen) m.set(r.paper_id, r.agent_screen);
    return m;
  }, [scores.rows]);
  const scoreOfHit = (h: SearchRunHit): AgentScreen | null =>
    (h.screening_id ? scores.rows?.get(h.screening_id)?.agent_screen : null) ?? (h.paper_id ? scoreByPaper.get(h.paper_id) : null) ?? null;
  const [searchOpen, setSearchOpen] = useState(false);
  const [queuedNote, setQueuedNote] = useState<string | null>(null);
  const [expandedRunId, setExpandedRunId] = useState<string | null>(null);
  const [expandedHitKey, setExpandedHitKey] = useState<string | null>(null);
  const [hitSortField, setHitSortField] = useState<HitSortField>("rank");
  const [hitSortAsc, setHitSortAsc] = useState<boolean>(true);
  const [hitGroupBy, setHitGroupBy] = useState<HitGroupBy>("none");
  const [copiedKey, setCopiedKey] = useState<string | null>(null);
  const [runHitsMap, setRunHitsMap] = useState<Record<string, SearchRunHit[]> | null>(null);
  const [loadingHits, setLoadingHits] = useState(false);
  // The recent search jobs, polled while this page is open (shown at the top of the Log).
  const searchJobs = useJobs<SearchJob>("search", 10);
  const [scrollToRunId, setScrollToRunId] = useState<string | null>(null);

  // A finished search job links to its run: open the Log with that run expanded and bring it into view.
  const openRunInLog = (runId: string) => {
    setSection("log");
    setExpandedRunId(runId);
    setScrollToRunId(runId);
  };
  useEffect(() => {
    if (section !== "log" || !scrollToRunId) return;
    document.getElementById(`prisma-run-${scrollToRunId}`)?.scrollIntoView({ block: "start" });
    setScrollToRunId(null);
  }, [section, scrollToRunId]);

  const closeSearch = useCallback(() => setSearchOpen(false), []);

  const toggleHitSort = (field: HitSortField) => {
    if (hitSortField === field) {
      setHitSortAsc((prev) => !prev);
    } else {
      setHitSortField(field);
      // Sensible default direction per field: rank #1->N, author and venue A->Z, year newest->oldest, citations highest->lowest
      setHitSortAsc(field === "rank" || field === "author" || field === "venue");
    }
  };

  const sortHits = (list: SearchRunHit[]): SearchRunHit[] => {
    const arr = [...list];
    const dir = hitSortAsc ? 1 : -1;
    arr.sort((a, b) => {
      if (hitSortField === "year") {
        const ya = a.year ?? (hitSortAsc ? 9999 : -9999);
        const yb = b.year ?? (hitSortAsc ? 9999 : -9999);
        if (ya !== yb) return (ya - yb) * dir;
        return a.rank - b.rank;
      }
      if (hitSortField === "author") {
        const aa = (a.authors[0] || "zzzz").toLowerCase();
        const ab = (b.authors[0] || "zzzz").toLowerCase();
        const cmp = aa.localeCompare(ab);
        if (cmp !== 0) return cmp * dir;
        return (b.year ?? 0) - (a.year ?? 0);
      }
      if (hitSortField === "venue") {
        const va = venueKey(a);
        const vb = venueKey(b);
        // Works with no venue always sink to the bottom, whichever direction.
        if (!va !== !vb) return va ? -1 : 1;
        const cmp = va.localeCompare(vb);
        if (cmp !== 0) return cmp * dir;
        return a.rank - b.rank;
      }
      if (hitSortField === "citations") {
        const ca = a.citation_count ?? -1;
        const cb = b.citation_count ?? -1;
        if (ca !== cb) return (ca - cb) * dir;
        return a.rank - b.rank;
      }
      return (a.rank - b.rank) * dir;
    });
    return arr;
  };

  // Split an already sorted list into Year or Venue groups, keeping the sort order inside each group.
  const groupHits = (list: SearchRunHit[]): { key: string; label: string; hits: SearchRunHit[] }[] => {
    if (hitGroupBy === "none") return [{ key: "all", label: "", hits: list }];
    const groups = new Map<string, { key: string; label: string; hits: SearchRunHit[] }>();
    for (const h of list) {
      let key: string;
      let label: string;
      if (hitGroupBy === "year") {
        key = h.year != null ? String(h.year) : "";
        label = h.year != null ? String(h.year) : "Unknown year";
      } else {
        key = venueKey(h);
        label = key ? (h.venue ?? "").trim() : "Unknown venue";
      }
      const g = groups.get(key);
      if (g) g.hits.push(h);
      else groups.set(key, { key, label, hits: [h] });
    }
    const arr = [...groups.values()];
    arr.sort((a, b) => {
      // The unknown bucket always goes last.
      if (!a.key !== !b.key) return a.key ? -1 : 1;
      if (hitGroupBy === "year") {
        // Newest first, unless the list is sorted by year oldest first.
        const asc = hitSortField === "year" && hitSortAsc;
        return (Number(a.key) - Number(b.key)) * (asc ? 1 : -1);
      }
      // Venues A to Z, unless the list is sorted by venue Z to A.
      const desc = hitSortField === "venue" && !hitSortAsc;
      return a.key.localeCompare(b.key) * (desc ? -1 : 1);
    });
    return arr;
  };

  const renderHitGroups = (r: SearchRun, list: SearchRunHit[]) =>
    hitGroupBy === "none"
      ? list.map((hit) => renderHitRow(r, hit))
      : groupHits(list).map((g) => (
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

  const isLive = isLiveDataSource();

  useEffect(() => {
    if (isLive) return;
    let cancelled = false;
    setLoadingHits(true);
    fetch("/search_run_hits.json")
      .then((r) => (r.ok ? r.json() : null))
      .then((json: Record<string, SearchRunHit[]> | null) => {
        if (!cancelled && json) setRunHitsMap(json);
      })
      .catch(() => {
        // ignore if unavailable
      })
      .finally(() => {
        if (!cancelled) setLoadingHits(false);
      });
    return () => {
      cancelled = true;
    };
  }, [isLive]);

  useEffect(() => {
    if (!isLive || !expandedRunId) return;
    const cached = liveRunHitsCache.get(expandedRunId);
    if (cached) {
      setRunHitsMap((prev) => (prev?.[expandedRunId] ? prev : { ...(prev ?? {}), [expandedRunId]: cached }));
      return;
    }
    let cancelled = false;
    setLoadingHits(true);
    fetch(`/api/search-run-hits?run_id=${encodeURIComponent(expandedRunId)}`)
      .then((r) => (r.ok ? r.json() : null))
      .then((json: { hits?: SearchRunHit[] } | null) => {
        if (cancelled || !json) return;
        const hits = json.hits ?? [];
        liveRunHitsCache.set(expandedRunId, hits);
        setRunHitsMap((prev) => ({ ...(prev ?? {}), [expandedRunId]: hits }));
      })
      .catch(() => {
        // ignore if unavailable
      })
      .finally(() => {
        if (!cancelled) setLoadingHits(false);
      });
    return () => {
      cancelled = true;
    };
  }, [isLive, expandedRunId]);

  const copyRefText = (key: string, title: string, authors: string[], year: number | null) => {
    navigator.clipboard?.writeText(formatSearchableRef({ title, authors, year })).then(() => {
      setCopiedKey(key);
      window.setTimeout(() => setCopiedKey((cur) => (cur === key ? null : cur)), 1500);
    });
  };

  if (!prisma) {
    return (
      <div className="queue-view">
        <h2>PRISMA 2020 &amp; Search Audit</h2>
        <p style={{ color: "var(--ink-faint)" }}>
          No PRISMA metadata in <code>graph.json</code> yet. Run{" "}
          <code>npm run lit -- prisma run-protocol && npm run lit -- export</code>.
        </p>
      </div>
    );
  }

  const { flow, coverage_matrix, runs, provenance_audit: audit } = prisma;
  const sections: { key: PrismaSection; label: string; hint: string; count?: number }[] = [
    { key: "log", label: "Log", hint: "Every PRISMA-S search run and the records it returned, with any search under way at the top", count: runs.length },
    { key: "pipeline", label: "Pipeline", hint: "Provenance audit and the path from identified to synthesised", count: pipeline?.length },
    { key: "coverage", label: "Coverage", hint: "Lens by channel coverage and recall", count: coverage_matrix.length },
  ];
  const activeSearches = searchJobs.jobs.filter((j) => isActiveJob(j) && !j.stale).length;
  const knownRunIds = new Set(runs.map((r) => r.id));
  const boxStyle: React.CSSProperties = {
    background: "var(--panel)",
    border: "1px solid var(--border)",
    borderRadius: 8,
    padding: "12px 14px",
  };
  const exclBoxStyle: React.CSSProperties = {
    background: "#fef2f2",
    border: "1px solid #fecaca",
    borderRadius: 8,
    padding: "12px 14px",
    fontSize: 12,
  };
  const stageBadge: React.CSSProperties = {
    fontSize: 10,
    fontWeight: 700,
    textTransform: "uppercase",
    letterSpacing: "0.06em",
    color: "var(--ink-faint)",
    marginBottom: 4,
  };

  const renderHitRow = (run: SearchRun, hit: SearchRunHit) => {
    const hitKey = `${run.id}::${hit.rank}::${hit.title.slice(0, 24)}`;
    const isExpanded = expandedHitKey === hitKey;

    const statusBadge =
      hit.status === "in_corpus" ? (
        <span className="badge human" title={hit.match_via}>
          ✓ In Corpus
        </span>
      ) : hit.status === "candidate" ? (
        <span className="badge" style={{ background: "#eef2ff", color: "#3730a3", borderColor: "#c7d2fe" }}>
          ? Candidate
        </span>
      ) : hit.status === "needs_abstract" ? (
        <span
          className="badge"
          style={{ background: "#fffbeb", color: "#92400e", borderColor: "#fcd34d" }}
          title="No abstract could be found, so no relevance decision was made"
        >
          ∅ Missing abstract
        </span>
      ) : (
        <span className="badge" style={{ background: "#fef2f2", color: "#991b1b", borderColor: "#fecaca" }}>
          ✕ {hit.reason || "Excluded"}
        </span>
      );

    return (
      <div
        key={hitKey}
        style={{
          border: "1px solid var(--border)",
          borderLeft: `3px solid ${
            hit.status === "in_corpus"
              ? "#059669"
              : hit.status === "needs_abstract"
                ? "#d97706"
                : hit.status !== "rejected"
                  ? "#4f46e5"
                  : "#dc2626"
          }`,
          borderRadius: 6,
          background: isExpanded ? "#ffffff" : "var(--bg)",
          marginBottom: 6,
          overflow: "hidden",
        }}
      >
        {/* Summary Row (Clickable to inspect pulled metadata & pipeline trace) */}
        <div
          onClick={() => setExpandedHitKey(isExpanded ? null : hitKey)}
          style={{
            display: "flex",
            justifyContent: "space-between",
            alignItems: "center",
            gap: 10,
            padding: "7px 10px",
            cursor: "pointer",
            flexWrap: "wrap",
          }}
        >
          <div style={{ flex: "1 1 420px", minWidth: 260 }}>
            <div style={{ display: "flex", alignItems: "center", gap: 6, flexWrap: "wrap", marginBottom: 2 }}>
              <span style={{ fontSize: 10, color: "var(--ink-faint)" }}>{isExpanded ? "▾" : "▸"}</span>
              <span className="mono" style={{ fontSize: 11, color: "var(--ink-faint)" }}>
                #{hit.rank}
              </span>
              {statusBadge}
              <span className="badge mono" style={{ fontSize: 10 }}>
                {sourceLabel(hit.source)}
              </span>
              {hit.year && (
                <span className="mono" style={{ fontSize: 11, color: "var(--ink-muted)" }}>
                  {hit.year}
                </span>
              )}
              {typeof hit.citation_count === "number" && (
                <span className="mono" style={{ fontSize: 10.5, color: "var(--ink-faint)" }}>
                  · {hit.citation_count.toLocaleString()} cites
                </span>
              )}
              {!hit.abstract && hit.notes ? (
                <span
                  className="badge"
                  style={{ fontSize: 9.5, background: "#f5f5f4", color: "#57534e", borderColor: "#d6d3d1" }}
                  title="Monograph, lab report, or working paper using corpus synthesis notes instead of a journal abstract"
                >
                  corpus note
                </span>
              ) : !hit.abstract && run.channel !== "hand_import" ? (
                <span
                  className="badge"
                  style={{ fontSize: 9.5, background: "#fffbeb", color: "#92400e", borderColor: "#fde68a" }}
                  title="API response did not include an abstract; pre-screen ran on title only"
                >
                  no abstract in API
                </span>
              ) : null}
            </div>
            <div style={{ fontWeight: 600, fontSize: 12.5, color: "var(--ink)" }}>
              {scores.rows && (
                <span style={{ marginRight: 6 }}>
                  <ScoreStrip score={scoreOfHit(hit)} density="micro" />
                </span>
              )}
              {hit.title}
            </div>
            <div style={{ fontSize: 11, color: "var(--ink-faint)", marginTop: 1 }}>
              {hit.authors.length > 0 ? hit.authors.slice(0, 4).join(", ") : "Authors not returned"}
              {hit.authors.length > 4 ? " et al." : ""}
              {hit.venue ? (
                <>
                  {" · "}
                  <VenueTierBadge venue={hit.venue} />
                  {hit.venue}
                </>
              ) : (
                ""
              )}
            </div>
          </div>

          <div
            className="link-row"
            onClick={(e) => e.stopPropagation()}
            style={{ flexShrink: 0 }}
          >
            <button
              className="ext-link icon-only"
              style={{ cursor: "pointer", fontFamily: "inherit", color: "var(--ink-muted)" }}
              onClick={() => copyRefText(hitKey, hit.title, hit.authors, hit.year)}
              title={`Copy ref: ${formatSearchableRef({ title: hit.title, authors: hit.authors, year: hit.year })}`}
            >
              {copiedKey === hitKey ? <CheckIcon /> : <CopyIcon />}
            </button>
            <a
              className="ext-link icon-only"
              href={googleSearchUrl({ title: hit.title, authors: hit.authors, year: hit.year })}
              target="_blank"
              rel="noreferrer"
              title={`Google Search: ${hit.title}`}
            >
              <GoogleIcon />
            </a>
            {(() => {
              const discoveryUrl = buildLibraryDiscoveryUrl({ title: hit.title, authors: hit.authors }, viewerConfig);
              return discoveryUrl ? (
                <a
                  className="ext-link icon-only"
                  href={discoveryUrl}
                  target="_blank"
                  rel="noreferrer"
                  style={{ color: "#041e42" }}
                  title={`Search Library Discovery: ${hit.title}`}
                >
                  <DiscoverEdIcon />
                </a>
              ) : null;
            })()}
            {hit.doi && (
              <a className="ext-link" href={`https://doi.org/${hit.doi}`} target="_blank" rel="noreferrer">
                <DoiIcon />
                DOI
              </a>
            )}
            {hit.status === "in_corpus" && hit.paper_id && (
              <button
                className="pill active"
                style={{ padding: "3px 8px", fontSize: 11 }}
                onClick={() => onSelectPaper(hit.paper_id!)}
              >
                Open in Graph →
              </button>
            )}
          </div>
        </div>

        {/* Expanded Pulled Metadata & Pipeline Trace Drawer */}
        {isExpanded && (
          <div
            style={{
              borderTop: "1px solid var(--border)",
              padding: "10px 12px",
              background: "#fafaf9",
              fontSize: 11.5,
              display: "flex",
              flexDirection: "column",
              gap: 10,
            }}
          >
            {/* 1. Pipeline Decision Trace */}
            <div
              style={{
                padding: "8px 10px",
                borderRadius: 6,
                background:
                  hit.status === "in_corpus" ? "#ecfdf5" : hit.status === "candidate" ? "#eef2ff" : hit.status === "needs_abstract" ? "#fffbeb" : "#fef2f2",
                border: `1px solid ${
                  hit.status === "in_corpus" ? "#a7f3d0" : hit.status === "candidate" ? "#c7d2fe" : hit.status === "needs_abstract" ? "#fcd34d" : "#fecaca"
                }`,
              }}
            >
              <div style={{ fontWeight: 700, fontSize: 10.5, textTransform: "uppercase", letterSpacing: "0.05em", marginBottom: 4 }}>
                Pipeline Screening &amp; Matching Trace
              </div>
              <div>{hit.rationale || "No rationale recorded."}</div>
              {hit.paper_id && (
                <div className="mono" style={{ marginTop: 3 }}>
                  Matched corpus ID: <strong>{hit.paper_id}</strong> {hit.match_via ? `(${hit.match_via})` : ""}
                </div>
              )}
              {hit.matched_terms && (
                <div style={{ display: "flex", gap: 14, flexWrap: "wrap", marginTop: 6 }}>
                  <div>
                    <span style={{ fontWeight: 600 }}>Domain Context Terms: </span>
                    {hit.matched_terms.context.length > 0 ? (
                      hit.matched_terms.context.map((t) => (
                        <span key={t} className="badge mono" style={{ marginRight: 4, background: "#ffffff" }}>
                          {t}
                        </span>
                      ))
                    ) : (
                      <span style={{ color: "#991b1b" }}>none matched</span>
                    )}
                  </div>
                  <div>
                    <span style={{ fontWeight: 600 }}>Mechanism Terms: </span>
                    {hit.matched_terms.mechanism.length > 0 ? (
                      hit.matched_terms.mechanism.map((t) => (
                        <span key={t} className="badge mono" style={{ marginRight: 4, background: "#ffffff" }}>
                          {t}
                        </span>
                      ))
                    ) : (
                      <span style={{ color: "#991b1b" }}>none matched</span>
                    )}
                  </div>
                </div>
              )}
            </div>

            {/* 2. Pulled API Metadata Grid */}
            <div>
              <div style={{ ...stageBadge, marginBottom: 5 }}>Pulled Metadata from {sourceLabel(hit.source)}</div>
              <div
                style={{
                  display: "grid",
                  gridTemplateColumns: "repeat(auto-fit, minmax(210px, 1fr))",
                  gap: "6px 14px",
                  background: "#ffffff",
                  border: "1px solid var(--border)",
                  borderRadius: 6,
                  padding: "8px 10px",
                }}
              >
                <div>
                  <span style={{ color: "var(--ink-faint)" }}>Source &amp; Rank:</span>{" "}
                  <strong className="mono">
                    {sourceLabel(hit.source)} #{hit.rank}
                  </strong>
                </div>
                <div>
                  <span style={{ color: "var(--ink-faint)" }}>Year:</span>{" "}
                  <span className="mono">{hit.year ?? "—"}</span>
                </div>
                <div>
                  <span style={{ color: "var(--ink-faint)" }}>Venue:</span> <VenueTierBadge venue={hit.venue} />
                  {hit.venue || "—"}
                </div>
                <div>
                  <span style={{ color: "var(--ink-faint)" }}>Global Citations:</span>{" "}
                  <span className="mono">{hit.citation_count?.toLocaleString() ?? "—"}</span>
                </div>
                <div>
                  <span style={{ color: "var(--ink-faint)" }}>DOI:</span>{" "}
                  {hit.doi ? (
                    <a className="mono" href={`https://doi.org/${hit.doi}`} target="_blank" rel="noreferrer">
                      {hit.doi}
                    </a>
                  ) : (
                    "—"
                  )}
                </div>
                <div>
                  <span style={{ color: "var(--ink-faint)" }}>OpenAlex ID:</span>{" "}
                  {hit.openalex_id ? (
                    <a
                      className="mono"
                      href={`https://openalex.org/${hit.openalex_id}`}
                      target="_blank"
                      rel="noreferrer"
                    >
                      {hit.openalex_id}
                    </a>
                  ) : (
                    "—"
                  )}
                </div>
                <div>
                  <span style={{ color: "var(--ink-faint)" }}>Semantic Scholar ID:</span>{" "}
                  {hit.s2_id ? (
                    <a
                      className="mono"
                      href={`https://www.semanticscholar.org/paper/${hit.s2_id}`}
                      target="_blank"
                      rel="noreferrer"
                      title={hit.s2_id}
                    >
                      {hit.s2_id.slice(0, 12)}…
                    </a>
                  ) : (
                    "—"
                  )}
                </div>
                <div>
                  <span style={{ color: "var(--ink-faint)" }}>arXiv / ERIC ID:</span>{" "}
                  <span className="mono">{[hit.arxiv_id && `arXiv:${hit.arxiv_id}`, hit.eric_id].filter(Boolean).join(" · ") || "—"}</span>
                </div>
                <div>
                  <span style={{ color: "var(--ink-faint)" }}>OA PDF URL:</span>{" "}
                  {hit.oa_pdf_url ? (
                    <a href={hit.oa_pdf_url} target="_blank" rel="noreferrer">
                      Open PDF ↗
                    </a>
                  ) : (
                    "—"
                  )}
                </div>
                <div style={{ gridColumn: "1 / -1" }}>
                  <span style={{ color: "var(--ink-faint)" }}>Authors:</span>{" "}
                  {hit.authors.length > 0 ? hit.authors.join("; ") : "—"}
                </div>
              </div>
            </div>

            {/* 3. Pulled Abstract or Corpus Synthesis Note */}
            <div>
              <div style={{ ...stageBadge, marginBottom: 4 }}>
                {hit.abstract
                  ? "Pulled Abstract"
                  : hit.notes
                    ? "Corpus Synthesis Note (Book / Report — no journal abstract)"
                    : "Pulled Abstract"}
              </div>
              {hit.abstract ? (
                <div
                  style={{
                    background: "#ffffff",
                    border: "1px solid var(--border)",
                    borderRadius: 6,
                    padding: "8px 10px",
                    lineHeight: 1.5,
                    color: "var(--ink-muted)",
                  }}
                >
                  {hit.abstract}
                </div>
              ) : hit.notes ? (
                <div
                  style={{
                    background: "#ffffff",
                    border: "1px solid var(--border)",
                    borderRadius: 6,
                    padding: "8px 10px",
                    lineHeight: 1.5,
                    color: "var(--ink-muted)",
                    whiteSpace: "pre-line",
                  }}
                >
                  {hit.notes}
                </div>
              ) : (
                <div
                  style={{
                    background: "#fffbeb",
                    border: "1px solid #fde68a",
                    borderRadius: 6,
                    padding: "7px 10px",
                    color: "#92400e",
                  }}
                >
                  {run.channel === "hand_import" ? (
                    <>No abstract or synthesis note recorded yet for this corpus entry.</>
                  ) : (
                    <>
                      No abstract was returned by <strong>{sourceLabel(hit.source)}</strong> for this record (many publishers omit
                      abstracts in Crossref deposits), so automated pre-screening evaluated the title only.
                    </>
                  )}
                </div>
              )}
            </div>
          </div>
        )}
      </div>
    );
  };

  return (
    <div className="prisma-layout">
      <nav className="sidebar prisma-nav" aria-label="PRISMA and audit sections">
        <button
          type="button"
          className="new-search-btn"
          data-testid="new-search-open"
          onClick={() => setSearchOpen(true)}
          title="Submit a query: a worker searches, records the run and screens the results"
        >
          <PlusIcon />
          <span>New search</span>
          {activeSearches > 0 && (
            <span className="mono" title={`${activeSearches} under way`}>
              {activeSearches}
            </span>
          )}
        </button>
        <h3>Searches</h3>
        {sections.map((s) => (
          <button
            key={s.key}
            className={`prisma-nav-btn ${section === s.key ? "active" : ""}`}
            aria-current={section === s.key ? "page" : undefined}
            onClick={() => setSection(s.key)}
            title={s.hint}
          >
            <span>{s.label}</span>
            {s.count !== undefined && <span className="mono">{s.count.toLocaleString()}</span>}
          </button>
        ))}
      </nav>
      <div className="queue-view prisma-main">
      <div style={{ maxWidth: 1240 }}>
      <div style={{ marginBottom: 18 }}>
        <h2 style={{ margin: 0, fontFamily: "var(--font-serif)", fontSize: 20 }}>
          PRISMA 2020 Flow, Provenance Verification &amp; Pipeline Inspector
        </h2>
      </div>

      {/* Gold-Standard Provenance Verification Bar */}
      {section === "pipeline" && audit && (
        <div
          style={{
            ...boxStyle,
            marginBottom: 20,
            background: "#fafaf9",
            borderColor: "#d6d3d1",
          }}
        >
          <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", flexWrap: "wrap", gap: 10, marginBottom: 8 }}>
            <div>
              <div style={stageBadge}>Corpus Provenance Audit (PRISMA-S Protocol)</div>
              <div style={{ fontSize: 13 }}>
                <strong style={{ color: "#065f46" }}>{audit.database_verified}</strong> verified by live PRISMA-S DB search ·{" "}
                <strong style={{ color: "#3730a3" }}>{audit.citation_verified}</strong> verified by 1–2 hop citation chain ·{" "}
                <strong style={{ color: "#92400e" }}>{audit.unverified_curated_only}</strong> via Other Methods (`OM1`–`OM4`) ·{" "}
                <strong>{audit.verified_pct}% formally verified</strong>
              </div>
            </div>
            {audit.unverified_curated_only > 0 && (
              <button className="pill" onClick={onFilterUnverified}>
                Inspect {audit.unverified_curated_only} Other-Methods Works on Graph →
              </button>
            )}
          </div>
          <div style={{ display: "flex", height: 10, borderRadius: 999, overflow: "hidden", background: "#e7e5e4" }}>
            <div
              style={{
                width: `${(audit.database_verified / Math.max(1, audit.total_papers)) * 100}%`,
                background: "#059669",
              }}
              title={`Database-search verified: ${audit.database_verified}`}
            />
            <div
              style={{
                width: `${(audit.citation_verified / Math.max(1, audit.total_papers)) * 100}%`,
                background: "#4f46e5",
              }}
              title={`Citation-chain verified: ${audit.citation_verified}`}
            />
            <div
              style={{
                width: `${(audit.unverified_curated_only / Math.max(1, audit.total_papers)) * 100}%`,
                background: "#f59e0b",
              }}
              title={`Other Methods (OM1-OM4): ${audit.unverified_curated_only}`}
            />
          </div>
        </div>
      )}

      {/* One linear path: every work sits at exactly one stage */}
      {section === "pipeline" && pipeline && pipeline.length > 0 && (
        <div style={{ marginBottom: 24 }}>
          <h3 style={{ margin: "0 0 2px", fontFamily: "var(--font-serif)", fontSize: 16 }}>Pipeline: One Path From Identified to Synthesised</h3>
          <div style={{ fontSize: 11.5, color: "var(--ink-faint)", marginBottom: 10 }}>
            Each stage is a subset of the one above it. The counts on the right of each row are what stops at that stage. Relevance
            is only judged with an abstract in hand: a record with no abstract is neither excluded nor offered for screening, it
            goes on the fetch list. The graph draws stage 2 onwards, and only works that have an abstract.
          </div>
          <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
            {pipeline.map((p) => {
              const top = pipeline[0].count || 1;
              const width = Math.max(3, Math.sqrt(p.count / top) * 100);
              return (
                <div key={p.stage} className="stack-on-mobile" style={{ display: "grid", gridTemplateColumns: "minmax(0, 1.5fr) minmax(0, 1fr)", gap: 14, alignItems: "center" }}>
                  <div style={{ ...boxStyle, position: "relative", overflow: "hidden", padding: "8px 12px" }}>
                    <div style={{ position: "absolute", inset: 0, width: `${width}%`, background: "#eff6ff" }} />
                    <div style={{ position: "relative", display: "flex", alignItems: "baseline", gap: 10, flexWrap: "wrap" }}>
                      <span className="mono" style={{ color: "var(--ink-faint)" }}>
                        {p.stage}
                      </span>
                      <strong style={{ fontSize: 13.5 }}>{p.label}</strong>
                      <strong className="mono" style={{ fontSize: 14 }}>
                        {p.count.toLocaleString()}
                      </strong>
                      <span style={{ color: "var(--ink-faint)", fontSize: 11.5 }}>{p.description}</span>
                      <span style={{ marginLeft: "auto", display: "flex", gap: 6 }}>
                        {p.stage === 2 && onOpenScreening && (
                          <button className="pill" onClick={onOpenScreening}>
                            Screen →
                          </button>
                        )}
                        {p.stage >= 2 && onOpenStage && (
                          <button
                            className="pill"
                            onClick={() => onOpenStage(p.stage)}
                            title={`${p.in_graph.toLocaleString()} of these have an abstract and are drawn in the graph`}
                          >
                            Graph ({p.in_graph.toLocaleString()}) →
                          </button>
                        )}
                      </span>
                    </div>
                  </div>
                  <div style={{ fontSize: 12, color: "var(--ink-muted)" }}>
                    {p.dropped > 0 && (
                      <>
                        ↳ <strong>{p.dropped.toLocaleString()}</strong> {p.dropped_label}
                      </>
                    )}
                    {(p.also_dropped ?? [])
                      .filter((d) => d.count > 0)
                      .map((d) => (
                        <div key={d.key} style={{ marginTop: 3 }} data-pipeline-drop={d.key}>
                          ↳ <strong>{d.count.toLocaleString()}</strong> {d.label}{" "}
                          {d.key === "missing_abstract" && (
                            <button
                              className="pill"
                              style={{ padding: "1px 8px", fontSize: 11 }}
                              onClick={() => {
                                requestQueueView("missing_abstract");
                                onOpenQueue();
                              }}
                            >
                              Fetch list →
                            </button>
                          )}
                        </div>
                      ))}
                  </div>
                </div>
              );
            })}
          </div>
        </div>
      )}

      {/* PRISMA-S Search Run Registry with Click-to-Inspect Full Responses */}
      {section === "log" && (
      <div style={{ marginBottom: 28 }}>
        {queuedNote && (
          <div data-testid="ns-status" role="status" style={{ fontSize: 12, fontWeight: 500, color: "#065f46", marginBottom: 8, display: "flex", gap: 8, alignItems: "baseline" }}>
            ✓ {queuedNote}
            <button type="button" className="pill" style={{ fontSize: 11, padding: "1px 8px" }} onClick={() => setQueuedNote(null)}>
              Dismiss
            </button>
          </div>
        )}
        <SearchJobsList
          jobs={searchJobs}
          knownRunIds={knownRunIds}
          onOpenRun={openRunInLog}
          onOpenScreening={onOpenScreening}
          onOpenMissingAbstracts={() => {
            requestQueueView("missing_abstract");
            onOpenQueue();
          }}
        />
        <div style={{ display: "flex", justifyContent: "space-between", alignItems: "baseline", flexWrap: "wrap", gap: 8, marginBottom: 8 }}>
          <div>
            <h3 style={{ margin: 0, fontFamily: "var(--font-serif)", fontSize: 16 }}>
              PRISMA-S Search Run Log — Click Any Run to Inspect Full Responses ({runs.length} Runs)
            </h3>
            <div style={{ fontSize: 11.5, color: "var(--ink-faint)", marginTop: 2 }}>
              Click any row to open all returned papers (corpus matches &amp; candidates at the top, auto-rejected
              below), then click any paper to inspect its pulled API metadata &amp; screening trace.
            </div>
          </div>
        </div>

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
              const topGroup = sortHits(rawTop);
              const rejectedGroup = sortHits(rawRejected);
              const noAbstractGroup = sortHits(rawNoAbstract);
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
                    onClick={() => setExpandedRunId(isOpen ? null : r.id)}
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
                          onClick={() => setExpandedRunId(isOpen ? null : r.id)}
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
                        {loadingHits && hits.length === 0 ? (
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
                                    className={`pill ${hitSortField === "rank" ? "active" : ""}`}
                                    style={{ padding: "2px 8px", fontSize: 11 }}
                                    onClick={() => toggleHitSort("rank")}
                                    title="Sort by API return / relevance rank (#1 to #N)"
                                  >
                                    Relevance {hitSortField === "rank" ? (hitSortAsc ? "↑" : "↓") : ""}
                                  </button>
                                  <button
                                    className={`pill ${hitSortField === "year" ? "active" : ""}`}
                                    style={{ padding: "2px 8px", fontSize: 11 }}
                                    onClick={() => toggleHitSort("year")}
                                    title="Sort by publication year"
                                  >
                                    Year {hitSortField === "year" ? (hitSortAsc ? "↑" : "↓") : ""}
                                  </button>
                                  <button
                                    className={`pill ${hitSortField === "author" ? "active" : ""}`}
                                    style={{ padding: "2px 8px", fontSize: 11 }}
                                    onClick={() => toggleHitSort("author")}
                                    title="Sort alphabetically by first author"
                                  >
                                    Author {hitSortField === "author" ? (hitSortAsc ? "A–Z" : "Z–A") : ""}
                                  </button>
                                  <button
                                    className={`pill ${hitSortField === "citations" ? "active" : ""}`}
                                    style={{ padding: "2px 8px", fontSize: 11 }}
                                    onClick={() => toggleHitSort("citations")}
                                    title="Sort by global citation count"
                                  >
                                    Citations {hitSortField === "citations" ? (hitSortAsc ? "↑" : "↓") : ""}
                                  </button>
                                  <button
                                    className={`pill ${hitSortField === "venue" ? "active" : ""}`}
                                    style={{ padding: "2px 8px", fontSize: 11 }}
                                    onClick={() => toggleHitSort("venue")}
                                    title="Sort alphabetically by venue (journal, conference or repository)"
                                  >
                                    Venue {hitSortField === "venue" ? (hitSortAsc ? "A–Z" : "Z–A") : ""}
                                  </button>
                                  <span style={{ fontSize: 11, color: "var(--ink-faint)", fontWeight: 600, marginLeft: 8 }}>
                                    Group:
                                  </span>
                                  {(["none", "year", "venue"] as const).map((g) => (
                                    <button
                                      key={g}
                                      className={`pill ${hitGroupBy === g ? "active" : ""}`}
                                      style={{ padding: "2px 8px", fontSize: 11 }}
                                      onClick={() => setHitGroupBy(g)}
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
      </div>
      )}

      {/* Coverage & Blind-Spot Matrix */}
      {section === "coverage" && (
      <div style={{ marginBottom: 26 }}>
        <h3 style={{ margin: "0 0 8px 0", fontFamily: "var(--font-serif)", fontSize: 16 }}>
          Lens × Channel Coverage &amp; PRISMA Recall Matrix
        </h3>
        <table className="queue-table">
          <thead>
            <tr>
              <th>Research Lens</th>
              <th>Papers (FT)</th>
              <th>DB / Cite / OM</th>
              <th>Recall</th>
              <th>DB / Counter Runs</th>
              <th>Databases Queried</th>
              <th>Detected Gaps</th>
            </tr>
          </thead>
          <tbody>
            {coverage_matrix.map((row) => (
              <tr key={row.lens_id}>
                <td>
                  <strong>{row.lens_name}</strong>
                  <div className="mono" style={{ color: "var(--ink-faint)" }}>
                    {row.lens_id}
                    {row.last_searched ? ` · last: ${row.last_searched}` : ""}
                  </div>
                </td>
                <td className="mono">
                  {row.total_papers} ({row.full_text_papers})
                </td>
                <td className="mono">
                  <span style={{ color: "#065f46" }}>{row.verified_db ?? 0}</span> /{" "}
                  <span style={{ color: "#3730a3" }}>{row.verified_citation ?? 0}</span> /{" "}
                  <span style={{ color: "#92400e" }}>{row.unverified_curated ?? 0}</span>
                </td>
                <td className="mono">
                  <strong>{row.recall_pct ?? 0}%</strong>
                </td>
                <td className="mono">
                  {row.database_runs} / {row.counter_hypothesis_runs}
                </td>
                <td>{row.databases_used.length ? row.databases_used.join(", ") : "—"}</td>
                <td>
                  {row.gaps.length === 0 ? (
                    <span className="badge human">✓ Verified</span>
                  ) : (
                    <div style={{ display: "flex", flexDirection: "column", gap: 3 }}>
                      {row.gaps.map((g, i) => (
                        <span key={i} className="badge agent" style={{ width: "fit-content" }}>
                          ⚠ {g}
                        </span>
                      ))}
                    </div>
                  )}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      )}
      </div>
      </div>
      <NewSearchModal
        open={searchOpen}
        onClose={closeSearch}
        jobs={searchJobs}
        onQueued={(message) => {
          setQueuedNote(message);
          setSection("log");
        }}
      />
    </div>
  );
};
