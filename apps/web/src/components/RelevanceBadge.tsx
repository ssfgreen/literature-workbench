import React from "react";
import { RELEVANCE_PART_LABELS, type RelevancePart, type RelevanceScore } from "../types";

export const RELEVANCE_PART_COLORS: Record<RelevancePart, string> = {
  cited_by_included: "#1d4ed8",
  cites_included: "#059669",
  queries: "#b45309",
  terms: "#7c3aed",
  citations: "#78716c",
};

export const RELEVANCE_PART_ORDER: RelevancePart[] = [
  "cited_by_included",
  "cites_included",
  "queries",
  "terms",
  "citations",
];

export function formatRelevanceTooltip(relevance?: RelevanceScore | null, emptyText = "No relevance breakdown available"): string {
  if (!relevance) return emptyText;
  return RELEVANCE_PART_ORDER.map((p) => `${RELEVANCE_PART_LABELS[p]}: ${relevance.parts[p]}`).join("\n");
}

export function formatRelevanceInline(relevance: RelevanceScore): string {
  const parts = RELEVANCE_PART_ORDER.filter((p) => relevance.parts[p] > 0).map(
    (p) => `${RELEVANCE_PART_LABELS[p].toLowerCase()} ${relevance.parts[p]}`
  );
  return parts.length ? parts.join(", ") : "no matching signals yet";
}

export const RelevanceBar: React.FC<{
  relevance?: RelevanceScore | null;
  fallbackScore?: number;
  emptyText?: string;
}> = ({ relevance, fallbackScore, emptyText = "No relevance breakdown available" }) => {
  const score = relevance?.score ?? fallbackScore;
  return (
    <div style={{ display: "flex", alignItems: "center", gap: 6 }}>
      <strong className="mono" style={{ fontSize: 13, width: 22, textAlign: "right" }}>
        {score ?? "–"}
      </strong>
      <div
        style={{ display: "flex", height: 8, width: 84, background: "var(--panel-alt)", borderRadius: 2, overflow: "hidden" }}
        title={formatRelevanceTooltip(relevance, emptyText)}
      >
        {relevance &&
          RELEVANCE_PART_ORDER.map((p) => (
            <div key={p} style={{ width: `${relevance.parts[p]}%`, background: RELEVANCE_PART_COLORS[p] }} />
          ))}
      </div>
    </div>
  );
};

export const RelevanceLegend: React.FC<{
  weights?: Record<RelevancePart, { points: number; saturates_at: string }> | null;
  /** Inside the filter sidebar: one part per line, no box (the sidebar gives it a heading). */
  inSidebar?: boolean;
}> = ({ weights, inSidebar = false }) => {
  if (!weights) return null;
  if (inSidebar) {
    return (
      <ul className="relevance-legend-side">
        {RELEVANCE_PART_ORDER.map((p) => {
          const w = weights[p];
          if (!w) return null;
          return (
            <li key={p} title={`Full marks when ${w.saturates_at}`}>
              <span style={{ width: 9, height: 9, borderRadius: 2, background: RELEVANCE_PART_COLORS[p], display: "inline-block", flex: "none" }} />
              <span>{RELEVANCE_PART_LABELS[p]}</span>
              <span className="mono">{w.points}</span>
            </li>
          );
        })}
      </ul>
    );
  }
  return (
    <div
      className="relevance-legend"
      style={{
        margin: "12px 0",
        padding: "8px 12px",
        background: "var(--panel)",
        border: "1px solid var(--border)",
        borderRadius: 8,
        fontSize: 11.5,
        display: "flex",
        gap: 14,
        flexWrap: "wrap",
        alignItems: "center",
      }}
    >
      <strong>Relevance score (0 to 100) =</strong>
      {RELEVANCE_PART_ORDER.map((p) => {
        const w = weights[p];
        if (!w) return null;
        return (
          <span key={p} title={`Full marks when ${w.saturates_at}`} style={{ display: "inline-flex", alignItems: "center", gap: 5 }}>
            <span style={{ width: 9, height: 9, borderRadius: 2, background: RELEVANCE_PART_COLORS[p], display: "inline-block" }} />
            {RELEVANCE_PART_LABELS[p]} <span className="mono">({w.points})</span>
          </span>
        );
      })}
    </div>
  );
};
