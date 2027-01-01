// Paper page: one work on a full page. Catalogue data from graph.json always shows (abstract, tags,
// keywords, lenses, relevance, citation links in the library, your Zotero reading state). Below it, the
// paper's v3 agent extraction broken into typed sections (claims, design, measures, builds on,
// limitations, definitions, quotes), each row anchored to a verified page quote.
//
// An extraction whose paper you have not deep-read yet is collapsed by default (write first, then compare);
// "Show extraction" asks /api/extractions with reveal=1 and opens it. Revealing does not change read depth.
import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { zoteroSelectUrl } from "../utils/zoteroLink";
import { DISCIPLINE_COLORS, relevanceOf, type GraphEdge, type PaperNode, type ScreeningChoice } from "../types";
import { buildEzproxyUrl, formatOwnerReadLabel } from "../utils/viewerConfig";
import { useViewerConfig } from "../utils/useViewerConfig";
import type { ReadingList } from "../utils/readingListStore";
import type { ScreeningSync } from "../App";
import { PaperActions } from "./PaperActions";
import { COLOURS, READ_DEPTH_TEXT, colourCounts, type Annotation, type ReadingState } from "../utils/highlights";
import {
  RELATION_TEXT,
  asExtraction,
  claimsByKind,
  directionCounts,
  directionOf,
  groupTags,
  humanise,
  refLabel,
  type Claim,
  type Direction,
  type Extraction,
  type Ref,
} from "../utils/extraction";
import { classifyGet, describeFailure } from "../utils/storeStatus";
import { timeoutSignal } from "../utils/timeoutSignal";
import { HighlightableAbstract } from "./HighlightableAbstract";
import { hasFullText } from "./FocusReading";
import { HighlightNotes } from "./HighlightNotes";
import type { NotedHighlight } from "../utils/highlightNotes";
import { cancelReveal, revealMark } from "../utils/revealMark";
import { ReadingNote } from "./ReadingNote";
import { CitedNote } from "./PaperNote";
import { useFocusIndex } from "../utils/focusReadingStore";
import { WorkBadges } from "./WorkBadges";
import { ReadingGuide } from "./ReadingGuide";
import { formatAward, hasGuide } from "../utils/workGuide";

interface Props {
  paper: PaperNode;
  allNodes: Map<string, PaperNode>;
  edges: GraphEdge[];
  onBack: () => void;
  backLabel: string;
  onOpenPaper: (id: string) => void;
  /** Opens focus reading (the paper's full text); shown only when the paper has reader text. */
  onOpenReader?: () => void;
  /** Opens the full text at one of the owner's highlights. */
  onOpenMark: (markId: string) => void;
  /** Arrive at this highlight on the abstract (&mark=). */
  mark?: string | null;
  onOpenHighlights: () => void;
  onOpenInGraph: () => void;
  /** Present for a candidate: records a screening decision (the Screening tab's write path). */
  onDecide?: (choice: ScreeningChoice | null) => void;
  screeningChoice?: ScreeningChoice;
  screeningSync?: ScreeningSync;
  onOpenScreening?: () => void;
  readingList?: ReadingList;
}

interface ArtifactRow {
  kind: string;
  sealed: boolean;
  revealed?: boolean;
  quotes_passed?: number;
  quotes_failed?: number;
  created_at?: string;
  body?: unknown;
}

type Load<T> = { state: "loading" } | { state: "none"; message: string } | { state: "error"; message: string } | { state: "ok"; data: T };

async function getJson<T>(url: string, what: string): Promise<Load<T>> {
  let status = 0;
  let data: Record<string, unknown> | null = null;
  try {
    const res = await fetch(url, { signal: timeoutSignal(20000) });
    status = res.status;
    data = (await res.json().catch(() => null)) as Record<string, unknown> | null;
  } catch (err) {
    return { state: "error", message: describeFailure(what, err instanceof Error ? err.message : String(err)) };
  }
  const kind = classifyGet(status, data);
  if (kind === "unconfigured") return { state: "none", message: `No database connection here, so ${what} cannot be shown.` };
  if (kind === "failed") return { state: "error", message: describeFailure(what, typeof data?.error === "string" ? data.error : undefined, status) };
  if (data?.migrated === false) return { state: "none", message: `The database has no tables for ${what} yet.` };
  return { state: "ok", data: data as T };
}

const DIR_COLOUR: Record<Direction, string> = { positive: "#047857", null: "#78716c", negative: "#b4233a", na: "#a8a29e" };
const fmt = (v: unknown): string => (v === null || v === undefined || v === "" ? "n/r" : humanise(String(v)));

const Node: React.FC<{ x: Extraction; r: Ref | null | undefined }> = ({ x, r }) =>
  r ? (
    <span className={`pp-node ${r.type === "construct" ? "construct" : r.type === "free" ? "free" : ""}`} title={`${r.type}${r.id ? `: ${r.id}` : ""}`}>
      {refLabel(x, r)}
    </span>
  ) : null;

const QuoteBlock: React.FC<{ x: Extraction; qid?: string | null }> = ({ x, qid }) => {
  const q = qid ? x.quotes?.find((q) => q.qid === qid) : undefined;
  if (!q) return null;
  return (
    <blockquote className="pp-quote">
      {q.text}
      <footer>
        {q.qid} · p.{q.page ?? "?"}
        {q.region ? ` · ${q.region}` : ""} · {q.verified ? "verified against the PDF" : "not verified"}
      </footer>
    </blockquote>
  );
};

const PageRef: React.FC<{ x: Extraction; qid?: string | null }> = ({ x, qid }) => {
  const q = qid ? x.quotes?.find((q) => q.qid === qid) : undefined;
  return q ? <span className="pp-page mono">p.{q.page ?? "?"}</span> : null;
};

const ClaimRow: React.FC<{ x: Extraction; c: Claim }> = ({ x, c }) => {
  const d = directionOf(c);
  const effects = (x.effects ?? []).filter((e) => e.cid === c.cid);
  return (
    <details className="pp-claim">
      <summary>
        <span className="pp-triple">
          <Node x={x} r={c.subject} />
          <span className={`pp-rel d-${d}`}>{RELATION_TEXT[c.relation] ?? humanise(c.relation)}</span>
          <Node x={x} r={c.object} />
          {c.comparator && (
            <>
              <span className="pp-faint">vs</span>
              <Node x={x} r={c.comparator} />
            </>
          )}
          {c.moderator && (
            <>
              <span className="pp-faint">when</span>
              <Node x={x} r={c.moderator} />
            </>
          )}
          {c.condition_subset && <span className="pp-tag mono">{c.condition_subset}</span>}
        </span>
        <span className="pp-meta">
          {c.evidence_type && <span className="pp-tag mono">{c.evidence_type}</span>}
          {c.basis && <span className="pp-tag mono">{humanise(c.basis)}</span>}
          {c.author_hedged && <span className="pp-tag mono">hedged</span>}
          <PageRef x={x} qid={c.qid} />
        </span>
      </summary>
      <div className="pp-claim-body">
        {c.label && <div className="pp-muted">{c.label}</div>}
        <QuoteBlock x={x} qid={c.qid} />
        {effects.length > 0 && (
          <div className="pp-table-wrap">
            <table className="pp-table">
              <thead>
                <tr>
                  <th>Measure</th>
                  <th>Subset</th>
                  <th>A</th>
                  <th>B</th>
                  <th>Estimate</th>
                  <th>Statistic</th>
                  <th>p</th>
                  <th>n</th>
                  <th>Where</th>
                </tr>
              </thead>
              <tbody>
                {effects.map((e) => {
                  const m = x.measures?.find((m) => m.measure_id === e.measure_id);
                  const loc = x.locators?.find((l) => l.lid === e.locator);
                  return (
                    <tr key={e.eid}>
                      <td>{m?.label ?? e.measure_id ?? ""}</td>
                      <td>{e.subset ?? ""}</td>
                      <td className="num">{e.value_a != null ? `${e.group_a ?? ""} ${e.value_a}` : ""}</td>
                      <td className="num">{e.value_b != null ? `${e.group_b ?? ""} ${e.value_b}` : ""}</td>
                      <td className="num">{e.estimate != null ? `${humanise(e.estimate_type)} ${e.estimate}` : ""}</td>
                      <td className="num">{e.stat_type && e.stat_type !== "none" ? `${e.stat_type} ${e.stat_value ?? ""}` : ""}</td>
                      <td className="num">{e.p != null ? `${e.p_op ?? "="} ${e.p}` : ""}</td>
                      <td className="num">{e.n ?? ""}</td>
                      <td className="mono">{loc ? `${loc.label}, p.${loc.page}` : e.locator ?? ""}</td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </div>
    </details>
  );
};

const Section: React.FC<{ id: string; title: string; count?: React.ReactNode; children: React.ReactNode }> = ({ id, title, count, children }) => (
  <section className="pp-section" id={`pp-${id}`}>
    <h3>
      {title} {count !== undefined && <span className="pp-count">{count}</span>}
    </h3>
    {children}
  </section>
);

const Glance: React.FC<{ x: Extraction }> = ({ x }) => {
  const f = x.facets ?? {};
  const ns = (x.studies ?? []).map((s) => s.n_analysed).filter((n): n is number => n != null);
  const loci = (f.intervention_locus ?? []).map((l) => `${humanise(l.locus)} (${l.status})`).join(", ");
  const cells: Array<[string, unknown]> = [
    ["Design", f.study_design],
    ["N analysed", ns.length ? ns.join(" + ") : null],
    ["Setting", f.setting],
    ["Participants", f.participants?.role],
    ["Task", f.task?.type],
    ["AI role", f.task?.ai_role],
    ["Epistemics", f.task_epistemics],
    ["Horizon", f.time_horizon],
    ["Locus", loci || null],
    ["Transfer tested", f.unaided_post_ai_transfer_tested],
  ];
  return (
    <div className="pp-glance">
      {cells.map(([k, v]) => (
        <div key={k}>
          <span className="pp-label">{k}</span>
          <strong>{fmt(v)}</strong>
        </div>
      ))}
    </div>
  );
};

const ExtractionSections: React.FC<{ x: Extraction }> = ({ x }) => {
  const claims = x.claims ?? [];
  const dirs = directionCounts(claims);
  const total = claims.length || 1;
  return (
    <>
      <Section id="glance" title="At a glance">
        <Glance x={x} />
      </Section>

      <Section id="claims" title="Claims" count={claims.length}>
        <div className="pp-dirbar-row">
          <div className="pp-dirbar" aria-hidden="true">
            {(["positive", "null", "negative", "na"] as Direction[]).map((d) =>
              dirs[d] ? <i key={d} style={{ width: `${(dirs[d] / total) * 100}%`, background: DIR_COLOUR[d] }} /> : null
            )}
          </div>
          <span className="mono pp-dircounts">
            <span style={{ color: DIR_COLOUR.positive }}>+{dirs.positive} positive</span>
            <span style={{ color: DIR_COLOUR.null }}>={dirs.null} null</span>
            <span style={{ color: DIR_COLOUR.negative }}>−{dirs.negative} negative</span>
            <span className="pp-faint">{dirs.na} not directional</span>
          </span>
        </div>
        <p className="pp-faint pp-small">Direction is the sign of the relation, not whether the outcome is desirable. Open a claim for its quote and statistics.</p>
        {claimsByKind(claims).map((g) => (
          <div key={g.kind}>
            <div className="pp-label pp-group">
              {humanise(g.kind)} · {g.claims.length}
            </div>
            <div className="pp-claims">
              {g.claims.map((c) => (
                <ClaimRow key={c.cid} x={x} c={c} />
              ))}
            </div>
          </div>
        ))}
      </Section>

      {(x.studies ?? []).length > 0 && (
        <Section id="design" title="Study design" count={`${x.studies!.length} ${x.studies!.length === 1 ? "study" : "studies"}`}>
          {x.studies!.map((s) => (
            <div key={s.study_id} className="pp-study">
              <div className="pp-label">
                {s.study_id} {s.label ?? ""} · {humanise(s.design)} {s.assignment ? `· ${humanise(s.assignment)}` : ""}
              </div>
              <div className="pp-tags">
                <span className="pp-tag">recruited {s.n_recruited ?? "n/r"}</span>
                {(s.exclusions ?? []).map((e, i) => (
                  <span key={i} className="pp-tag">
                    −{e.n ?? "?"} {humanise(e.reason)}
                  </span>
                ))}
                <span className="pp-tag">
                  <strong>analysed {s.n_analysed ?? "n/r"}</strong>
                </span>
                {s.baseline_type && <span className="pp-tag mono">baseline {s.baseline_type}</span>}
                <span className="pp-tag mono">power analysis {s.power_analysis_reported ? "yes" : "no"}</span>
              </div>
              {(s.conditions ?? []).length > 0 && (
                <div className="pp-table-wrap">
                  <table className="pp-table">
                    <thead>
                      <tr>
                        <th>Condition</th>
                        <th>Role</th>
                        <th>Group</th>
                        <th>n</th>
                        <th>Page</th>
                      </tr>
                    </thead>
                    <tbody>
                      {s.conditions!.map((c) => (
                        <tr key={c.cond_id}>
                          <td>{c.label}</td>
                          <td className="mono">{c.role}</td>
                          <td>{s.condition_groups?.find((g) => g.members.includes(c.cond_id))?.label ?? ""}</td>
                          <td className="num">{c.n ?? ""}</td>
                          <td>
                            <PageRef x={x} qid={c.qid} />
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}
            </div>
          ))}
        </Section>
      )}

      {(x.measures ?? []).length > 0 && (
        <Section id="measures" title="Measures" count={x.measures!.length}>
          <div className="pp-table-wrap">
            <table className="pp-table">
              <thead>
                <tr>
                  <th>Construct</th>
                  <th>Label</th>
                  <th>Outcome role</th>
                  <th>Type</th>
                  <th>Self-report</th>
                  <th>Page</th>
                </tr>
              </thead>
              <tbody>
                {x.measures!.map((m) => (
                  <tr key={m.measure_id}>
                    <td>{m.construct_id ? <span className="pp-node construct">{humanise(m.construct_id)}</span> : ""}</td>
                    <td>{m.label}</td>
                    <td className="mono">{m.outcome_role ?? ""}</td>
                    <td>{humanise(m.type)}</td>
                    <td>{m.self_report ? "yes" : "no"}</td>
                    <td>
                      <PageRef x={x} qid={m.qid} />
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </Section>
      )}

      {(x.lineage ?? []).length > 0 && (
        <Section id="lineage" title="Builds on" count={x.lineage!.length}>
          <div className="pp-table-wrap">
            <table className="pp-table">
              <thead>
                <tr>
                  <th>Ref</th>
                  <th>Work</th>
                  <th>Kind</th>
                  <th>Relationship</th>
                  <th>Role</th>
                  <th>In library</th>
                  <th>Page</th>
                </tr>
              </thead>
              <tbody>
                {x.lineage!.map((b) => (
                  <tr key={b.bid}>
                    <td className="mono">{b.ref_number != null ? `[${b.ref_number}]` : ""}</td>
                    <td>
                      {b.first_author ?? ""} {b.year ?? ""}
                    </td>
                    <td className="mono">{b.target_kind ?? ""}</td>
                    <td>
                      <strong>{humanise(b.relationship)}</strong>
                    </td>
                    <td>{humanise(b.role)}</td>
                    <td>{b.in_store ? "yes" : "no"}</td>
                    <td>
                      <PageRef x={x} qid={b.qid} />
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </Section>
      )}

      {(x.limitations ?? []).length > 0 && (
        <Section id="limits" title="Limitations stated by the authors" count={x.limitations!.length}>
          <div className="pp-claims">
            {x.limitations!.map((l) => (
              <details key={l.lim_id} className="pp-claim">
                <summary>
                  <span className="pp-triple">
                    <span className="pp-tag mono">{l.category}</span>
                    <span>{l.label}</span>
                  </span>
                  <span className="pp-meta">
                    {l.about && <span className="pp-faint">{humanise(l.about)}</span>}
                    <PageRef x={x} qid={l.qid} />
                  </span>
                </summary>
                <div className="pp-claim-body">
                  <QuoteBlock x={x} qid={l.qid} />
                </div>
              </details>
            ))}
          </div>
        </Section>
      )}

      {(x.definitions ?? []).length > 0 && (
        <Section id="defs" title="Definitions" count={x.definitions!.length}>
          <div className="pp-claims">
            {x.definitions!.map((d) => (
              <details key={d.did} className="pp-claim">
                <summary>
                  <span className="pp-triple">
                    <span className="pp-node construct">{d.term_as_written}</span>
                    {d.construct_id && <span className="pp-tag mono">{d.construct_id}</span>}
                  </span>
                  <span className="pp-meta">
                    {d.definition_kind && <span className="pp-tag mono">{d.definition_kind}</span>}
                    {d.definition_origin && <span className="pp-tag mono">{humanise(d.definition_origin)}</span>}
                    <PageRef x={x} qid={d.def_qid} />
                  </span>
                </summary>
                <div className="pp-claim-body">
                  <QuoteBlock x={x} qid={d.def_qid} />
                </div>
              </details>
            ))}
          </div>
        </Section>
      )}

      <Section id="quotes" title="All quotes" count={(x.quotes ?? []).length}>
        <details>
          <summary className="tab-btn" style={{ display: "inline-block" }}>
            Show every quote in page order
          </summary>
          <div className="pp-claims" style={{ marginTop: 8 }}>
            {[...(x.quotes ?? [])]
              .sort((a, b) => (a.page ?? 0) - (b.page ?? 0))
              .map((q) => (
                <QuoteBlock key={q.qid} x={x} qid={q.qid} />
              ))}
          </div>
        </details>
      </Section>
    </>
  );
};

export const PaperPage: React.FC<Props> = ({
  paper,
  allNodes,
  edges,
  onBack,
  backLabel,
  onOpenPaper,
  onOpenReader,
  onOpenMark,
  mark,
  onOpenHighlights,
  onOpenInGraph,
  onDecide,
  screeningChoice,
  screeningSync,
  onOpenScreening,
  readingList,
}) => {
  const viewerConfig = useViewerConfig();
  const id = paper.id;
  const focusIndex = useFocusIndex();
  const stored = focusIndex.papers.get(id);
  // The full text page reads the PDF from Zotero when it is there, else the stored text.
  const fullText = !!onOpenReader && hasFullText(paper, !!stored);
  const [reveal, setReveal] = useState(false);
  const [art, setArt] = useState<Load<{ artifacts: ArtifactRow[] }>>({ state: "loading" });
  const [reading, setReading] = useState<Load<{ annotations: Annotation[]; state: ReadingState | null }>>({ state: "loading" });
  const [tick, setTick] = useState(0);

  const shellRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    setReveal(false);
    shellRef.current?.scrollTo?.(0, 0);
  }, [id]);
  useEffect(() => {
    if (mark) revealMark(mark);
    return cancelReveal;
  }, [id, mark]);
  const openNoted = (h: NotedHighlight) => (h.source === "abstract" ? void revealMark(h.id) : onOpenMark(h.id));

  useEffect(() => {
    let live = true;
    setArt({ state: "loading" });
    getJson<{ artifacts: ArtifactRow[] }>(
      `/api/extractions?paper_id=${encodeURIComponent(id)}&kind=extraction${reveal ? "&reveal=1" : ""}`,
      "the extraction"
    ).then((r) => live && setArt(r));
    return () => {
      live = false;
    };
  }, [id, reveal, tick]);

  useEffect(() => {
    let live = true;
    setReading({ state: "loading" });
    getJson<{ annotations: Annotation[]; state: ReadingState | null }>(`/api/annotations?paper_id=${encodeURIComponent(id)}`, "your highlights").then(
      (r) => live && setReading(r)
    );
    return () => {
      live = false;
    };
  }, [id]);

  const retry = useCallback(() => setTick((t) => t + 1), []);

  const cites = useMemo(
    () => edges.filter((e) => e.source_id === id && e.edge_type !== "missing_bridge").map((e) => allNodes.get(e.target_id)).filter((n): n is PaperNode => !!n),
    [edges, id, allNodes]
  );
  const citedBy = useMemo(
    () =>
      edges
        .filter((e) => e.target_id === id && e.edge_type !== "missing_bridge")
        .map((e) => allNodes.get(e.source_id))
        .filter((n): n is PaperNode => !!n)
        .sort((a, b) => (b.citation_count ?? 0) - (a.citation_count ?? 0)),
    [edges, id, allNodes]
  );

  const row = art.state === "ok" ? art.data.artifacts.find((a) => a.kind === "extraction") : undefined;
  const x = row?.body !== undefined ? asExtraction(row.body) : null;
  const collapsed = !!row && row.sealed && !row.revealed;
  const rel = relevanceOf(paper);
  const counts = reading.state === "ok" ? colourCounts(reading.data.annotations ?? []) : null;
  const readState = reading.state === "ok" ? reading.data.state : null;
  const disc = DISCIPLINE_COLORS[paper.discipline];
  const jump = (k: string) => {
    // Full text is a page of its own (focus reading), not a section of this one.
    if (k === "fulltext") return onOpenReader?.();
    document.getElementById(`pp-${k}`)?.scrollIntoView({ behavior: "smooth", block: "start" });
  };

  const nav: Array<[string, string]> = [["abstract", "Abstract"]];
  if (fullText) nav.push(["fulltext", "Full text"]);
  if (hasGuide(paper.reading_guide)) nav.push(["reading-guide", "Reading guide"]);
  if (readingList?.byId.has(paper.id)) nav.push(["reading-note", "Reading note"]);
  if (x) {
    nav.push(["glance", "At a glance"], ["claims", "Claims"]);
    if (x.studies?.length) nav.push(["design", "Design"]);
    if (x.measures?.length) nav.push(["measures", "Measures"]);
    if (x.lineage?.length) nav.push(["lineage", "Builds on"]);
    if (x.limitations?.length) nav.push(["limits", "Limitations"]);
    if (x.definitions?.length) nav.push(["defs", "Definitions"]);
    nav.push(["quotes", "Quotes"]);
  }

  const RefList: React.FC<{ items: PaperNode[]; limit: number }> = ({ items, limit }) => (
    <>
      {items.slice(0, limit).map((n) => (
        <button key={n.id} type="button" className="pp-ref" onClick={() => onOpenPaper(n.id)} title="Open this paper's page">
          <strong>
            {(n.authors[0] ?? "?").split(" ").slice(-1)[0]} {n.year ?? ""}
          </strong>{" "}
          {n.title}
        </button>
      ))}
      {items.length > limit && <div className="pp-faint pp-small">and {items.length - limit} more</div>}
    </>
  );

  return (
    <div className="pp-shell" ref={shellRef}>
      <header className="pp-head">
        <div className="pp-toolbar">
          <button className="tab-btn" onClick={onBack}>
            ← {backLabel}
          </button>
          <button className="tab-btn" onClick={onOpenInGraph}>
            Show in graph
          </button>
          <button className="tab-btn" onClick={onOpenHighlights}>
            Highlights
          </button>
          {fullText && (
            <button
              className="tab-btn"
              onClick={onOpenReader}
              title={stored?.kept ? "Read the full text, highlight it and comment on it, with the AI focus highlights (an agent draft)" : "Read the full text, highlight it and comment on it"}
            >
              Read full text
            </button>
          )}
        </div>
        <div className="pp-tags">
          <span className="badge" style={{ background: `${disc}18`, color: disc, borderColor: `${disc}44` }}>
            {paper.discipline}
          </span>
          {(paper.lenses ?? []).map((l) => (
            <span key={l.lens_id} className="badge" style={l.inferred ? { borderStyle: "dashed" } : undefined}>
              {l.lens_id}
            </span>
          ))}
          <span className="badge">{formatOwnerReadLabel(paper.read_depth, false, viewerConfig)}</span>
          {rel && <span className={`badge ${rel.score >= 60 ? "tier1" : ""}`}>Relevance {rel.score}</span>}
        </div>
        <h2 className="pp-title">
          <WorkBadges work={paper} size={18} />
          {paper.title}
        </h2>
        {paper.awards && paper.awards.length > 0 && (
          <div className="pp-awards">
            {paper.awards.map((a) => (
              <span key={`${a.venue}-${a.name}`} className={`badge award-badge is-${a.tier}`}>
                {formatAward(a)}
              </span>
            ))}
          </div>
        )}
        <div className="pp-muted">{paper.authors.join(", ") || "Unknown authors"}</div>
        <div className="pp-byline">
          <strong>{paper.year ?? "n.d."}</strong>
          {paper.venue && <span>{paper.venue}</span>}
          <span className="pp-faint">
            {paper.citation_count !== undefined ? `${paper.citation_count.toLocaleString("en-GB")} global cites · ` : ""}
            {citedBy.length} in-library cites · cites {cites.length} in library
          </span>
        </div>
        <div className="link-row" style={{ marginTop: 8 }}>
          {paper.doi && (
            <a className="ext-link" href={`https://doi.org/${paper.doi}`} target="_blank" rel="noreferrer">
              DOI
            </a>
          )}
          {paper.oa_pdf_url && (
            <a className="ext-link" href={paper.oa_pdf_url} target="_blank" rel="noreferrer">
              OA PDF
            </a>
          )}
          {paper.arxiv_id && (
            <a className="ext-link" href={`https://arxiv.org/abs/${paper.arxiv_id}`} target="_blank" rel="noreferrer">
              arXiv
            </a>
          )}
          {(() => {
            const ezproxyUrl = buildEzproxyUrl(paper, viewerConfig);
            return ezproxyUrl ? (
              <a className="ext-link" href={ezproxyUrl} target="_blank" rel="noreferrer">
                EZproxy
              </a>
            ) : null;
          })()}
          {paper.zotero_item_key && (
            <a className="ext-link" href={zoteroSelectUrl(paper.zotero_item_key) ?? undefined}>
              Open in Zotero
            </a>
          )}
        </div>
        <PaperActions
          paper={paper}
          onDecide={onDecide}
          screeningChoice={screeningChoice}
          screeningSync={screeningSync}
          readingList={readingList}
          onOpenScreening={onOpenScreening}
          onOpenReader={onOpenReader}
        />
      </header>

      {nav.length > 1 && (
        <nav className="pp-nav" aria-label="Sections">
          {nav.map(([k, t]) => (
            <button key={k} type="button" onClick={() => jump(k)}>
              {t}
            </button>
          ))}
        </nav>
      )}

      <div className="pp-grid">
        <main className="pp-main">
          <Section id="abstract" title="Abstract">
            {paper.abstract ? <HighlightableAbstract paperId={paper.id} text={paper.abstract} className="pp-abstract" showList /> : <p className="pp-faint">No abstract held for this work.</p>}
          </Section>

          {hasGuide(paper.reading_guide) && (
            <Section id="reading-guide" title="Reading guide">
              <ReadingGuide work={paper} titled onOpenWork={onOpenPaper} inLibrary={(id) => allNodes.has(id)} />
            </Section>
          )}

          {readingList?.byId.has(paper.id) ? (
            <Section id="reading-note" title="Reading note">
              <ReadingNote list={readingList} paperId={paper.id} title={paper.title} zoteroItemKey={paper.zotero_item_key} onOpenMark={openNoted} />
            </Section>
          ) : (
            // No note to put them in: the commented highlights on their own.
            <HighlightNotes work={paper.id} paperId={paper.id} onOpen={openNoted} alone />
          )}
          <CitedNote key={paper.id} paper={paper} frame={(note) => <Section id="cited-note" title="Note">{note}</Section>} />

          {art.state === "loading" && <div className="pp-bar">Loading the extraction…</div>}
          {art.state === "none" && <div className="pp-bar">{art.message}</div>}
          {art.state === "error" && (
            <div className="pp-bar" style={{ color: "var(--danger)" }}>
              {art.message}{" "}
              <button className="tab-btn" onClick={retry}>
                Retry
              </button>
            </div>
          )}
          {art.state === "ok" && !row && <div className="pp-bar">No agent extraction has been loaded for this paper yet.</div>}
          {collapsed && (
            <div className="pp-bar">
              <span>
                <strong>Extraction collapsed.</strong>{" "}
                <span className="pp-muted">
                  You have not deep-read this paper in Zotero yet. Reading first keeps your own take uncoloured, but it is yours to open.
                </span>
              </span>
              <button className="tab-btn active" onClick={() => setReveal(true)}>
                Show extraction
              </button>
            </div>
          )}
          {row?.revealed && (
            <div className="pp-bar pp-bar-early">
              <span>
                <strong>Showing before a deep read.</strong> <span className="pp-muted">Your read depth is unchanged.</span>
              </span>
              <button className="tab-btn" onClick={() => setReveal(false)}>
                Collapse
              </button>
            </div>
          )}
          {row && !collapsed && row.body !== undefined && !x && (
            <Section id="raw" title="Extraction (not schema v3)">
              <pre className="pp-raw">{JSON.stringify(row.body, null, 2)}</pre>
            </Section>
          )}
          {x && (
            <>
              <div className="pp-provenance">
                <span className="badge agent">agent draft · unreviewed</span>
                <span className="pp-faint pp-small">
                  {x.quotes?.length ?? 0} verbatim quotes
                  {row?.quotes_passed != null ? `, ${row.quotes_passed} passed the page check` : ""}
                  {row?.quotes_failed ? `, ${row.quotes_failed} failed` : ""}
                </span>
              </div>
              <ExtractionSections x={x} />
            </>
          )}
        </main>

        <aside className="pp-rail">
          <div className="pp-block">
            <div className="pp-label">Your reading</div>
            {reading.state === "ok" ? (
              <>
                <div style={{ marginTop: 4 }}>
                  <strong>{readState ? READ_DEPTH_TEXT[readState.read_depth] : "No reading state yet"}</strong>
                  {readState && (
                    <span className="pp-faint pp-small">
                      {" "}
                      · {readState.annotation_count} highlights on {readState.pages_spanned} pages · {readState.note_count} own notes
                    </span>
                  )}
                </div>
                {counts && counts.size > 0 && (
                  <div className="pp-tags" style={{ marginTop: 6 }}>
                    {COLOURS.filter((c) => counts.get(c.cls)).map((c) => (
                      <button key={c.cls} type="button" className="pp-chip" onClick={onOpenHighlights} title={c.meaning}>
                        <span className="dot" style={{ background: c.hex }} />
                        {c.label} {counts.get(c.cls)}
                      </button>
                    ))}
                  </div>
                )}
              </>
            ) : (
              <div className="pp-faint pp-small" style={{ marginTop: 4 }}>
                {reading.state === "loading" ? "Loading…" : reading.message}
              </div>
            )}
          </div>

          {paper.tags.length > 0 && (
            <div className="pp-block">
              <div className="pp-label">Tags</div>
              {groupTags(paper.tags).map((g) => (
                <div key={g.label} style={{ marginTop: 6 }}>
                  <div className="pp-faint pp-small">{g.label}</div>
                  <div className="pp-tags">
                    {g.tags.map((t) => (
                      <span key={t} className="pp-chip">
                        {t}
                      </span>
                    ))}
                  </div>
                </div>
              ))}
            </div>
          )}

          {(paper.keywords ?? []).length > 0 && (
            <div className="pp-block">
              <div className="pp-label">Subject keywords</div>
              <div className="pp-tags" style={{ marginTop: 6 }}>
                {paper.keywords!.map((k) => (
                  <span key={k} className="pp-tag mono">
                    {k}
                  </span>
                ))}
              </div>
            </div>
          )}

          {(paper.groupings ?? []).length > 0 && (
            <div className="pp-block">
              <div className="pp-label">Reading-list sections</div>
              {paper
                .groupings!.join("\n")
                .split("\n")
                .filter(Boolean)
                .map((g) => (
                  <div key={g} className="pp-small" style={{ marginTop: 4 }}>
                    {g}
                  </div>
                ))}
            </div>
          )}

          {rel && (
            <div className="pp-block">
              <div className="pp-label">Relevance {rel.score}</div>
              {Object.entries(rel.parts ?? {}).map(([k, v]) => (
                <div key={k} className="pp-relrow">
                  <span>{humanise(k)}</span>
                  <span className="pp-relbar">
                    <i style={{ width: `${Math.min(100, (Number(v) / 35) * 100)}%` }} />
                  </span>
                  <span className="num pp-faint">{Number(v)}</span>
                </div>
              ))}
            </div>
          )}

          <div className="pp-block">
            <div className="pp-label">Cites in library · {cites.length}</div>
            <RefList items={cites} limit={10} />
          </div>
          <div className="pp-block">
            <div className="pp-label">Cited by in library · {citedBy.length}</div>
            <RefList items={citedBy} limit={10} />
          </div>
        </aside>
      </div>
    </div>
  );
};
