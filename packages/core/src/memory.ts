// Memory (docs/specs/memory.md, section 6): when a prompt comes back. Pure, no Node imports: the
// viewer uses it for the result it shows at once, /api/memory for the result that is kept.

export const MEMORY_LADDER_DAYS = [1, 5, 14, 30, 60, 120, 240, 365] as const;
export const MEMORY_MAX_LEVEL = 7;
export const MEMORY_DAY_START_HOUR = 4;
export const MEMORY_SESSION_SIZE = 20;
export const MEMORY_LIMITS = { prompts: 5000, question: 600, answer: 1200, quote: 4000, label: 120, title: 300, ref: 200, changes: 200 } as const;
export const MEMORY_ID = /^[a-z0-9][a-z0-9-]{7,39}$/;
export const MEMORY_SOURCE_KINDS = ["abstract", "text", "zotero", "idea_card", "paper"] as const;

export type MemorySourceKind = (typeof MEMORY_SOURCE_KINDS)[number];
/** A study day, "YYYY-MM-DD". */
export type MemoryDay = string;
export type MemoryGrade = "remembered" | "forgotten";
export type MemoryState = "active" | "paused" | "draft";
export type MemoryOrigin = "owner" | "agent_draft";

export interface MemorySchedule {
  level: number;
  due_on: MemoryDay;
  anchor_on: MemoryDay;
  reviews: number;
  lapses: number;
}
export interface GradeOutcome {
  next: MemorySchedule;
  counted: boolean;
  reason: "graded" | "too_soon";
}

const DAY_MS = 86_400_000;
const MINUTE_MS = 60_000;

const dayOf = (ms: number): MemoryDay => new Date(ms).toISOString().slice(0, 10);
/** Days are counted at UTC midnight, where every day is 24 hours long. */
const msOf = (day: MemoryDay): number => Date.parse(`${day}T00:00:00Z`);

export function isMemoryDay(value: unknown): value is MemoryDay {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const ms = msOf(value);
  // The round trip refuses 30 February, which some engines read as 2 March.
  return Number.isFinite(ms) && dayOf(ms) === value;
}

/** The local date four hours ago. offsetMinutes is Date#getTimezoneOffset() at that instant. */
export function studyDay(now: Date, offsetMinutes: number = now.getTimezoneOffset()): MemoryDay {
  return dayOf(now.getTime() - offsetMinutes * MINUTE_MS - MEMORY_DAY_START_HOUR * 60 * MINUTE_MS);
}

export function addDays(day: MemoryDay, days: number): MemoryDay {
  return dayOf(msOf(day) + days * DAY_MS);
}

/** Whole days from `from` to `to`; negative when `to` is earlier. */
export function daysBetween(from: MemoryDay, to: MemoryDay): number {
  return Math.round((msOf(to) - msOf(from)) / DAY_MS);
}

const clampLevel = (level: number): number => Math.min(MEMORY_MAX_LEVEL, Math.max(0, level));

/** A prompt written today: first due tomorrow. */
export function newSchedule(today: MemoryDay): MemorySchedule {
  return { level: 0, due_on: addDays(today, MEMORY_LADDER_DAYS[0]), anchor_on: today, reviews: 0, lapses: 0 };
}

/** One answer, by rules R1 to R4 of the spec. */
export function gradeSchedule(s: MemorySchedule, grade: MemoryGrade, today: MemoryDay): GradeOutcome {
  const tooSoon: GradeOutcome = { next: { ...s }, counted: false, reason: "too_soon" };
  // R1: written or already graded today (or the device's clock went back).
  if (today <= s.anchor_on) return tooSoon;

  const level = clampLevel(s.level);
  const forgotten = grade === "forgotten";
  // R4: remembered before half of the wait has passed says little.
  if (!forgotten && today < s.due_on && 2 * daysBetween(s.anchor_on, today) < MEMORY_LADDER_DAYS[level]!) return tooSoon;

  // R2 and R3: one step down or up, and the next wait is counted from today.
  const nextLevel = clampLevel(level + (forgotten ? -1 : 1));
  return {
    next: {
      level: nextLevel,
      due_on: addDays(today, MEMORY_LADDER_DAYS[nextLevel]!),
      anchor_on: today,
      reviews: s.reviews + 1,
      lapses: s.lapses + (forgotten ? 1 : 0),
    },
    counted: true,
    reason: "graded",
  };
}

/** Active, and the owner's own or accepted by the owner. */
export function isReviewable(p: { state: MemoryState; origin: MemoryOrigin; accepted_at?: string | null }): boolean {
  return p.state === "active" && (p.origin === "owner" || Boolean(p.accepted_at));
}

export function isDue(p: MemorySchedule & { state: MemoryState; origin: MemoryOrigin; accepted_at?: string | null }, today: MemoryDay): boolean {
  return isReviewable(p) && p.due_on <= today;
}

/** FNV-1a, with a final mix so ids that differ only at the end do not stay in order. */
function hash(text: string): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) h = Math.imul(h ^ text.charCodeAt(i), 0x01000193);
  h = Math.imul(h ^ (h >>> 16), 0x85ebca6b);
  h = Math.imul(h ^ (h >>> 13), 0xc2b2ae35);
  return (h ^ (h >>> 16)) >>> 0;
}

/**
 * The prompts of a session: those due, most overdue first; with `ahead`, those not yet due, soonest
 * first. Ties are mixed by a hash of id and day, so the order is steady within a day.
 */
export function sessionOrder<T extends MemorySchedule & { id: string; state: MemoryState; origin: MemoryOrigin; accepted_at?: string | null }>(
  prompts: readonly T[],
  today: MemoryDay,
  opts: { limit?: number; ahead?: boolean } = {},
): T[] {
  const { limit = MEMORY_SESSION_SIZE, ahead = false } = opts;
  return prompts
    .filter((p) => isReviewable(p) && p.due_on <= today !== ahead)
    .map((p) => ({ p, tie: hash(p.id + today) }))
    .sort((a, b) => {
      if (a.p.due_on !== b.p.due_on) return a.p.due_on < b.p.due_on ? -1 : 1;
      return a.tie - b.tie || (a.p.id < b.p.id ? -1 : 1);
    })
    .slice(0, Math.max(0, limit))
    .map(({ p }) => p);
}
