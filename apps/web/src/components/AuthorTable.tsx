import React, { useEffect, useMemo, useState } from "react";
import { DISCIPLINE_COLORS } from "../types";
import { fmtCited, type AuthorCredit, type AuthorStat } from "../utils/authorGraph";

interface Props {
  /** Every author of the works shown, with counts over those works. */
  stats: Map<string, AuthorStat>;
  /** How "Cited here" credits co-authors: in full, or split among them. */
  credit: AuthorCredit;
  /** Authors with fewer papers among the works shown are left out. */
  minPapers: number;
  selectedId: string | null;
  onSelect: (id: string | null) => void;
}

type SortKey = "name" | "papers" | "cited" | "globalCited" | "citing" | "selfCited";

const fmt = (n: number) => n.toLocaleString("en-GB");

const COLUMNS: { key: SortKey; label: string; title: string; align: "left" | "right" }[] = [
  { key: "name", label: "Author", title: "Author name, merged across spellings.", align: "left" },
  { key: "papers", label: "Papers", title: "The author's works among the works shown.", align: "right" },
  { key: "cited", label: "Cited here", title: "Citations from other authors' works among the works shown.", align: "right" },
  { key: "globalCited", label: "Global cites", title: "Global citation counts of the author's works shown, added up.", align: "right" },
  { key: "citing", label: "Cites others", title: "Citations from the author's works to works they are not on.", align: "right" },
  { key: "selfCited", label: "Self cites", title: "Citations between two works both by this author.", align: "right" },
];

/** The Browse view's author table: the authors of the works shown, ranked like the author graph. */
export const AuthorTable: React.FC<Props> = ({ stats, credit, minPapers, selectedId, onSelect }) => {
  const [sortKey, setSortKey] = useState<SortKey>("cited");
  const [limit, setLimit] = useState(100);

  const rows = useMemo(() => {
    const list = [...stats.values()].filter((s) => s.papers >= minPapers);
    const tie = (a: AuthorStat, b: AuthorStat) => b.cited - a.cited || b.papers - a.papers || a.name.localeCompare(b.name);
    return list.sort((a, b) => {
      if (sortKey === "name") return a.name.localeCompare(b.name);
      const d = (b[sortKey] as number) - (a[sortKey] as number);
      return d || tie(a, b);
    });
  }, [stats, minPapers, sortKey]);

  // A new list starts from its top rows; an author picked elsewhere (the finder, the inspector) is
  // brought into the shown rows and scrolled to.
  useEffect(() => setLimit(100), [stats, minPapers, sortKey]);
  const selectedIndex = selectedId ? rows.findIndex((s) => s.id === selectedId) : -1;
  useEffect(() => {
    if (selectedIndex < 0) return;
    if (selectedIndex >= limit) setLimit(Math.ceil((selectedIndex + 1) / 100) * 100);
    document.getElementById(`author-row-${selectedId}`)?.scrollIntoView({ block: "nearest" });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selectedId, selectedIndex, limit >= selectedIndex + 1]);

  return (
    <div className="queue-view library-table-pane">
      <div className="mono fs-shown" style={{ marginBottom: 8 }}>
        {fmt(Math.min(limit, rows.length))} of {fmt(rows.length)} authors shown
        {minPapers > 1 ? ` (with ${minPapers} or more papers here)` : ""}
      </div>
      <table className="queue-table work-table author-table">
        <thead>
          <tr>
            <th style={{ width: 28 }}>#</th>
            {COLUMNS.map((c) => (
              <th
                key={c.key}
                style={{ cursor: "pointer", textAlign: c.align, whiteSpace: "nowrap" }}
                title={`${c.key === "cited" && credit === "split" ? "Citations from other authors' works among the works shown, each shared out equally among the cited paper's authors." : c.key === "cited" && credit === "lead" ? "Citations from other authors' works among the works shown, counted only where this author is a lead (first or joint first) author of the cited paper." : c.title} Click to sort.`}
                onClick={() => setSortKey(c.key)}
                aria-sort={sortKey === c.key ? (c.key === "name" ? "ascending" : "descending") : undefined}
              >
                {c.key === "cited" && credit !== "full" ? `Cited here (${credit})` : c.label} {sortKey === c.key ? "▾" : ""}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {rows.slice(0, limit).map((s, idx) => {
            const selected = s.id === selectedId;
            return (
              <tr
                key={s.id}
                id={`author-row-${s.id}`}
                className={selected ? "is-selected" : undefined}
                style={{ cursor: "pointer" }}
                onClick={() => onSelect(selected ? null : s.id)}
              >
                <td className="mono" style={{ color: "var(--ink-faint)" }}>
                  {idx + 1}
                </td>
                <td style={{ fontWeight: 600 }}>
                  <button
                    type="button"
                    className="as-link author-table-name"
                    aria-pressed={selected}
                    onClick={(e) => {
                      e.stopPropagation();
                      onSelect(selected ? null : s.id);
                    }}
                  >
                    <span className="dot" style={{ background: DISCIPLINE_COLORS[s.discipline], marginRight: 6 }} />
                    {s.name}
                  </button>
                  {s.ambiguous && (
                    <span className="ai-faint" style={{ fontWeight: 400, marginLeft: 6 }} title="A common surname: works under this name may be by more than one person">
                      (may be several people)
                    </span>
                  )}
                </td>
                <td className="mono" style={{ textAlign: "right" }}>{fmt(s.papers)}</td>
                <td className="mono" style={{ textAlign: "right" }}>{fmtCited(s.cited)}</td>
                <td className="mono" style={{ textAlign: "right" }}>{fmt(s.globalCited)}</td>
                <td className="mono" style={{ textAlign: "right" }}>{fmt(s.citing)}</td>
                <td className="mono" style={{ textAlign: "right" }}>{fmt(s.selfCited)}</td>
              </tr>
            );
          })}
        </tbody>
      </table>
      {rows.length === 0 && <div style={{ padding: 16, color: "var(--ink-faint)" }}>No authors among the works shown.</div>}
      {rows.length > limit && (
        <div style={{ textAlign: "center", margin: "12px 0" }}>
          <button className="tab-btn" onClick={() => setLimit(limit + 200)}>
            Show 200 more
          </button>
        </div>
      )}
    </div>
  );
};
