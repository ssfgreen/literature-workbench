import React from "react";
import type { PrismaSummary } from "../../types";
import { boxStyle, stageBadge } from "./styles";

interface Props {
  audit: NonNullable<PrismaSummary["provenance_audit"]>;
  onFilterUnverified: () => void;
}

/** How the corpus was verified: database search, citation chain, or other methods only. */
export const ProvenanceAudit: React.FC<Props> = ({ audit, onFilterUnverified }) => (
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
);
