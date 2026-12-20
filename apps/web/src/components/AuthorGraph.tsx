import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import * as d3 from "d3";
import type { GraphEdge, PaperNode } from "../types";
import type { AuthorIndex } from "../utils/authorIdentity";
import { fmtCited, pairsBetween, type AuthorGraph as AuthorGraphData, type AuthorLink, type AuthorSizeBy } from "../utils/authorGraph";
import { computeAuthorLayout, fitTransform, type LaidOutAuthor } from "./graph/authorLayout";
import {
  AUTHOR_EDGE_BUDGET,
  CITED_BY_COLOUR,
  CITES_COLOUR,
  LABEL_BUDGET,
  LABEL_BUDGET_NARROW,
  drawAuthorBase,
  drawAuthorTop,
  pickLink,
  type AuthorDrawState,
  type DrawnLink,
  type FocusLink,
} from "./graph/authorDraw";
import { pickNode, type Transform } from "./graph/draw";

interface Props {
  graph: AuthorGraphData;
  /** works in scope, for the paper pairs in the link tooltip */
  works: PaperNode[];
  edges: GraphEdge[];
  index: AuthorIndex;
  nodesById: Map<string, PaperNode>;
  /** the "citations per link, at least" control, for the link count in the status chip */
  minWeight: number;
  /** node size: in-library or global citations */
  sizeBy: AuthorSizeBy;
  selectedId: string | null;
  withId: string | null;
  onSelectAuthor: (id: string) => void;
  onSelectPair: (a: string, b: string) => void;
  onClear: () => void;
  /** authors the graph search matches, lit up while the rest dim; null for no search */
  highlight?: Set<string> | null;
  /** bring this author into view; a new seq repeats the move for the same author */
  centreOn?: { id: string; seq: number } | null;
  /** drawn at the bottom left beside the count (Browse puts its Key there) */
  footer?: React.ReactNode;
}

interface AuthorGraphDebug {
  stats(): { authors: number; eligible: number; links: number; allLinks: number; labelsDrawn: number; layoutMs: number; citedFloor: number };
  screenPos(id: string): { x: number; y: number } | null;
  topId(): string | null;
}

declare global {
  interface Window {
    __authorGraph?: AuthorGraphDebug;
  }
}

type Hover = { kind: "node"; node: LaidOutAuthor; x: number; y: number } | { kind: "link"; link: DrawnLink; x: number; y: number };

const SETTLE_MS = 120;
/** Recompute the layout only when the canvas changes size by more than this; otherwise refit. */
const RELAYOUT_RATIO = 0.2;

const fmt = (n: number) => n.toLocaleString("en-GB");
const clip = (t: string, n = 70) => (t.length > n ? `${t.slice(0, n - 1).trimEnd()}…` : t);
const paperRef = (p: PaperNode | undefined) => (p ? `${clip(p.title)} (${p.year ?? "n.d."})` : "Unknown work");

const AuthorGraphImpl: React.FC<Props> = ({
  graph,
  works,
  edges,
  index,
  nodesById,
  minWeight,
  sizeBy,
  selectedId,
  withId,
  onSelectAuthor,
  onSelectPair,
  onClear,
  highlight = null,
  centreOn = null,
  footer = null,
}) => {
  const containerRef = useRef<HTMLDivElement>(null);
  const baseRef = useRef<HTMLCanvasElement>(null);
  const topRef = useRef<HTMLCanvasElement>(null);
  const [size, setSize] = useState({ width: 960, height: 640 });
  const [hovered, setHovered] = useState<Hover | null>(null);

  useEffect(() => {
    const el = containerRef.current;
    if (!el) return;
    const obs = new ResizeObserver((entries) => {
      const r = entries[0]?.contentRect;
      if (r && r.width > 100 && r.height > 100) {
        setSize((prev) => (prev.width === r.width && prev.height === r.height ? prev : { width: r.width, height: r.height }));
      }
    });
    obs.observe(el);
    return () => obs.disconnect();
  }, []);

  // The layout depends only on the shown authors and the canvas size bucket.
  const layoutSizeRef = useRef(size);
  const ls = layoutSizeRef.current;
  if (Math.abs(size.width / ls.width - 1) > RELAYOUT_RATIO || Math.abs(size.height / ls.height - 1) > RELAYOUT_RATIO) {
    layoutSizeRef.current = size;
  }
  const layoutSize = layoutSizeRef.current;
  const shownKey = useMemo(() => graph.shown.map((s) => `${s.id}:${s.cited}:${s.globalCited}:${s.papers}`).join(","), [graph.shown]);
  const graphRef = useRef(graph);
  graphRef.current = graph;
  // eslint-disable-next-line react-hooks/exhaustive-deps
  const layout = useMemo(() => computeAuthorLayout(graphRef.current, layoutSize.width, layoutSize.height, sizeBy), [shownKey, layoutSize, sizeBy]);

  const resolve = useCallback(
    (l: AuthorLink): DrawnLink | null => {
      const src = layout.byId.get(l.source);
      const tgt = layout.byId.get(l.target);
      return src && tgt ? { link: l, src, tgt } : null;
    },
    [layout],
  );

  // Background links: the backbone, strongest kept when over budget, drawn weakest first.
  const { drawn, capped } = useMemo(() => {
    let list = graph.links;
    const capped = list.length > AUTHOR_EDGE_BUDGET;
    if (capped) list = [...list].sort((a, b) => b.weight - a.weight).slice(0, AUTHOR_EDGE_BUDGET);
    const out: DrawnLink[] = [];
    for (const l of list) {
      const d = resolve(l);
      if (d) out.push(d);
    }
    out.sort((a, b) => a.link.weight - b.link.weight);
    return { drawn: out, capped };
  }, [graph.links, resolve]);

  const { focusLinks, neighbours } = useMemo(() => {
    const focus: FocusLink[] = [];
    const near = new Set<string>();
    if (!selectedId) return { focusLinks: focus, neighbours: near };
    near.add(selectedId);
    for (const l of graph.allLinks) {
      if (l.source !== selectedId && l.target !== selectedId) continue;
      const d = resolve(l);
      if (!d) continue;
      focus.push({ ...d, color: l.source === selectedId ? CITES_COLOUR : CITED_BY_COLOUR });
      near.add(l.source === selectedId ? l.target : l.source);
    }
    focus.sort((a, b) => a.link.weight - b.link.weight);
    return { focusLinks: focus, neighbours: near };
  }, [graph.allLinks, selectedId, resolve]);

  const wMax = useMemo(() => {
    let m = 2;
    for (const l of drawn) m = Math.max(m, l.link.weight);
    for (const l of focusLinks) m = Math.max(m, l.link.weight);
    return m;
  }, [drawn, focusLinks]);

  const hoverId = hovered?.kind === "node" && hovered.node.id !== selectedId ? hovered.node.id : null;
  const hoverLinks = useMemo(() => {
    if (hovered?.kind === "link") return [hovered.link];
    if (!hoverId) return [];
    const pool = selectedId ? focusLinks : drawn;
    return pool.filter((l) => l.link.source === hoverId || l.link.target === hoverId);
  }, [hovered, hoverId, selectedId, focusLinks, drawn]);

  const transformRef = useRef<d3.ZoomTransform>(d3.zoomIdentity);
  const baseTransformRef = useRef<Transform>({ k: 1, x: 0, y: 0 });
  const rafRef = useRef<number | null>(null);
  const settleTimerRef = useRef<number | null>(null);
  const zoomRef = useRef<d3.ZoomBehavior<HTMLCanvasElement, unknown> | null>(null);
  const lastStatsRef = useRef({ linksDrawn: 0, labelsDrawn: 0 });
  const fontRef = useRef<string>("");
  const dpr = Math.min(window.devicePixelRatio || 1, 2);

  const stateRef = useRef<AuthorDrawState | null>(null);
  stateRef.current = {
    layout,
    links: drawn,
    wMax,
    selectedId,
    withId,
    focusLinks,
    neighbours,
    highlight,
    hoverId,
    hoverLinks,
    labelBudget: size.width < 600 ? LABEL_BUDGET_NARROW : LABEL_BUDGET,
    width: size.width,
    height: size.height,
    dpr,
    fontFamily: fontRef.current || "system-ui, sans-serif",
  };

  const sizeCanvas = (c: HTMLCanvasElement, s: AuthorDrawState): boolean => {
    const w = Math.round(s.width * s.dpr);
    const h = Math.round(s.height * s.dpr);
    if (c.width === w && c.height === h) return false;
    c.width = w;
    c.height = h;
    return true;
  };

  const drawTopNow = useCallback(() => {
    const c = topRef.current;
    const s = stateRef.current;
    if (!c || !s) return;
    sizeCanvas(c, s);
    const ctx = c.getContext("2d");
    if (!ctx) return;
    lastStatsRef.current.labelsDrawn = drawAuthorTop(ctx, s, transformRef.current).labelsDrawn;
  }, []);

  const scheduleTop = useCallback(() => {
    if (rafRef.current !== null) return;
    rafRef.current = requestAnimationFrame(() => {
      rafRef.current = null;
      drawTopNow();
    });
  }, [drawTopNow]);

  const drawBaseNow = useCallback(() => {
    const c = baseRef.current;
    const s = stateRef.current;
    if (!c || !s) return;
    const resized = sizeCanvas(c, s);
    c.style.transform = "";
    const ctx = c.getContext("2d");
    if (!ctx) return;
    const t = transformRef.current;
    lastStatsRef.current.linksDrawn = drawAuthorBase(ctx, s, t).linksDrawn;
    baseTransformRef.current = { k: t.k, x: t.x, y: t.y };
    if (resized) drawTopNow();
    else scheduleTop();
  }, [drawTopNow, scheduleTop]);

  useEffect(() => {
    if (containerRef.current) fontRef.current = getComputedStyle(containerRef.current).fontFamily;
  }, []);

  // Zoom and pan: move the stale base bitmap with CSS, redraw the top canvas, redraw the base when settled.
  useEffect(() => {
    const top = topRef.current;
    if (!top) return;
    const sel = d3.select<HTMLCanvasElement, unknown>(top);
    const zoom = d3
      .zoom<HTMLCanvasElement, unknown>()
      .scaleExtent([0.3, 12])
      .on("start", () => setHovered(null))
      .on("zoom", (event: d3.D3ZoomEvent<HTMLCanvasElement, unknown>) => {
        const t = event.transform;
        transformRef.current = t;
        const base = baseRef.current;
        if (base) {
          const t0 = baseTransformRef.current;
          const kr = t.k / t0.k;
          base.style.transformOrigin = "0 0";
          base.style.transform = `translate(${t.x - t0.x * kr}px, ${t.y - t0.y * kr}px) scale(${kr})`;
        }
        scheduleTop();
        if (settleTimerRef.current !== null) window.clearTimeout(settleTimerRef.current);
        settleTimerRef.current = window.setTimeout(() => {
          settleTimerRef.current = null;
          drawBaseNow();
        }, SETTLE_MS);
      });
    zoomRef.current = zoom;
    sel.call(zoom);
    return () => {
      sel.on(".zoom", null);
      zoomRef.current = null;
      if (settleTimerRef.current !== null) window.clearTimeout(settleTimerRef.current);
      if (rafRef.current !== null) cancelAnimationFrame(rafRef.current);
      rafRef.current = null;
    };
  }, [scheduleTop, drawBaseNow]);

  const fit = useCallback(() => {
    const top = topRef.current;
    const zoom = zoomRef.current;
    if (!top || !zoom) return;
    const f = fitTransform(layout.nodes, size.width, size.height);
    // A large graph on a small canvas can need a smaller scale than the usual minimum.
    zoom.scaleExtent([Math.min(0.3, f.k), 12]);
    const t = d3.zoomIdentity.translate(f.x, f.y).scale(f.k);
    d3.select<HTMLCanvasElement, unknown>(top).call(zoom.transform, t);
    transformRef.current = t;
    drawBaseNow();
  }, [layout, size, drawBaseNow]);

  // An author just brought into view from the search, kept in view when the inspector opening resizes the canvas.
  const centredRef = useRef<{ id: string; at: number } | null>(null);
  const centreNow = useCallback(
    (id: string, animate: boolean): boolean => {
      const top = topRef.current;
      const zoom = zoomRef.current;
      const n = layout.byId.get(id);
      if (!top || !zoom || !n) return false;
      const k = Math.max(transformRef.current.k, 1.6);
      const t = d3.zoomIdentity.translate(size.width / 2 - n.x * k, size.height / 2 - n.y * k).scale(k);
      const sel = d3.select<HTMLCanvasElement, unknown>(top);
      const reduce = window.matchMedia?.("(prefers-reduced-motion: reduce)").matches;
      if (animate && !reduce) sel.transition().duration(450).call(zoom.transform, t);
      else sel.call(zoom.transform, t);
      return true;
    },
    [layout, size],
  );

  // Fit on a new layout or a resize, unless an author was just brought into view.
  useEffect(() => {
    const c = centredRef.current;
    if (c && Date.now() - c.at < 2000 && centreNow(c.id, false)) return;
    fit();
  }, [fit, centreNow]);

  useEffect(() => {
    drawBaseNow();
  }, [drawn, focusLinks, selectedId, withId, highlight, wMax, size, drawBaseNow]);

  // Bring an author picked from the search into view, once per request (picking one outside the top adds it
  // to the layout a render later).
  // A request older than a moment is one this graph missed while the other view was showing: ignore it.
  const centredSeqRef = useRef<number | null>(null);
  useEffect(() => {
    if (!centreOn || centredSeqRef.current === centreOn.seq || Date.now() - centreOn.seq > 2000) return;
    if (!layout.byId.has(centreOn.id)) return;
    const { id, seq } = centreOn;
    centredRef.current = { id, at: Date.now() };
    // After the fit that a new layout runs, so the move is not undone.
    const timer = window.setTimeout(() => {
      centredSeqRef.current = seq;
      centreNow(id, true);
    }, 0);
    return () => window.clearTimeout(timer);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [centreOn, layout]);

  useEffect(() => {
    scheduleTop();
  }, [hoverId, hoverLinks, scheduleTop]);

  // Pointer handling.
  const pointerTypeRef = useRef<string>("mouse");
  const localPoint = (e: React.PointerEvent | React.MouseEvent) => {
    const rect = topRef.current!.getBoundingClientRect();
    return { px: e.clientX - rect.left, py: e.clientY - rect.top };
  };
  const hitLinks = selectedId ? focusLinks : drawn;
  const hoverKey = useRef<string | null>(null);
  const onPointerMove = (e: React.PointerEvent<HTMLCanvasElement>) => {
    if (e.pointerType !== "mouse" || e.buttons) return;
    const { px, py } = localPoint(e);
    const node = pickNode(layout, transformRef.current, px, py, 4);
    const link = node ? null : pickLink(hitLinks, transformRef.current, px, py, 5);
    e.currentTarget.style.cursor = node || link ? "pointer" : "grab";
    const key = node ? `n:${node.id}` : link ? `l:${link.link.source}>${link.link.target}` : null;
    if (key !== hoverKey.current) {
      hoverKey.current = key;
      setHovered(node ? { kind: "node", node, x: e.clientX, y: e.clientY } : link ? { kind: "link", link, x: e.clientX, y: e.clientY } : null);
    }
  };
  const onPointerLeave = () => {
    hoverKey.current = null;
    setHovered(null);
  };
  const onClick = (e: React.MouseEvent<HTMLCanvasElement>) => {
    const { px, py } = localPoint(e);
    const touch = pointerTypeRef.current !== "mouse";
    const node = pickNode(layout, transformRef.current, px, py, touch ? 12 : 4);
    if (node) {
      onSelectAuthor(node.id);
      return;
    }
    const link = pickLink(hitLinks, transformRef.current, px, py, touch ? 12 : 5);
    if (link) onSelectPair(link.link.source, link.link.target);
    else onClear();
  };

  useEffect(() => {
    if (hovered?.kind === "node" && !layout.byId.has(hovered.node.id)) {
      hoverKey.current = null;
      setHovered(null);
    }
  }, [layout, hovered]);

  // Debug hook for the verification script.
  useEffect(() => {
    const api: AuthorGraphDebug = {
      stats: () => ({
        authors: layout.nodes.length,
        eligible: graph.eligible,
        links: drawn.length,
        allLinks: graph.allLinks.length,
        labelsDrawn: lastStatsRef.current.labelsDrawn,
        layoutMs: Math.round(layout.ms * 10) / 10,
        citedFloor: graph.citedFloor,
      }),
      screenPos: (id) => {
        const n = layout.byId.get(id);
        const c = topRef.current;
        if (!n || !c) return null;
        const r = c.getBoundingClientRect();
        const t = transformRef.current;
        return { x: r.left + n.x * t.k + t.x, y: r.top + n.y * t.k + t.y };
      },
      topId: () => {
        let best: LaidOutAuthor | null = null;
        for (const n of layout.nodes) if (!best || n.priority > best.priority) best = n;
        return best?.id ?? null;
      },
    };
    window.__authorGraph = api;
    return () => {
      if (window.__authorGraph === api) delete window.__authorGraph;
    };
  }, [layout, graph, drawn]);

  const linksAtMin = useMemo(() => graph.allLinks.filter((l) => l.weight >= minWeight).length, [graph.allLinks, minWeight]);
  const top3 = graph.shown.slice(0, 3).map((s) => s.name);
  const ariaLabel =
    `Author citation network: ${fmt(graph.shown.length)} authors, ${fmt(drawn.length)} links.` +
    (top3.length ? ` Most cited: ${top3.join(", ")}.` : "") +
    " Use the ranked list in the filters to select an author.";

  // Polite announcement after a filter change.
  const [announce, setAnnounce] = useState("");
  useEffect(() => {
    const id = window.setTimeout(
      () => setAnnounce(`Showing ${fmt(graph.shown.length)} of ${fmt(graph.eligible)} authors, ${fmt(drawn.length)} links`),
      400,
    );
    return () => window.clearTimeout(id);
  }, [graph.shown.length, graph.eligible, drawn.length]);

  const tip = (() => {
    if (!hovered) return null;
    if (hovered.kind === "node") {
      const st = graph.shown.find((s) => s.id === hovered.node.id) ?? hovered.node.stat;
      const ident = index.authors.get(st.id);
      const others = (ident?.variants ?? []).map((v) => v.trim()).filter((v) => v !== st.name);
      return (
        <>
          <div style={{ fontWeight: 700, marginBottom: 3 }}>{st.name}</div>
          <div style={{ color: "#d6d3d1", fontSize: 10.5 }}>
            Cited {fmtCited(st.cited)} times by others here · {fmt(st.globalCited)} globally · {fmt(st.papers)} {st.papers === 1 ? "paper" : "papers"} · cites others {fmt(st.citing)} times
          </div>
          {others.length > 0 && <div style={{ color: "#a8a29e", fontSize: 10.5, marginTop: 3 }}>also written: {[...new Set(others)].slice(0, 6).join(", ")}</div>}
          {st.ambiguous && <div style={{ color: "#fcd34d", fontSize: 10.5, marginTop: 3 }}>Initials only: may be several people</div>}
        </>
      );
    }
    const l = hovered.link.link;
    const pairs = pairsBetween(l.source, l.target, works, edges, index);
    return (
      <>
        <div style={{ fontWeight: 700, marginBottom: 4 }}>
          {hovered.link.src.label} cites {hovered.link.tgt.label} {fmt(l.weight)} {l.weight === 1 ? "time" : "times"}
        </div>
        {pairs.slice(0, 4).map((p) => (
          <div key={p.citing + p.cited} style={{ color: "#d6d3d1", fontSize: 10.5, marginTop: 2 }}>
            {paperRef(nodesById.get(p.citing))} → {paperRef(nodesById.get(p.cited))}
          </div>
        ))}
        {pairs.length > 4 && <div style={{ color: "#a8a29e", fontSize: 10.5, marginTop: 3 }}>and {fmt(pairs.length - 4)} more, click to list</div>}
      </>
    );
  })();

  return (
    <div ref={containerRef} className="graph-wrap">
      <canvas ref={baseRef} aria-hidden="true" />
      <canvas
        ref={topRef}
        role="img"
        aria-label={ariaLabel}
        onPointerDown={(e) => {
          pointerTypeRef.current = e.pointerType;
        }}
        onPointerMove={onPointerMove}
        onPointerLeave={onPointerLeave}
        onClick={onClick}
      />
      {graph.shown.length === 0 && <div className="ag-empty">No authors to show for these works</div>}
      <div className="graph-foot">
      {footer}
      <div className="graph-status ag-status">
        <div className="ag-status-row">
          <span>
            {fmt(graph.shown.length)} of {fmt(graph.eligible)} authors ·{" "}
            {capped ? `${fmt(AUTHOR_EDGE_BUDGET)} strongest of ${fmt(graph.links.length)} links` : `${fmt(drawn.length)} of ${fmt(linksAtMin)} links`}
            {graph.shown.length > 0 && ` · cited ${fmtCited(graph.citedFloor)}+ times`}
          </span>
          <button className="pill" onClick={fit} title="Fit the whole graph in view">
            Fit
          </button>
        </div>
        {graph.truncatedWorks > 0 && (
          <span className="ag-trunc">{fmt(graph.truncatedWorks)} candidate works may list only their first 6 authors</span>
        )}
      </div>
      </div>
      <div className="sr-only" aria-live="polite">
        {announce}
      </div>
      {hovered && tip && (
        <div
          className="ag-tip"
          style={{
            left: Math.max(8, Math.min(window.innerWidth - 340, hovered.x + 14)),
            // Above the pointer in the lower half of the window, so a long tip is never cut off.
            ...(hovered.y > window.innerHeight / 2 ? { bottom: window.innerHeight - hovered.y + 14 } : { top: hovered.y + 14 }),
          }}
        >
          {tip}
        </div>
      )}
    </div>
  );
};

export const AuthorGraph = React.memo(AuthorGraphImpl);
