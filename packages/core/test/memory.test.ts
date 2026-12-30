import { test } from "node:test";
import assert from "node:assert/strict";
import {
  MEMORY_LADDER_DAYS,
  MEMORY_MAX_LEVEL,
  MEMORY_SESSION_SIZE,
  addDays,
  daysBetween,
  gradeSchedule,
  isDue,
  isMemoryDay,
  isReviewable,
  newSchedule,
  sessionOrder,
  studyDay,
  type MemoryGrade,
  type MemoryOrigin,
  type MemorySchedule,
  type MemoryState,
} from "../src/memory.ts";

const at = (level: number, anchor_on: string, reviews = 3, lapses = 1): MemorySchedule => ({
  level,
  anchor_on,
  due_on: addDays(anchor_on, MEMORY_LADDER_DAYS[level]!),
  reviews,
  lapses,
});

test("the worked table of the spec, row by row", () => {
  const rows: [day: string, grade: MemoryGrade, level: number, due: string, counted: boolean][] = [
    ["2027-01-04", "remembered", 0, "2027-01-05", false],
    ["2027-01-05", "remembered", 1, "2027-01-10", true],
    ["2027-01-10", "remembered", 2, "2027-01-24", true],
    ["2027-01-27", "remembered", 3, "2027-02-26", true],
    ["2027-02-26", "forgotten", 2, "2027-03-12", true],
    ["2027-02-26", "remembered", 2, "2027-03-12", false],
    ["2027-03-02", "remembered", 2, "2027-03-12", false],
    ["2027-03-06", "remembered", 3, "2027-04-05", true],
    ["2027-03-08", "forgotten", 2, "2027-03-22", true],
  ];
  let s = newSchedule("2027-01-04");
  for (const [day, grade, level, due, counted] of rows) {
    const out = gradeSchedule(s, grade, day);
    assert.deepEqual([out.next.level, out.next.due_on, out.counted, out.reason], [level, due, counted, counted ? "graded" : "too_soon"], `${day} ${grade}`);
    s = out.next;
  }
  assert.deepEqual(s, { level: 2, due_on: "2027-03-22", anchor_on: "2027-03-08", reviews: 6, lapses: 2 });
});

test("newSchedule: level 0, first due the next day", () => {
  assert.deepEqual(newSchedule("2027-12-31"), { level: 0, due_on: "2028-01-01", anchor_on: "2027-12-31", reviews: 0, lapses: 0 });
});

test("R1: nothing counts on the anchor day, or before it when the clock went back", () => {
  const s = at(2, "2027-01-10");
  for (const day of ["2027-01-10", "2027-01-09"])
    for (const grade of ["remembered", "forgotten"] as const) assert.deepEqual(gradeSchedule(s, grade, day), { next: s, counted: false, reason: "too_soon" });
});

test("R2: forgetting drops one step, early, on time or late", () => {
  const s = at(3, "2027-01-10");
  for (const day of ["2027-01-11", s.due_on, "2027-06-01"])
    assert.deepEqual(gradeSchedule(s, "forgotten", day), {
      next: { level: 2, due_on: addDays(day, 14), anchor_on: day, reviews: 4, lapses: 2 },
      counted: true,
      reason: "graded",
    });
});

test("R3 and R4: remembering counts from half of the wait on, and a late review earns no bonus", () => {
  // Five days: two are less than half, three are more.
  const five = at(1, "2027-01-10");
  assert.deepEqual(gradeSchedule(five, "remembered", "2027-01-12"), { next: five, counted: false, reason: "too_soon" });
  assert.equal(gradeSchedule(five, "remembered", "2027-01-13").next.level, 2);
  // Fourteen days: exactly half is enough.
  const fourteen = at(2, "2027-01-10");
  assert.equal(gradeSchedule(fourteen, "remembered", "2027-01-16").counted, false);
  assert.equal(gradeSchedule(fourteen, "remembered", "2027-01-17").counted, true);
  assert.deepEqual(gradeSchedule(fourteen, "remembered", "2027-09-01").next, { level: 3, due_on: "2027-10-01", anchor_on: "2027-09-01", reviews: 4, lapses: 1 });
});

test("the top of the ladder stays at a year, the bottom at a day, and the input is not changed", () => {
  const top = at(MEMORY_MAX_LEVEL, "2027-01-10");
  const copy = { ...top };
  assert.deepEqual(gradeSchedule(top, "remembered", "2028-01-10").next, { level: 7, due_on: "2029-01-09", anchor_on: "2028-01-10", reviews: 4, lapses: 1 });
  assert.deepEqual(top, copy);
  const bottom = gradeSchedule(at(0, "2027-01-10"), "forgotten", "2027-01-11");
  assert.equal(bottom.next.level, 0);
  assert.equal(bottom.next.due_on, "2027-01-12");
  assert.equal(MEMORY_LADDER_DAYS.length, MEMORY_MAX_LEVEL + 1);
});

test("studyDay turns at 04:00 local time, whatever the offset", () => {
  // Minutes as getTimezoneOffset gives them: 13 hours ahead of UTC, UTC, 8 hours behind.
  for (const offset of [-780, 0, 480]) {
    const local = (time: string) => new Date(Date.parse(`${time}Z`) + offset * 60_000);
    assert.equal(studyDay(local("2027-01-05T03:59:59"), offset), "2027-01-04");
    assert.equal(studyDay(local("2027-01-05T04:00:00"), offset), "2027-01-05");
    assert.equal(studyDay(local("2027-01-05T23:59:00"), offset), "2027-01-05");
  }
  const now = new Date();
  assert.equal(studyDay(now), studyDay(now, now.getTimezoneOffset()));
});

test("studyDay across a daylight saving change (Edinburgh, 28 March 2027, 01:00 UTC)", () => {
  assert.equal(studyDay(new Date("2027-03-28T00:59:00Z"), 0), "2027-03-27");
  assert.equal(studyDay(new Date("2027-03-28T02:59:00Z"), -60), "2027-03-27"); // 03:59 local
  assert.equal(studyDay(new Date("2027-03-28T03:00:00Z"), -60), "2027-03-28"); // 04:00 local
});

test("addDays and daysBetween cross months, years and a leap day", () => {
  assert.equal(addDays("2027-01-31", 1), "2027-02-01");
  assert.equal(addDays("2027-12-31", 1), "2028-01-01");
  assert.equal(addDays("2028-02-28", 1), "2028-02-29");
  assert.equal(addDays("2028-02-29", 1), "2028-03-01");
  assert.equal(addDays("2028-02-29", 365), "2029-02-28");
  assert.equal(addDays("2027-01-01", -1), "2026-12-31");
  assert.equal(daysBetween("2028-02-28", "2028-03-01"), 2);
  assert.equal(daysBetween("2027-03-27", "2027-03-29"), 2);
  assert.equal(daysBetween("2027-01-05", "2027-01-05"), 0);
  assert.equal(daysBetween("2027-01-05", "2027-01-02"), -3);
});

test("isMemoryDay takes real dates only", () => {
  for (const day of ["2027-01-05", "2028-02-29"]) assert.equal(isMemoryDay(day), true, day);
  for (const day of ["2027-02-29", "2027-02-30", "2027-13-01", "2027-1-5", "2027-01-05T00:00:00Z", "", null, 20270105]) assert.equal(isMemoryDay(day), false, String(day));
});

const prompt = (id: string, due_on: string, state: MemoryState = "active", origin: MemoryOrigin = "owner", accepted_at: string | null = null) => ({
  ...newSchedule("2027-01-01"),
  id,
  due_on,
  state,
  origin,
  accepted_at,
});

test("isReviewable and isDue: a paused prompt or an unaccepted draft never comes up", () => {
  const day = "2027-01-05";
  assert.equal(isReviewable({ state: "active", origin: "owner" }), true);
  assert.equal(isReviewable({ state: "paused", origin: "owner" }), false);
  assert.equal(isReviewable({ state: "draft", origin: "agent_draft" }), false);
  assert.equal(isReviewable({ state: "active", origin: "agent_draft" }), false);
  assert.equal(isReviewable({ state: "active", origin: "agent_draft", accepted_at: "2027-01-02T10:00:00Z" }), true);
  assert.equal(isReviewable({ state: "draft", origin: "agent_draft", accepted_at: "2027-01-02T10:00:00Z" }), false);
  assert.equal(isDue(prompt("a", "2027-01-05"), day), true);
  assert.equal(isDue(prompt("a", "2027-01-06"), day), false);
  assert.equal(isDue(prompt("a", "2027-01-05", "paused"), day), false);
});

test("sessionOrder: most overdue first, ties steady within a day and mixed on another", () => {
  const today = "2027-02-01";
  const ties = Array.from({ length: 12 }, (_, i) => prompt(`tie-${String(i).padStart(4, "0")}`, "2027-01-20"));
  const all = [prompt("later-one", "2027-02-02"), prompt("today-one", today), ...ties, prompt("oldest-one", "2027-01-03"), prompt("paused-one", "2027-01-02", "paused")];
  const ids = (day: string, list = all) => sessionOrder(list, day).map((p) => p.id);
  const order = ids(today);
  assert.equal(order.length, 14);
  assert.equal(order[0], "oldest-one");
  assert.equal(order.at(-1), "today-one");
  assert.deepEqual(ids(today, [...all].reverse()), order);
  const tied = (day: string) => ids(day).filter((id) => id.startsWith("tie-"));
  assert.notDeepEqual(tied(today), ties.map((p) => p.id));
  assert.notDeepEqual(tied("2027-02-02"), tied(today));
});

test("sessionOrder: the limit, and a session ahead", () => {
  const today = "2027-02-01";
  const due = Array.from({ length: 30 }, (_, i) => prompt(`due-${i}`, addDays("2027-01-01", i)));
  assert.equal(sessionOrder(due, today).length, MEMORY_SESSION_SIZE);
  assert.deepEqual(sessionOrder(due, today, { limit: 2 }).map((p) => p.id), ["due-0", "due-1"]);
  assert.equal(sessionOrder(due, today, { limit: Infinity }).length, 30);
  const ahead = [prompt("far", "2027-05-01"), prompt("near", "2027-02-02"), prompt("paused", "2027-02-02", "paused"), ...due];
  assert.deepEqual(sessionOrder(ahead, today, { ahead: true }).map((p) => p.id), ["near", "far"]);
  assert.deepEqual(sessionOrder([], today), []);
});
