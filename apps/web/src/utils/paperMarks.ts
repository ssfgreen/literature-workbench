// The owner's own highlights and comments on a paper's text, made in the paper reader and in focus
// mode. A mark is a quotation from one page, a colour (the abstract highlights' palette) and an
// optional comment. Marks are kept in the browser and, when the database is set up, in
// /api/paper-marks; a change that could not be sent (no passcode yet, offline) is sent later.
import { useCallback, useEffect, useRef, useState } from "react";
import { syncPasscodeHeaders } from "./syncAuth.ts";

export interface PaperMark {
  id: string;
  page: number;
  quote: string;
  color: string;
  comment: string;
}

export interface MarkRange {
  id: string;
  from: number;
  to: number;
}

const squash = (s: string) => s.replace(/\s+/g, " ").trim();

/**
 * Where the page's marks sit in one block of its text. A mark belongs to the first block that holds
 * its quotation, so `claimed` carries the marks already placed from one block to the next.
 */
export function markRanges(
  text: string,
  page: number,
  marks: readonly PaperMark[],
  claimed: Set<string>,
): MarkRange[] {
  const out: MarkRange[] = [];
  for (const m of marks) {
    if (m.page !== page || claimed.has(m.id)) continue;
    const found = findQuote(text, m.quote);
    if (!found) continue;
    claimed.add(m.id);
    out.push({ id: m.id, ...found });
  }
  return out.sort((a, b) => a.from - b.from);
}

/**
 * Where a quotation sits in `text`, whatever white space either has: a quote taken from the PDF's text
 * is found in the Markdown text, where a line break or a double space may stand for a space.
 */
export function findQuote(text: string, quote: string): { from: number; to: number } | null {
  const q = squash(quote);
  if (!q) return null;
  const exact = text.indexOf(q);
  if (exact >= 0) return { from: exact, to: exact + q.length };
  // The text with its white space squashed, and where each of its characters came from.
  let flat = "";
  const at: number[] = [];
  for (let i = 0; i < text.length; i++) {
    if (/\s/.test(text[i])) {
      if (flat && flat[flat.length - 1] !== " ") {
        flat += " ";
        at.push(i);
      }
    } else {
      flat += text[i];
      at.push(i);
    }
  }
  const i = flat.indexOf(q);
  if (i < 0) return null;
  return { from: at[i], to: at[i + q.length - 1] + 1 };
}

/** A run of text cut where marks start and end: `own` lists the marks that cover each piece. */
export function splitByMarks<T extends { text: string }>(
  segments: readonly T[],
  ranges: readonly MarkRange[],
): Array<T & { own: string[] }> {
  const out: Array<T & { own: string[] }> = [];
  let at = 0;
  for (const s of segments) {
    const end = at + s.text.length;
    const cuts = new Set<number>([at, end]);
    for (const r of ranges) {
      if (r.from > at && r.from < end) cuts.add(r.from);
      if (r.to > at && r.to < end) cuts.add(r.to);
    }
    const points = [...cuts].sort((a, b) => a - b);
    for (let i = 0; i + 1 < points.length; i++) {
      const [a, b] = [points[i], points[i + 1]];
      out.push({
        ...s,
        text: s.text.slice(a - at, b - at),
        own: ranges.filter((r) => r.from <= a && r.to >= b).map((r) => r.id),
      });
    }
    at = end;
  }
  return out;
}

interface Stored {
  marks: PaperMark[];
  /** Changes not yet in the database: ids to save and ids to remove. */
  save: string[];
  remove: string[];
}

const KEY = (work: string) => `lit_paper_marks_v1:${work}`;

function readLocal(work: string): Stored {
  try {
    const v = JSON.parse(localStorage.getItem(KEY(work)) ?? "null");
    if (v && Array.isArray(v.marks))
      return { marks: v.marks, save: v.save ?? [], remove: v.remove ?? [] };
  } catch {
    // Unreadable or no storage: start empty.
  }
  return { marks: [], save: [], remove: [] };
}

function writeLocal(work: string, s: Stored): void {
  try {
    localStorage.setItem(KEY(work), JSON.stringify(s));
  } catch {
    // Storage full or blocked: the marks live for this visit only.
  }
}

/** Takes what is kept here for a work, its changes still to send included, along to the id it has now. */
export function moveLocalMarks(from: string, to: string): void {
  if (from === to) return;
  const old = readLocal(from);
  if (old.save.length || old.remove.length) {
    const now = readLocal(to);
    const waiting = old.marks.filter((m) => old.save.includes(m.id));
    writeLocal(to, {
      marks: [...now.marks.filter((m) => !old.save.includes(m.id) && !old.remove.includes(m.id)), ...waiting],
      save: [...new Set([...now.save, ...old.save])],
      remove: [...new Set([...now.remove, ...old.remove])],
    });
  }
  try {
    localStorage.removeItem(KEY(from));
  } catch {
    // No storage: nothing was kept.
  }
}

/**
 * Sends what waits under the id of a screening record or of a cited paper: once the paper is in the library
 * nothing opens it under that id again. The server keeps the marks under the paper's id of now.
 */
export async function sendStranded(except: string | null): Promise<void> {
  let works: string[] = [];
  try {
    works = Object.keys(localStorage).filter((k) => k.startsWith(KEY("scr-"))).map((k) => k.slice(KEY("").length));
  } catch {
    // No storage: nothing waits.
  }
  for (const work of works) {
    const was = readLocal(work);
    if (work === except || (!was.save.length && !was.remove.length)) continue;
    try {
      const res = await fetch("/api/paper-marks", {
        method: "POST",
        headers: { "Content-Type": "application/json", ...syncPasscodeHeaders() },
        body: JSON.stringify({ work, save: was.marks.filter((m) => was.save.includes(m.id)), remove: was.remove }),
      });
      if (!res.ok) return;
      // What was changed here meanwhile stays waiting.
      const now = readLocal(work);
      const same = (id: string) => JSON.stringify(now.marks.find((m) => m.id === id)) === JSON.stringify(was.marks.find((m) => m.id === id));
      writeLocal(work, { marks: now.marks, save: now.save.filter((id) => !was.save.includes(id) || !same(id)), remove: now.remove.filter((id) => !was.remove.includes(id)) });
    } catch {
      return;
    }
  }
}
let strandedSent = false;

/** What the database holds, with the changes still to send laid over it. */
export function mergeMarks(
  server: readonly PaperMark[],
  local: Stored,
): PaperMark[] {
  const byId = new Map(server.map((m) => [m.id, m]));
  for (const id of local.remove) byId.delete(id);
  for (const id of local.save) {
    const m = local.marks.find((x) => x.id === id);
    if (m) byId.set(id, m);
  }
  return [...byId.values()];
}

export type MarksSaved = "browser" | "database" | "passcode" | "error";

export interface PaperMarks {
  /** The work the marks are kept under; null when there is none. */
  work: string | null;
  marks: PaperMark[];
  /** Where the marks are kept: "passcode" when the database wants the sync passcode first. */
  saved: MarksSaved;
  add: (page: number, quote: string, color: string) => string;
  update: (
    id: string,
    patch: Partial<Pick<PaperMark, "color" | "comment">>,
  ) => void;
  remove: (id: string) => void;
  submitPasscode: (passcode: string) => void;
}

const newId = () =>
  `m${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`;

export function usePaperMarks(work: string | null): PaperMarks {
  const [state, setState] = useState<Stored>({
    marks: [],
    save: [],
    remove: [],
  });
  const [saved, setSaved] = useState<MarksSaved>("browser");
  const ref = useRef(state);
  const configured = useRef(false);
  const busy = useRef(false);

  const put = useCallback(
    (next: Stored) => {
      ref.current = next;
      setState(next);
      if (work) writeLocal(work, next);
    },
    [work],
  );

  const send = useCallback(
    async (passcode?: string) => {
      if (!work || !configured.current || busy.current) return;
      const { save, remove, marks } = ref.current;
      if (!save.length && !remove.length) return;
      busy.current = true;
      let sent = false;
      try {
        const res = await fetch("/api/paper-marks", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            ...syncPasscodeHeaders(passcode),
          },
          body: JSON.stringify({
            work,
            save: marks.filter((m) => save.includes(m.id)),
            remove,
          }),
        });
        if (res.status === 401) setSaved("passcode");
        else if (!res.ok) setSaved("error");
        else {
          // Changes made while this was on its way stay queued.
          const now = ref.current;
          const changed = (id: string) =>
            now.marks.find((m) => m.id === id) !==
            marks.find((m) => m.id === id);
          put({
            marks: now.marks,
            save: now.save.filter((id) => !save.includes(id) || changed(id)),
            remove: now.remove.filter((id) => !remove.includes(id)),
          });
          setSaved("database");
          sent = true;
        }
      } catch {
        setSaved("error");
      } finally {
        busy.current = false;
      }
      if (sent && (ref.current.save.length || ref.current.remove.length))
        void send();
    },
    [work, put],
  );

  useEffect(() => {
    let live = true;
    configured.current = false;
    setSaved("browser");
    const local = work ? readLocal(work) : { marks: [], save: [], remove: [] };
    ref.current = local;
    setState(local);
    if (!work) return;
    (async () => {
      try {
        const res = await fetch(
          `/api/paper-marks?work=${encodeURIComponent(work)}`,
        );
        const body = await res.json();
        if (!live || !res.ok || !body.configured) return;
        configured.current = true;
        if (!strandedSent) {
          strandedSent = true;
          await sendStranded(work);
          if (!live) return;
        }
        const now = ref.current;
        put({ ...now, marks: mergeMarks(body.marks as PaperMark[], now) });
        setSaved("database");
        void send();
      } catch {
        // No server (a static build): the browser's copy is all there is.
      }
    })();
    return () => {
      live = false;
    };
  }, [work, put, send]);

  const add = useCallback(
    (page: number, quote: string, color: string) => {
      const id = newId();
      const now = ref.current;
      put({
        ...now,
        marks: [
          ...now.marks,
          { id, page, quote: squash(quote), color, comment: "" },
        ],
        save: [...now.save, id],
      });
      void send();
      return id;
    },
    [put, send],
  );
  const update = useCallback(
    (id: string, patch: Partial<Pick<PaperMark, "color" | "comment">>) => {
      const now = ref.current;
      put({
        ...now,
        marks: now.marks.map((m) => (m.id === id ? { ...m, ...patch } : m)),
        save: now.save.includes(id) ? now.save : [...now.save, id],
      });
      void send();
    },
    [put, send],
  );
  const remove = useCallback(
    (id: string) => {
      const now = ref.current;
      put({
        marks: now.marks.filter((m) => m.id !== id),
        save: now.save.filter((x) => x !== id),
        remove: [...now.remove, id],
      });
      void send();
    },
    [put, send],
  );
  const submitPasscode = useCallback(
    (passcode: string) => void send(passcode),
    [send],
  );

  return { work, marks: state.marks, saved, add, update, remove, submitPasscode };
}
