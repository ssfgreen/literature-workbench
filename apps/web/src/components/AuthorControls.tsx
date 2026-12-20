import React, { useId, useState } from "react";
import { CREDIT_CHOICES, LINKS_CHOICES, PAPERS_CHOICES, TOP_CHOICES, fmtCited, sizeValueOf, type AuthorCredit, type AuthorGraph, type AuthorSizeBy } from "../utils/authorGraph";
import { sizeScale } from "./graph/authorSizes";
import { linkStyle } from "./graph/authorDraw";

export { LINKS_CHOICES, PAPERS_CHOICES, TOP_CHOICES };
export const MIN_WEIGHT_RANGE = [1, 10] as const;

const fmt = (n: number) => n.toLocaleString("en-GB");

interface BlockProps {
  /** Browse's search box, shown under the block's heading. */
  search: React.ReactNode;
  sizeBy: AuthorSizeBy;
  onSizeBy: (by: AuthorSizeBy) => void;
  /** Full credit to every co-author of a cited paper, or split among them. */
  credit: AuthorCredit;
  onCredit: (c: AuthorCredit) => void;
  graph: AuthorGraph;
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
  /** The table display: only the credit and the papers cut apply, so the graph's own controls are left out. */
  table?: boolean;
}

const CREDIT_LABELS: Record<AuthorCredit, string> = { full: "Full to each author", split: "Split among authors", lead: "Lead authors only" };
/** One line under the Credit choice: what the active choice does. */
const CREDIT_SHORT: Record<AuthorCredit, string> = {
  full: "One full citation to each author",
  split: "Each citation shared out among the paper's authors",
  lead: "Each citation goes to the first author(s) only",
};
/** The whole of it, in each choice's tooltip. */
const CREDIT_LONG: Record<AuthorCredit, string> = {
  full: "Every author of a cited paper gets one full citation, so papers with long author lists count many times over",
  split: "Each citation is shared out among the cited paper's authors, so a 50-author paper gives each of them 1/50",
  lead: "Each citation goes to the cited paper's first author, or to all its joint first authors where the paper marks equal contribution",
};

/** A small uppercase label over a row of outline pills; the label's tooltip says what the control does. */
export function SideGroup({ label, title, children, inline = false }: { label: string; title?: string; children: React.ReactNode; inline?: boolean }) {
  const id = `bs-${label.replace(/\W+/g, "-").toLowerCase()}`;
  return (
    <div className={`bs-group ${inline ? "bs-inline" : ""}`} role="group" aria-labelledby={id} title={title}>
      <span className="bs-label" id={id}>
        {label}
      </span>
      {inline ? children : <div className="bs-pills">{children}</div>}
    </div>
  );
}

function PillRow<T extends number>({
  label,
  title,
  values,
  value,
  onChange,
  render,
}: {
  label: string;
  title: string;
  values: T[];
  value: T;
  onChange: (v: T) => void;
  render?: (v: T) => string;
}) {
  return (
    <SideGroup label={label} title={title}>
      {values.map((v) => (
        <button key={String(v)} type="button" className={`pill ${v === value ? "active" : ""}`} aria-pressed={v === value} onClick={() => onChange(v)}>
          {render ? render(v) : String(v)}
        </button>
      ))}
    </SideGroup>
  );
}

/** A disclosure button; its panel is drawn by the caller, full width under the row of buttons. */
const Disclosure: React.FC<{ open: boolean; controls: string; onToggle: () => void; children: React.ReactNode }> = ({ open, controls, onToggle, children }) => (
  <button type="button" className="bs-disclose" aria-expanded={open} aria-controls={controls} onClick={onToggle}>
    <span aria-hidden="true">{open ? "⌄" : "›"}</span>
    {children}
  </button>
);

/** The "Authors" block at the head of Browse's sidebar in Authors mode. */
export const AuthorsBlock: React.FC<BlockProps> = (p) => {
  const [panel, setPanel] = useState<"ranked" | "how" | null>(null);
  const baseId = useId();
  const panelId = `${baseId}-panel`;
  const toggle = (which: "ranked" | "how") => setPanel((cur) => (cur === which ? null : which));
  return (
    <div className="author-block">
      <div className="bs-head">
        <h3>Authors</h3>
        {!p.isDefault && (
          <button type="button" className="bs-link" onClick={p.onReset} title="Put the author controls back to their defaults">
            Reset
          </button>
        )}
      </div>
      {p.search}
      <SideGroup label="Credit" title="How a citation is credited to the cited paper's authors">
        {CREDIT_CHOICES.map((v) => (
          <button key={v} type="button" className={`pill ${p.credit === v ? "active" : ""}`} aria-pressed={p.credit === v} title={CREDIT_LONG[v]} onClick={() => p.credit !== v && p.onCredit(v)}>
            {CREDIT_LABELS[v]}
          </button>
        ))}
      </SideGroup>
      <p className="bs-note">{CREDIT_SHORT[p.credit]}</p>
      {!p.table && (
        <SideGroup label="Size by" title="What a node's size shows">
          {(["local", "global"] as const).map((v) => (
            <button
              key={v}
              type="button"
              className={`pill ${p.sizeBy === v ? "active" : ""}`}
              aria-pressed={p.sizeBy === v}
              title={v === "local" ? "Citations from other authors in the works shown" : "Global citation counts of the author's works shown, added up"}
              onClick={() => p.sizeBy !== v && p.onSizeBy(v)}
            >
              {v === "local" ? "In-library citations" : "Global citations"}
            </button>
          ))}
        </SideGroup>
      )}
      {!p.table && (
        <PillRow
          label="Show top"
          title={`Ranked by citations from other authors in the works shown${p.credit === "split" ? ", split among co-authors" : p.credit === "lead" ? ", lead authors only" : ""}`}
          values={TOP_CHOICES}
          value={p.topN}
          onChange={p.onTopN}
        />
      )}
      <PillRow
        label="Papers here, at least"
        title="Hides people with a single paper here, who otherwise repeat their co-authors"
        values={PAPERS_CHOICES}
        value={p.minPapers}
        onChange={p.onMinPapers}
      />
      {!p.table && (
        <>
          <PillRow
            label="Links per author"
            title="Each author's strongest outgoing links. Select an author to see all of theirs"
            values={LINKS_CHOICES}
            value={p.linksPerAuthor}
            onChange={p.onLinksPerAuthor}
            render={(v) => (v === Infinity ? "All" : String(v))}
          />
          <SideGroup label="Citations per link, at least" title="A link is drawn only where one author cites another at least this many times" inline>
            <span className="ab-stepper">
              <button
                type="button"
                className="pill"
                aria-label="Fewer citations per link"
                disabled={p.minWeight <= MIN_WEIGHT_RANGE[0]}
                onClick={() => p.onMinWeight(Math.max(MIN_WEIGHT_RANGE[0], p.minWeight - 1))}
              >
                −
              </button>
              <span className="ab-step-value" aria-live="polite">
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
            </span>
          </SideGroup>
        </>
      )}
      <div className="bs-disclosures">
        {!p.table && (
          <Disclosure open={panel === "ranked"} controls={panelId} onToggle={() => toggle("ranked")}>
            Ranked list
          </Disclosure>
        )}
        <Disclosure open={panel === "how"} controls={panelId} onToggle={() => toggle("how")}>
          How this is counted
        </Disclosure>
      </div>
      <div id={panelId} className="ab-details" hidden={panel === null || (p.table && panel === "ranked")}>
        {panel === "ranked" && !p.table && (
          <ol className="ab-ranked" aria-label="Ranked list">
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
        )}
        {panel === "how" && (
          <>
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
          </>
        )}
      </div>
    </div>
  );
};

/** The graph's Key in Authors mode: node sizes, link widths, direction and the dashed rim. */
export const AuthorKeyRows: React.FC<{ graph: AuthorGraph; wMax: number; sizeBy: AuthorSizeBy }> = ({ graph, wMax, sizeBy }) => {
  if (graph.shown.length === 0) return null;
  const cited = graph.shown.map((s) => sizeValueOf(s, sizeBy));
  const scale = sizeScale(cited);
  const maxC = Math.max(0, ...cited);
  const pos = cited.filter((c) => c > 0);
  const minC = pos.length ? Math.min(...pos) : 0;
  // Key scale: a third of the radius drawn at zoom 1, one circle per size step in use.
  const circles = scale.bounds;
  const r = (c: number) => Math.max(1.5, Math.min(5.5, scale.radius(c) * 0.34));
  const mid = Math.round((2 + wMax) / 2);
  const weights = wMax > 2 ? [2, mid, wMax].filter((w, i, a) => a.indexOf(w) === i) : [2];
  let cx = 0;
  return (
    <>
      <li title={sizeBy === "global" ? "Node size: the global citation counts of the author's works shown, added up" : "Node size: citations from other authors in the works shown"}>
        <svg width={circles.reduce((s, c) => s + 2 * r(c) + 2, 0)} height={12} aria-hidden="true">
          {circles.map((c, i) => {
            const rr = r(c);
            const x = cx + rr + 1;
            cx += 2 * rr + 2;
            return <circle key={i} cx={x} cy={6} r={rr} fill="#a8a29e" />;
          })}
        </svg>
        <span>
          {sizeBy === "global" ? "global cites" : "cited here"} {circles.map(fmt).join(", ")}
          {circles.length > 1 ? "+" : ""}
        </span>
      </li>
      <li title="Link width: citations from one author to another">
        <svg width={weights.length * 20} height={12} aria-hidden="true">
          {weights.map((w, i) => {
            const st = linkStyle(w, wMax);
            return <line key={w} x1={i * 20 + 1} x2={i * 20 + 17} y1={6} y2={6} stroke="#57534e" strokeOpacity={Math.min(1, st.alpha + 0.2)} strokeWidth={st.width} strokeLinecap="round" />;
          })}
        </svg>
        <span>{weights.map(fmt).join(", ")} citations</span>
      </li>
      <li>
        <span>A → B: A cites B</span>
      </li>
      <li>
        <svg width={12} height={12} aria-hidden="true">
          <circle cx={6} cy={6} r={4.6} fill="#a8a29e" stroke="#57534e" strokeWidth={1.1} strokeDasharray="2.2,1.8" />
        </svg>
        <span>initials only, may be several people</span>
      </li>
      <li className="sr-only">
        Node size in {circles.length} steps by {sizeBy === "global" ? "global citations" : "citations here"}, from {fmt(minC)} to {fmt(maxC)} times; link width from 2 to {fmt(wMax)} citations; a dashed rim marks initials only names.
      </li>
    </>
  );
};
