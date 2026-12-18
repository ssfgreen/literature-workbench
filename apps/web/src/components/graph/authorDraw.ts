// Canvas drawing for the author graph. Reuses the paper graph's primitives from draw.ts.
import type { AuthorLink } from "../../utils/authorGraph";
import type { AuthorLayout, LaidOutAuthor } from "./authorLayout";
import { circle, measure, resetCtx, screenR, strokeEdge, type Transform } from "./draw";

export const AUTHOR_EDGE_BUDGET = 2500;
export const LABEL_BUDGET = 60;
export const LABEL_BUDGET_NARROW = 28;
const CURVE = 0.12;
const PAPER = "#faf9f6";
const INK = "#1c1917";
const LINK_INK = "#57534e";
export const CITES_COLOUR = "#059669";
export const CITED_BY_COLOUR = "#2563eb";
const SELECTED = "#dc2626";
const DIM = 0.15;

export interface DrawnLink {
  link: AuthorLink;
  src: LaidOutAuthor;
  tgt: LaidOutAuthor;
}

export interface FocusLink extends DrawnLink {
  color: string;
}

export interface AuthorDrawState {
  layout: AuthorLayout;
  /** background links, already capped, weakest first */
  links: DrawnLink[];
  wMax: number;
  selectedId: string | null;
  withId: string | null;
  /** every link of the selected author among shown authors */
  focusLinks: FocusLink[];
  /** the selected author and the authors linked to them */
  neighbours: Set<string>;
  /** authors the graph search matches, lit up while the rest dim; null for no search */
  highlight: Set<string> | null;
  hoverId: string | null;
  hoverLinks: DrawnLink[];
  labelBudget: number;
  width: number;
  height: number;
  dpr: number;
  fontFamily: string;
}

/** Width and alpha of a link of weight w, where wMax is the largest drawn weight. */
export function linkStyle(w: number, wMax: number): { width: number; alpha: number } {
  const m = Math.max(2, wMax);
  const width = 0.6 + 4.4 * Math.sqrt(Math.max(0, Math.min(1, (w - 1) / (m - 1))));
  const alpha = 0.18 + 0.5 * Math.sqrt(Math.min(1, w / m));
  return { width, alpha };
}

const arrowLen = (width: number) => 4 + 1.6 * width;

/** Point on the drawn curve of a link at parameter u (0 source, 1 target), in screen space. */
function curvePoint(l: DrawnLink, t: Transform, u: number): { x: number; y: number } {
  const x1 = l.src.x * t.k + t.x;
  const y1 = l.src.y * t.k + t.y;
  const x2 = l.tgt.x * t.k + t.x;
  const y2 = l.tgt.y * t.k + t.y;
  const cx = (x1 + x2) / 2 - (y2 - y1) * CURVE;
  const cy = (y1 + y2) / 2 + (x2 - x1) * CURVE;
  const a = (1 - u) * (1 - u);
  const b = 2 * (1 - u) * u;
  const c = u * u;
  return { x: a * x1 + b * cx + c * x2, y: a * y1 + b * cy + c * y2 };
}

export function drawAuthorBase(ctx: CanvasRenderingContext2D, s: AuthorDrawState, t: Transform): { linksDrawn: number } {
  resetCtx(ctx, s);
  ctx.lineCap = "round";
  ctx.strokeStyle = LINK_INK;
  ctx.fillStyle = LINK_INK;
  const dim = s.selectedId || s.highlight ? DIM : 1;
  let linksDrawn = 0;
  for (const l of s.links) {
    const st = linkStyle(l.link.weight, s.wMax);
    ctx.globalAlpha = st.alpha * dim;
    ctx.lineWidth = st.width;
    if (strokeEdge(ctx, l, t, s.width, s.height, CURVE, true, arrowLen(st.width))) linksDrawn++;
  }
  ctx.globalAlpha = 1;
  return { linksDrawn };
}

function drawNode(ctx: CanvasRenderingContext2D, n: LaidOutAuthor, x: number, y: number, sr: number, alpha: number, hovered: boolean) {
  ctx.globalAlpha = 0.85 * alpha;
  circle(ctx, x, y, sr);
  ctx.fillStyle = n.color;
  ctx.fill();
  ctx.globalAlpha = alpha;
  if (n.stat.ambiguous) {
    ctx.setLineDash([2.5, 2]);
    ctx.strokeStyle = LINK_INK;
    ctx.lineWidth = 1.2;
    ctx.stroke();
    ctx.setLineDash([]);
  } else {
    ctx.strokeStyle = PAPER;
    ctx.lineWidth = 1;
    ctx.stroke();
  }
  if (hovered) {
    circle(ctx, x, y, sr + 2);
    ctx.strokeStyle = INK;
    ctx.lineWidth = 1.5;
    ctx.stroke();
  }
}

/** The search halo: a soft yellow disc and ring behind a matching author. */
function drawMatchHalo(ctx: CanvasRenderingContext2D, x: number, y: number, sr: number) {
  ctx.globalAlpha = 1;
  ctx.setLineDash([]);
  circle(ctx, x, y, sr + 5);
  ctx.fillStyle = "rgba(250,204,21,0.38)";
  ctx.fill();
  ctx.strokeStyle = "#ca8a04";
  ctx.lineWidth = 1.8;
  ctx.stroke();
}

function drawSelectedRing(ctx: CanvasRenderingContext2D, x: number, y: number, sr: number) {
  ctx.globalAlpha = 1;
  ctx.setLineDash([]);
  circle(ctx, x, y, sr + 6.5);
  ctx.fillStyle = "rgba(220,38,38,0.14)";
  ctx.fill();
  ctx.strokeStyle = SELECTED;
  ctx.lineWidth = 2.2;
  ctx.stroke();
}

export function drawAuthorTop(
  ctx: CanvasRenderingContext2D,
  s: AuthorDrawState,
  t: Transform,
): { labelsDrawn: number; ms: number } {
  const t0 = performance.now();
  resetCtx(ctx, s);
  const W = s.width;
  const H = s.height;
  const k = t.k;
  const sel = s.selectedId;
  ctx.lineCap = "round";

  // The selected author's links: cites in green, cited by in blue. The selected pair at full strength.
  const pairLinks: FocusLink[] = [];
  for (const l of s.focusLinks) {
    const isPair = !!s.withId && (l.link.source === s.withId || l.link.target === s.withId);
    if (isPair) {
      pairLinks.push(l);
      continue;
    }
    const st = linkStyle(l.link.weight, s.wMax);
    ctx.globalAlpha = Math.min(1, st.alpha + 0.2);
    ctx.strokeStyle = l.color;
    ctx.fillStyle = l.color;
    ctx.lineWidth = st.width;
    strokeEdge(ctx, l, t, W, H, CURVE, true, arrowLen(st.width));
  }
  for (const l of pairLinks) {
    const st = linkStyle(l.link.weight, s.wMax);
    ctx.globalAlpha = 1;
    ctx.strokeStyle = l.color;
    ctx.fillStyle = l.color;
    ctx.lineWidth = Math.max(1.6, st.width);
    strokeEdge(ctx, l, t, W, H, CURVE, true, arrowLen(st.width));
  }
  if (s.hoverLinks.length) {
    ctx.strokeStyle = LINK_INK;
    ctx.fillStyle = LINK_INK;
    for (const l of s.hoverLinks) {
      const st = linkStyle(l.link.weight, s.wMax);
      ctx.globalAlpha = 0.8;
      ctx.lineWidth = st.width;
      strokeEdge(ctx, l, t, W, H, CURVE, true, arrowLen(st.width));
    }
  }

  // Nodes: dimmed ones first, then the selected author's neighbours, then hover and selection on top.
  const visible = (sx: number, sy: number, sr: number) => sx + sr + 20 >= 0 && sy + sr + 20 >= 0 && sx - sr - 20 <= W && sy - sr - 20 <= H;
  const hl = s.highlight;
  const isMatch = (id: string) => !!hl && hl.has(id);
  const later: LaidOutAuthor[] = [];
  for (const n of s.layout.nodes) {
    const near = sel ? s.neighbours.has(n.id) || isMatch(n.id) : !hl || isMatch(n.id);
    if (near && (sel || hl)) {
      later.push(n);
      continue;
    }
    if (n.id === s.hoverId) continue;
    const sr = screenR(n.r, k);
    const sx = n.x * k + t.x;
    const sy = n.y * k + t.y;
    if (!visible(sx, sy, sr)) continue;
    drawNode(ctx, n, sx, sy, sr, near ? 1 : DIM, false);
  }
  for (const n of later) {
    if (n.id === s.hoverId || n.id === sel) continue;
    const sr = screenR(n.r, k);
    if (isMatch(n.id)) drawMatchHalo(ctx, n.x * k + t.x, n.y * k + t.y, sr);
    drawNode(ctx, n, n.x * k + t.x, n.y * k + t.y, sr, 1, false);
  }
  const hov = s.hoverId ? s.layout.byId.get(s.hoverId) : undefined;
  if (hov && hov.id !== sel) {
    if (isMatch(hov.id)) drawMatchHalo(ctx, hov.x * k + t.x, hov.y * k + t.y, screenR(hov.r, k));
    const hovLit = sel ? s.neighbours.has(hov.id) || isMatch(hov.id) : !hl || isMatch(hov.id);
    drawNode(ctx, hov, hov.x * k + t.x, hov.y * k + t.y, screenR(hov.r, k), hovLit ? 1 : DIM, true);
  }
  const selNode = sel ? s.layout.byId.get(sel) : undefined;
  if (selNode) {
    const sx = selNode.x * k + t.x;
    const sy = selNode.y * k + t.y;
    const sr = screenR(selNode.r, k);
    drawSelectedRing(ctx, sx, sy, sr);
    drawNode(ctx, selNode, sx, sy, sr, 1, false);
  }

  // Weights of the selected pair at the curve midpoints.
  ctx.lineJoin = "round";
  const boxes: [number, number, number, number][] = [];
  if (pairLinks.length) {
    ctx.font = `700 12px ${s.fontFamily}`;
    for (const l of pairLinks) {
      // Pushed out on the side the curve bows to, so the two weights of a close pair do not overlap.
      const mid = curvePoint(l, t, 0.5);
      const dx = (l.tgt.x - l.src.x) * t.k;
      const dy = (l.tgt.y - l.src.y) * t.k;
      const len = Math.hypot(dx, dy) || 1;
      const m = { x: mid.x - (dy / len) * 11, y: mid.y + (dx / len) * 11 };
      const text = String(l.link.weight);
      const tw = measure(ctx, ctx.font, text);
      ctx.globalAlpha = 1;
      ctx.fillStyle = PAPER;
      ctx.strokeStyle = l.color;
      ctx.lineWidth = 1.2;
      ctx.beginPath();
      if (typeof ctx.roundRect === "function") ctx.roundRect(m.x - tw / 2 - 5, m.y - 9, tw + 10, 18, 9);
      else ctx.rect(m.x - tw / 2 - 5, m.y - 9, tw + 10, 18);
      ctx.fill();
      ctx.stroke();
      ctx.fillStyle = l.color;
      ctx.fillText(text, m.x - tw / 2, m.y + 4.2);
      boxes.push([m.x - tw / 2 - 5, m.y - 9, m.x + tw / 2 + 5, m.y + 9]);
    }
  }

  // Labels under the nodes, greedy by priority with rectangle collision.
  const order: LaidOutAuthor[] = [];
  const forced = new Set<string>();
  if (selNode) {
    order.push(selNode);
    forced.add(selNode.id);
  }
  if (hov && hov !== selNode) {
    order.push(hov);
    forced.add(hov.id);
  }
  const rest = s.layout.nodes.filter((n) => !forced.has(n.id)).sort((a, b) => b.priority - a.priority || (a.id < b.id ? -1 : 1));
  // Search matches are labelled first; with a selection or a search, only the authors lit up are labelled.
  for (const n of rest) if (isMatch(n.id)) order.push(n);
  if (sel) {
    for (const n of rest) if (s.neighbours.has(n.id) && !isMatch(n.id)) order.push(n);
  } else if (!hl) {
    order.push(...rest);
  }
  let labelsDrawn = 0;
  let budgetUsed = 0;
  ctx.globalAlpha = 1;
  for (const n of order) {
    const isForced = forced.has(n.id);
    const isNeighbour = !!sel && s.neighbours.has(n.id);
    if (!isForced && !isNeighbour && budgetUsed >= s.labelBudget) break;
    const sr = screenR(n.r, k);
    const sx = n.x * k + t.x;
    const sy = n.y * k + t.y;
    if (sx < -60 || sx > W + 60 || sy < -20 || sy > H + 10) continue;
    const size = n.r > 12 ? 12 : 10.5;
    const font = `${isForced ? 700 : 500} ${size}px ${s.fontFamily}`;
    const lw = measure(ctx, font, n.label);
    const top = sy + sr + (n.id === sel ? 8 : 2);
    const box: [number, number, number, number] = [sx - lw / 2 - 2, top, sx + lw / 2 + 2, top + size + 3];
    if (!isForced && boxes.some((b) => box[0] < b[2] && box[2] > b[0] && box[1] < b[3] && box[3] > b[1])) continue;
    boxes.push(box);
    ctx.font = font;
    ctx.lineWidth = 3;
    ctx.strokeStyle = PAPER;
    ctx.strokeText(n.label, sx - lw / 2, top + size);
    ctx.fillStyle = n.id === sel ? "#b91c1c" : INK;
    ctx.fillText(n.label, sx - lw / 2, top + size);
    labelsDrawn++;
    if (!isForced && !isNeighbour) budgetUsed++;
  }

  return { labelsDrawn, ms: performance.now() - t0 };
}

/** The drawn link nearest to (px, py) within the slop, sampling each curve at 12 points in screen space. */
export function pickLink<L extends DrawnLink>(links: L[], t: Transform, px: number, py: number, slop: number): L | null {
  let best: L | null = null;
  let bestD = slop;
  for (const l of links) {
    const x1 = l.src.x * t.k + t.x;
    const y1 = l.src.y * t.k + t.y;
    const x2 = l.tgt.x * t.k + t.x;
    const y2 = l.tgt.y * t.k + t.y;
    if (Math.min(x1, x2) - 60 > px || Math.max(x1, x2) + 60 < px || Math.min(y1, y2) - 60 > py || Math.max(y1, y2) + 60 < py) continue;
    let prev = { x: x1, y: y1 };
    for (let i = 1; i <= 12; i++) {
      const p = curvePoint(l, t, i / 12);
      // Distance to the segment between consecutive samples.
      const dx = p.x - prev.x;
      const dy = p.y - prev.y;
      const len2 = dx * dx + dy * dy || 1;
      const u = Math.max(0, Math.min(1, ((px - prev.x) * dx + (py - prev.y) * dy) / len2));
      const d = Math.hypot(prev.x + u * dx - px, prev.y + u * dy - py);
      if (d < bestD) {
        bestD = d;
        best = l;
      }
      prev = p;
    }
  }
  return best;
}
