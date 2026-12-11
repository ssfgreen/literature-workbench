import React from "react";
import type { PrismaSummary } from "../../types";

interface Props {
  rows: PrismaSummary["coverage_matrix"];
}

/** Lens by channel coverage, recall and the gaps each lens still has. */
export const CoverageMatrix: React.FC<Props> = ({ rows }) => (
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
        {rows.map((row) => (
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
);
