import React from "react";
import { formatSearchableRef, googleSearchUrl, type AgentScreen, type SearchRun, type SearchRunHit } from "../../types";
import { buildLibraryDiscoveryUrl } from "../../utils/viewerConfig";
import { useViewerConfig } from "../../utils/useViewerConfig";
import { sourceLabel } from "../../utils/sourceLabel";
import { CheckIcon, CopyIcon, DiscoverEdIcon, DoiIcon, GoogleIcon } from "../ActionIcons";
import { ScoreStrip } from "../AgentScore";
import { VenueTierBadge } from "../VenueTier";
import { stageBadge } from "./styles";

interface HitRowProps {
  run: SearchRun;
  hit: SearchRunHit;
  expanded: boolean;
  onToggle: () => void;
  /** The reference was just copied: show a tick in place of the copy icon. */
  copied: boolean;
  onCopy: () => void;
  /** Agent scores have loaded, so a strip is drawn (empty when this hit has no score). */
  showScore: boolean;
  score: AgentScreen | null;
  onSelectPaper: (id: string) => void;
}

/** One record a search run returned: a summary row, and a drawer with its pulled metadata and screening trace. */
export const HitRow: React.FC<HitRowProps> = ({ run, hit, expanded, onToggle, copied, onCopy, showScore, score, onSelectPaper }) => {
  const viewerConfig = useViewerConfig();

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
        background: expanded ? "#ffffff" : "var(--bg)",
        marginBottom: 6,
        overflow: "hidden",
      }}
    >
      {/* Summary Row (Clickable to inspect pulled metadata & pipeline trace) */}
      <div
        onClick={onToggle}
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
            <span style={{ fontSize: 10, color: "var(--ink-faint)" }}>{expanded ? "▾" : "▸"}</span>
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
            {showScore && (
              <span style={{ marginRight: 6 }}>
                <ScoreStrip score={score} density="micro" />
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
            onClick={onCopy}
            title={`Copy ref: ${formatSearchableRef({ title: hit.title, authors: hit.authors, year: hit.year })}`}
          >
            {copied ? <CheckIcon /> : <CopyIcon />}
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
      {expanded && (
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
