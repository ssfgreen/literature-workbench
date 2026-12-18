import React, { useId, useMemo, useState } from "react";
import { normaliseName, type AuthorIndex } from "../utils/authorIdentity";
import { CREDIT_CHOICES, LINKS_CHOICES, PAPERS_CHOICES, TOP_CHOICES, fmtCited, sizeValueOf, type AuthorCredit, type AuthorGraph, type AuthorSizeBy, type AuthorStat } from "../utils/authorGraph";
import { sizeScale } from "./graph/authorSizes";
import { linkStyle } from "./graph/authorDraw";

export { LINKS_CHOICES, PAPERS_CHOICES, TOP_CHOICES };
export const MIN_WEIGHT_RANGE = [1, 10] as const;
const MAX_MATCHES = 12;

const fmt = (n: number) => n.toLocaleString("en-GB");

interface FinderProps {
  stats: Map<string, AuthorStat>;
  index: AuthorIndex;
  topIds: Set<string>;
  topN: number;
  onPick: (id: string) => void;
}

/** Find author: a combobox over every author with works in scope, shown or not. */
const AuthorFinder: React.FC<FinderProps> = ({ stats, index, topIds, topN, onPick }) => {
  const [q, setQ] = useState("");
  const [open, setOpen] = useState(false);
  const [active, setActive] = useState(0);
  const listId = useId();

  const hay = useMemo(() => {
    const out: Array<{ stat: AuthorStat; text: string; tokens: string[] }> = [];
    for (const s of stats.values()) {
      const names = [s.name, ...(index.authors.get(s.id)?.variants ?? [])].map((n) => normaliseName(n).replace(/,/g, " "));
      const text = [...new Set(names)].join(" | ");
      out.push({ stat: s, text, tokens: text.split(/[ |]+/).filter(Boolean) });
    }
    return out;
  }, [stats, index]);

  const matches = useMemo(() => {
    const nq = normaliseName(q).replace(/,/g, " ").trim();
    if (!nq) return [];
    const words = nq.split(" ");
    const prefix: AuthorStat[] = [];
    const sub: AuthorStat[] = [];
    for (const h of hay) {
      if (words.every((w) => h.tokens.some((t) => t.startsWith(w)))) prefix.push(h.stat);
      else if (h.text.includes(nq)) sub.push(h.stat);
    }
    const byCited = (a: AuthorStat, b: AuthorStat) => b.cited - a.cited || (a.id < b.id ? -1 : 1);
    return [...prefix.sort(byCited), ...sub.sort(byCited)].slice(0, MAX_MATCHES);
  }, [q, hay]);

  const pick = (s: AuthorStat) => {
    onPick(s.id);
    setQ("");
    setOpen(false);
  };
  const expanded = open && matches.length > 0;
  const optId = (i: number) => `${listId}-opt-${i}`;

  return (
    <div className="af-wrap">
      <input
        className="search-input"
        role="combobox"
        aria-label="Find author"
        aria-expanded={expanded}
        aria-controls={listId}
        aria-autocomplete="list"
        aria-activedescendant={expanded ? optId(Math.min(active, matches.length - 1)) : undefined}
        placeholder={`Find among ${fmt(stats.size)} authors...`}
        value={q}
        onChange={(e) => {
          setQ(e.target.value);
          setOpen(true);
          setActive(0);
        }}
        onFocus={() => setOpen(true)}
        onBlur={() => window.setTimeout(() => setOpen(false), 150)}
        onKeyDown={(e) => {
          if (e.key === "ArrowDown") {
            e.preventDefault();
            setOpen(true);
            setActive((a) => Math.min(matches.length - 1, a + 1));
          } else if (e.key === "ArrowUp") {
            e.preventDefault();
            setActive((a) => Math.max(0, a - 1));
          } else if (e.key === "Enter") {
            const m = matches[Math.min(active, matches.length - 1)];
            if (expanded && m) {
              e.preventDefault();
              pick(m);
            }
          } else if (e.key === "Escape") {
            e.stopPropagation();
            if (expanded) setOpen(false);
            else setQ("");
          }
        }}
      />
      {expanded && (
        <ul className="af-list" role="listbox" id={listId} aria-label="Matching authors">
          {matches.map((s, i) => (
            <li
              key={s.id}
              id={optId(i)}
              role="option"
              aria-selected={i === active}
              className={i === active ? "active" : ""}
              onMouseDown={(e) => {
                e.preventDefault();
                pick(s);
              }}
              onMouseEnter={() => setActive(i)}
            >
              <div className="af-name">
                {s.name}
                {s.ambiguous && <span className="af-amb"> · initials only, may be several people</span>}
              </div>
              <div className="af-meta">
                cited {fmtCited(s.cited)} · {fmt(s.papers)} {s.papers === 1 ? "paper" : "papers"}
                {!topIds.has(s.id) && <span className="af-out"> · not in the top {fmt(topN)}</span>}
              </div>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
};

interface BlockProps {
  sizeBy: AuthorSizeBy;
  onSizeBy: (by: AuthorSizeBy) => void;
  /** Full credit to every co-author of a cited paper, or split among them. */
  credit: AuthorCredit;
  onCredit: (c: AuthorCredit) => void;
  stats: Map<string, AuthorStat>;
  graph: AuthorGraph;
  index: AuthorIndex;
  topIds: Set<string>;
  topN: number;
  minPapers: number;
  linksPerAuthor: number;
  minWeight: number;
  isDefault: boolean;
  selectedId: string | null;
  onTopN: (n: number) => void;
  onMinPapers: (n: number) => void;
  onLinksPerAuthor: (n: number) => void;
  onMinWeight: (n: number) => void;
  onReset: () => void;
  onPick: (id: string) => void;
  /** The table display: only the finder and the papers cut apply, so the graph's own controls are left out. */
  table?: boolean;
}

function PillRow<T extends number>({
  label,
  caption,
  values,
  value,
  onChange,
  render,
}: {
  label: string;
  caption: string;
  values: T[];
  value: T;
  onChange: (v: T) => void;
  render?: (v: T) => string;
}) {
  return (
    <div className="ab-row">
      <div className="ab-label" id={`ab-${label.replace(/\W+/g, "-")}`}>
        {label}
      </div>
      <div className="pill-group" role="group" aria-labelledby={`ab-${label.replace(/\W+/g, "-")}`}>
        {values.map((v) => (
          <button key={String(v)} type="button" className={`pill ${v === value ? "active" : ""}`} aria-pressed={v === value} onClick={() => onChange(v)}>
            {render ? render(v) : String(v)}
          </button>
        ))}
      </div>
      <div className="ab-caption">{caption}</div>
    </div>
  );
}

/** The "Authors" block at the head of the Graph tab's filters in Authors mode. */
export const AuthorsBlock: React.FC<BlockProps> = (p) => {
  return (
    <div className="author-block">
      <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: 8 }}>
        <h3 style={{ margin: 0 }}>Authors</h3>
        {!p.isDefault && (
          <button type="button" className="ab-reset" onClick={p.onReset}>
            Reset
          </button>
        )}
      </div>
      <AuthorFinder stats={p.stats} index={p.index} topIds={p.topIds} topN={p.topN} onPick={p.onPick} />
      <div className="ab-row">
        <div className="ab-label" id="ab-credit">
          Credit
        </div>
        <div className="pill-group" role="group" aria-labelledby="ab-credit">
          {CREDIT_CHOICES.map((v) => (
            <button key={v} type="button" className={`pill ${p.credit === v ? "active" : ""}`} aria-pressed={p.credit === v} onClick={() => p.credit !== v && p.onCredit(v)}>
              {v === "full" ? "Full to each author" : v === "split" ? "Split among authors" : "Lead authors only"}
            </button>
          ))}
        </div>
        <div className="ab-caption">
          {p.credit === "split"
            ? "Each citation is shared out among the cited paper's authors, so a 50-author paper gives each of them 1/50"
            : p.credit === "lead"
              ? "Each citation goes to the cited paper's first author, or to all its joint first authors where the paper marks equal contribution"
              : "Every author of a cited paper gets one full citation, so papers with long author lists count many times over"}
        </div>
      </div>
      {!p.table && (
      <div className="ab-row">
        <div className="ab-label" id="ab-size-by">
          Size by
        </div>
        <div className="pill-group" role="group" aria-labelledby="ab-size-by">
          {(["local", "global"] as const).map((v) => (
            <button key={v} type="button" className={`pill ${p.sizeBy === v ? "active" : ""}`} aria-pressed={p.sizeBy === v} onClick={() => p.sizeBy !== v && p.onSizeBy(v)}>
              {v === "local" ? "In-library citations" : "Global citations"}
            </button>
          ))}
        </div>
        <div className="ab-caption">
          {p.sizeBy === "global"
            ? "Global citation counts of the author's works shown, added up"
            : "Citations from other authors in the works shown"}
        </div>
      </div>
      )}
      {!p.table && <PillRow label="Show top" caption={`Ranked by citations from other authors in the works shown${p.credit === "split" ? ", split among co-authors" : p.credit === "lead" ? ", lead authors only" : ""}`} values={TOP_CHOICES} value={p.topN} onChange={p.onTopN} />}
      <PillRow
        label="Papers here, at least"
        caption="Hides people with a single paper here, who otherwise repeat their co-authors"
        values={PAPERS_CHOICES}
        value={p.minPapers}
        onChange={p.onMinPapers}
      />
      {!p.table && (
      <>
      <PillRow
        label="Links per author"
        caption="Each author's strongest outgoing links. Select an author to see all of theirs"
        values={LINKS_CHOICES}
        value={p.linksPerAuthor}
        onChange={p.onLinksPerAuthor}
        render={(v) => (v === Infinity ? "All" : String(v))}
      />
      <div className="ab-row">
        <div className="ab-label" id="ab-minw">
          Citations per link, at least
        </div>
        <div className="ab-stepper" role="group" aria-labelledby="ab-minw">
          <button
            type="button"
            className="pill"
            aria-label="Fewer citations per link"
            disabled={p.minWeight <= MIN_WEIGHT_RANGE[0]}
            onClick={() => p.onMinWeight(Math.max(MIN_WEIGHT_RANGE[0], p.minWeight - 1))}
          >
            −
          </button>
          <span className="mono" aria-live="polite">
            {p.minWeight}
          </span>
          <button
            type="button"
            className="pill"
            aria-label="More citations per link"
            disabled={p.minWeight >= MIN_WEIGHT_RANGE[1]}
            onClick={() => p.onMinWeight(Math.min(MIN_WEIGHT_RANGE[1], p.minWeight + 1))}
          >
            +
          </button>
        </div>
      </div>
      <details className="ab-details">
        <summary>Ranked list</summary>
        <ol className="ab-ranked">
          {p.graph.shown.map((s, i) => (
            <li key={s.id}>
              <button
                type="button"
                className={s.id === p.selectedId ? "active" : ""}
                aria-current={s.id === p.selectedId ? "true" : undefined}
                onClick={() => p.onPick(s.id)}
              >
                {i + 1}. {s.name}, cited {fmtCited(s.cited)}
              </button>
            </li>
          ))}
        </ol>
      </details>
      </>
      )}
      <details className="ab-details">
        <summary>How this is counted</summary>
        <p>
          One citation is one paper citing another, both within the works shown. Every co-author is credited in full: if a paper by A and B cites
          a paper by C, both A and B cite C once. With split credit, each citation is shared out among the cited paper's authors for ranking,
          sizes and the table: if a paper cites a paper by C and D, C and D are each cited half a time. Links between authors still count whole
          citations. With lead authors only, a citation goes to the cited paper's first author, or to each of its joint first authors when
          the paper's title page marks them as equal contributors (read from the full text by <code>lit authors leads</code>). Self citations, where an author is on both papers, are left out of links and sizes and listed
          in the author panel.
        </p>
        <p>
          Names are matched by spelling, so two people with the same name are one node, and a person written in two ways may be two. A name
          given as initials only is joined to a full name only when there is a single candidate; otherwise it stays apart and is drawn with a
          dashed rim.
        </p>
      </details>
    </div>
  );
};

/** Toolbar legend in Authors mode: node sizes, link widths, direction and the dashed rim. */
export const AuthorLegend: React.FC<{ graph: AuthorGraph; wMax: number; sizeBy: AuthorSizeBy; onSizeBy: (by: AuthorSizeBy) => void }> = ({ graph, wMax, sizeBy, onSizeBy }) => {
  if (graph.shown.length === 0) return null;
  const cited = graph.shown.map((s) => sizeValueOf(s, sizeBy));
  const scale = sizeScale(cited);
  const maxC = Math.max(0, ...cited);
  const pos = cited.filter((c) => c > 0);
  const minC = pos.length ? Math.min(...pos) : 0;
  // Toolbar scale: half the radius drawn at zoom 1, one circle per size step in use.
  const circles = scale.bounds;
  const r = (c: number) => Math.max(1.5, scale.radius(c) * 0.5);
  const mid = Math.round((2 + wMax) / 2);
  const weights = wMax > 2 ? [2, mid, wMax].filter((w, i, a) => a.indexOf(w) === i) : [2];
  let cx = 0;
  return (
    <span className="legend-item ag-legend" title="Node size: citations from other authors in the works shown, or global citation counts. Link width: citations from one author to another.">
      <svg width={circles.reduce((s, c) => s + 2 * r(c) + 4, 0)} height={22} aria-hidden="true">
        {circles.map((c, i) => {
          const rr = r(c);
          const x = cx + rr + 1;
          cx += 2 * rr + 4;
          return <circle key={i} cx={x} cy={11} r={rr} fill="#a8a29e" />;
        })}
      </svg>
      <span className="ag-legend-text">
        {sizeBy === "global" ? "global cites" : "cited here"} {circles.map(fmt).join(", ")}
        {circles.length > 1 ? "+" : ""}
      </span>
      <span className="ag-size-toggle" role="group" aria-label="Node size">
        <button
          type="button"
          className={`pill ${sizeBy === "local" ? "active" : ""}`}
          aria-pressed={sizeBy === "local"}
          onClick={() => sizeBy !== "local" && onSizeBy("local")}
          title="Size by citations from other authors in the works shown"
        >
          In-Lib Cites
        </button>
        <button
          type="button"
          className={`pill ${sizeBy === "global" ? "active" : ""}`}
          aria-pressed={sizeBy === "global"}
          onClick={() => onSizeBy("global")}
          title="Size by the global citation counts of the author's works shown, added up"
        >
          Global Cites
        </button>
      </span>
      <svg width={weights.length * 24} height={16} aria-hidden="true">
        {weights.map((w, i) => {
          const st = linkStyle(w, wMax);
          return <line key={w} x1={i * 24 + 2} x2={i * 24 + 20} y1={8} y2={8} stroke="#57534e" strokeOpacity={Math.min(1, st.alpha + 0.2)} strokeWidth={st.width} strokeLinecap="round" />;
        })}
      </svg>
      <span className="ag-legend-text">{weights.map(fmt).join(", ")} citations</span>
      <span className="ag-legend-text" style={{ marginLeft: 6 }}>
        A → B: A cites B
      </span>
      <svg width={16} height={16} aria-hidden="true" style={{ marginLeft: 6 }}>
        <circle cx={8} cy={8} r={6} fill="#a8a29e" stroke="#57534e" strokeWidth={1.2} strokeDasharray="2.5,2" />
      </svg>
      <span className="ag-legend-text">initials only, may be several people</span>
      <span className="sr-only">
        Node size in {circles.length} steps by {sizeBy === "global" ? "global citations" : "citations here"}, from {fmt(minC)} to {fmt(maxC)} times; link width from 2 to {fmt(wMax)} citations; a dashed rim marks initials only names.
      </span>
    </span>
  );
};
