// The Feed view's pure parts: which of a project's idea cards make the feed, what shape each one
// takes, and the order they come in. No network, no storage, no DOM.
//
// A feed item is one idea card, shown in a shape chosen from the card itself (a short quotation set
// large, a number, the idea with its quotation, a long passage), or a few cards brought together:
// a pair of quotations on one keyword from papers years apart, or a thread of one keyword through
// several papers. Nothing is written here that is not on a card: the quotations are the authors'
// and the idea lines are the agent's, exactly as `lit cards` stored them.
import { readableQuote, seeded, type DeskCard, type IdeaCard } from "./deskLayout.ts";
import type { DeskStateMap } from "./deskStore.ts";

/** A quotation this short stands alone, set large. */
export const PULL_QUOTE_MAX = 120;
/** A quotation longer than this is shown folded, with a way to read the whole passage. */
export const LONG_QUOTE_MIN = 380;
/** A thread holds at most this many quotations, each this short at most. */
export const THREAD_MAX = 4;
export const THREAD_QUOTE_MAX = 260;
/** A pair's papers are at least this many years apart. */
export const PAIR_MIN_GAP = 10;
/** One item in this many is a pair or a thread. */
export const GROUP_EVERY = 5;
/** Read depths that count as not opened yet. */
const UNREAD = new Set(["none", "abstract_only", "fulltext_unread", "unread"]);

export type FeedShape = "quote" | "number" | "idea" | "long";
export type FeedTab = "all" | "saved" | "liked";

/** A desk card that is an idea card. */
export type FeedCard = DeskCard & { idea: IdeaCard; paperId: string };

export interface FeedSingle {
  kind: "single";
  /** The card's id. */
  id: string;
  shape: FeedShape;
  card: FeedCard;
  /** On a "number" item: the figure as the quotation prints it. */
  number: string | null;
  /** The paper is in the library and has not been opened. */
  unread: boolean;
}

export interface FeedGroup {
  kind: "pair" | "thread";
  /** `pair:<keyword>` or `thread:<keyword>`. */
  id: string;
  keyword: string;
  /** Oldest paper first. */
  cards: FeedCard[];
  /** Years between the first and the last paper. */
  span: number;
  /** Each card as it would stand alone: what the Saved and Liked tabs show when only some of the group is kept. */
  singles: FeedSingle[];
}

export type FeedItem = FeedSingle | FeedGroup;

// Not the end of a range or a negative figure ("10-20%", "-5%"), which the bare number would misstate.
const PERCENT = /(?<![\w.,\-\u2212\u2013\u2014])\d{1,3}(?:[.,]\d+)?\s?%/g;
/** A confidence level ("95% CI") is not a finding. */
const CONFIDENCE = /^\s*(?:CI\b|confidence\b|credible\b)/i;

/** The first percentage a quotation gives, as printed (without inner space), or null. */
export function numberIn(quote: string): string | null {
  for (const m of quote.matchAll(PERCENT)) {
    if (!CONFIDENCE.test(quote.slice(m.index + m[0].length))) return m[0].replace(/\s/g, "");
  }
  return null;
}

/** The shape a card takes from its own quotation, as it reads on screen. */
export function shapeOf(card: Pick<IdeaCard, "quote">): { shape: FeedShape; number: string | null } {
  const quote = readableQuote(card.quote);
  const number = numberIn(quote);
  if (number && quote.length < LONG_QUOTE_MIN) return { shape: "number", number };
  if (quote.length <= PULL_QUOTE_MAX) return { shape: "quote", number: null };
  if (quote.length >= LONG_QUOTE_MIN) return { shape: "long", number: null };
  return { shape: "idea", number: null };
}

/**
 * Where to fold a long passage: the end of the last sentence that closes within `max` characters,
 * else the last space before it. The whole length when the passage is not longer than `max`.
 */
export function foldAt(quote: string, max = 300): number {
  if (quote.length <= max) return quote.length;
  const head = quote.slice(0, max);
  const stops = [...head.matchAll(/[.!?]["'\u201d\u2019)\]]*\s/g)];
  const last = stops.length ? stops[stops.length - 1] : null;
  if (last && last.index !== undefined && last.index > max / 3) return last.index + last[0].trimEnd().length;
  const space = head.lastIndexOf(" ");
  return space > 0 ? space : max;
}

/** The feed's cards: every idea card of the desk the owner has not hidden. */
export function feedCards(cards: readonly DeskCard[], state: DeskStateMap): FeedCard[] {
  return cards.filter((c): c is FeedCard => c.kind === "idea" && !!c.idea && !!c.paperId && !state[c.id]?.hidden);
}

/** How often each keyword is on a card the owner liked or saved: what the order leans towards. */
export function tasteOf(cards: readonly FeedCard[], state: DeskStateMap): Map<string, number> {
  const n = new Map<string, number>();
  for (const c of cards) {
    const s = state[c.id];
    if (!s?.liked && !s?.saved && s?.ring !== "key") continue;
    for (const k of new Set(c.idea.keywords)) n.set(k, (n.get(k) ?? 0) + 1);
  }
  return n;
}

export interface FeedOptions {
  /** Changes the order: the project and the day, so the feed is fresh each day and steady within it. */
  seed: string;
  /** Read depth by paper id, for the "not opened yet" note. A paper not in the map is not marked. */
  readDepth?: ReadonlyMap<string, string>;
  /** Only cards that carry this keyword. */
  keyword?: string | null;
}

/**
 * The feed, in order. Each card gets a place by chance (from the seed), moved up a little when the
 * agent or the owner marked it key and when it shares keywords with what the owner liked or saved.
 * Two cards of one paper are kept apart where the cards allow it. Then, where a keyword runs through
 * enough papers, some of its cards are taken out of the run and brought together as a pair or a
 * thread, one in every GROUP_EVERY items.
 */
export function buildFeed(all: readonly FeedCard[], state: DeskStateMap, opts: FeedOptions): FeedItem[] {
  const cards = opts.keyword ? all.filter((c) => c.idea.keywords.includes(opts.keyword!)) : [...all];
  const rand = seeded(opts.seed);
  const taste = tasteOf(all, state);
  const scored = cards
    .map((card) => {
      const affinity = card.idea.keywords.reduce((sum, k) => sum + (taste.get(k) ?? 0), 0);
      const score = rand() + (state[card.id]?.ring === "key" ? 0.35 : 0) + (card.weight === "key" ? 0.2 : 0) + Math.min(0.3, 0.1 * affinity);
      return { card, score };
    })
    .sort((a, b) => b.score - a.score || (a.card.id < b.card.id ? -1 : 1))
    .map((s) => s.card);

  const single = (card: FeedCard): FeedSingle => {
    const { shape, number } = shapeOf(card.idea);
    return { kind: "single", id: card.id, shape, card, number, unread: UNREAD.has(opts.readDepth?.get(card.paperId) ?? "") };
  };
  // A card the owner commented on stands alone, where its comment shows and can be edited.
  const free = scored.filter((c) => !state[c.id]?.comment);
  const groups = opts.keyword ? [] : buildGroups(free, Math.floor(scored.length / (GROUP_EVERY * 2)), rand).map((g) => ({ ...g, singles: g.cards.map(single) }));
  const grouped = new Set(groups.flatMap((g) => g.cards.map((c) => c.id)));
  const singles = mixShapes(spreadPapers(scored.filter((c) => !grouped.has(c.id))).map(single));

  const out: FeedItem[] = [];
  let g = 0;
  singles.forEach((s, i) => {
    out.push(s);
    if ((i + 1) % (GROUP_EVERY - 1) === GROUP_EVERY - 2 && g < groups.length) out.push(groups[g++]);
  });
  return out;
}

/** The same cards with no two of one paper next to each other, or within one of each other, where that can be done. */
export function spreadPapers<T extends { paperId: string }>(cards: readonly T[]): T[] {
  const left = [...cards];
  const out: T[] = [];
  while (left.length) {
    const recent = out.slice(-2).map((c) => c.paperId);
    let at = left.findIndex((c) => !recent.includes(c.paperId));
    if (at === -1) at = left.findIndex((c) => c.paperId !== recent[recent.length - 1]);
    out.push(left.splice(at === -1 ? 0 : at, 1)[0]);
  }
  return out;
}

/** How far ahead mixShapes looks for a card of another shape. */
export const MIX_LOOKAHEAD = 10;

/**
 * The same items with no more than two of one shape in a row, where a card of another shape lies
 * within MIX_LOOKAHEAD places and can come forward without putting two cards of one paper together.
 * Most cards lead with the idea, so this is what brings the short quotations and the numbers into
 * the run and not all at chance.
 */
export function mixShapes<T extends { shape: string; card: { paperId: string } }>(items: readonly T[]): T[] {
  const left = [...items];
  const out: T[] = [];
  while (left.length) {
    const [a, b] = out.slice(-2);
    let at = 0;
    if (a && b && a.shape === b.shape && left[0].shape === b.shape) {
      const recent = [a.card.paperId, b.card.paperId];
      const other = left.slice(0, MIX_LOOKAHEAD).findIndex((c) => c.shape !== b.shape && !recent.includes(c.card.paperId));
      if (other !== -1) at = other;
    }
    out.push(left.splice(at, 1)[0]);
  }
  return out;
}

/**
 * Up to `want` pairs and threads, each on its own keyword and no card in two of them. A thread takes
 * one short quotation from each of three or four papers; a pair takes the oldest and the newest
 * paper on a keyword when they are PAIR_MIN_GAP years apart. Threads and pairs alternate.
 */
export function buildGroups(cards: readonly FeedCard[], want: number, rand: () => number = Math.random): Omit<FeedGroup, "singles">[] {
  if (want <= 0) return [];
  const byKeyword = new Map<string, FeedCard[]>();
  for (const c of cards) for (const k of new Set(c.idea.keywords)) (byKeyword.get(k) ?? byKeyword.set(k, []).get(k)!).push(c);
  const keywords = [...byKeyword.keys()].sort().map((k) => ({ k, r: rand() })).sort((a, b) => a.r - b.r).map((x) => x.k);
  const used = new Set<string>();
  const out: Omit<FeedGroup, "singles">[] = [];
  const year = (c: FeedCard) => Number(c.entry.year) || 0;
  /** One card a paper, the shortest free quotation of each, oldest paper first. */
  const onePerPaper = (k: string, maxQuote: number): FeedCard[] => {
    const best = new Map<string, FeedCard>();
    for (const c of byKeyword.get(k) ?? []) {
      if (used.has(c.id) || readableQuote(c.idea.quote).length > maxQuote || !year(c)) continue;
      const have = best.get(c.paperId);
      if (!have || c.idea.quote.length < have.idea.quote.length) best.set(c.paperId, c);
    }
    return [...best.values()].sort((a, b) => year(a) - year(b) || (a.id < b.id ? -1 : 1));
  };
  const take = (kind: FeedGroup["kind"], keyword: string, members: FeedCard[]) => {
    for (const m of members) used.add(m.id);
    out.push({ kind, id: `${kind}:${keyword}`, keyword, cards: members, span: year(members[members.length - 1]) - year(members[0]) });
  };
  for (const k of keywords) {
    if (out.length >= want) break;
    const wantThread = out.filter((g) => g.kind === "thread").length <= out.filter((g) => g.kind === "pair").length;
    const papers = onePerPaper(k, THREAD_QUOTE_MAX);
    const pair = papers.length >= 2 && year(papers[papers.length - 1]) - year(papers[0]) >= PAIR_MIN_GAP ? [papers[0], papers[papers.length - 1]] : null;
    const thread = papers.length >= 3 ? evenly(papers, THREAD_MAX) : null;
    if (wantThread && thread) take("thread", k, thread);
    else if (pair) take("pair", k, pair);
    else if (thread) take("thread", k, thread);
  }
  return out;
}

/** At most `n` of the list, spread over it and keeping both ends. */
function evenly<T>(list: readonly T[], n: number): T[] {
  if (list.length <= n) return [...list];
  return Array.from({ length: n }, (_, i) => list[Math.round((i * (list.length - 1)) / (n - 1))]);
}

/** The card ids an item stands for. */
export const memberIds = (item: FeedItem): string[] => (item.kind === "single" ? [item.id] : item.cards.map((c) => c.id));

/** An item is liked (or saved) when every card in it is. */
export function itemHas(item: FeedItem, state: DeskStateMap, what: "liked" | "saved"): boolean {
  return memberIds(item).every((id) => state[id]?.[what] === true);
}

/**
 * The items a tab shows. Under Saved or Liked a pair or thread shows whole when all of it is kept;
 * when only some of it is, those cards show alone, so nothing the owner kept is ever missing.
 */
export function filterFeed(items: readonly FeedItem[], state: DeskStateMap, tab: FeedTab): FeedItem[] {
  if (tab === "all") return [...items];
  const out: FeedItem[] = [];
  for (const i of items) {
    if (itemHas(i, state, tab)) out.push(i);
    else if (i.kind !== "single") out.push(...i.singles.filter((s) => state[s.id]?.[tab] === true));
  }
  return out;
}

/** How many cards the owner has saved and liked, for the tabs. */
export function feedCounts(cards: readonly FeedCard[], state: DeskStateMap): { saved: number; liked: number } {
  let saved = 0;
  let liked = 0;
  for (const c of cards) {
    if (state[c.id]?.saved) saved++;
    if (state[c.id]?.liked) liked++;
  }
  return { saved, liked };
}

/** "Ehn and Kyng", "Shao et al.": the family names of an entry's `authors` line ("Ehn, P., and Kyng, M."). */
export function shortAuthors(authors: string): string {
  const names = authors
    .replace(/\band\b|&/g, ",")
    .split(",")
    .map((s) => s.trim())
    .filter((s) => s && !/^(?:[A-Z]\.?[\s-]*)+$/.test(s) && !/^et al\.?$/i.test(s));
  if (names.length === 0) return authors.trim();
  if (names.length === 1) return names[0];
  if (names.length === 2) return `${names[0]} and ${names[1]}`;
  return `${names[0]} et al.`;
}
