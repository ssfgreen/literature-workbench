import { DISCIPLINE_COLORS, DISCIPLINE_ORDER, agentScreenOf, relevanceOf, stageOf, type Discipline, type PaperNode } from "../../types";
import { proximityTier } from "../../utils/agentScore";

/** Node size: citations within the library, global citations, or the agent proximity score. */
export type SizeBy = "local" | "global" | "prox";

export interface LaidOutNode {
  node: PaperNode;
  id: string;
  /** layout coordinates (CSS px at zoom 1) */
  x: number;
  y: number;
  /** layout radius at zoom 1 */
  r: number;
  stage: number;
  color: string;
  label: string;
  priority: number;
  /** stage 2 only: dot opacity from the relevance score */
  relAlpha: number;
}
export interface Lane {
  discipline: Discipline;
  top: number;
  height: number;
  cy: number;
}
export interface Band {
  index: number;
  x0: number;
  x1: number;
  label: string;
  labelAlign: "left" | "center";
}
export interface GraphLayout {
  nodes: LaidOutNode[];
  byId: Map<string, LaidOutNode>;
  lanes: Lane[];
  bands: Band[];
  /** the global radius scale s, 0.2 to 1 */
  scale: number;
  padLeft: number;
  padTop: number;
  innerW: number;
  innerH: number;
  ms: number;
}

const PAD_LEFT = 92;
const PAD_RIGHT = 36;
const PAD_TOP = 44;
const PAD_BOTTOM = 30;
const RMIN = 1;
/** Floor for a radius clamped by a very narrow band, so a node never vanishes. */
const RCLAMP_MIN = 0.75;
const LANE_PAD = 10;
const LANE_MIN = 26;
const BINS = 17;

/**
 * Ten citation size tiers, so very well cited works stand out. Thresholds are fixed (not
 * relative to the current filter), so a size means the same thing in every view.
 * A work is in tier i when its count is at least SIZE_THRESHOLDS[sizeBy][i].
 */
export const SIZE_THRESHOLDS: Record<"local" | "global", number[]> = {
  global: [0, 3, 10, 30, 100, 300, 1000, 3000, 10000, 30000],
  local: [0, 1, 2, 3, 5, 8, 12, 20, 35, 50],
};
export const SIZE_TIERS = 10;
export function sizeTier(n: PaperNode, sizeBy: SizeBy): number {
  if (sizeBy === "prox") return proximityTier(agentScreenOf(n));
  const v = sizeBy === "global" ? n.citation_count ?? 0 : n.local_in_degree ?? 0;
  const th = SIZE_THRESHOLDS[sizeBy];
  let t = 0;
  for (let i = 1; i < th.length; i++) if (v >= th[i]) t = i;
  return t;
}
/** Layout radius at scale 1 for a tier: 2.5 px up to about 23 px in even steps. */
export const tierRadius = (tier: number): number => 2.5 + 2.25 * tier;

const yearBin = (year: number | null): number => {
  const y = year ?? 2025;
  if (y >= 2019) return 9 + Math.min(7, y - 2019);
  return Math.max(0, Math.floor((Math.max(1974, y) - 1974) / 5));
};

const OLD_LABELS: Record<number, string> = { 0: "≤1978", 2: "1984", 4: "1994", 6: "2004", 8: "2014" };

const ALPHA_STEPS = [0.35, 0.5, 0.7, 0.9];
const relAlphaOf = (score: number): number => {
  const a = 0.35 + 0.55 * Math.min(1, score / 60);
  let best = ALPHA_STEPS[0];
  for (const s of ALPHA_STEPS) if (Math.abs(s - a) < Math.abs(best - a)) best = s;
  return best;
};

interface Item {
  n: PaperNode;
  r0: number;
  stage: number;
  score: number;
}
interface Cell {
  lane: Discipline;
  bin: number;
  cx: number;
  bw: number;
  items: Item[];
}

type Emit = (item: Item, x: number, yOff: number, rr: number) => void;

/** Packs a cell in rows around the lane centre line. Returns the extents above and below it. */
function packCell(cell: Cell, s: number, emit?: Emit): { up: number; down: number } {
  const gap = Math.max(0.8, 3 * s);
  const bw = cell.bw;
  const maxR = Math.max(RCLAMP_MIN, (bw - gap) / 2);
  let up = 0;
  let down = 0;
  let row: { item: Item; rr: number }[] = [];
  let rowW = 0;
  let rowIndex = 0;

  const flush = () => {
    if (!row.length) return;
    const h = Math.max(...row.map((r) => 2 * r.rr + gap));
    let yOff: number;
    if (rowIndex === 0) {
      yOff = 0;
      up = h / 2;
      down = h / 2;
    } else if (rowIndex % 2 === 1) {
      yOff = -(up + h / 2);
      up += h;
    } else {
      yOff = down + h / 2;
      down += h;
    }
    if (emit) {
      // Centre out: the first (most important) item in the middle, then alternately right and left.
      const ordered: { item: Item; rr: number }[] = [];
      row.forEach((r, i) => {
        if (i % 2 === 1) ordered.push(r);
        else ordered.unshift(r);
      });
      let x = cell.cx - rowW / 2;
      for (const r of ordered) {
        const d = 2 * r.rr + gap;
        emit(r.item, x + d / 2, yOff, r.rr);
        x += d;
      }
    }
    rowIndex++;
    row = [];
    rowW = 0;
  };

  for (const item of cell.items) {
    const rr = Math.min(Math.max(RMIN, item.r0 * s), maxR);
    const d = 2 * rr + gap;
    if (row.length && rowW + d > bw) flush();
    row.push({ item, rr });
    rowW += d;
  }
  flush();
  return { up, down };
}

export function computeLayout(
  nodes: PaperNode[],
  width: number,
  height: number,
  sizeBy: SizeBy,
): GraphLayout {
  const t0 = performance.now();
  const innerW = Math.max(600, width - PAD_LEFT - PAD_RIGHT);
  const innerH = Math.max(480, height - PAD_TOP - PAD_BOTTOM);

  const items: Item[] = nodes.map((n) => ({
    n,
    r0: tierRadius(sizeTier(n, sizeBy)),
    stage: stageOf(n),
    score: relevanceOf(n)?.score ?? 0,
  }));

  // Time bands sized by the area their works need.
  const demand = new Array<number>(BINS).fill(0);
  for (const it of items) demand[yearBin(it.n.year)] += (2 * it.r0 + 3) ** 2;
  const w = demand.map((d) => Math.sqrt(d));
  const mean = w.reduce((a, b) => a + b, 0) / BINS;
  const floor = 0.5 * mean;
  const eff = mean > 0 ? w.map((v) => Math.max(v, floor)) : w.map(() => 1);
  const effSum = eff.reduce((a, b) => a + b, 0);
  const bands: Band[] = [];
  let x = PAD_LEFT + 0.02 * innerW;
  for (let b = 0; b < BINS; b++) {
    const bwid = ((0.98 * eff[b]) / effSum) * innerW;
    const label = b >= 9 ? String(2010 + b) : OLD_LABELS[b] ?? "";
    bands.push({ index: b, x0: x, x1: x + bwid, label, labelAlign: b >= 9 ? "center" : "left" });
    x += bwid;
  }

  // Cells by (lane, band), sorted so the layout is deterministic.
  const laneOf = (d: Discipline): Discipline => (DISCIPLINE_ORDER.includes(d) ? d : "Other");
  const cellMap = new Map<string, Cell>();
  for (const it of items) {
    const lane = laneOf(it.n.discipline);
    const bin = yearBin(it.n.year);
    const key = `${lane}|${bin}`;
    let cell = cellMap.get(key);
    if (!cell) {
      const band = bands[bin];
      cell = { lane, bin, cx: (band.x0 + band.x1) / 2, bw: Math.max(2, band.x1 - band.x0 - 4), items: [] };
      cellMap.set(key, cell);
    }
    cell.items.push(it);
  }
  const cells = [...cellMap.values()];
  for (const c of cells) {
    c.items.sort(
      (a, b) =>
        Number(b.stage >= 3) - Number(a.stage >= 3) ||
        b.r0 - a.r0 ||
        b.score - a.score ||
        (a.n.id < b.n.id ? -1 : a.n.id > b.n.id ? 1 : 0),
    );
  }
  const laneNames = DISCIPLINE_ORDER.filter((d) => cells.some((c) => c.lane === d));

  const need = (s: number) => {
    const ext = new Map<Discipline, { up: number; down: number }>();
    for (const d of laneNames) ext.set(d, { up: 0, down: 0 });
    for (const c of cells) {
      const r = packCell(c, s);
      const e = ext.get(c.lane)!;
      e.up = Math.max(e.up, r.up);
      e.down = Math.max(e.down, r.down);
    }
    return ext;
  };
  const total = (ext: Map<Discipline, { up: number; down: number }>) => {
    let t = 0;
    for (const e of ext.values()) t += Math.max(LANE_MIN, e.up + e.down + LANE_PAD);
    return t;
  };

  let scale = 1;
  if (total(need(1)) > innerH) {
    let lo = 0.2;
    let hi = 1;
    for (let i = 0; i < 14; i++) {
      const mid = (lo + hi) / 2;
      if (total(need(mid)) <= innerH) lo = mid;
      else hi = mid;
    }
    scale = lo;
  }
  const ext = need(scale);
  const slack = laneNames.length ? Math.max(0, innerH - total(ext)) / laneNames.length : 0;

  const lanes: Lane[] = [];
  const laneByName = new Map<Discipline, Lane>();
  let top = PAD_TOP;
  for (const d of laneNames) {
    const e = ext.get(d)!;
    const content = e.up + e.down;
    const h = Math.max(LANE_MIN, content + LANE_PAD) + slack;
    const lane = { discipline: d, top, height: h, cy: top + (h - content) / 2 + e.up };
    lanes.push(lane);
    laneByName.set(d, lane);
    top += h;
  }

  const out: LaidOutNode[] = [];
  for (const c of cells) {
    const lane = laneByName.get(c.lane)!;
    packCell(c, scale, (it, nx, yOff, rr) => {
      const n = it.n;
      out.push({
        node: n,
        id: n.id,
        x: nx,
        y: lane.cy + yOff,
        r: rr,
        stage: it.stage,
        color: DISCIPLINE_COLORS[n.discipline] ?? "#64748b",
        label: `${n.authors[0]?.split(" ").pop() || n.id.slice(0, 10)} ${n.year ?? ""}`,
        priority: (it.stage >= 3 ? 1000 : 0) + (n.local_in_degree ?? 0) * 10 + it.score / 10,
        relAlpha: it.stage === 2 ? relAlphaOf(it.score) : 1,
      });
    });
  }
  // Keep the input order so draw order and hit testing are stable across runs.
  const order = new Map(nodes.map((n, i) => [n.id, i]));
  out.sort((a, b) => (order.get(a.id) ?? 0) - (order.get(b.id) ?? 0));

  return {
    nodes: out,
    byId: new Map(out.map((n) => [n.id, n])),
    lanes,
    bands,
    scale,
    padLeft: PAD_LEFT,
    padTop: PAD_TOP,
    innerW,
    innerH,
    ms: performance.now() - t0,
  };
}
