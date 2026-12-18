import { DISCIPLINE_COLORS, agentScreenOf, type GraphEdge } from "../../types";
import type { FocusSets } from "../../utils/graphIndex";
import type { GraphLayout, LaidOutNode } from "./layout";

export interface Transform {
  k: number;
  x: number;
  y: number;
}

export interface VisibleEdge {
  edge: GraphEdge;
  src: LaidOutNode;
  tgt: LaidOutNode;
}

export interface FocusEdge extends VisibleEdge {
  color: string;
  width: number;
  alpha: number;
}

export interface DrawState {
  layout: GraphLayout;
  /** citation edges with both ends drawn */
  edges: VisibleEdge[];
  showBackgroundEdges: boolean;
  selectedId: string | null;
  focus: FocusSets;
  focusEdges: FocusEdge[];
  /** works the graph search matches, lit up while the rest dim; null for no search */
  highlight: Set<string> | null;
  hoverId: string | null;
  hoverEdges: VisibleEdge[];
  labelCandidates: LaidOutNode[];
  labelBudget: number;
  width: number;
  height: number;
  dpr: number;
  fontFamily: string;
}

export const EDGE_BUDGET = 2500;
export const FOCUS_EDGE_BUDGET = 600;
const ARC_LIMIT = 4000;
const PAPER = "#faf9f6";
const INK = "#1c1917";

/** Screen radius: radii grow more slowly than distances when zooming in, so zoom opens space. */
export const screenR = (r: number, k: number): number => r * (k >= 1 ? Math.pow(k, 0.6) : k);

export const arrow = (ctx: CanvasRenderingContext2D, x: number, y: number, ux: number, uy: number, len: number) => {
  const bx = x - ux * len;
  const by = y - uy * len;
  const hw = len * 0.45;
  ctx.beginPath();
  ctx.moveTo(x, y);
  ctx.lineTo(bx - uy * hw, by + ux * hw);
  ctx.lineTo(bx + uy * hw, by - ux * hw);
  ctx.closePath();
  ctx.fill();
};

/** Strokes one edge in screen space. Returns false when it was skipped as off screen. */
export function strokeEdge(
  ctx: CanvasRenderingContext2D,
  e: { src: { x: number; y: number }; tgt: { x: number; y: number; r: number } },
  t: Transform,
  w: number,
  h: number,
  curve: number,
  withArrow: boolean,
  arrowLen = 5,
): boolean {
  const x1 = e.src.x * t.k + t.x;
  const y1 = e.src.y * t.k + t.y;
  const x2 = e.tgt.x * t.k + t.x;
  const y2 = e.tgt.y * t.k + t.y;
  if ((x1 < 0 && x2 < 0) || (x1 > w && x2 > w) || (y1 < 0 && y2 < 0) || (y1 > h && y2 > h)) return false;
  const dx = x2 - x1;
  const dy = y2 - y1;
  let cx = x2;
  let cy = y2;
  ctx.beginPath();
  ctx.moveTo(x1, y1);
  if (curve !== 0) {
    cx = (x1 + x2) / 2 - dy * curve;
    cy = (y1 + y2) / 2 + dx * curve;
    ctx.quadraticCurveTo(cx, cy, x2, y2);
  } else {
    cx = x1;
    cy = y1;
    ctx.lineTo(x2, y2);
  }
  ctx.stroke();
  if (withArrow) {
    const tx = x2 - cx;
    const ty = y2 - cy;
    const len = Math.hypot(tx, ty) || 1;
    const ux = tx / len;
    const uy = ty / len;
    const rr = screenR(e.tgt.r, t.k) + 1;
    const dash = ctx.getLineDash();
    if (dash.length) ctx.setLineDash([]);
    arrow(ctx, x2 - ux * rr, y2 - uy * rr, ux, uy, arrowLen);
    if (dash.length) ctx.setLineDash(dash);
  }
  return true;
}

export const resetCtx = (ctx: CanvasRenderingContext2D, s: Pick<DrawState, "dpr" | "width" | "height">) => {
  ctx.setTransform(s.dpr, 0, 0, s.dpr, 0, 0);
  ctx.globalAlpha = 1;
  ctx.setLineDash([]);
  ctx.clearRect(0, 0, s.width, s.height);
};

export function drawBase(ctx: CanvasRenderingContext2D, s: DrawState, t: Transform): { edgesDrawn: number } {
  resetCtx(ctx, s);
  const { layout } = s;

  // Lanes: alternate fills and a separator at each lane top.
  layout.lanes.forEach((lane, i) => {
    const y0 = lane.top * t.k + t.y;
    const hh = lane.height * t.k;
    if (i % 2 === 0) {
      ctx.fillStyle = "rgba(0,0,0,0.015)";
      ctx.fillRect(0, y0, s.width, hh);
    }
    ctx.fillStyle = "#e7e5e4";
    ctx.fillRect(0, Math.round(y0), s.width, 1);
  });

  // Band guides.
  const lastLane = layout.lanes[layout.lanes.length - 1];
  const yTop = (layout.padTop - 8) * t.k + t.y;
  const yBot = lastLane ? (lastLane.top + lastLane.height) * t.k + t.y : s.height;
  ctx.strokeStyle = "#e7e5e4";
  ctx.lineWidth = 1;
  ctx.setLineDash([2, 4]);
  ctx.beginPath();
  for (const b of layout.bands) {
    const x = Math.round(b.x0 * t.k + t.x) + 0.5;
    if (x < 0 || x > s.width) continue;
    ctx.moveTo(x, yTop);
    ctx.lineTo(x, yBot);
  }
  ctx.stroke();
  ctx.setLineDash([]);

  let edgesDrawn = 0;
  if (s.showBackgroundEdges && s.edges.length) {
    const curve = s.edges.length <= ARC_LIMIT ? 0.14 : 0;
    const withArrow = s.edges.length <= EDGE_BUDGET;
    ctx.strokeStyle = "#a8a29e";
    ctx.fillStyle = "#a8a29e";
    ctx.lineWidth = 1;
    ctx.globalAlpha = s.selectedId || s.highlight ? 0.06 : 0.35;
    for (const e of s.edges) if (strokeEdge(ctx, e, t, s.width, s.height, curve, withArrow)) edgesDrawn++;
    ctx.globalAlpha = 1;
  }
  return { edgesDrawn };
}

const textWidthCache = new Map<string, number>();
export const measure = (ctx: CanvasRenderingContext2D, font: string, text: string): number => {
  const key = font + "|" + text;
  let w = textWidthCache.get(key);
  if (w === undefined) {
    ctx.font = font;
    w = ctx.measureText(text).width;
    textWidthCache.set(key, w);
  }
  return w;
};

export const circle = (ctx: CanvasRenderingContext2D, x: number, y: number, r: number) => {
  ctx.beginPath();
  ctx.arc(x, y, Math.max(0.3, r), 0, Math.PI * 2);
};

function drawNode(
  ctx: CanvasRenderingContext2D,
  n: LaidOutNode,
  x: number,
  y: number,
  sr: number,
  dim: boolean,
  selected: boolean,
  hovered: boolean,
) {
  const base = dim ? 0.16 : 1;
  const color = n.color;
  const small = sr < 4;
  if (selected) {
    ctx.globalAlpha = 1;
    ctx.setLineDash([]);
    circle(ctx, x, y, sr + 6.5);
    ctx.fillStyle = "rgba(220,38,38,0.14)";
    ctx.fill();
    ctx.strokeStyle = "#dc2626";
    ctx.lineWidth = 2.2;
    ctx.stroke();
    circle(ctx, x, y, sr + 1.2);
    ctx.fillStyle = "#dc2626";
    ctx.fill();
    ctx.strokeStyle = "#991b1b";
    ctx.lineWidth = 2;
    ctx.stroke();
    circle(ctx, x, y, sr + 2.5);
    ctx.strokeStyle = "#ffffff";
    ctx.lineWidth = 1.8;
    ctx.stroke();
    return;
  }
  const st = n.stage;
  if (st <= 2) {
    if (small) {
      ctx.globalAlpha = base * n.relAlpha;
      circle(ctx, x, y, sr);
      ctx.fillStyle = color;
      ctx.fill();
    } else {
      ctx.globalAlpha = base * 0.75;
      circle(ctx, x, y, sr);
      ctx.fillStyle = PAPER;
      ctx.fill();
      ctx.setLineDash([2.5, 2]);
      ctx.strokeStyle = color;
      ctx.lineWidth = 1.3;
      ctx.stroke();
      ctx.setLineDash([]);
    }
  } else if (st <= 4) {
    ctx.globalAlpha = base;
    circle(ctx, x, y, sr);
    ctx.fillStyle = PAPER;
    ctx.fill();
    ctx.strokeStyle = color;
    ctx.lineWidth = small ? Math.min(2, sr * 0.45) : 2;
    ctx.stroke();
    if (st === 4 && !small) {
      circle(ctx, x, y, Math.max(1.8, sr * 0.36));
      ctx.fillStyle = color;
      ctx.fill();
    }
  } else {
    ctx.globalAlpha = base;
    if (st >= 6) {
      circle(ctx, x, y, small ? sr + 2 : sr + 3.2);
      ctx.strokeStyle = INK;
      ctx.lineWidth = small ? 1 : st === 7 ? 2.6 : 1.4;
      ctx.stroke();
    }
    circle(ctx, x, y, sr);
    ctx.fillStyle = color;
    ctx.fill();
    if (!small) {
      ctx.strokeStyle = color;
      ctx.lineWidth = 1.2;
      ctx.stroke();
    }
    if (st === 5 && !small) {
      circle(ctx, x, y, Math.max(2, sr * 0.34));
      ctx.fillStyle = "#ffffff";
      ctx.fill();
    }
  }
  // Counter evidence (agent draft score): a dashed amber ring outside the node.
  if (sr >= 4 && agentScreenOf(n.node)?.counter_evidence) {
    ctx.globalAlpha = base;
    circle(ctx, x, y, sr + (st >= 6 || n.node.read_depth === "agent_extracted" ? 6 : 3.5));
    ctx.setLineDash([3, 2]);
    ctx.strokeStyle = "#f59e0b";
    ctx.lineWidth = 1.5;
    ctx.stroke();
    ctx.setLineDash([]);
  }
  if (n.node.read_depth === "agent_extracted" && !small) {
    ctx.globalAlpha = base;
    circle(ctx, x, y, sr + 3.2);
    ctx.setLineDash([3, 2]);
    ctx.strokeStyle = INK;
    ctx.lineWidth = 1.8;
    ctx.stroke();
    ctx.setLineDash([]);
  }
  if (hovered) {
    ctx.globalAlpha = 1;
    circle(ctx, x, y, sr + 2);
    ctx.strokeStyle = INK;
    ctx.lineWidth = 1.5;
    ctx.stroke();
  }
}

/** Nodes eligible for a label, top 300 on screen in priority order. Recomputed when settled. */
export function computeLabelCandidates(s: Omit<DrawState, "labelCandidates">, t: Transform): LaidOutNode[] {
  const inFocus = (id: string) => s.focus.ancestors.has(id) || s.focus.descendants.has(id);
  const hl = s.highlight;
  const out: LaidOutNode[] = [];
  for (const n of s.layout.nodes) {
    const focused = inFocus(n.id);
    const matched = !!hl && hl.has(n.id);
    // With a selection or a search, only the works lit up are labelled; a match is labelled at any size.
    if ((s.selectedId || hl) && !focused && !matched) continue;
    if (!focused && !matched && screenR(n.r, t.k) < 5) continue;
    const sx = n.x * t.k + t.x;
    const sy = n.y * t.k + t.y;
    if (sx < -40 || sy < -20 || sx > s.width + 20 || sy > s.height + 20) continue;
    out.push(n);
  }
  const isMatch = (n: LaidOutNode) => (hl && hl.has(n.id) ? 1 : 0);
  out.sort((a, b) => isMatch(b) - isMatch(a) || b.priority - a.priority);
  return out.slice(0, 300);
}

/** The search halo: a soft yellow disc and ring behind a matching work. */
function drawMatchHalo(ctx: CanvasRenderingContext2D, x: number, y: number, sr: number) {
  ctx.globalAlpha = 1;
  ctx.setLineDash([]);
  circle(ctx, x, y, sr + 4.5);
  ctx.fillStyle = "rgba(250,204,21,0.38)";
  ctx.fill();
  ctx.strokeStyle = "#ca8a04";
  ctx.lineWidth = 1.6;
  ctx.stroke();
}

export function drawTop(
  ctx: CanvasRenderingContext2D,
  s: DrawState,
  t: Transform,
): { nodesDrawn: number; labelsDrawn: number; ms: number } {
  const t0 = performance.now();
  resetCtx(ctx, s);
  const { layout } = s;
  const W = s.width;
  const H = s.height;

  // Focus edges, then hover edges.
  ctx.lineCap = "round";
  for (const e of s.focusEdges) {
    ctx.globalAlpha = e.alpha;
    ctx.strokeStyle = e.color;
    ctx.fillStyle = e.color;
    ctx.lineWidth = e.width;
    strokeEdge(ctx, e, t, W, H, 0.14, true, e.width > 1.2 ? 6 : 5);
  }
  if (s.hoverEdges.length) {
    ctx.globalAlpha = 0.6;
    ctx.strokeStyle = "#57534e";
    ctx.lineWidth = 1;
    for (const e of s.hoverEdges) strokeEdge(ctx, e, t, W, H, 0.14, false);
  }

  // Nodes, in layers.
  const sel = s.selectedId;
  const hl = s.highlight;
  const inFocus = (id: string) => s.focus.ancestors.has(id) || s.focus.descendants.has(id);
  const isMatch = (id: string) => !!hl && hl.has(id);
  // Dim everything the selection or the search does not light up.
  const dimming = !!sel || !!hl;
  const lit = (id: string) => id === sel || isMatch(id) || (!!sel && inFocus(id));
  const k = t.k;
  const visible = (n: LaidOutNode, sx: number, sy: number, sr: number) =>
    sx + sr + 20 >= 0 && sy + sr + 20 >= 0 && sx - sr - 20 <= W && sy - sr - 20 <= H;

  let nodesDrawn = 0;
  const later: LaidOutNode[] = [];
  const matched: LaidOutNode[] = [];
  const layers: LaidOutNode[][] = [[], [], [], [], [], [], []];
  for (const n of layout.nodes) {
    if (n.id === sel || n.id === s.hoverId || (sel && inFocus(n.id)) || isMatch(n.id)) {
      if (n.id !== sel && n.id !== s.hoverId) (isMatch(n.id) ? matched : later).push(n);
      continue;
    }
    layers[Math.min(6, Math.max(0, n.stage - 2))].push(n);
  }

  // Small candidate dots are batched into one path per (colour, opacity).
  const batches = new Map<string, Path2D>();
  const rest: LaidOutNode[] = [];
  for (const n of layers[0]) {
    const sr = screenR(n.r, k);
    const sx = n.x * k + t.x;
    const sy = n.y * k + t.y;
    if (!visible(n, sx, sy, sr)) continue;
    nodesDrawn++;
    if (sr >= 4) {
      rest.push(n);
      continue;
    }
    const a = dimming ? 0.16 * n.relAlpha : n.relAlpha;
    const key = n.color + "|" + a;
    let p = batches.get(key);
    if (!p) batches.set(key, (p = new Path2D()));
    p.moveTo(sx + sr, sy);
    p.arc(sx, sy, Math.max(0.3, sr), 0, Math.PI * 2);
  }
  for (const [key, p] of batches) {
    const [color, a] = key.split("|");
    ctx.globalAlpha = Number(a);
    ctx.fillStyle = color;
    ctx.fill(p);
  }
  const drawList = (list: LaidOutNode[], dim: boolean, count: boolean) => {
    for (const n of list) {
      const sr = screenR(n.r, k);
      const sx = n.x * k + t.x;
      const sy = n.y * k + t.y;
      if (!visible(n, sx, sy, sr)) continue;
      if (count) nodesDrawn++;
      drawNode(ctx, n, sx, sy, sr, dim, n.id === sel, n.id === s.hoverId);
    }
  };
  drawList(rest, dimming, false);
  for (let i = 1; i < layers.length; i++) drawList(layers[i], dimming, true);
  drawList(later, false, true);
  // Search matches above the rest, each on a halo, so a small dot is still easy to spot.
  for (const n of matched) {
    const sr = screenR(n.r, k);
    const sx = n.x * k + t.x;
    const sy = n.y * k + t.y;
    if (!visible(n, sx, sy, sr)) continue;
    drawMatchHalo(ctx, sx, sy, Math.max(sr, 2.5));
  }
  drawList(matched, false, true);
  const hov = s.hoverId ? layout.byId.get(s.hoverId) : undefined;
  if (hov && hov.id !== sel) {
    if (isMatch(hov.id)) drawMatchHalo(ctx, hov.x * k + t.x, hov.y * k + t.y, Math.max(screenR(hov.r, k), 2.5));
    drawList([hov], dimming && !lit(hov.id), true);
  }
  const selNode = sel ? layout.byId.get(sel) : undefined;
  if (selNode) drawList([selNode], false, true);

  // Labels, collision culled.
  ctx.globalAlpha = 1;
  ctx.lineJoin = "round";
  const regular = `500 9.8px ${s.fontFamily}`;
  const bold = `700 11.5px ${s.fontFamily}`;
  const boxes: [number, number, number, number][] = [];
  const order: LaidOutNode[] = [];
  if (selNode) order.push(selNode);
  if (hov && hov !== selNode) order.push(hov);
  for (const n of s.labelCandidates) if (n !== selNode && n !== hov) order.push(n);
  let labelsDrawn = 0;
  for (const n of order) {
    if (labelsDrawn >= s.labelBudget) break;
    const isSel = n === selNode;
    const sr = screenR(n.r, k);
    const sx = n.x * k + t.x;
    const sy = n.y * k + t.y;
    if (sx < 0 || sx > W || sy < 32 || sy > H) continue;
    const font = isSel ? bold : regular;
    const lw = measure(ctx, font, n.label);
    const lx = sx + sr + (isSel ? 9 : 5);
    const ly = sy + 3.5;
    const box: [number, number, number, number] = [lx - 2, ly - 10, lx + lw + 2, ly + 2];
    if (boxes.some((b) => box[0] < b[2] && box[2] > b[0] && box[1] < b[3] && box[3] > b[1])) continue;
    boxes.push(box);
    ctx.font = font;
    // A soft paper plate under the text keeps labels legible over packed rows of nodes.
    ctx.globalAlpha = 0.82;
    ctx.fillStyle = PAPER;
    ctx.beginPath();
    if (typeof ctx.roundRect === "function") ctx.roundRect(box[0], box[1], box[2] - box[0], box[3] - box[1] + 1, 3);
    else ctx.rect(box[0], box[1], box[2] - box[0], box[3] - box[1] + 1);
    ctx.fill();
    ctx.globalAlpha = 1;
    ctx.fillStyle = isSel ? "#b91c1c" : INK;
    ctx.fillText(n.label, lx, ly);
    labelsDrawn++;
  }

  // Pinned lane names.
  ctx.font = `700 11px ${s.fontFamily}`;
  ctx.lineWidth = 3;
  for (const lane of layout.lanes) {
    const y = lane.cy * k + t.y + 4;
    if (y < 40 || y > H + 10) continue;
    ctx.strokeStyle = PAPER;
    ctx.strokeText(lane.discipline, 14, y);
    ctx.fillStyle = DISCIPLINE_COLORS[lane.discipline] ?? "#64748b";
    ctx.fillText(lane.discipline, 14, y);
  }

  // Pinned band labels on a strip across the top.
  ctx.fillStyle = "rgba(250,249,246,0.85)";
  ctx.fillRect(0, 0, W, 32);
  ctx.font = "10.5px ui-monospace, SFMono-Regular, Menlo, monospace";
  ctx.fillStyle = "#78716c";
  let lastRight = -Infinity;
  for (const b of layout.bands) {
    if (!b.label) continue;
    const lw = measure(ctx, ctx.font, b.label);
    const x0 = b.x0 * k + t.x;
    const x1 = b.x1 * k + t.x;
    const lx = b.labelAlign === "center" ? (x0 + x1) / 2 - lw / 2 : x0 + 3;
    if (lx + lw < 0 || lx > W || lx < lastRight + 6) continue;
    ctx.fillText(b.label, lx, 24);
    lastRight = lx + lw;
  }

  return { nodesDrawn, labelsDrawn, ms: performance.now() - t0 };
}

/** Linear scan: the node with the smallest distance minus screen radius, within the slop. */
export function pickNode<N extends { x: number; y: number; r: number }>(
  layout: { nodes: N[] },
  t: Transform,
  px: number,
  py: number,
  slop: number,
): N | null {
  let best: N | null = null;
  let bestD = Infinity;
  for (const n of layout.nodes) {
    const sr = screenR(n.r, t.k);
    const dx = n.x * t.k + t.x - px;
    const dy = n.y * t.k + t.y - py;
    if (Math.abs(dx) > sr + slop || Math.abs(dy) > sr + slop) continue;
    const d = Math.hypot(dx, dy);
    if (d <= sr + slop && d - sr < bestD) {
      bestD = d - sr;
      best = n;
    }
  }
  return best;
}
