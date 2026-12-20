import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import * as d3 from "d3";
import { agentScreenOf, relevanceOf, stageOf, type GraphEdge, type PaperNode } from "../types";
import {
  DEFAULT_CITATION_LAYERS,
  citationLayerCounts,
  citationLayerOf,
  focusSetsOf,
  graphIndexOf,
  visibleFocusOf,
  type CitationLayers,
} from "../utils/graphIndex";
import { computeLayout, type LaidOutNode, type SizeBy } from "./graph/layout";
import { ScoreStrip } from "./AgentScore";
import {
  EDGE_BUDGET,
  FOCUS_EDGE_BUDGET,
  computeLabelCandidates,
  drawBase,
  drawTop,
  pickNode,
  type DrawState,
  type FocusEdge,
  type Transform,
  type VisibleEdge,
} from "./graph/draw";

const STAGE_NAMES: Record<number, string> = {
  2: "Filtered (awaiting screening)",
  3: "Included",
  4: "Full text held",
  5: "Ingested",
  6: "Read",
  7: "Synthesised",
};

interface Props {
  nodes: PaperNode[];
  edges: GraphEdge[];
  selectedId: string | null;
  sizeBy: SizeBy;
  onSelect: (id: string | null) => void;
  /** works the graph search matches, lit up while the rest dim; null for no search */
  highlight?: Set<string> | null;
  /** bring this work into view; a new seq repeats the move for the same work */
  centreOn?: { id: string; seq: number } | null;
  /** drawn at the bottom left beside the count (Browse puts its Key there) */
  footer?: React.ReactNode;
}

type EdgeMode = "auto" | "all" | "focus";

interface GraphDebug {
  stats(): Record<string, number | string>;
  screenPos(id: string): { x: number; y: number } | null;
  topId(): string | null;
}

declare global {
  interface Window {
    __ancestryGraph?: GraphDebug;
  }
}

const HOVER_EDGE_CAP = 150;
const LAYERS_KEY = "lit_graph_citation_layers_v1";

const loadLayers = (): CitationLayers => {
  try {
    const raw = JSON.parse(localStorage.getItem(LAYERS_KEY) || "null");
    if (raw && typeof raw.direct === "boolean" && typeof raw.followOn === "boolean") {
      return { direct: raw.direct, followOn: raw.followOn };
    }
  } catch {
    // Unreadable storage: fall back to the default.
  }
  return DEFAULT_CITATION_LAYERS;
};
const LABEL_BUDGET = 70;
const LABEL_BUDGET_NARROW = 28;
const SETTLE_MS = 120;

const AncestryGraphImpl: React.FC<Props> = ({ nodes, edges, selectedId, sizeBy, onSelect, highlight = null, centreOn = null, footer = null }) => {
  const containerRef = useRef<HTMLDivElement>(null);
  const baseRef = useRef<HTMLCanvasElement>(null);
  const topRef = useRef<HTMLCanvasElement>(null);
  const [size, setSize] = useState({ width: 960, height: 640 });
  const [hovered, setHovered] = useState<{ node: LaidOutNode; x: number; y: number } | null>(null);
  const [edgeMode, setEdgeMode] = useState<EdgeMode>("auto");
  const [layers, setLayers] = useState<CitationLayers>(loadLayers);
  const toggleLayer = (key: keyof CitationLayers) =>
    setLayers((prev) => {
      const next = { ...prev, [key]: !prev[key] };
      try {
        localStorage.setItem(LAYERS_KEY, JSON.stringify(next));
      } catch {
        // Private mode or full storage: the choice lasts for this visit only.
      }
      return next;
    });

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

  const layout = useMemo(() => computeLayout(nodes, size.width, size.height, sizeBy), [nodes, size, sizeBy]);
  const index = useMemo(() => graphIndexOf(edges), [edges]);
  const citeEdges = useMemo(() => {
    const out: VisibleEdge[] = [];
    for (const edge of edges) {
      if (edge.edge_type !== "cites") continue;
      const src = layout.byId.get(edge.source_id);
      const tgt = layout.byId.get(edge.target_id);
      if (src && tgt) out.push({ edge, src, tgt });
    }
    return out;
  }, [layout, edges]);
  // Walk only the citations drawn on the canvas, so the counts and highlights match what is visible.
  const citeList = useMemo(() => citeEdges.map((e) => e.edge), [citeEdges]);
  const citeIndex = useMemo(() => graphIndexOf(citeList), [citeList]);
  const fullFocus = useMemo(() => focusSetsOf(citeIndex, citeList, selectedId), [citeIndex, citeList, selectedId]);
  const directFocus = useMemo(() => focusSetsOf(citeIndex, citeList, selectedId, 1), [citeIndex, citeList, selectedId]);
  const layerCounts = useMemo(() => citationLayerCounts(directFocus, fullFocus), [directFocus, fullFocus]);
  const focus = useMemo(() => visibleFocusOf(directFocus, fullFocus, layers), [directFocus, fullFocus, layers]);

  const focusEdges = useMemo(() => {
    if (!selectedId || (!layers.direct && !layers.followOn)) return [];
    const { ancestors: anc, descendants: desc } = fullFocus;
    const touching: FocusEdge[] = [];
    const strong: FocusEdge[] = [];
    const weak: FocusEdge[] = [];
    for (const e of citeEdges) {
      const s = e.edge.source_id;
      const t = e.edge.target_id;
      const isAnc = (s === selectedId || anc.has(s)) && anc.has(t);
      const isDesc = (t === selectedId || desc.has(t)) && desc.has(s);
      const touches = s === selectedId || t === selectedId;
      if (!isAnc && !isDesc && !touches) continue;
      const layer = citationLayerOf(s, t, selectedId, directFocus);
      if (!layer || !layers[layer]) continue;
      const color = isAnc ? "#059669" : isDesc ? "#2563eb" : "#a8a29e";
      if (layer === "direct") touching.push({ ...e, color, width: touches ? 1.7 : 1.25, alpha: touches ? 0.85 : 0.7 });
      else (e.src.stage >= 3 && e.tgt.stage >= 3 ? strong : weak).push({ ...e, color, width: 1, alpha: 0.5 });
    }
    const hop = strong.concat(weak).slice(0, FOCUS_EDGE_BUDGET);
    // Follow-on edges first, so the direct ones sit on top.
    return hop.concat(touching);
  }, [citeEdges, selectedId, fullFocus, directFocus, layers]);

  const hoverId = hovered && hovered.node.id !== selectedId ? hovered.node.id : null;
  const hoverEdges = useMemo(() => {
    if (!hoverId) return [];
    const out: VisibleEdge[] = [];
    for (const list of [index.out.get(hoverId), index.inc.get(hoverId)]) {
      for (const i of list ?? []) {
        if (out.length >= HOVER_EDGE_CAP) break;
        const edge = edges[i];
        if (edge.edge_type !== "cites") continue;
        const src = layout.byId.get(edge.source_id);
        const tgt = layout.byId.get(edge.target_id);
        if (src && tgt) out.push({ edge, src, tgt });
      }
    }
    return out;
  }, [hoverId, index, edges, layout]);

  const showBackgroundEdges = edgeMode === "all" || (edgeMode === "auto" && citeEdges.length <= EDGE_BUDGET);
  const dense = citeEdges.length > EDGE_BUDGET;

  // Everything the canvases need, read by handlers attached once.
  const transformRef = useRef<d3.ZoomTransform>(d3.zoomIdentity);
  const baseTransformRef = useRef<Transform>({ k: 1, x: 0, y: 0 });
  const labelCandidatesRef = useRef<LaidOutNode[]>([]);
  const rafRef = useRef<number | null>(null);
  const settleTimerRef = useRef<number | null>(null);
  const lastStatsRef = useRef({ edgesDrawn: 0, labelsDrawn: 0, lastTopDrawMs: 0 });
  const fontRef = useRef<string>("");
  const dpr = Math.min(window.devicePixelRatio || 1, 2);

  const stateRef = useRef<DrawState | null>(null);
  stateRef.current = {
    layout,
    edges: citeEdges,
    showBackgroundEdges,
    selectedId,
    focus,
    focusEdges,
    highlight,
    hoverId,
    hoverEdges,
    labelCandidates: labelCandidatesRef.current,
    labelBudget: size.width < 600 ? LABEL_BUDGET_NARROW : LABEL_BUDGET,
    width: size.width,
    height: size.height,
    dpr,
    fontFamily: fontRef.current || "system-ui, sans-serif",
  };
  const hoveredIdRef = useRef<string | null>(null);
  const onSelectRef = useRef(onSelect);
  onSelectRef.current = onSelect;

  const sizeCanvas = (c: HTMLCanvasElement, s: DrawState): boolean => {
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
    const r = drawTop(ctx, { ...s, labelCandidates: labelCandidatesRef.current }, transformRef.current);
    lastStatsRef.current.labelsDrawn = r.labelsDrawn;
    lastStatsRef.current.lastTopDrawMs = r.ms;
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
    const r = drawBase(ctx, s, t);
    baseTransformRef.current = { k: t.k, x: t.x, y: t.y };
    lastStatsRef.current.edgesDrawn = r.edgesDrawn;
    labelCandidatesRef.current = computeLabelCandidates(s, t);
    if (resized) drawTopNow();
    else scheduleTop();
  }, [drawTopNow, scheduleTop]);

  useEffect(() => {
    if (containerRef.current) fontRef.current = getComputedStyle(containerRef.current).fontFamily;
  }, []);

  useEffect(() => {
    drawBaseNow();
  }, [layout, citeEdges, focus, focusEdges, selectedId, highlight, showBackgroundEdges, size, drawBaseNow]);

  useEffect(() => {
    scheduleTop();
  }, [hoverId, hoverEdges, scheduleTop]);

  const zoomRef = useRef<d3.ZoomBehavior<HTMLCanvasElement, unknown> | null>(null);
  // Zoom and pan: move the stale base bitmap with CSS, redraw the top canvas, redraw the base when settled.
  useEffect(() => {
    const top = topRef.current;
    if (!top) return;
    const sel = d3.select<HTMLCanvasElement, unknown>(top);
    const zoom = d3
      .zoom<HTMLCanvasElement, unknown>()
      .scaleExtent([0.55, 12])
      .on("start", () => {
        hoveredIdRef.current = null;
        setHovered(null);
      })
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
    sel.call(zoom);
    zoomRef.current = zoom;
    return () => {
      sel.on(".zoom", null);
      zoomRef.current = null;
      if (settleTimerRef.current !== null) window.clearTimeout(settleTimerRef.current);
      if (rafRef.current !== null) cancelAnimationFrame(rafRef.current);
      rafRef.current = null;
    };
  }, [scheduleTop, drawBaseNow]);

  // Bring a work picked from the search into view, zoomed in far enough to read its neighbours. A filter
  // change in the same step can bring the work into the layout a render later, and the inspector opening
  // resizes the canvas (a new layout), so for a moment after the request each new layout re-centres it.
  const centredRef = useRef<{ seq: number; layout: unknown } | null>(null);
  useEffect(() => {
    const top = topRef.current;
    const zoom = zoomRef.current;
    // A request older than a moment is one this graph missed while the other view was showing: ignore it.
    if (!centreOn || Date.now() - centreOn.seq > 2000) return;
    const done = centredRef.current;
    if (done && done.seq === centreOn.seq && done.layout === layout) return;
    const n = layout.byId.get(centreOn.id);
    if (!top || !zoom || !n) return;
    const first = !done || done.seq !== centreOn.seq;
    centredRef.current = { seq: centreOn.seq, layout };
    const k = Math.max(first ? transformRef.current.k : 0, 2.5);
    const t = d3.zoomIdentity.translate(size.width / 2 - n.x * k, size.height / 2 - n.y * k).scale(k);
    const reduce = window.matchMedia?.("(prefers-reduced-motion: reduce)").matches;
    const sel = d3.select<HTMLCanvasElement, unknown>(top);
    if (reduce || !first) sel.call(zoom.transform, t);
    else sel.transition().duration(450).call(zoom.transform, t);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [centreOn, layout]);

  // Pointer handling.
  const pointerTypeRef = useRef<string>("mouse");
  const localPoint = (e: React.PointerEvent | React.MouseEvent) => {
    const rect = topRef.current!.getBoundingClientRect();
    return { px: e.clientX - rect.left, py: e.clientY - rect.top };
  };
  const onPointerMove = (e: React.PointerEvent<HTMLCanvasElement>) => {
    if (e.pointerType !== "mouse") return;
    if (e.buttons) return; // dragging
    const { px, py } = localPoint(e);
    const hit = pickNode(layout, transformRef.current, px, py, 4);
    e.currentTarget.style.cursor = hit ? "pointer" : "grab";
    const id = hit?.id ?? null;
    if (id !== hoveredIdRef.current) {
      hoveredIdRef.current = id;
      setHovered(hit ? { node: hit, x: e.clientX, y: e.clientY } : null);
    }
  };
  const onPointerLeave = () => {
    hoveredIdRef.current = null;
    setHovered(null);
  };
  const onClick = (e: React.MouseEvent<HTMLCanvasElement>) => {
    const { px, py } = localPoint(e);
    const hit = pickNode(layout, transformRef.current, px, py, pointerTypeRef.current === "mouse" ? 4 : 12);
    onSelectRef.current(hit ? hit.id : null);
  };

  // Clear a hover whose node left the layout (filter change).
  useEffect(() => {
    if (hovered && !layout.byId.has(hovered.node.id)) {
      hoveredIdRef.current = null;
      setHovered(null);
    }
  }, [layout, hovered]);

  // Debug hook for the verification script.
  useEffect(() => {
    const api: GraphDebug = {
      stats: () => {
        const ns = [...layout.nodes].sort((a, b) => a.x - b.x);
        let overlaps = 0;
        let maxR = 0;
        for (const n of ns) maxR = Math.max(maxR, n.r);
        for (let i = 0; i < ns.length; i++) {
          for (let j = i + 1; j < ns.length && ns[j].x - ns[i].x < ns[i].r + maxR; j++) {
            const a = ns[i];
            const b = ns[j];
            if (Math.hypot(a.x - b.x, a.y - b.y) < a.r + b.r - 0.01) overlaps++;
          }
        }
        const lanes = new Map(layout.lanes.map((l) => [l.discipline, l]));
        let outsideLane = 0;
        for (const n of layout.nodes) {
          const l = lanes.get(n.node.discipline);
          if (!l || n.y - n.r < l.top - 0.01 || n.y + n.r > l.top + l.height + 0.01) outsideLane++;
        }
        return {
          nodes: layout.nodes.length,
          edgesAvailable: citeEdges.length,
          edgesDrawn: lastStatsRef.current.edgesDrawn,
          focusEdges: focusEdges.length,
          labelsDrawn: lastStatsRef.current.labelsDrawn,
          layoutMs: Math.round(layout.ms * 10) / 10,
          lastTopDrawMs: Math.round(lastStatsRef.current.lastTopDrawMs * 10) / 10,
          scale: Math.round(layout.scale * 1000) / 1000,
          overlaps,
          outsideLane,
          edgeMode,
          direct: String(layers.direct),
          followOn: String(layers.followOn),
        };
      },
      screenPos: (id) => {
        const n = layout.byId.get(id);
        const c = topRef.current;
        if (!n || !c) return null;
        const r = c.getBoundingClientRect();
        const t = transformRef.current;
        return { x: r.left + n.x * t.k + t.x, y: r.top + n.y * t.k + t.y };
      },
      topId: () => {
        let best: LaidOutNode | null = null;
        for (const n of layout.nodes) if (!best || n.priority > best.priority) best = n;
        return best?.id ?? null;
      },
    };
    window.__ancestryGraph = api;
    return () => {
      if (window.__ancestryGraph === api) delete window.__ancestryGraph;
    };
  }, [layout, citeEdges, focusEdges, edgeMode, layers]);

  const hn = hovered?.node.node;
  return (
    <div ref={containerRef} className="graph-wrap">
      <canvas ref={baseRef} aria-hidden="true" />
      <canvas
        ref={topRef}
        role="img"
        aria-label={`Citation graph, ${nodes.length} works`}
        onPointerDown={(e) => {
          pointerTypeRef.current = e.pointerType;
        }}
        onPointerMove={onPointerMove}
        onPointerLeave={onPointerLeave}
        onClick={onClick}
      />
      <div className="graph-foot">
      {footer}
      <div
        className="graph-status"
        title="Small dots are candidates awaiting screening. The darker the dot, the higher its relevance score. Zoom in to see labels."
      >
        {showBackgroundEdges ? (
          <>
            <span>
              {layout.nodes.length.toLocaleString()} works · {citeEdges.length.toLocaleString()} citations
            </span>
            <button className="pill" onClick={() => setEdgeMode("focus")}>
              Hide
            </button>
          </>
        ) : (
          <>
            <span>
              {layout.nodes.length.toLocaleString()} works · {citeEdges.length.toLocaleString()} citations hidden
              {size.width < 600 ? "" : " until you select or hover a work"}
            </span>
            <button className="pill" onClick={() => setEdgeMode(dense ? "all" : "auto")}>
              Show all
            </button>
          </>
        )}
        {selectedId && layout.byId.has(selectedId) && (
          <span className="graph-layers" role="group" aria-label="Citations of the selected work">
            <span>Show:</span>
            <button
              className={`pill ${layers.direct ? "active" : ""}`}
              aria-pressed={layers.direct}
              onClick={() => toggleLayer("direct")}
              title="Works the selected work cites, and works that cite it"
            >
              Direct ({layerCounts.direct.toLocaleString()})
            </button>
            <button
              className={`pill ${layers.followOn ? "active" : ""}`}
              aria-pressed={layers.followOn}
              onClick={() => toggleLayer("followOn")}
              title="One hop further: what the cited works cite, and what cites the citing works"
            >
              Follow-on ({layerCounts.followOn.toLocaleString()})
            </button>
          </span>
        )}
      </div>
      </div>

      {hovered && hn && (
        <div
          style={{
            position: "fixed",
            left: Math.min(window.innerWidth - 310, hovered.x + 14),
            top: Math.min(window.innerHeight - 130, hovered.y + 14),
            width: 295,
            background: "#1c1917",
            color: "#faf9f6",
            padding: "8px 10px",
            borderRadius: 7,
            fontSize: 11.5,
            pointerEvents: "none",
            boxShadow: "0 8px 24px rgba(0,0,0,0.22)",
            zIndex: 50,
          }}
        >
          <div style={{ fontWeight: 700, marginBottom: 3 }}>{hn.title}</div>
          <div style={{ color: "#d6d3d1", fontSize: 10.5 }}>
            {hn.authors.slice(0, 3).join(", ")} ({hn.year ?? "n.d."}) · {hn.discipline}
          </div>
          <div style={{ color: "#a8a29e", fontSize: 10.5, marginTop: 3 }}>
            Stage {stageOf(hn)}: {STAGE_NAMES[stageOf(hn)]} · Cited by: {(hn.local_in_degree ?? 0).toLocaleString()} (lib),{" "}
            {hn.citation_count !== undefined ? hn.citation_count.toLocaleString() : "?"} (glob)
            {relevanceOf(hn) ? ` · Relevance ${relevanceOf(hn)!.score}` : ""}
          </div>
          <div className="as-tip-strip">
            <ScoreStrip score={agentScreenOf(hn)} />
          </div>
        </div>
      )}
    </div>
  );
};

export const AncestryGraph = React.memo(AncestryGraphImpl);
