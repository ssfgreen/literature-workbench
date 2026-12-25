// The Desk view's cards and where they lie. Pure: no network, no storage, no DOM.
//
// A desk card is one idea card (a quotable passage of a paper, an agent draft) or a placeholder for a
// project entry that has no idea card yet, so every entry is on the desk. Cards lie in one pile per
// theme; the piles are set out in rows that make a desk of about 16:9.
import type { CatalogueLink } from "./projectMatch.ts";
import type { ProjectEntry, ProjectSeed, ProjectTheme } from "./projectTypes.ts";

export type IdeaWeight = "key" | "support" | "background";
export type OwnerRing = "key" | "none" | null;
export type RingKind = "owner" | "suggested" | "none";
export type DeskLevel = "far" | "mid" | "near";

export interface IdeaVocabularyTerm {
  id: string;
  label: string;
}

/** One idea card as /api/idea-cards lists it (no offsets: those come with ?card=). */
export interface IdeaCard {
  id: string;
  paper_id: string;
  entry_id: string | null;
  seq: number;
  source: "text" | "abstract";
  page: number | null;
  quote: string;
  idea: string;
  keywords: string[];
  weight: IdeaWeight;
  stale: boolean;
}

export interface DeskCard {
  /** The idea card's id, or `entry:<entry_id>` for a placeholder. Also the key of the owner's saved state. */
  id: string;
  kind: "idea" | "placeholder";
  entry: ProjectEntry;
  /** The catalogue work id: the idea card's paper, or the entry's linked work when it has one. */
  paperId: string | null;
  /** Null on a placeholder. */
  idea: IdeaCard | null;
  weight: IdeaWeight;
  /** Position among the cards of the same entry (1 based) and how many there are. */
  sibling: number;
  siblings: number;
}

export const placeholderId = (entryId: string): string => `entry:${entryId}`;

/** Who a ring is by: the owner's own "key" wins, the owner's "none" clears a suggestion, else the agent's key is a suggestion. */
export function effectiveRing(weight: IdeaWeight, ownerRing: OwnerRing | undefined): RingKind {
  if (ownerRing === "key") return "owner";
  if (ownerRing === "none") return "none";
  return weight === "key" ? "suggested" : "none";
}

/**
 * The desk's cards in the seed's order: each entry's idea cards by `seq`, side by side, or one
 * placeholder when it has none. An idea card belongs to the entry it names (`entry_id`), else to the
 * first entry whose catalogue link is its paper; a card whose entry cannot be found is left out.
 */
export function buildDeskCards(seed: Pick<ProjectSeed, "entries" | "themes">, links: ReadonlyMap<string, CatalogueLink>, cards: readonly IdeaCard[]): DeskCard[] {
  const byId = new Map(seed.entries.map((e) => [e.id, e]));
  const byPaper = new Map<string, ProjectEntry>();
  for (const e of seed.entries) {
    const node = links.get(e.id)?.node.id;
    if (node && !byPaper.has(node)) byPaper.set(node, e);
  }
  const perEntry = new Map<string, IdeaCard[]>();
  const seen = new Set<string>();
  for (const c of cards) {
    if (seen.has(c.id)) continue;
    const entry = (c.entry_id ? byId.get(c.entry_id) : undefined) ?? byPaper.get(c.paper_id);
    if (!entry) continue;
    seen.add(c.id);
    const list = perEntry.get(entry.id);
    if (list) list.push(c);
    else perEntry.set(entry.id, [c]);
  }
  const themeIx = new Map(seed.themes.map((t, i) => [t.id, i]));
  const entries = [...seed.entries].sort((a, b) => (themeIx.get(a.theme) ?? seed.themes.length) - (themeIx.get(b.theme) ?? seed.themes.length) || a.order - b.order);
  const out: DeskCard[] = [];
  for (const entry of entries) {
    const own = (perEntry.get(entry.id) ?? []).sort((a, b) => a.seq - b.seq || (a.id < b.id ? -1 : 1));
    if (own.length === 0) {
      out.push({ id: placeholderId(entry.id), kind: "placeholder", entry, paperId: links.get(entry.id)?.node.id ?? null, idea: null, weight: "background", sibling: 1, siblings: 1 });
      continue;
    }
    own.forEach((c, i) => out.push({ id: c.id, kind: "idea", entry, paperId: c.paper_id, idea: c, weight: c.weight, sibling: i + 1, siblings: own.length }));
  }
  return out;
}

/** The vocabulary ordered by how many of the cards carry each term (most first, then by label); unused terms are left out. */
export function keywordCounts(vocabulary: readonly IdeaVocabularyTerm[], cards: readonly DeskCard[]): Array<IdeaVocabularyTerm & { count: number }> {
  const n = new Map<string, number>();
  for (const c of cards) for (const k of new Set(c.idea?.keywords ?? [])) n.set(k, (n.get(k) ?? 0) + 1);
  return vocabulary
    .filter((t) => n.has(t.id))
    .map((t) => ({ ...t, count: n.get(t.id) ?? 0 }))
    .sort((a, b) => b.count - a.count || a.label.localeCompare(b.label));
}

// ---------------------------------------------------------------------------------------------
// Sizes
// ---------------------------------------------------------------------------------------------

export interface Size {
  w: number;
  h: number;
}

/** Card widths in desk units: a key card is larger, a background card and a placeholder smaller. */
export const CARD_WIDTH: Record<IdeaWeight | "placeholder", number> = { key: 340, support: 300, background: 264, placeholder: 232 };

export const cardWidth = (c: Pick<DeskCard, "kind" | "weight">): number => (c.kind === "placeholder" ? CARD_WIDTH.placeholder : CARD_WIDTH[c.weight]);

/** A card's size before it has been measured: its width, and a height guessed from how much it says. */
export function estimateSize(c: DeskCard): Size {
  const w = cardWidth(c);
  if (!c.idea) return { w, h: 150 + Math.ceil(c.entry.title.length / 22) * 22 };
  const perLine = Math.max(20, Math.floor((w - 36) / 7.4));
  const lines = Math.ceil(c.idea.quote.length / perLine) + Math.ceil(c.idea.idea.length / perLine) + Math.ceil((c.entry.notes[0]?.text.length ?? 0) / (perLine + 6));
  return { w, h: Math.max(240, 150 + lines * 21) };
}

// ---------------------------------------------------------------------------------------------
// Layout
// ---------------------------------------------------------------------------------------------

export interface Placed {
  x: number;
  y: number;
  /** Rotation in degrees, at most 2 either way. */
  r: number;
}

export interface Box {
  x: number;
  y: number;
  w: number;
  h: number;
}

export interface Pile extends Box {
  /** The theme's id; "" for the pile of entries whose theme the project does not list. */
  theme: string;
  code: string;
  title: string;
  count: number;
  /** Where the cards start, under the label. */
  top: number;
}

export interface DeskLayout {
  positions: Map<string, Placed>;
  piles: Pile[];
  box: Box;
}

const COL_GAP = 30;
/** The widest column pitch: a key card and the gap beside it. */
export const PITCH = CARD_WIDTH.key + COL_GAP;
const GAP_Y = 30;
const PILE_GAP = 170;
const ROW_GAP = 200;
export const LABEL_H = 96;
const MAX_TILT = 1.6;
const DESK_ASPECT = 16 / 9;
/** Width to height a pile may aim at, from tall to wide. */
const PILE_ASPECTS = [1.1, 0.5, 0.75, 1.6, 2.3, 3.2];

/** A repeatable random stream from a string (FNV-1a into mulberry32), so a card always lies the same way. */
export function seeded(seed: string): () => number {
  let h = 2166136261;
  for (let i = 0; i < seed.length; i++) h = Math.imul(h ^ seed.charCodeAt(i), 16777619);
  return () => {
    h += 0x6d2b79f5;
    let t = h;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

interface Draft {
  pile: Omit<Pile, "x" | "y" | "top">;
  /** Positions relative to the pile's top left corner. */
  cards: Array<{ id: string } & Placed>;
}

/**
 * One pile: its entries' cards in masonry columns. The cards of one entry stay together: two in one
 * column, three or more side by side in two columns that start level. `aspect` is the width to height
 * the pile aims at.
 */
function drawPile(theme: Pick<ProjectTheme, "id" | "code" | "title">, cards: readonly DeskCard[], sizes: ReadonlyMap<string, Size>, aspect: number): Draft {
  const size = (c: DeskCard): Size => sizes.get(c.id) ?? estimateSize(c);
  const groups: DeskCard[][] = [];
  for (const c of cards) {
    const last = groups[groups.length - 1];
    if (last && last[0].entry.id === c.entry.id) last.push(c);
    else groups.push([c]);
  }
  const total = cards.reduce((a, c) => a + size(c).h + GAP_Y, 0);
  // Columns are as wide as the pile's widest card, so a pile of small cards is not spread thin.
  const widest = Math.max(...cards.map((c) => size(c).w));
  const pitch = widest + COL_GAP;
  const most = groups.reduce((a, g) => a + (g.length >= 3 ? 2 : 1), 0);
  const cols = Math.max(1, Math.min(most, Math.round(Math.sqrt((aspect * total) / pitch))));
  const colY = new Array<number>(cols).fill(LABEL_H);
  const placed: Draft["cards"] = [];
  const put = (c: DeskCard, col: number) => {
    const s = size(c);
    const rand = seeded(c.id);
    placed.push({
      id: c.id,
      x: col * pitch + (widest - s.w) / 2 + (rand() - 0.5) * 14,
      y: colY[col] + rand() * 10,
      r: (rand() - 0.5) * 2 * MAX_TILT,
    });
    colY[col] += s.h + GAP_Y + 10;
  };
  for (const g of groups) {
    if (g.length >= 3 && cols >= 2) {
      let left = 0;
      for (let i = 1; i < cols - 1; i++) if (Math.max(colY[i], colY[i + 1]) < Math.max(colY[left], colY[left + 1]) - 1) left = i;
      const top = Math.max(colY[left], colY[left + 1]);
      colY[left] = colY[left + 1] = top;
      for (const c of g) put(c, colY[left + 1] < colY[left] - 1 ? left + 1 : left);
      continue;
    }
    let col = 0;
    for (let i = 1; i < cols; i++) if (colY[i] < colY[col] - 1) col = i;
    for (const c of g) put(c, col);
  }
  return { pile: { theme: theme.id, code: theme.code, title: theme.title, count: cards.length, w: cols * pitch - COL_GAP, h: Math.max(...colY) - GAP_Y }, cards: placed };
}

/** Rows of piles, each row as near `target` wide as the order allows. */
function rowsFor(widths: readonly number[], count: number): number[][] {
  const total = widths.reduce((a, w) => a + w + PILE_GAP, 0);
  const target = total / count;
  const rows: number[][] = [[]];
  let w = 0;
  widths.forEach((width, i) => {
    const row = rows[rows.length - 1];
    const left = widths.length - i;
    const rowsLeft = count - rows.length;
    // Start a new row when this one is full, as long as enough piles remain to fill the rows after it.
    if (row.length > 0 && rows.length < count && (w + width / 2 > target || left <= rowsLeft)) {
      rows.push([i]);
      w = width + PILE_GAP;
    } else {
      row.push(i);
      w += width + PILE_GAP;
    }
  });
  return rows;
}

/**
 * Home positions for every card: one pile per theme (in the project's order, then a pile for entries
 * of no listed theme), the piles in rows chosen so the whole desk is as near 16:9 as it can be.
 * `sizes` holds the measured size of each card; a card not in it gets an estimate.
 */
export function layoutDesk(cards: readonly DeskCard[], themes: ReadonlyArray<Pick<ProjectTheme, "id" | "code" | "title">>, sizes: ReadonlyMap<string, Size> = new Map()): DeskLayout {
  const known = new Set(themes.map((t) => t.id));
  const all = [...themes, { id: "", code: "Other", title: "Other" }];
  const own = all.map((t) => ({ t, cards: cards.filter((c) => (t.id === "" ? !known.has(c.entry.theme) : c.entry.theme === t.id)) })).filter((p) => p.cards.length > 0);
  const positions = new Map<string, Placed>();
  if (own.length === 0) return { positions, piles: [], box: { x: 0, y: 0, w: 1, h: 1 } };

  // Try piles from tall to wide, in one row or more, and keep the desk nearest 16:9.
  let best: { drafts: Draft[]; rows: number[][]; w: number; h: number; score: number } | null = null;
  for (const aspect of PILE_ASPECTS) {
    const drafts = own.map((p) => drawPile(p.t, p.cards, sizes, aspect));
    const widths = drafts.map((d) => d.pile.w);
    for (let count = 1; count <= drafts.length; count++) {
      const rows = rowsFor(widths, count);
      const w = Math.max(...rows.map((r) => r.reduce((a, i) => a + widths[i], 0) + PILE_GAP * (r.length - 1)));
      const h = rows.reduce((a, r) => a + Math.max(...r.map((i) => drafts[i].pile.h)), 0) + ROW_GAP * (rows.length - 1);
      const score = Math.abs(Math.log(w / h / DESK_ASPECT));
      if (!best || score < best.score - 0.02) best = { drafts, rows, w, h, score };
    }
  }
  const chosen = best!;
  const piles: Pile[] = [];
  let y = 0;
  for (const row of chosen.rows) {
    const rowW = row.reduce((a, i) => a + chosen.drafts[i].pile.w, 0) + PILE_GAP * (row.length - 1);
    let x = (chosen.w - rowW) / 2;
    for (const i of row) {
      const d = chosen.drafts[i];
      piles.push({ ...d.pile, x, y, top: y + LABEL_H });
      for (const c of d.cards) positions.set(c.id, { x: Math.round(x + c.x), y: Math.round(y + c.y), r: Math.round(c.r * 100) / 100 });
      x += d.pile.w + PILE_GAP;
    }
    y += Math.max(...row.map((i) => chosen.drafts[i].pile.h)) + ROW_GAP;
  }
  return { positions, piles, box: { x: 0, y: 0, w: chosen.w, h: chosen.h } };
}

/** The smallest box round some boxes, with a margin; null for none. */
export function boundsOf(boxes: readonly Box[], margin = 0): Box | null {
  if (boxes.length === 0) return null;
  const x0 = Math.min(...boxes.map((b) => b.x));
  const y0 = Math.min(...boxes.map((b) => b.y));
  const x1 = Math.max(...boxes.map((b) => b.x + b.w));
  const y1 = Math.max(...boxes.map((b) => b.y + b.h));
  return { x: x0 - margin, y: y0 - margin, w: x1 - x0 + margin * 2, h: y1 - y0 + margin * 2 };
}

// ---------------------------------------------------------------------------------------------
// The view: scale, levels and fitting
// ---------------------------------------------------------------------------------------------

export const MIN_SCALE = 0.05;
export const MAX_SCALE = 2;
/** Below `mid` a card shows its keywords only; from `near` up it shows the whole card. */
export const LEVEL_SCALES = { mid: 0.42, near: 0.78 } as const;

/** What a card shows at a scale, as a map shows more when it is nearer. */
export function levelForScale(k: number): DeskLevel {
  return k < LEVEL_SCALES.mid ? "far" : k < LEVEL_SCALES.near ? "mid" : "near";
}

export interface View {
  x: number;
  y: number;
  k: number;
}

export const clampScale = (k: number): number => Math.min(MAX_SCALE, Math.max(MIN_SCALE, k));

/** The view that shows the whole of `box` in a surface `w` by `h`, centred, never nearer than `maxK`. */
export function fitView(box: Box, w: number, h: number, pad = 28, maxK = 1): View {
  const k = clampScale(Math.min(maxK, (w - pad * 2) / Math.max(1, box.w), (h - pad * 2) / Math.max(1, box.h)));
  return { k, x: (w - box.w * k) / 2 - box.x * k, y: (h - box.h * k) / 2 - box.y * k };
}

/** Zooms by the factor `f`, keeping the desk point under (cx, cy) where it is. */
export function zoomAbout(v: View, cx: number, cy: number, f: number): View {
  const k = clampScale(v.k * f);
  const g = k / v.k;
  return { k, x: cx - (cx - v.x) * g, y: cy - (cy - v.y) * g };
}

/**
 * A stored quote or passage as it should be read. Quotes are kept exactly as they stand in the paper's
 * Markdown, so they can carry emphasis marks, tags, page comments and citation numbers; none of those
 * are the authors' words, and they are left out on screen. `keepBreaks` keeps paragraph breaks, for the
 * passage in context.
 */
export function readableQuote(s: string, keepBreaks = false): string {
  let t = s
    .replace(/<!--[\s\S]*?-->/g, " ")
    .replace(/<br\s*\/?>/gi, " ")
    .replace(/<\/?[a-zA-Z][^<>]{0,200}>/g, "")
    .replace(/\[\d+(?:\s*[,;\u2013-]\s*\d+)*\]/g, "")
    .replace(/\*\*|__/g, "")
    .replace(/(^|[^\p{L}\p{N}])_(?=\S)/gu, "$1")
    .replace(/(\S)_(?![\p{L}\p{N}])/gu, "$1");
  t = keepBreaks ? t.replace(/[^\S\n]+/g, " ").replace(/ ?\n ?/g, "\n").replace(/\n{2,}/g, "\n\n") : t.replace(/\s+/g, " ");
  t = t.replace(/ +([,.;:!?])/g, "$1");
  return keepBreaks ? t : t.trim();
}
