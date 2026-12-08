// Venue prestige tier: a small T1/T2/T3 mark beside a venue, and a filter for it.
// Tiers are a rubric rating of each canonical venue, with SJR for the journal long tail; see src/utils/venueTier.ts.
import React from "react";
import { describeTier, TIER_KEYS, TIER_MEANING, venueTierOf, type TierKey } from "../utils/venueTier";

export const VenueTierBadge: React.FC<{ venue?: string | null }> = ({ venue }) => {
  const t = venueTierOf(venue);
  if (!t) return null;
  return (
    <span className={`vt vt${t.tier}`} title={describeTier(t)} aria-label={`Venue tier ${t.tier}`}>
      T{t.tier}
    </span>
  );
};

/** The venue cell used by the work tables: tier mark, then the venue name. */
export const VenueCell: React.FC<{ venue?: string | null }> = ({ venue }) => (
  <td style={{ maxWidth: 200, whiteSpace: "normal", fontSize: 12, color: "var(--ink-muted)" }}>
    <VenueTierBadge venue={venue} />
    {venue || "–"}
  </td>
);

const KEY_LABEL: Record<TierKey, string> = { "1": "T1", "2": "T2", "3": "T3", none: "No tier" };
const KEY_TITLE: Record<TierKey, string> = {
  "1": `T1: ${TIER_MEANING[1]}`,
  "2": `T2: ${TIER_MEANING[2]}`,
  "3": `T3: ${TIER_MEANING[3]}`,
  none: "Preprint, book, workshop, megajournal, venue below T3 (SJR Q3 or Q4), or a venue not recognised",
};

/** Multi-select pills: T1, T2, T3, No tier. An empty set means every venue. */
export const TierFilter: React.FC<{
  value: ReadonlySet<TierKey>;
  onChange: (next: Set<TierKey>) => void;
  counts?: Partial<Record<TierKey, number>>;
  /** False inside the filter sidebar, which gives the group its own heading. */
  showLabel?: boolean;
}> = ({ value, onChange, counts, showLabel = true }) => {
  const toggle = (k: TierKey) => {
    const next = new Set(value);
    if (next.has(k)) next.delete(k);
    else next.add(k);
    onChange(next);
  };
  return (
    <div className="pill-group vt-filter" role="group" aria-label="Venue tier">
      {showLabel && (
        <span className="vt-filter-label" title="Venue prestige: rubric rating of the canonical venue, SJR quartile for other journals">
          Tier
        </span>
      )}
      {TIER_KEYS.map((k) => (
        <button key={k} className={`pill ${value.has(k) ? "active" : ""}`} title={KEY_TITLE[k]} onClick={() => toggle(k)}>
          {k === "none" ? KEY_LABEL[k] : <span className={`vt vt${k}`}>{KEY_LABEL[k]}</span>}
          {counts?.[k] != null ? ` ${counts[k]!.toLocaleString()}` : ""}
        </button>
      ))}
    </div>
  );
};
