// Static force directed layout of the author graph. Run to completion once, never animated, and
// started from a fixed spiral, so the same authors on the same canvas always land in the same place.
import * as d3 from "d3";
import { DISCIPLINE_COLORS } from "../../types";
import { sizeValueOf, type AuthorGraph, type AuthorSizeBy, type AuthorStat } from "../../utils/authorGraph";
import { sizeScale } from "./authorSizes";

export interface LaidOutAuthor {
  stat: AuthorStat;
  id: string;
  x: number;
  y: number;
  r: number;
  color: string;
  label: string;
  priority: number;
}

export interface AuthorLayout {
  nodes: LaidOutAuthor[];
  byId: Map<string, LaidOutAuthor>;
  fit: { k: number; x: number; y: number };
  ms: number;
}

/** Layout links: symmetric weight at least this, and at most this many per author. */
const LAYOUT_MIN_S = 2;
const LAYOUT_LINKS_PER_NODE = 10;
const LINK_DISTANCE = (s: number) => 30 + 60 / Math.sqrt(s);
const LINK_STRENGTH = 0.45;
const CHARGE = (r: number) => -(120 + 1.5 * r * r);
const CHARGE_DISTANCE_MAX = 600;
const COLLIDE_GAP = 7;
const CENTRE_STRENGTH = 0.04;
const GOLDEN_ANGLE = 2.39996;
const SPIRAL_STEP = 12;
export const FIT_PAD = 40;
export const FIT_PAD_NARROW = 24;

interface SimNode extends d3.SimulationNodeDatum {
  i: number;
  r: number;
}

interface SimLink extends d3.SimulationLinkDatum<SimNode> {
  s: number;
}

/** The transform that fits the nodes' bounding box into the canvas. */
export function fitTransform(nodes: Array<{ x: number; y: number; r: number }>, width: number, height: number): { k: number; x: number; y: number } {
  if (nodes.length === 0) return { k: 1, x: width / 2, y: height / 2 };
  let x0 = Infinity;
  let x1 = -Infinity;
  let y0 = Infinity;
  let y1 = -Infinity;
  for (const n of nodes) {
    x0 = Math.min(x0, n.x - n.r);
    x1 = Math.max(x1, n.x + n.r);
    y0 = Math.min(y0, n.y - n.r);
    y1 = Math.max(y1, n.y + n.r);
  }
  const pad = width < 600 ? FIT_PAD_NARROW : FIT_PAD;
  const bw = Math.max(1, x1 - x0);
  const bh = Math.max(1, y1 - y0);
  const k = Math.min(4, Math.max(0.05, Math.min((width - 2 * pad) / bw, (height - 2 * pad) / bh)));
  return { k, x: (width - bw * k) / 2 - x0 * k, y: (height - bh * k) / 2 - y0 * k };
}

export function computeAuthorLayout(graph: AuthorGraph, width: number, height: number, sizeBy: AuthorSizeBy = "local"): AuthorLayout {
  const t0 = performance.now();
  const shown = graph.shown;
  const sizes = sizeScale(shown.map((s) => sizeValueOf(s, sizeBy)));
  const pos = new Map(shown.map((s, i) => [s.id, i]));

  // Symmetrised layout links, each node keeping its strongest few.
  const sym = new Map<number, number>();
  const n = shown.length;
  for (const l of graph.allLinks) {
    const a = pos.get(l.source)!;
    const b = pos.get(l.target)!;
    const key = Math.min(a, b) * n + Math.max(a, b);
    sym.set(key, (sym.get(key) ?? 0) + l.weight);
  }
  const all: Array<{ a: number; b: number; s: number }> = [];
  for (const key of [...sym.keys()].sort((x, y) => x - y)) {
    const s = sym.get(key)!;
    if (s >= LAYOUT_MIN_S) all.push({ a: Math.floor(key / n), b: key % n, s });
  }
  const per: number[][] = shown.map(() => []);
  all.forEach((l, i) => {
    per[l.a].push(i);
    per[l.b].push(i);
  });
  const keep = new Set<number>();
  for (const list of per) {
    list.sort((x, y) => all[y].s - all[x].s || x - y);
    for (const i of list.slice(0, LAYOUT_LINKS_PER_NODE)) keep.add(i);
  }
  const kept = all.filter((_, i) => keep.has(i));
  const sumS = new Array<number>(n).fill(0);
  for (const l of kept) {
    sumS[l.a] += l.s;
    sumS[l.b] += l.s;
  }

  const simNodes: SimNode[] = shown.map((s, i) => {
    const angle = i * GOLDEN_ANGLE;
    const rad = SPIRAL_STEP * Math.sqrt(i + 0.5);
    return { i, r: sizes.radius(sizeValueOf(s, sizeBy)), x: rad * Math.cos(angle), y: rad * Math.sin(angle) };
  });
  const simLinks: SimLink[] = kept.map((l) => ({ source: l.a, target: l.b, s: l.s }));
  const idx = (e: number | string | SimNode) => (typeof e === "object" ? e.i : Number(e));
  const sim = d3
    .forceSimulation<SimNode>(simNodes)
    .stop()
    .force(
      "link",
      d3
        .forceLink<SimNode, SimLink>(simLinks)
        .distance((l) => LINK_DISTANCE(l.s))
        .strength((l) => LINK_STRENGTH * Math.min(1, l.s / Math.min(sumS[idx(l.source)], sumS[idx(l.target)])) + 0.01),
    )
    .force("charge", d3.forceManyBody<SimNode>().strength((d) => CHARGE(d.r)).distanceMax(CHARGE_DISTANCE_MAX))
    .force("collide", d3.forceCollide<SimNode>((d) => d.r + COLLIDE_GAP).iterations(2))
    .force("x", d3.forceX<SimNode>(0).strength((CENTRE_STRENGTH * height) / Math.max(1, width)))
    .force("y", d3.forceY<SimNode>(0).strength(CENTRE_STRENGTH));
  const ticks = n <= 300 ? 300 : 150;
  for (let i = 0; i < ticks; i++) sim.tick();

  const nodes: LaidOutAuthor[] = shown.map((stat, i) => ({
    stat,
    id: stat.id,
    x: simNodes[i].x ?? 0,
    y: simNodes[i].y ?? 0,
    r: simNodes[i].r,
    color: DISCIPLINE_COLORS[stat.discipline] ?? "#64748b",
    label: stat.name,
    priority: sizeValueOf(stat, sizeBy) + stat.cited / 1e6,
  }));
  return {
    nodes,
    byId: new Map(nodes.map((nd) => [nd.id, nd])),
    fit: fitTransform(nodes, width, height),
    ms: performance.now() - t0,
  };
}
