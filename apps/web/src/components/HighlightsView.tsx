// Highlights: the owner's Zotero annotations, read only (Zotero is where they are written).
//
// With a paper selected: its reconstructed document, either in document order nested under the Purple
// headings, or grouped by colour, with colour filters; the owner's own child notes; and the paper's
// agent artifacts, which /api/extractions shows only once they are unsealed (after a deep read).
// Without one: the cross-corpus indexes (Blue follow-ups with an "in library / missing" check, Magenta
// open questions, Green quotables, Orange definitions).
import React, { useCallback, useEffect, useMemo, useState } from "react";
import { CitedNotesList } from "./CitedNotesList";
import { stageOf, type PaperNode } from "../types";
import { classifyGet, describeFailure } from "../utils/storeStatus";
import { timeoutSignal } from "../utils/timeoutSignal";
import {
  COLOURS,
  colourOf,
  READ_DEPTH_TEXT,
  buildFollowUpIndex,
  buildSections,
  colourCounts,
  groupByColour,
  matchFollowUp,
  pageOf,
  type Annotation,
  type ColourClass,
  type FollowUpStatus,
  type OwnNote,
  type ReadingState,
} from "../utils/highlights";

type Load<T> =
  | { state: "loading" }
  | { state: "unconfigured" }
  | { state: "unmigrated" }
  | { state: "error"; message: string }
  | { state: "ok"; data: T };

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
  if (kind === "unconfigured") return { state: "unconfigured" };
  if (kind === "failed") return { state: "error", message: describeFailure(what, typeof data?.error === "string" ? data.error : undefined, status) };
  if (data?.migrated === false) return { state: "unmigrated" };
  return { state: "ok", data: data as T };
}

function useJson<T>(url: string | null, what: string): [Load<T>, () => void] {
  const [load, setLoad] = useState<Load<T>>({ state: "loading" });
  const [tick, setTick] = useState(0);
  useEffect(() => {
    if (!url) return;
    let live = true;
    setLoad({ state: "loading" });
    getJson<T>(url, what).then((r) => live && setLoad(r));
    return () => {
      live = false;
    };
  }, [url, what, tick]);
  return [load, useCallback(() => setTick((t) => t + 1), [])];
}

const LoadNotice: React.FC<{ load: Load<unknown>; what: string; onRetry: () => void }> = ({ load, what, onRetry }) => {
  const box = (children: React.ReactNode, error = false) => (
    <div className="hl-notice" style={error ? { color: "#b91c1c" } : undefined}>
      {children}
    </div>
  );
  switch (load.state) {
    case "loading":
      return box(`Loading ${what}…`);
    case "unconfigured":
      return box(`No database connection here, so ${what} cannot be shown.`);
    case "unmigrated":
      return box(`The database has no highlight tables yet. Run \`lit db migrate\`, then \`lit zotero sync --annotations-backfill\`.`);
    case "error":
      return box(
        <>
          <span>{load.message}</span>{" "}
          <button className="tab-btn" onClick={onRetry}>
            Retry
          </button>
        </>,
        true
      );
    default:
      return null;
  }
};

const Swatch: React.FC<{ cls: ColourClass }> = ({ cls }) => (
  <span className="hl-swatch" style={{ background: colourOf(cls).hex }} aria-hidden="true" />
);

const AnnotationCard: React.FC<{ a: Annotation; paperTitle?: string; onOpenPaper?: () => void }> = ({ a, paperTitle, onOpenPaper }) => {
  const c = colourOf(a.colour_class);
  const page = pageOf(a);
  return (
    <div className="hl-card" style={{ borderLeftColor: c.hex }}>
      <div className="hl-card-meta">
        <Swatch cls={a.colour_class} />
        <span title={c.meaning}>{c.label}</span>
        {page && <span>p. {page}</span>}
        {paperTitle && (
          <button type="button" className="hl-link" onClick={onOpenPaper} title="Open this paper's highlights">
            {paperTitle}
          </button>
        )}
      </div>
      {a.text ? (
        <blockquote className="hl-text">{a.text}</blockquote>
      ) : a.type === "ink" || a.type === "image" ? (
        <div className="hl-text hl-faint">[{a.type} annotation]</div>
      ) : null}
      {a.comment && <div className="hl-comment">{a.comment}</div>}
    </div>
  );
};

interface PaperData {
  annotations: Annotation[];
  notes: OwnNote[];
  state: ReadingState | null;
}

interface ArtifactRow {
  kind: string;
  sealed: boolean;
  unsealed_at?: string;
  quotes_passed?: number;
  quotes_failed?: number;
  body?: unknown;
}

const PaperHighlights: React.FC<{
  paper: PaperNode | undefined;
  paperId: string;
  onBack: () => void;
  onOpenInGraph: (id: string) => void;
  onOpenPage?: (id: string) => void;
}> = ({
  paper,
  paperId,
  onBack,
  onOpenInGraph,
  onOpenPage,
}) => {
  const [load, retry] = useJson<PaperData>(`/api/annotations?paper_id=${encodeURIComponent(paperId)}`, "the highlights");
  const [artifacts, retryArtifacts] = useJson<{ artifacts: ArtifactRow[] }>(`/api/extractions?paper_id=${encodeURIComponent(paperId)}`, "the agent extractions");
  const [mode, setMode] = useState<"document" | "colour">("document");
  const [visible, setVisible] = useState<Set<ColourClass>>(new Set(COLOURS.map((c) => c.cls)));
  const anns = load.state === "ok" ? load.data.annotations : [];
  const counts = useMemo(() => colourCounts(anns), [anns]);
  const sections = useMemo(() => buildSections(anns, paper?.zotero_pdf_key, visible), [anns, paper?.zotero_pdf_key, visible]);
  const groups = useMemo(() => groupByColour(anns, paper?.zotero_pdf_key, visible), [anns, paper?.zotero_pdf_key, visible]);
  const toggle = (cls: ColourClass) =>
    setVisible((prev) => {
      const next = new Set(prev);
      if (next.has(cls)) next.delete(cls);
      else next.add(cls);
      return next;
    });

  return (
    <div className="hl-paper">
      <div className="hl-toolbar">
        <button className="tab-btn" onClick={onBack}>
          ← All highlights
        </button>
        <button className="tab-btn" onClick={() => onOpenInGraph(paperId)}>
          Open in graph
        </button>
        {onOpenPage && (
          <button className="tab-btn" onClick={() => onOpenPage(paperId)}>
            Paper page
          </button>
        )}
      </div>
      <h2 className="hl-title">{paper?.title ?? paperId}</h2>
      <p className="hl-faint">Generated from Zotero: edit the highlights and notes there, not here.</p>
      <LoadNotice load={load} what="the highlights" onRetry={retry} />
      {load.state === "ok" && (
        <>
          <div className="hl-summary">
            <span className="badge human">{load.data.state ? READ_DEPTH_TEXT[load.data.state.read_depth] : "No reading state yet"}</span>
            {load.data.state?.override_tag && <span className="badge">tag {load.data.state.override_tag}</span>}
            {load.data.state && (
              <span className="hl-faint">
                {load.data.state.annotation_count} annotations on {load.data.state.pages_spanned} pages · {load.data.state.comment_count} comments ·{" "}
                {load.data.state.note_count} own notes
              </span>
            )}
          </div>

          {load.data.notes.length > 0 && (
            <section className="hl-section">
              <h3>My notes</h3>
              {load.data.notes.map((n) => (
                <div key={n.key} className="hl-note">
                  {n.markdown}
                </div>
              ))}
            </section>
          )}

          <div className="hl-controls">
            <div className="pill-group" role="group" aria-label="View">
              <button className={`pill ${mode === "document" ? "active" : ""}`} onClick={() => setMode("document")}>
                Document order
              </button>
              <button className={`pill ${mode === "colour" ? "active" : ""}`} onClick={() => setMode("colour")}>
                Grouped by colour
              </button>
            </div>
            <div className="pill-group" role="group" aria-label="Colours">
              {COLOURS.filter((c) => (counts.get(c.cls) ?? 0) > 0).map((c) => (
                <button
                  key={c.cls}
                  className={`pill ${visible.has(c.cls) ? "active" : ""}`}
                  onClick={() => toggle(c.cls)}
                  title={c.meaning}
                  aria-pressed={visible.has(c.cls)}
                >
                  <Swatch cls={c.cls} /> {c.label} ({counts.get(c.cls)})
                </button>
              ))}
            </div>
          </div>

          {anns.length === 0 && <div className="hl-notice">No annotations in Zotero for this paper.</div>}
          {mode === "document"
            ? sections.map((s, i) => (
                <section key={s.heading?.key ?? `before-${i}`} className="hl-section">
                  {s.heading && (
                    <h3 className="hl-heading">
                      <Swatch cls="purple" /> {s.heading.text}
                      {pageOf(s.heading) && <span className="hl-faint"> (p. {pageOf(s.heading)})</span>}
                    </h3>
                  )}
                  {s.heading?.comment && <div className="hl-comment">{s.heading.comment}</div>}
                  {s.items.map((a) => (
                    <AnnotationCard key={a.key} a={a} />
                  ))}
                </section>
              ))
            : groups.map((g) => (
                <section key={g.cls} className="hl-section">
                  <h3 className="hl-heading">
                    <Swatch cls={g.cls} /> {colourOf(g.cls).label}: {colourOf(g.cls).meaning} ({g.items.length})
                  </h3>
                  {g.items.map((a) => (
                    <AnnotationCard key={a.key} a={a} />
                  ))}
                </section>
              ))}
        </>
      )}

      <section className="hl-section">
        <h3>Agent extractions</h3>
        <LoadNotice load={artifacts} what="the agent extractions" onRetry={retryArtifacts} />
        {artifacts.state === "ok" && artifacts.data.artifacts.length === 0 && <div className="hl-faint">None.</div>}
        {artifacts.state === "ok" &&
          artifacts.data.artifacts.map((x) =>
            x.sealed ? (
              <div key={x.kind} className="hl-note hl-faint">
                {x.kind.replace("_", " ")}: sealed until you have deep-read this paper in Zotero (write first, then compare).
              </div>
            ) : (
              <details key={x.kind} className="hl-note">
                <summary>
                  {x.kind.replace("_", " ")} <span className="badge agent">agent draft</span>{" "}
                  <span className="hl-faint">
                    quotes verified {x.quotes_passed ?? 0}, not found {x.quotes_failed ?? 0}
                  </span>
                </summary>
                <pre className="hl-pre">{JSON.stringify(x.body, null, 2)}</pre>
              </details>
            )
          )}
      </section>
    </div>
  );
};

type IndexKey = "blue" | "magenta" | "green" | "orange";
const INDEXES: Array<{ key: IndexKey; title: string }> = [
  { key: "blue", title: "Links" },
  { key: "magenta", title: "Questions" },
  { key: "green", title: "Use" },
  { key: "orange", title: "Concepts" },
];
const FOLLOW_UP_TEXT: Record<FollowUpStatus, string> = {
  in_library: "In library",
  candidate: "In Screening",
  likely: "Likely (author, year)",
  ambiguous: "Ambiguous (several works)",
  missing: "Missing",
};

const CorpusIndexes: React.FC<{ nodes: Map<string, PaperNode>; onSelectPaper: (id: string) => void; onOpenPage?: (id: string) => void }> = ({ nodes, onSelectPaper, onOpenPage }) => {
  const [load, retry] = useJson<{ annotations: Annotation[]; truncated: string[] }>("/api/annotations?index=blue,magenta,green,orange", "the highlight indexes");
  const [active, setActive] = useState<IndexKey>("blue");
  const [followFilter, setFollowFilter] = useState<"all" | FollowUpStatus>("all");
  const all = load.state === "ok" ? load.data.annotations : [];
  const followIndex = useMemo(() => buildFollowUpIndex(nodes.values()), [nodes]);
  const isLibrary = useCallback((n: PaperNode) => stageOf(n) >= 3, []);
  const followUps = useMemo(
    () => all.filter((a) => a.colour_class === "blue").map((a) => ({ a, match: matchFollowUp(a, followIndex, isLibrary) })),
    [all, followIndex, isLibrary]
  );
  const counts = useMemo(() => new Map(INDEXES.map((i) => [i.key, all.filter((a) => a.colour_class === i.key).length])), [all]);
  const title = (id: string) => nodes.get(id)?.title ?? id;

  const notes = (
    <CitedNotesList
      inLibrary={(id) => {
        const n = nodes.get(id);
        return n && isLibrary(n) ? n.title : undefined;
      }}
      onOpenPaper={onOpenPage ?? onSelectPaper}
    />
  );

  return (
    <div className="hl-index">
      <p className="hl-faint">Your Zotero highlights across the corpus, read only, most recently edited first. Click a paper to see all its highlights in document order.</p>
      <LoadNotice load={load} what="the highlight indexes" onRetry={retry} />
      {load.state === "ok" && (
        <>
          <div className="pill-group" role="tablist">
            {INDEXES.map((i) => (
              <button key={i.key} role="tab" aria-selected={active === i.key} className={`pill ${active === i.key ? "active" : ""}`} onClick={() => setActive(i.key)}>
                <Swatch cls={i.key} /> {i.title} ({counts.get(i.key) ?? 0})
              </button>
            ))}
          </div>
          {load.data.truncated.includes(active) && <div className="hl-notice">Only the 2,000 most recently edited highlights of this colour are shown.</div>}
          {active === "blue" ? (
            <>
              {notes}
              <div className="pill-group" role="group" aria-label="Follow-up status">
                {(["all", "missing", "ambiguous", "likely", "candidate", "in_library"] as const).map((f) => (
                  <button key={f} className={`pill ${followFilter === f ? "active" : ""}`} onClick={() => setFollowFilter(f)}>
                    {f === "all" ? "All" : FOLLOW_UP_TEXT[f]} ({f === "all" ? followUps.length : followUps.filter((x) => x.match.status === f).length})
                  </button>
                ))}
              </div>
              {followUps
                .filter((x) => followFilter === "all" || x.match.status === followFilter)
                .map(({ a, match }) => (
                  <div key={a.key} className="hl-row">
                    <AnnotationCard a={a} paperTitle={title(a.paper_id)} onOpenPaper={() => onSelectPaper(a.paper_id)} />
                    <div className={`hl-status hl-status-${match.status}`}>
                      {FOLLOW_UP_TEXT[match.status]}
                      {match.ids.slice(0, 3).map((id) => (
                        <button key={id} type="button" className="hl-link" onClick={() => onSelectPaper(id)} title={`Matched by ${match.by}`}>
                          {title(id)}
                        </button>
                      ))}
                    </div>
                  </div>
                ))}
              {followUps.length === 0 && <div className="hl-notice">No Blue highlights yet.</div>}
            </>
          ) : (
            <>
              {all
                .filter((a) => a.colour_class === active)
                .map((a) => (
                  <AnnotationCard key={a.key} a={a} paperTitle={title(a.paper_id)} onOpenPaper={() => onSelectPaper(a.paper_id)} />
                ))}
              {(counts.get(active) ?? 0) === 0 && <div className="hl-notice">None yet.</div>}
            </>
          )}
        </>
      )}
      {load.state !== "ok" && load.state !== "loading" && notes}
    </div>
  );
};

interface Props {
  nodes: Map<string, PaperNode>;
  /** The paper whose highlights are open, or null for the cross-corpus indexes. */
  paperId: string | null;
  onSelectPaper: (id: string | null) => void;
  onOpenInGraph: (id: string) => void;
  onOpenPage?: (id: string) => void;
}

export const HighlightsView: React.FC<Props> = ({ nodes, paperId, onSelectPaper, onOpenInGraph, onOpenPage }) => (
  <div className="hl-view">
    {paperId ? (
      <PaperHighlights key={paperId} paper={nodes.get(paperId)} paperId={paperId} onBack={() => onSelectPaper(null)} onOpenInGraph={onOpenInGraph} onOpenPage={onOpenPage} />
    ) : (
      <CorpusIndexes nodes={nodes} onSelectPaper={onSelectPaper} onOpenPage={onOpenPage} />
    )}
  </div>
);
