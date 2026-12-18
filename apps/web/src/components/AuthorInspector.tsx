import React, { useEffect, useMemo, useRef, useState } from "react";
import { DISCIPLINE_COLORS, stageOf, type GraphEdge, type PaperNode } from "../types";
import type { AuthorIdentity, AuthorIndex } from "../utils/authorIdentity";
import { CANDIDATE_AUTHOR_CUT, authorDetail, fmtCited, pairsBetween, type AuthorStat, type Ranked } from "../utils/authorGraph";
import { graphIndexOf } from "../utils/graphIndex";

interface Props {
  identity: AuthorIdentity;
  /** null when the author has no works among the works shown */
  stat: AuthorStat | null;
  withIdentity: AuthorIdentity | null;
  works: PaperNode[];
  edges: GraphEdge[];
  index: AuthorIndex;
  nodesById: Map<string, PaperNode>;
  stageGlyph: (stage: number) => React.ReactNode;
  onSelectAuthor: (id: string) => void;
  onSelectPair: (a: string, b: string) => void;
  onClearPair: () => void;
  onClose: () => void;
  onOpenPaper: (id: string) => void;
}

const fmt = (n: number) => n.toLocaleString("en-GB");
const LIST_TOP = 10;

const PaperButton: React.FC<{ paper: PaperNode | undefined; id: string; onOpen: (id: string) => void }> = ({ paper, id, onOpen }) => (
  <button type="button" className="ai-paper-link" onClick={() => onOpen(id)} title="Open the paper page">
    {paper?.title ?? id} <span className="ai-faint">({paper?.year ?? "n.d."})</span>
  </button>
);

const RankedList: React.FC<{
  title: string;
  rows: Ranked[];
  color: string;
  onSelect: (id: string) => void;
  onPairs: (id: string) => void;
}> = ({ title, rows, color, onSelect, onPairs }) => {
  const [all, setAll] = useState(false);
  const max = rows[0]?.weight ?? 1;
  const shown = all ? rows : rows.slice(0, LIST_TOP);
  return (
    <div className="section-block">
      <h4>
        {title} ({fmt(rows.length)})
      </h4>
      {rows.length === 0 ? (
        <div className="ai-faint">None in the works shown.</div>
      ) : (
        <ul className="ai-ranked">
          {shown.map((r) => (
            <li key={r.id}>
              <button type="button" className="ai-ranked-name" onClick={() => onSelect(r.id)} title={`Select ${r.name}`}>
                <span className="ai-ranked-label">{r.name}</span>
                <span className="ai-bar" aria-hidden="true">
                  <span style={{ width: `${Math.max(4, (r.weight / max) * 100)}%`, background: color }} />
                </span>
                <span className="mono ai-ranked-n">{fmt(r.weight)}</span>
              </button>
              <button type="button" className="pill ai-pairs-btn" onClick={() => onPairs(r.id)} aria-label={`Paper pairs with ${r.name}`}>
                pairs
              </button>
            </li>
          ))}
        </ul>
      )}
      {rows.length > LIST_TOP && (
        <button type="button" className="pill" style={{ marginTop: 6 }} onClick={() => setAll(!all)}>
          {all ? "Show fewer" : `Show all (${fmt(rows.length)})`}
        </button>
      )}
    </div>
  );
};

const AuthorInspectorImpl: React.FC<Props> = ({
  identity,
  stat,
  withIdentity,
  works,
  edges,
  index,
  nodesById,
  stageGlyph,
  onSelectAuthor,
  onSelectPair,
  onClearPair,
  onClose,
  onOpenPaper,
}) => {
  const id = identity.id;
  const headingRef = useRef<HTMLHeadingElement>(null);
  useEffect(() => {
    headingRef.current?.focus({ preventScroll: true });
  }, [id]);

  const detail = useMemo(() => authorDetail(id, works, edges, index), [id, works, edges, index]);

  // Citations each of the author's works receives from the works shown.
  const papers = useMemo(() => {
    if (!stat) return [];
    const scope = new Set(works.map((w) => w.id));
    const gi = graphIndexOf(edges);
    return stat.workIds
      .map((wid) => {
        const from = new Set<string>();
        for (const i of gi.inc.get(wid) ?? []) {
          const e = edges[i];
          if (e.edge_type === "cites" && e.source_id !== wid && scope.has(e.source_id)) from.add(e.source_id);
        }
        return { id: wid, paper: nodesById.get(wid), cited: from.size };
      })
      .sort((a, b) => b.cited - a.cited || (b.paper?.year ?? 0) - (a.paper?.year ?? 0));
  }, [stat, works, edges, nodesById]);

  const pair = useMemo(() => {
    if (!withIdentity) return null;
    return {
      ab: pairsBetween(id, withIdentity.id, works, edges, index),
      ba: pairsBetween(withIdentity.id, id, works, edges, index),
    };
  }, [id, withIdentity, works, edges, index]);

  const variants = [...new Set(identity.variants.map((v) => v.trim()))].filter((v) => v !== identity.name);
  const color = stat ? DISCIPLINE_COLORS[stat.discipline] : "#64748b";

  const pairList = (rows: Array<{ citing: string; cited: string }>) =>
    rows.length === 0 ? null : (
      <ul className="ai-pairs">
        {rows.map((p) => (
          <li key={p.citing + "|" + p.cited}>
            <PaperButton paper={nodesById.get(p.citing)} id={p.citing} onOpen={onOpenPaper} />
            <span className="ai-arrow" aria-label="cites">
              →
            </span>
            <PaperButton paper={nodesById.get(p.cited)} id={p.cited} onOpen={onOpenPaper} />
          </li>
        ))}
      </ul>
    );
  const times = (n: number) => `${fmtCited(n)} ${n === 1 ? "time" : "times"}`;

  return (
    <aside className="inspector" aria-label="Author">
      <div className="inspector-header">
        <div>
          <h2 ref={headingRef} tabIndex={-1} style={{ outline: "none" }}>
            <span className="dot" style={{ background: color, marginRight: 7, verticalAlign: "middle" }} title={stat?.discipline} />
            {identity.name}
          </h2>
        </div>
        <button className="close-btn" onClick={onClose} title="Close" aria-label="Close author">
          ✕
        </button>
      </div>

      <div style={{ color: "var(--ink-muted)", fontSize: 12 }}>
        {stat ? (
          <div>
            Cited {times(stat.cited)} by others here · {fmt(stat.globalCited)} global {stat.globalCited === 1 ? "citation" : "citations"} · {fmt(stat.papers)} {stat.papers === 1 ? "paper" : "papers"} · {fmt(stat.selfCited)} self{" "}
            {stat.selfCited === 1 ? "citation" : "citations"}
          </div>
        ) : (
          <div>No works by this author among the works shown. Widen the filters to see them.</div>
        )}
        {variants.length > 0 && <div style={{ marginTop: 3 }}>Also written: {variants.join(", ")}</div>}
        {identity.ambiguous && (
          <div className="ai-warn">
            Initials only: this name may belong to several people, so it is kept apart from the full names it could match.
          </div>
        )}
      </div>

      {withIdentity && pair && (
        <div className="section-block ai-between">
          <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 8 }}>
            <h4 style={{ margin: 0 }}>
              Between {identity.name} and {withIdentity.name}
            </h4>
            <button className="close-btn" onClick={onClearPair} title="Close the pair" aria-label="Close the pair">
              ✕
            </button>
          </div>
          <div className="ai-dir" style={{ color: "#047857" }}>
            {identity.name} cites {withIdentity.name} {times(pair.ab.length)}
          </div>
          {pairList(pair.ab)}
          <div className="ai-dir" style={{ color: "#1d4ed8" }}>
            {withIdentity.name} cites {identity.name} {times(pair.ba.length)}
          </div>
          {pairList(pair.ba)}
        </div>
      )}

      {stat && (
        <div className="section-block">
          <h4>Papers in the works shown ({fmt(papers.length)})</h4>
          <ul className="mini-list">
            {papers.map(({ id: wid, paper, cited }) => (
              <li key={wid}>
                <button type="button" onClick={() => onOpenPaper(wid)} title="Open the paper page">
                  <div style={{ display: "flex", gap: 6, alignItems: "flex-start" }}>
                    {paper && stageGlyph(stageOf(paper))}
                    <div style={{ minWidth: 0 }}>
                      <div style={{ fontWeight: 600 }}>{paper?.title ?? wid}</div>
                      <div className="ai-faint">
                        {paper?.year ?? "n.d."}
                        {paper?.venue ? ` · ${paper.venue}` : ""} · cited {fmt(cited)} here
                        {paper && stageOf(paper) === 2 && paper.authors.length === CANDIDATE_AUTHOR_CUT ? " · 6+ authors" : ""}
                      </div>
                    </div>
                  </div>
                </button>
              </li>
            ))}
          </ul>
        </div>
      )}

      <RankedList key={`cites-${id}`} title="Cites most" rows={detail.cites} color="#059669" onSelect={onSelectAuthor} onPairs={(b) => onSelectPair(id, b)} />
      <RankedList key={`citedby-${id}`} title="Cited most by" rows={detail.citedBy} color="#2563eb" onSelect={onSelectAuthor} onPairs={(b) => onSelectPair(id, b)} />
    </aside>
  );
};

export const AuthorInspector = React.memo(AuthorInspectorImpl);
