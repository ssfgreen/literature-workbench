// The Learn view's data: the course (public/learn/course.json), the owner's notes on each lesson step
// (the database through /api/learn-notes, with a copy in this browser so nothing typed is lost), and
// the request for a model's review of those notes (/api/note-review).
import { useCallback, useEffect, useRef, useState } from "react";
import type { Anchor } from "./learnAnchors.ts";
import { syncPasscodeHeaders } from "./syncAuth.ts";

/** The colour of the tag a move asks you to mark with: the same eight as everywhere else (core PALETTE). */
export type Lens = "purple" | "yellow" | "blue" | "orange" | "green" | "red" | "magenta" | "grey";

/** One of the seven reading moves, the same for every paper. */
export interface Move {
  id: string;
  title: string;
  lens: Lens;
  /** A second tag the move also reads, if any. */
  also?: Lens[];
  minutes: number;
  question: string;
  how: string;
}

export interface LessonStep {
  id: string;
  /** Guided lessons: what to read, in words. */
  read?: string;
  look_for?: string[];
  write: string;
  passages: Anchor[];
  /** A worked note to compare with, offered after the owner has written their own. */
  example?: string;
  /** What matters at this step, for the reviewer. Not shown. */
  key_points: string[];
}

export interface Lesson {
  id: string;
  mode: "guided" | "solo";
  label: string;
  title: string;
  authors: string;
  citation: string;
  year: number;
  venue: string;
  doi: string;
  kind: string;
  intro: string;
  steps: LessonStep[];
}

export interface Course {
  id: string;
  title: string;
  summary: string;
  method: Move[];
  note_guide: string[];
  lessons: Lesson[];
}

export async function loadCourse(): Promise<Course> {
  const res = await fetch("/learn/course.json");
  if (!res.ok) throw new Error(`The lessons could not be loaded (HTTP ${res.status}).`);
  return (await res.json()) as Course;
}

// ---------------------------------------------------------------------------------------------
// The reviewer's feedback
// ---------------------------------------------------------------------------------------------

export type Verdict = "on_track" | "partly" | "needs_work" | "empty";
export interface StepFeedback {
  step_id: string;
  verdict: Verdict;
  got_right: string[];
  misreadings: Array<{ in_your_note: string; paper_says: string; page: string }>;
  missed: string[];
  clarity: string[];
  question: string;
  /** The reviewer's closing view (of this step, or of the whole paper when reviewed together). */
  overall?: string;
  /** The note this feedback was given on, to tell when it has changed since. */
  on_note?: string;
}

export interface ReviewStepInput {
  id: string;
  title: string;
  question: string;
  prompt: string;
  note: string;
  key_points: string[];
  passages: Array<{ page: number; label?: string; text: string }>;
}

export type ReviewResult =
  | { kind: "ok"; steps: StepFeedback[]; overall: string }
  | { kind: "unconfigured" }
  | { kind: "passcode" }
  | { kind: "error"; error: string };

export async function requestReview(
  mode: "step" | "lesson",
  paper: Pick<Lesson, "title" | "authors" | "citation" | "kind">,
  steps: ReviewStepInput[],
  passcode?: string
): Promise<ReviewResult> {
  try {
    const res = await fetch("/api/note-review", {
      method: "POST",
      headers: { "Content-Type": "application/json", ...syncPasscodeHeaders(passcode) },
      body: JSON.stringify({ mode, paper, steps }),
    });
    const data = await res.json().catch(() => null);
    if (res.status === 401) return { kind: "passcode" };
    if (!res.ok || !data?.ok) return { kind: "error", error: String(data?.error ?? `The review failed (HTTP ${res.status}).`) };
    if (data.configured === false) return { kind: "unconfigured" };
    const overall = String(data.review?.overall ?? "");
    return { kind: "ok", steps: Array.isArray(data.review?.steps) ? data.review.steps : [], overall };
  } catch (err) {
    return { kind: "error", error: err instanceof Error ? err.message : String(err) };
  }
}

/** Whether a reviewer is set up on this deployment (null: could not be asked, as in local dev). */
export async function reviewConfigured(): Promise<boolean | null> {
  try {
    const res = await fetch("/api/note-review");
    const data = await res.json();
    return res.ok && typeof data?.configured === "boolean" ? data.configured : null;
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------------------------------------
// Where the paper's PDF is
// ---------------------------------------------------------------------------------------------

export type PdfSource =
  | { state: "loading" }
  | { state: "ready"; url: string; zoteroItemKey: string | null }
  | { state: "missing"; reason: string; zoteroItemKey: string | null };

export async function findLessonPdf(lesson: Pick<Lesson, "doi" | "title"> & { zoteroItemKey?: string | null; author?: string | null; year?: number | null }): Promise<PdfSource> {
  // Where the PDF is does not change between visits, so the answer is remembered: a lesson opened
  // before starts loading its PDF at once instead of searching the Zotero library again.
  const remembered = lesson.doi ? readPdfPlace(lesson.doi) : null;
  if (remembered) return { state: "ready", url: `/api/zotero-pdf?key=${encodeURIComponent(remembered.pdf)}`, zoteroItemKey: remembered.item };
  const more = Object.entries({ author: lesson.author, year: lesson.year, item: lesson.zoteroItemKey })
    .map(([k, v]) => (v ? `&${k}=${encodeURIComponent(v)}` : ""))
    .join("");
  try {
    const res = await fetch(`/api/zotero-pdf?doi=${encodeURIComponent(lesson.doi)}&title=${encodeURIComponent(lesson.title)}${more}`);
    const data = await res.json().catch(() => null);
    if (!res.ok || !data?.ok) return { state: "missing", reason: String(data?.error ?? `Zotero could not be asked for the PDF (HTTP ${res.status}).`), zoteroItemKey: null };
    if (data.configured === false) return { state: "missing", reason: "This deployment has no Zotero API key, so the PDF cannot be fetched.", zoteroItemKey: null };
    const zoteroItemKey: string | null = data.zoteroItemKey ?? null;
    if (!data.found) return { state: "missing", reason: "This paper is not in your Zotero library yet. Add it there with its PDF and reload.", zoteroItemKey };
    if (!data.zoteroPdfKey) return { state: "missing", reason: "The paper is in your Zotero library but has no PDF attached.", zoteroItemKey };
    if (!data.pdfSyncedToCloud) return { state: "missing", reason: "The PDF is attached in Zotero but its file has not synced to Zotero's storage yet. Sync Zotero on your computer and reload.", zoteroItemKey };
    if (lesson.doi) writePdfPlace(lesson.doi, { pdf: data.zoteroPdfKey, item: zoteroItemKey });
    return { state: "ready", url: `/api/zotero-pdf?key=${encodeURIComponent(data.zoteroPdfKey)}`, zoteroItemKey };
  } catch (err) {
    return { state: "missing", reason: err instanceof Error ? err.message : String(err), zoteroItemKey: null };
  }
}

const pdfPlaceKey = (doi: string) => `lit_learn_pdf_v1:${doi.toLowerCase()}`;
const ZOTERO_KEY = /^[A-Z0-9]{8}$/;
function readPdfPlace(doi: string): { pdf: string; item: string | null } | null {
  try {
    const v = JSON.parse(localStorage.getItem(pdfPlaceKey(doi)) || "null");
    return v && ZOTERO_KEY.test(v.pdf) && (v.item === null || ZOTERO_KEY.test(v.item)) ? { pdf: v.pdf, item: v.item } : null;
  } catch {
    return null;
  }
}
function writePdfPlace(doi: string, place: { pdf: string; item: string | null }): void {
  try {
    localStorage.setItem(pdfPlaceKey(doi), JSON.stringify(place));
  } catch {
    // Private browsing: looked up again next time.
  }
}
/** Forget where a lesson's PDF was (it would not open: the attachment may have been replaced in Zotero). */
export function forgetLessonPdf(doi: string): void {
  try {
    localStorage.removeItem(pdfPlaceKey(doi));
  } catch {
    // nothing kept
  }
}

// ---------------------------------------------------------------------------------------------
// Notes
// ---------------------------------------------------------------------------------------------

/** The server keeps up to this many characters of one step's note. */
export const MAX_LEARN_NOTE = 8000;
const SAVE_AFTER_MS = 900;
const localKey = (lessonId: string) => `lit_learn_notes_v1:${lessonId}`;

export interface StepState {
  note: string;
  feedback: StepFeedback | null;
}
interface LocalStep extends StepState {
  /** Changed here and not yet confirmed by the database. */
  dirtyNote?: boolean;
  dirtyFeedback?: boolean;
}
type LocalNotes = Record<string, LocalStep>;

function readLocal(lessonId: string): LocalNotes {
  try {
    const v = JSON.parse(localStorage.getItem(localKey(lessonId)) || "{}");
    return v && typeof v === "object" ? (v as LocalNotes) : {};
  } catch {
    return {};
  }
}
function writeLocal(lessonId: string, notes: LocalNotes): void {
  try {
    localStorage.setItem(localKey(lessonId), JSON.stringify(notes));
  } catch {
    // Storage full or off: the notes stay on screen and in the database.
  }
}

/** How many steps of a lesson have a note in this browser (for the course page before the database answers). */
export function localWrittenCount(lessonId: string): number {
  return Object.values(readLocal(lessonId)).filter((s) => s.note?.trim()).length;
}

export async function loadLessonProgress(): Promise<Map<string, number> | null> {
  try {
    const res = await fetch("/api/learn-notes");
    const data = await res.json();
    if (!res.ok || !data?.ok || data.configured === false || !Array.isArray(data.lessons)) return null;
    return new Map(data.lessons.map((l: { lesson_id: string; written: number }) => [l.lesson_id, Number(l.written) || 0]));
  } catch {
    return null;
  }
}

export interface LessonNotes {
  /** "browser": no database on this deployment (or it could not be reached), so notes stay in this browser. */
  mode: "loading" | "database" | "browser";
  steps: Record<string, StepState>;
  saving: boolean;
  /** Something typed has not reached the database yet. */
  unsaved: boolean;
  error?: string;
  needPasscode: boolean;
  setNote: (stepId: string, note: string) => void;
  setFeedback: (feedback: StepFeedback[]) => void;
  submitPasscode: (passcode: string) => void;
  /** Send what is waiting now (before leaving a step or the page). */
  flush: () => void;
}

/**
 * One lesson's notes. Every change is written to this browser at once and to the database a moment
 * after typing stops. `zoteroItemKey` (when the paper's Zotero item is known) is saved with the notes
 * so that `lit zotero push-notes` knows which item to put them under.
 */
export function useLessonNotes(lesson: Lesson, headings: Record<string, string>, zoteroItemKey: string | null): LessonNotes {
  const lessonId = lesson.id;
  const [local, setLocal] = useState<LocalNotes>(() => readLocal(lessonId));
  const [mode, setMode] = useState<LessonNotes["mode"]>("loading");
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | undefined>();
  const [needPasscode, setNeedPasscode] = useState(false);
  const localRef = useRef(local);
  const modeRef = useRef(mode);
  modeRef.current = mode;
  const timer = useRef<number | undefined>(undefined);
  const inFlight = useRef(false);
  const again = useRef(false);
  const ctx = useRef({ lesson, headings, zoteroItemKey });
  ctx.current = { lesson, headings, zoteroItemKey };

  const commit = useCallback(
    (next: LocalNotes) => {
      localRef.current = next;
      writeLocal(lessonId, next);
      setLocal(next);
    },
    [lessonId]
  );

  const send = useCallback(
    async (passcode?: string) => {
      window.clearTimeout(timer.current);
      if (modeRef.current !== "database") return;
      if (inFlight.current) {
        again.current = true;
        return;
      }
      const { lesson: l, headings: h, zoteroItemKey: key } = ctx.current;
      const sent = localRef.current;
      const steps = l.steps
        .map((s, position) => ({ s, position, st: sent[s.id] }))
        .filter(({ st }) => st && (st.dirtyNote || st.dirtyFeedback))
        .map(({ s, position, st }) => ({
          step_id: s.id,
          position,
          heading: h[s.id] ?? s.id,
          ...(st!.dirtyNote ? { note: st!.note.slice(0, MAX_LEARN_NOTE) } : {}),
          ...(st!.dirtyFeedback ? { feedback: st!.feedback } : {}),
        }));
      if (!steps.length) return;
      inFlight.current = true;
      setSaving(true);
      try {
        const res = await fetch("/api/learn-notes", {
          method: "POST",
          headers: { "Content-Type": "application/json", ...syncPasscodeHeaders(passcode) },
          body: JSON.stringify({ lesson: l.id, zotero_item_key: key, citation: `${l.citation}. ${l.title}`.slice(0, 200), steps }),
        });
        const data = await res.json().catch(() => null);
        if (res.status === 401) {
          setNeedPasscode(true);
          setError(undefined);
        } else if (!res.ok || !data?.ok) {
          setError(`Notes not saved: ${String(data?.error ?? `HTTP ${res.status}`)}`);
        } else {
          setNeedPasscode(false);
          setError(undefined);
          // Only what was sent is confirmed: anything typed since stays marked as waiting.
          const now = { ...localRef.current };
          for (const step of steps) {
            const cur = now[step.step_id];
            const was = sent[step.step_id];
            if (!cur || !was) continue;
            now[step.step_id] = {
              ...cur,
              dirtyNote: cur.dirtyNote && cur.note !== was.note,
              dirtyFeedback: cur.dirtyFeedback && cur.feedback !== was.feedback,
            };
          }
          commit(now);
        }
      } catch (err) {
        setError(`Notes not saved: ${err instanceof Error ? err.message : String(err)}`);
      } finally {
        inFlight.current = false;
        setSaving(false);
        if (again.current) {
          again.current = false;
          void send();
        }
      }
    },
    [commit]
  );

  // Load: the database's notes, under anything changed in this browser and not yet confirmed.
  useEffect(() => {
    let live = true;
    const mine = readLocal(lessonId);
    localRef.current = mine;
    setLocal(mine);
    setMode("loading");
    setError(undefined);
    setNeedPasscode(false);
    (async () => {
      try {
        const res = await fetch(`/api/learn-notes?lesson=${encodeURIComponent(lessonId)}`);
        const data = await res.json();
        if (!live) return;
        if (!res.ok || !data?.ok || data.configured === false) {
          setMode("browser");
          return;
        }
        const merged: LocalNotes = {};
        for (const row of Array.isArray(data.notes) ? data.notes : []) merged[row.step_id] = { note: row.note ?? "", feedback: row.feedback ?? null };
        for (const [id, st] of Object.entries(localRef.current)) {
          const server = merged[id];
          // A note typed here before a database existed counts as waiting too.
          const dirtyNote = st.dirtyNote || (!server && !!st.note?.trim());
          const dirtyFeedback = st.dirtyFeedback || (!server && !!st.feedback);
          if (!server || dirtyNote || dirtyFeedback) {
            merged[id] = {
              note: dirtyNote ? st.note : (server?.note ?? ""),
              feedback: dirtyFeedback ? st.feedback : (server?.feedback ?? null),
              dirtyNote,
              dirtyFeedback,
            };
          }
        }
        commit(merged);
        modeRef.current = "database";
        setMode("database");
        void send();
      } catch {
        if (live) setMode("browser");
      }
    })();
    return () => {
      live = false;
      window.clearTimeout(timer.current);
    };
  }, [lessonId, commit, send]);

  // The Zotero item is found a moment after the notes load: notes saved before then are sent once
  // more so that the database knows where they belong.
  const keyRef = useRef<string | null>(null);
  useEffect(() => {
    if (!zoteroItemKey || keyRef.current === zoteroItemKey || mode !== "database") return;
    keyRef.current = zoteroItemKey;
    const next = { ...localRef.current };
    let any = false;
    for (const [id, st] of Object.entries(next)) {
      if (st.note?.trim()) {
        next[id] = { ...st, dirtyNote: true };
        any = true;
      }
    }
    if (any) {
      commit(next);
      void send();
    }
  }, [zoteroItemKey, mode, commit, send]);

  const schedule = useCallback(() => {
    window.clearTimeout(timer.current);
    timer.current = window.setTimeout(() => void send(), SAVE_AFTER_MS);
  }, [send]);

  const setNote = useCallback(
    (stepId: string, note: string) => {
      const cur = localRef.current[stepId] ?? { note: "", feedback: null };
      if (cur.note === note) return;
      commit({ ...localRef.current, [stepId]: { ...cur, note, dirtyNote: true } });
      schedule();
    },
    [commit, schedule]
  );

  const setFeedback = useCallback(
    (feedback: StepFeedback[]) => {
      const next = { ...localRef.current };
      for (const f of feedback) {
        const cur = next[f.step_id] ?? { note: "", feedback: null };
        next[f.step_id] = { ...cur, feedback: f, dirtyFeedback: true };
      }
      commit(next);
      void send();
    },
    [commit, send]
  );

  const flush = useCallback(() => void send(), [send]);
  const submitPasscode = useCallback((passcode: string) => void send(passcode), [send]);

  const steps: Record<string, StepState> = {};
  let unsaved = false;
  for (const [id, st] of Object.entries(local)) {
    steps[id] = { note: st.note ?? "", feedback: st.feedback ?? null };
    if (st.dirtyNote || st.dirtyFeedback) unsaved = true;
  }
  return { mode, steps, saving, unsaved: mode === "database" && unsaved, error, needPasscode, setNote, setFeedback, submitPasscode, flush };
}
