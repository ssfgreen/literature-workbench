// A review session as a value: what is still to ask, what was answered first, and the one step that can
// be taken back. Pure, so that `npm test` can run it. The prompts themselves are never copied in: they
// are looked up at every draw, so one that is deleted, paused or graded on another device while the
// session is open simply drops out of it.
import { isReviewable, sessionOrder, type MemoryDay, type MemoryGrade } from "@lit-workbench/core/memory";
import type { MemoryPrompt } from "../../utils/memoryTypes";

/** A forgotten prompt comes round again this many places later. */
export const REPEAT_AFTER = 3;

export interface Session {
  day: MemoryDay;
  ahead: boolean;
  /** The ids still to ask, the current one first. */
  queue: readonly string[];
  /** The first answer given to each prompt; the repeats are not counted. */
  first: Readonly<Record<string, MemoryGrade>>;
  /** Goes up by one with every grade, so a prompt that comes straight round again is a new card. */
  turn: number;
  /** The card (cardKey) whose answer is shown. */
  shown: string | null;
  last: Last | null;
}

/** The line above the card, and what Undo would take back. */
export type Last = { text: string } & ({ kind: "grade"; before: Session } | { kind: "pause"; id: string } | { kind: "note" });

/** The due prompts, or the ones to come when nothing is due. */
export function startSession(prompts: readonly MemoryPrompt[], day: MemoryDay): Session {
  const due = sessionOrder(prompts, day);
  const queue = due.length ? due : sessionOrder(prompts, day, { ahead: true });
  return { day, ahead: due.length === 0, queue: queue.map((p) => p.id), first: {}, turn: 0, shown: null, last: null };
}

export interface Standing {
  /** What is left to ask, the current card first. */
  left: MemoryPrompt[];
  /** "4 of 12": the place of the current card among the session's prompts. */
  place: number;
  total: number;
  /** Prompts that are finished with. */
  done: number;
}

export function standing(s: Session, prompts: readonly MemoryPrompt[], today: MemoryDay): Standing {
  const byId = new Map(prompts.map((p) => [p.id, p]));
  const left = s.queue
    .map((id) => byId.get(id))
    // One not yet answered here and no longer due was graded on another device.
    .filter((p): p is MemoryPrompt => p !== undefined && isReviewable(p) && (s.ahead || p.id in s.first || p.due_on <= today));
  const answered = Object.keys(s.first).length;
  const fresh = left.filter((p) => !(p.id in s.first)).length;
  const total = answered + fresh;
  return { left, total, done: total - left.length, place: Math.min(total, answered + (left[0] && left[0].id in s.first ? 0 : 1)) };
}

export const cardKey = (s: Session, id: string): string => `${s.turn}:${id}`;

/** The session after the current card is graded. A forgotten one is put back, three places on or last. */
export function gradeCard(s: Session, left: readonly MemoryPrompt[], grade: MemoryGrade, text: string): Session {
  const [current, ...rest] = left.map((p) => p.id);
  const queue = grade === "forgotten" ? [...rest.slice(0, REPEAT_AFTER), current, ...rest.slice(REPEAT_AFTER)] : rest;
  return {
    ...s,
    queue,
    first: current in s.first ? s.first : { ...s.first, [current]: grade },
    turn: s.turn + 1,
    shown: null,
    // Undo goes back to the whole session as it was, so the repeat goes with the grade.
    last: { kind: "grade", text, before: { ...s, last: null } },
  };
}
