// How the owner's feed chooses: which of their highlights and notes come today, and in what order. The
// design and its sources are in docs/specs/own-feed.md. Pure and the same for the same inputs, so a
// day's feed stays as it is however often it is opened.
//
// Every number is in FEED_DEFAULTS, and nearly all of them are guesses: none of the sources tested
// bringing highlights back. Only what happened before today counts, so an answer given today changes
// the next days and never the page under the reader's finger. Something new to choose from (a highlight made,
// a prompt reviewed) can still change what a reload gives.
import { addDays, daysBetween } from "@lit-workbench/core/memory";
import { paletteOf } from "./abstractHighlights.ts";
import { seeded } from "./deskLayout.ts";
import { layoutOf, type OwnItem } from "./ownFeed.ts";
import type { FeedEvent } from "./ownFeedStore.ts";
import type { Priority } from "./projectTypes.ts";

export interface FeedWeights {
  relevance: number;
  timing: number;
  novelty: number;
  taste: number;
  chance: number;
}

export const FEED_DEFAULTS = {
  weights: { relevance: 0.35, timing: 0.3, novelty: 0.2, taste: 0.05, chance: 0.1 } as FeedWeights,
  /** R: what matters in an item. */
  relevance: { priority: 0.5, type: 0.2, own: 0.15, overlap: 0.15 },
  priority: { key: 1, full: 0.75, skim: 0.45, cite: 0.3, aside: 0.15 } as Record<Priority, number>,
  offList: 0.05,
  type: { green: 1, yellow: 0.8, red: 0.8, purple: 0.7, blue: 0.7, magenta: 0.7, orange: 0.6, grey: 0.5 } as Record<string, number>,
  /** This many words shared with what the list says of the paper is as much as counts. */
  overlapFull: 6,
  /** T: a new highlight's freshness halves every week. */
  freshHalfLife: 7,
  /** Days until an item comes back, by its level. */
  intervals: [2, 7, 21, 60, 180],
  /** An item comes back up to this share earlier or later, so that a day's items do not all return together. */
  jitter: 0.15,
  /** N: how far back "like something you have just seen" looks. */
  noveltyDays: 14,
  samePaper: 0.15,
  /** Two passages of one paper this alike are not shown in one day. */
  duplicate: 0.8,
  dailySize: 20,
  moreSize: 10,
  maxPerPaper: 3,
  /** Notes are long, and every one is the owner's own on a paper that matters: without a limit they are most of the feed. */
  maxNotes: 4,
  maxNotesPerPaper: 1,
  minNew: 6,
  minReturning: 6,
  wildcards: 2,
  maxPairs: 2,
  /** From this level an item with a comment hides one half behind a tap. */
  revealFromLevel: 2 as number | null,
  /** From this many days before a Memory prompt is due until it has been reviewed, its highlight stays away: seen just before, the answer would be recognised and not recalled. */
  memoryGap: 3,
};
export type FeedConfig = typeof FEED_DEFAULTS;

/** What the owner can answer. `open` is going to the passage, which counts as wanting more. */
export const RESPONSES = ["more", "less", "prompt", "open", "forgot", "hide"] as const;
export type FeedResponse = (typeof RESPONSES)[number];

const currentItemIds = (items: readonly Pick<OwnItem, "id" | "also">[]) => new Map(items.flatMap((i) => (i.also ?? []).map((a) => [a, i.id] as const)));

/** The record under the id each item goes by now: a passage marked twice has had two. */
export function underOneId(items: readonly Pick<OwnItem, "id" | "also">[], events: readonly FeedEvent[]): readonly FeedEvent[] {
  const now = currentItemIds(items);
  return now.size ? events.map((e): FeedEvent => (now.has(e[0]) ? [now.get(e[0])!, e[1], e[2]] : e)) : events;
}

// ---- What happened to an item --------------------------------------------------------------------

export interface ItemHistory {
  level: number;
  /** Days it was shown on. */
  shown: number;
  lastShown: string;
  nextDue: string;
  hidden: boolean;
  /** "More" on this many showings in a row, the last ones. */
  mores: number;
  /** A prompt was written from it. */
  prompted: boolean;
}

/** -1 to 1, always the same for the same words. */
const spread = (s: string): number => seeded(s)() * 2 - 1;

const after = (level: number, answers: ReadonlySet<string>, top: number): number => {
  if (answers.has("prompt")) return top;
  if (answers.has("forgot")) return Math.max(0, level - 1);
  if (answers.has("less")) return Math.min(top, level + 2);
  if (answers.has("more") || answers.has("open")) return Math.max(1, level);
  return Math.min(top, level + 1);
};

/**
 * Where each item stands at the start of `today`: its days replayed in order. A day counts as one
 * showing. Hiding counts at once, today's included.
 */
export function historyOf(events: readonly FeedEvent[], today: string, config: FeedConfig = FEED_DEFAULTS): Map<string, ItemHistory> {
  const days = new Map<string, Map<string, Set<string>>>();
  const hidden = new Set<string>();
  for (const [item, kind, day] of events) {
    if (kind === "hide") hidden.add(item);
    if (day >= today) continue;
    const mine = days.get(item) ?? days.set(item, new Map()).get(item)!;
    (mine.get(day) ?? mine.set(day, new Set()).get(day)!).add(kind);
  }
  const top = config.intervals.length - 1;
  const out = new Map<string, ItemHistory>();
  for (const id of new Set([...days.keys(), ...hidden])) {
    const h: ItemHistory = { level: 0, shown: 0, lastShown: "", nextDue: "", hidden: hidden.has(id), mores: 0, prompted: false };
    for (const [day, answers] of [...(days.get(id) ?? [])].sort(([a], [b]) => (a < b ? -1 : 1))) {
      h.level = after(h.level, answers, top);
      h.shown++;
      h.lastShown = day;
      h.mores = answers.has("more") ? h.mores + 1 : 0;
      h.prompted ||= answers.has("prompt");
    }
    if (h.lastShown) {
      const wait = config.intervals[h.level];
      h.nextDue = addDays(h.lastShown, Math.max(1, Math.round(wait * (1 + config.jitter * spread(`due|${id}`)))));
    }
    out.set(id, h);
  }
  return out;
}

// ---- Words ---------------------------------------------------------------------------------------

const STOP = new Set(
  "about above after again against also although among another because been before being below between both cannot could does doing down during each either even every from further have having here hers herself himself however into itself just like many more most much must need neither only other ours over paper part rather same shall should since some such than that their theirs them themselves then there these they this those though through thus together under until upon very versus well were what when where whether which while whom whose will with within without would your yours yourself read reading list work study show shows shown using used uses".split(" ")
);
/** Its content words: four letters or more, not common ones, without a final s. */
export function contentWords(text: string): Set<string> {
  const out = new Set<string>();
  for (const w of text.toLowerCase().match(/\p{L}{4,}/gu) ?? []) {
    if (STOP.has(w)) continue;
    const one = w.replace(/s$/, "");
    if (!STOP.has(one)) out.add(one);
  }
  return out;
}

// ---- The feed ------------------------------------------------------------------------------------

export interface FeedProject {
  id: string;
  title: string;
  /** What the paper being written is about, in words to compare with. */
  thesis: string;
  /** The owner's own priority for an entry where they changed the list's. */
  priorityOf: (entryId: string) => Priority | undefined;
  /** Theme titles, for the reasons. */
  themes: ReadonlyMap<string, string>;
  /** A paper's keywords. */
  keywordsOf: (paperId: string) => readonly string[];
  /** Items with active Memory prompts, and the days those are due. Left out when the owner has switched that off. */
  memory?: ReadonlyMap<string, readonly string[]>;
}

export interface FeedParts {
  relevance: number;
  timing: number;
  novelty: number;
  taste: number;
  chance: number;
}

export interface FeedPick {
  item: OwnItem;
  score: number;
  parts: FeedParts;
  /** One or two sentences: why this, and why now. */
  why: string;
  history: ItemHistory | null;
  /** "reveal": one half is behind a tap. */
  presentation: "plain" | "reveal" | "paired";
  /** The item beside it when `paired`, and what the two have in common. */
  pair?: { with: string; on: string };
}

const TYPE_OF_NOTE: Array<[RegExp, number]> = [
  [/\buse|build|argu/i, 1],
  [/contribut|finding|proposal|proposition|concept|idea|limit|issue/i, 0.8],
  [/method|system/i, 0.5],
];

function typeScore(item: OwnItem, config: FeedConfig): number {
  if (item.kind === "note") return TYPE_OF_NOTE.find(([re]) => re.test(item.heading))?.[1] ?? 0.7;
  if (item.type === "red" && item.entry?.relation === "against") return 1;
  return config.type[item.type] ?? 0.5;
}

interface Candidate {
  item: OwnItem;
  words: Set<string>;
  history: ItemHistory | null;
  priority: Priority | null;
  tags: string[];
  parts: FeedParts;
  /** The most alike of what was shown lately or picked already. */
  alike: number;
  isNew: boolean;
  isWild: boolean;
  liked: string | null;
}

const clamp = (n: number): number => Math.max(0, Math.min(1, n));
const similarity = (shared: number, a: number, b: number): number => (shared ? shared / (a + b - shared) : 0);

/**
 * The day's items: the first `dailySize`, then `moreSize` more for each further batch, each batch chosen
 * by the same rules. A later batch never changes an earlier one. With `shown`, the item ids of the batches
 * already on the page, only those after them are given.
 */
export function rankFeed(items: readonly OwnItem[], events: readonly FeedEvent[], project: FeedProject, today: string, batches = 1, config: FeedConfig = FEED_DEFAULTS, shown: readonly (readonly string[])[] = []): FeedPick[][] {
  events = underOneId(items, events);
  const now = currentItemIds(items);
  const histories = historyOf(events, today, config);
  const words = new Map(items.map((i) => [i.id, contentWords(`${i.quote} ${i.heading} ${i.comment}`)]));
  const byId = new Map(items.map((i) => [i.id, i]));
  const tagsOf = (i: OwnItem): string[] => [...(i.entry ? [`theme:${i.entry.theme}`] : []), ...new Set(project.keywordsOf(i.paperId).map((k) => k.toLowerCase()))];

  const more = new Map<string, number>();
  const less = new Map<string, number>();
  for (const [id, kind, day] of events) {
    const item = byId.get(id);
    if (!item || day >= today || (kind !== "more" && kind !== "less")) continue;
    for (const t of tagsOf(item)) (kind === "more" ? more : less).set(t, ((kind === "more" ? more : less).get(t) ?? 0) + 1);
  }

  const thesis = contentWords(`${project.title} ${project.thesis}`);
  const about = new Map<string, Set<string>>();
  const aboutOf = (i: OwnItem): Set<string> => {
    if (!i.entry) return thesis;
    let w = about.get(i.entry.id);
    if (!w) about.set(i.entry.id, (w = new Set([...thesis, ...contentWords(i.entry.notes.filter((n) => n.label === "For this paper" || n.label === "Why" || n.label === "Use").map((n) => n.text).join(" "))])));
    return w;
  };

  const pool: Candidate[] = [];
  for (const item of items) {
    const h = histories.get(item.id) ?? null;
    if (h?.hidden) continue;
    const returning = !!h?.lastShown;
    if (returning && today < h!.nextDue) continue;
    const prompts = project.memory ? [item.id, ...(item.also ?? [])].flatMap((id) => project.memory!.get(id) ?? []) : [];
    if (prompts.some((due) => daysBetween(today, due) <= config.memoryGap)) continue;
    if (prompts.length && returning && daysBetween(h!.lastShown, today) < config.intervals[config.intervals.length - 1]) continue;
    const mine = words.get(item.id)!;
    const priority = item.entry ? (project.priorityOf(item.entry.id) ?? item.entry.priority) : null;
    let shared = 0;
    for (const w of aboutOf(item)) if (mine.has(w)) shared++;
    const r = config.relevance;
    const relevance =
      r.priority * (priority ? config.priority[priority] : config.offList) + r.type * typeScore(item, config) + r.own * (item.comment ? 1 : 0) + r.overlap * Math.min(1, shared / config.overlapFull);
    let timing: number;
    if (returning) timing = 0.6 + 0.4 * Math.min(1, daysBetween(h!.nextDue, today) / config.intervals[h!.level]);
    else timing = 0.4 + 0.6 * (item.day ? 0.5 ** (Math.max(0, daysBetween(item.day, today)) / config.freshHalfLife) : 0);
    const tags = tagsOf(item);
    const sum = (m: Map<string, number>) => tags.reduce((n, t) => n + (m.get(t) ?? 0), 0);
    const taste = clamp(0.5 + 0.25 * sum(more) - 0.25 * sum(less));
    const liked = taste > 0.5 ? ([...tags].sort((a, b) => (more.get(b) ?? 0) - (more.get(a) ?? 0))[0] ?? null) : null;
    pool.push({
      item, words: mine, history: returning ? h : null, priority, tags, liked, alike: 0, isNew: !returning,
      isWild: priority !== "key" && priority !== "full",
      parts: { relevance, timing, novelty: 1, taste, chance: seeded(`${project.id}|${today}|${item.id}`)() },
    });
  }

  // Which candidates hold a word: likeness is then counted only where there is some.
  const holding = new Map<string, number[]>();
  pool.forEach((c, i) => c.words.forEach((w) => (holding.get(w) ?? holding.set(w, []).get(w)!).push(i)));
  /** Lowers the novelty of whatever is like `seen`; gives the candidates of its paper that say nearly the same. */
  const notice = (seen: { item: OwnItem; words: Set<string> }): number[] => {
    const shared = new Map<number, number>();
    for (const w of seen.words) for (const i of holding.get(w) ?? []) shared.set(i, (shared.get(i) ?? 0) + 1);
    const same: number[] = [];
    pool.forEach((c, i) => {
      const samePaper = c.item.paperId === seen.item.paperId;
      const n = shared.get(i) ?? 0;
      if (!n && !samePaper) return;
      const like = similarity(n, c.words.size, seen.words.size);
      if (samePaper && like > config.duplicate && c.item.id !== seen.item.id) same.push(i);
      c.alike = Math.max(c.alike, Math.min(1, like + (samePaper ? config.samePaper : 0)));
    });
    return same;
  };
  const since = addDays(today, -config.noveltyDays);
  for (const [id, h] of histories) {
    const item = h.lastShown >= since ? byId.get(id) : undefined;
    // An item that is back is not new to itself, and that is no reason against it.
    if (item) {
      const at = pool.findIndex((c) => c.item.id === id);
      const was = at >= 0 ? pool[at].alike : 0;
      notice({ item, words: words.get(id)! });
      if (at >= 0) pool[at].alike = was;
    }
  }

  const w = config.weights;
  // The owner sets each weight by itself: what counts is its share, and a score stays between 0 and 1.
  const all = w.relevance + w.timing + w.novelty + w.taste + w.chance || 1;
  const total = (c: Candidate): number => (w.relevance * c.parts.relevance + w.timing * c.parts.timing + w.novelty * (1 - c.alike) + w.taste * c.parts.taste + w.chance * c.parts.chance) / all;
  const gone = new Set<number>();
  for (const was of shown.flat()) {
    const id = now.get(was) ?? was;
    const at = pool.findIndex((c) => c.item.id === id);
    if (at >= 0) gone.add(at);
    const item = byId.get(id);
    if (item) for (const i of notice({ item, words: words.get(id)! })) gone.add(i);
  }
  const out: FeedPick[][] = [];
  for (let b = shown.length; b < batches; b++) {
    const size = b === 0 ? config.dailySize : config.moreSize;
    const share = size / config.dailySize;
    const owed = { new: Math.round(config.minNew * share), returning: Math.round(config.minReturning * share), wild: Math.round(config.wildcards * share) };
    const perPaper = new Map<string, number>();
    const noted = new Map<string, number>();
    let notes = Math.max(1, Math.round(config.maxNotes * share));
    const picked: Array<{ c: Candidate; score: number; novelty: number }> = [];
    while (picked.length < size) {
      const open = pool.map((_, i) => i).filter((i) => !gone.has(i) && (perPaper.get(pool[i].item.paperId) ?? 0) < config.maxPerPaper && (pool[i].item.kind !== "note" || (notes > 0 && (noted.get(pool[i].item.paperId) ?? 0) < config.maxNotesPerPaper)));
      if (!open.length) break;
      const meets = (c: Candidate) => (c.isNew ? owed.new > 0 : owed.returning > 0) || (c.isWild && owed.wild > 0);
      const can = (test: (c: Candidate) => boolean) => open.some((i) => test(pool[i]));
      const needed = (can((c) => c.isNew) ? owed.new : 0) + (can((c) => !c.isNew) ? owed.returning : 0) + (can((c) => c.isWild) ? owed.wild : 0);
      const only = needed >= size - picked.length && can(meets);
      let best = -1;
      let score = -1;
      for (const i of open) {
        if (only && !meets(pool[i])) continue;
        const s = total(pool[i]);
        if (s > score || (s === score && pool[i].item.id < pool[best].item.id)) [best, score] = [i, s];
      }
      const c = pool[best];
      picked.push({ c, score, novelty: 1 - c.alike });
      gone.add(best);
      if (c.isNew) owed.new = Math.max(0, owed.new - 1);
      else owed.returning = Math.max(0, owed.returning - 1);
      if (c.isWild) owed.wild = Math.max(0, owed.wild - 1);
      perPaper.set(c.item.paperId, (perPaper.get(c.item.paperId) ?? 0) + 1);
      if (c.item.kind === "note") {
        notes--;
        noted.set(c.item.paperId, (noted.get(c.item.paperId) ?? 0) + 1);
      }
      for (const i of notice(c)) gone.add(i);
    }
    if (!picked.length) break;
    // "Highest first" is by the score each was picked with.
    picked.sort((a, z) => z.score - a.score);
    out.push(arrange(picked.map(({ c, score, novelty }) => asPick(c, score, novelty, project, today, config)), new Map(picked.map(({ c }) => [c.item.id, c])), project, config));
  }
  return out;
}

function asPick(c: Candidate, score: number, novelty: number, project: FeedProject, today: string, config: FeedConfig): FeedPick {
  const parts = { ...c.parts, novelty };
  const level = c.history?.level ?? 0;
  const reveal = config.revealFromLevel !== null && level >= config.revealFromLevel && !!c.item.comment && c.item.kind !== "note";
  return { item: c.item, score, parts, why: whyOf(c, parts, project, today), history: c.history, presentation: reveal ? "reveal" : "plain" };
}

/** How far down the next item may be taken from, to keep two of one layout apart. */
const LOOK_AHEAD = 5;
/** Pairs put side by side, then no two neighbours from one paper, nor of one layout, where that can be done. */
function arrange(picks: FeedPick[], of: ReadonlyMap<string, Candidate>, project: FeedProject, config: FeedConfig): FeedPick[] {
  const options: Array<{ a: FeedPick; b: FeedPick; like: number; on: string }> = [];
  for (let i = 0; i < picks.length; i++)
    for (let j = i + 1; j < picks.length; j++) {
      const [a, b] = [of.get(picks[i].item.id)!, of.get(picks[j].item.id)!];
      // A note is a page of its own: two of them side by side are too much to take in.
      if (a.item.paperId === b.item.paperId || a.item.kind === "note" || b.item.kind === "note") continue;
      const tags = a.tags.filter((t) => b.tags.includes(t));
      const keywords = tags.filter((t) => !t.startsWith("theme:"));
      let shared = 0;
      for (const w of a.words) if (b.words.has(w)) shared++;
      // A theme alone holds a quarter of the list: the passages have to have something in common too.
      if (!(keywords.length >= 2 || (tags.length > keywords.length && shared >= 3))) continue;
      const relations = [a.item.entry?.relation, b.item.entry?.relation];
      const opposed = relations.includes("extends") && relations.includes("against");
      const theme = tags.find((t) => t.startsWith("theme:"));
      const on = opposed ? "One you build on, one you argue with" : keywords.length ? keywords.slice(0, 2).join(", ") : (project.themes.get(theme!.slice(6)) ?? "");
      options.push({ a: picks[i], b: picks[j], like: similarity(shared, a.words.size, b.words.size) + (opposed ? 0.2 : 0), on });
    }
  options.sort((x, y) => y.like - x.like);
  const mate = new Map<string, FeedPick>();
  for (const { a, b, on } of options) {
    if (mate.size >= config.maxPairs * 2) break;
    if (mate.has(a.item.id) || mate.has(b.item.id)) continue;
    mate.set(a.item.id, b).set(b.item.id, a);
    Object.assign(a, { presentation: "paired", pair: { with: b.item.id, on } });
    Object.assign(b, { presentation: "paired", pair: { with: a.item.id, on } });
  }
  const left = [...picks];
  const out: FeedPick[] = [];
  const papersOf = (p: FeedPick) => [p.item.paperId, ...(mate.has(p.item.id) ? [mate.get(p.item.id)!.item.paperId] : [])];
  while (left.length) {
    const last = out.length ? papersOf(out[out.length - 1]) : [];
    const apart = (p: FeedPick) => !papersOf(p).some((id) => last.includes(id));
    const shape = (p: FeedPick) => (mate.has(p.item.id) ? "pair" : layoutOf(p.item));
    const before = out.length ? shape(out[out.length - 1]) : "";
    const varied = left.slice(0, LOOK_AHEAD).findIndex((p) => apart(p) && shape(p) !== before);
    const at = varied >= 0 ? varied : left.findIndex(apart);
    const next = left.splice(Math.max(0, at), 1)[0];
    out.push(next);
    const other = mate.get(next.item.id);
    if (other) {
      left.splice(left.indexOf(other), 1);
      out.push(other);
    }
  }
  return out;
}

// ---- Why this ------------------------------------------------------------------------------------

const MONTHS = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];
const many = (n: number, unit: string): string => `${n} ${unit}${n === 1 ? "" : "s"}`;
const spanOf = (days: number): string => (days < 14 ? many(days, "day") : days < 60 ? many(Math.round(days / 7), "week") : many(Math.round(days / 30), "month"));
const nth = (n: number): string => ["first", "second", "third", "fourth", "fifth", "sixth"][n - 1] ?? `${n}th`;

function whenOf(c: Candidate, today: string): string {
  const { item, history } = c;
  if (history) return `Back after ${spanOf(daysBetween(history.lastShown, today))}, ${nth(history.shown + 1)} time.`;
  const made = item.kind === "note" ? "written" : "highlighted";
  if (!item.day) return "Not shown before.";
  const age = daysBetween(item.day, today);
  if (age <= 0) return `New: ${made} today.`;
  if (age <= 14) return `New: ${made} ${age === 1 ? "yesterday" : `${age} days ago`}.`;
  const year = item.day.slice(0, 4);
  return `Not shown before, from ${MONTHS[Number(item.day.slice(5, 7)) - 1]}${year === today.slice(0, 4) ? "" : ` ${year}`}.`;
}

function whyOf(c: Candidate, parts: FeedParts, project: FeedProject, today: string): string {
  const when = whenOf(c, today);
  const { item, history, priority } = c;
  if (history && history.mores >= 3 && !history.prompted) return `${when} You keep coming back to this. Make a prompt?`;
  const marked = item.kind === "note" ? "" : `: you marked it ${paletteOf(item.type).label}`;
  const reason =
    item.entry?.relation === "against"
      ? "From a paper you argue against."
      : priority === "key"
        ? `Key for ${project.title}${marked}.`
        : priority === "full"
          ? `One to read in full for ${project.title}${marked}.`
          : !item.entry
            ? "From outside this reading list."
            : c.liked
              ? `You asked for more on ${c.liked.startsWith("theme:") ? (project.themes.get(c.liked.slice(6)) ?? "this") : c.liked}.`
              : parts.novelty >= 0.9
                ? "Unlike anything shown this fortnight."
                : priority === "cite"
                  ? "From a paper you mean only to cite."
                  : priority === "skim"
                    ? "From a paper you mean to skim."
                    : "";
  return reason ? `${when} ${reason}` : when;
}
