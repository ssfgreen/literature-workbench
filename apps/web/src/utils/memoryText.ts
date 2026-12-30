// Memory (docs/specs/memory.md): the words and small sums of the Memory page, the session and the
// composer. Pure, no React, so that `npm test` can run it directly.
import { daysBetween, isReviewable, type MemoryDay } from "@lit-workbench/core/memory";
import type { PaperNode } from "../types";
import type { MemoryPrompt } from "./memoryTypes";

const squash = (s: string): string => s.replace(/\s+/g, " ").trim();

// ---- Writing a prompt ----------------------------------------------------------------------------

export const HINT_YES_NO = "A yes or no question can be answered without remembering. Try what, why or how.";
export const HINT_LONG = "A long answer is hard to check. Could this be two prompts?";
export const HINT_VERBATIM = "That is the authors' wording. Your own words stick better.";

const YES_NO = /^(?:is|are|was|were|do|does|did|can|could|should|would|will|has|have|had)\s/i;

/** How many sentences a text has: an end mark followed by a capital starts another ("et al. 2021" does not). */
function sentences(text: string): number {
  const t = squash(text);
  return t ? (t.match(/[.!?]["'\u201d\u2019)]*\s+(?=["'\u201c\u2018(]?\p{Lu})/gu)?.length ?? 0) + 1 : 0;
}

/** The one hint shown under the answer, the first that applies. It never blocks saving. */
export function promptHints(question: string, answer: string, quote: string): string | null {
  if (YES_NO.test(question.trimStart())) return HINT_YES_NO;
  const a = squash(answer);
  if (a.length > 240 || sentences(a) >= 3) return HINT_LONG;
  if (a.length >= 40) {
    // The full stop the owner adds or leaves out does not make it their own wording.
    const bare = a.toLowerCase().replace(/[.!?]+$/, "");
    if (squash(quote).toLowerCase().includes(bare)) return HINT_VERBATIM;
  }
  return null;
}

export interface Starter {
  id: string;
  label: string;
  /** The words put in the question, and where the cursor goes in them (their end when absent). */
  stem: (paper: string) => string;
  caret?: number;
}

export const STARTERS: readonly Starter[] = [
  { id: "claim", label: "What does ... claim", stem: (paper) => `What does ${paper} claim about ` },
  { id: "why", label: "Why", stem: (paper) => `Why, according to ${paper}, ` },
  { id: "differ", label: "How does it differ", stem: () => "How does  differ from ", caret: "How does ".length },
  { id: "follows", label: "What follows", stem: () => "What follows from " },
];

// ---- Naming a paper ------------------------------------------------------------------------------

const surname = (author: string): string => {
  const a = author.trim();
  return a.includes(",") ? a.split(",")[0].trim() : (a.split(/\s+/).pop() ?? a);
};

const cut = (s: string, max: number): string => (s.length <= max ? s : `${s.slice(0, max - 3).trimEnd()}...`);

/** "Okafor and Lindqvist 2021", "Okafor et al. 2021"; the title when no author is known. */
export function paperLabel(node: Pick<PaperNode, "authors" | "year" | "title">): string {
  const names = (node.authors ?? []).map(surname).filter(Boolean);
  if (names.length === 0) return cut(squash(node.title ?? ""), 80);
  const who = names.length === 1 ? names[0] : names.length === 2 ? `${names[0]} and ${names[1]}` : `${names[0]} et al.`;
  // 120 is the most the database keeps (MEMORY_LIMITS.label).
  return cut(node.year ? `${who} ${node.year}` : who, 120);
}

// ---- Days ----------------------------------------------------------------------------------------

const inUnits = (n: number, unit: string): string => `in ${n} ${unit}${n === 1 ? "" : "s"}`;

/** A wait in words: "tomorrow", "in 5 days", "in 2 weeks", "in 1 month", "in 1 year". */
export function waitLabel(days: number): string {
  if (days <= 0) return "today";
  if (days === 1) return "tomorrow";
  if (days < 14) return inUnits(days, "day");
  if (days < 28) return inUnits(Math.round(days / 7), "week");
  if (days < 345) return inUnits(Math.round(days / 30), "month");
  return inUnits(Math.max(1, Math.round(days / 365)), "year");
}

const WEEKDAYS = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];
const MONTHS = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];

/** A day to come: "tomorrow", "on Friday 8 January", with the year when it is most of a year away. */
export function dayLabel(day: MemoryDay, today: MemoryDay): string {
  const wait = daysBetween(today, day);
  if (wait <= 0) return "today";
  if (wait === 1) return "tomorrow";
  const d = new Date(`${day}T00:00:00Z`);
  return `on ${WEEKDAYS[d.getUTCDay()]} ${d.getUTCDate()} ${MONTHS[d.getUTCMonth()]}${wait > 300 ? ` ${d.getUTCFullYear()}` : ""}`;
}

/** Where a prompt stands: "due today", "in 5 days", "paused". */
export function statusLabel(p: MemoryPrompt, today: MemoryDay): string {
  if (p.state === "paused") return "paused";
  if (p.state === "draft") return "draft";
  return p.due_on <= today ? "due today" : waitLabel(daysBetween(today, p.due_on));
}

/** The next day that brings any prompt back after today, and how many it brings. */
export function nextDue(prompts: readonly MemoryPrompt[], today: MemoryDay): { day: MemoryDay; count: number } | null {
  let day: MemoryDay | null = null;
  let count = 0;
  for (const p of prompts) {
    if (!isReviewable(p) || p.due_on <= today) continue;
    if (day === null || p.due_on < day) {
      day = p.due_on;
      count = 1;
    } else if (p.due_on === day) count += 1;
  }
  return day === null ? null : { day, count };
}

/** Written today and not yet up for review. */
export const writtenToday = (p: MemoryPrompt, today: MemoryDay): boolean =>
  isReviewable(p) && p.anchor_on === today && p.reviews === 0;

/** How long a review of n prompts takes, at 10 seconds each, in whole minutes. */
export const minutesFor = (n: number): number => Math.max(1, Math.ceil((n * 10) / 60));

export const count = (n: number, one: string, many = `${one}s`): string => `${n} ${n === 1 ? one : many}`;

/** "about 2 minutes" */
export const aboutMinutes = (n: number): string => `about ${count(minutesFor(n), "minute")}`;

// ---- Back to the passage -------------------------------------------------------------------------

/**
 * Where a prompt's passage is best read again: the full text (at an offset when one is known) or the
 * paper's page, and the address that opens a Zotero highlight in Zotero.
 */
export function passageTarget(p: MemoryPrompt): { reader: boolean; at: number | null; zotero: string | null } {
  const at = typeof p.at === "number" ? p.at : null;
  let zotero: string | null = null;
  if (p.source_kind === "zotero" && p.source_ref) {
    const [attachment, annotation] = p.source_ref.split("/");
    if (attachment && annotation) {
      const page = p.page ? `page=${p.page}&` : "";
      zotero = `zotero://open-pdf/library/items/${encodeURIComponent(attachment)}?${page}annotation=${encodeURIComponent(annotation)}`;
    }
  }
  return { reader: at !== null || p.source_kind === "text", at, zotero };
}
