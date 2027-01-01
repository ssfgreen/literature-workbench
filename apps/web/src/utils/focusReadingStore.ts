// Focus reading data from /api/focus-reading: the index of papers with reader text (fetched once and
// shared), one paper's text and agent highlights (kept per paper in memory), and the reader's own
// preferences (dimming and hidden colours, in localStorage).
//
// Read-only: the viewer never writes agent highlights. On a static data source nothing is fetched and
// the index is empty, so no Full text chip or button shows.
import { useEffect, useState, useSyncExternalStore } from "react";
import { FOCUS_COLOURS, isFocusColour, type FocusColour } from "@lit-workbench/core/focusReading";
import { isLiveDataSource } from "./dataSource";
import { classifyGet, describeFailure } from "./storeStatus";
import { timeoutSignal } from "./timeoutSignal";
import type { FocusHighlight } from "./readerBlocks";

export interface FocusIndexRow {
  paper_id: string;
  chars: number;
  pages: number | null;
  /** Null when the paper has reader text but no highlight set. */
  kept: number | null;
  coverage: number | null;
  model: string | null;
  created_at: string | null;
}

export interface FocusIndex {
  state: "loading" | "none" | "error" | "ok";
  papers: Map<string, FocusIndexRow>;
}

export interface FocusText {
  format_version: number;
  sha256: string;
  chars: number;
  pages: number | null;
  body: string;
}

export interface FocusHighlightSet {
  provenance: "agent_draft";
  model: string | null;
  prompt_version: number | null;
  created_at: string | null;
  coverage: number;
  stale: boolean;
  items: FocusHighlight[];
}

export type FocusPaper =
  | { state: "loading" | "none"; text: null; highlights: null; message?: string }
  | { state: "error"; text: null; highlights: null; message: string }
  | { state: "ok"; text: FocusText; highlights: FocusHighlightSet | null };

// ---------------------------------------------------------------------------------------------
// The index
// ---------------------------------------------------------------------------------------------

const EMPTY_INDEX: FocusIndex = { state: "none", papers: new Map() };
let index: FocusIndex = { state: "loading", papers: new Map() };
let indexStarted = false;
const indexListeners = new Set<() => void>();

function setIndex(next: FocusIndex): void {
  index = next;
  for (const l of indexListeners) l();
}

function asRow(raw: unknown): FocusIndexRow | null {
  const r = raw as Record<string, unknown> | null;
  if (!r || typeof r.paper_id !== "string") return null;
  const num = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? v : null);
  return {
    paper_id: r.paper_id,
    chars: num(r.chars) ?? 0,
    pages: num(r.pages),
    kept: num(r.kept),
    coverage: num(r.coverage),
    model: typeof r.model === "string" ? r.model : null,
    created_at: typeof r.created_at === "string" ? r.created_at : null,
  };
}

/** True when the server answered with the list. */
async function loadIndex(): Promise<boolean> {
  // A refresh that fails (a phone losing its connection) keeps the list already held.
  const failed = () => {
    if (index.state !== "ok") setIndex({ state: "error", papers: new Map() });
    return false;
  };
  try {
    const res = await fetch("/api/focus-reading", { signal: timeoutSignal(20000) });
    const data = (await res.json().catch(() => null)) as Record<string, unknown> | null;
    const kind = classifyGet(res.status, data);
    if (kind === "failed" || (!data && index.state === "ok")) return failed();
    if (kind === "unconfigured" || !data || data.migrated === false) {
      setIndex(EMPTY_INDEX);
      return true;
    }
    const rows = new Map<string, FocusIndexRow>();
    for (const raw of Array.isArray(data.papers) ? data.papers : []) {
      const row = asRow(raw);
      if (row) rows.set(row.paper_id, row);
    }
    // A paper read since its text was opened here: what is held of it lacks the highlights.
    for (const id of [...papers.keys()]) {
      const was = index.papers.get(id);
      const is = rows.get(id);
      if (was?.kept !== is?.kept || was?.created_at !== is?.created_at) papers.delete(id);
    }
    setIndex({ state: "ok", papers: rows });
    return true;
  } catch {
    return failed();
  }
}

function subscribeIndex(l: () => void): () => void {
  indexListeners.add(l);
  if (!indexStarted) {
    indexStarted = true;
    if (isLiveDataSource()) void loadIndex();
    else setIndex(EMPTY_INDEX);
  }
  return () => indexListeners.delete(l);
}

/** The papers that have reader text (empty on a static data source). Fetched once and shared. */
export function useFocusIndex(): FocusIndex {
  return useSyncExternalStore(subscribeIndex, () => index, () => EMPTY_INDEX);
}

/** Read the index again, and forget what is held of this paper: its highlights have just been made.
 *  False when the list could not be read. */
export function refreshFocusPaper(paperId: string): Promise<boolean> {
  papers.delete(paperId);
  return loadIndex();
}

// ---------------------------------------------------------------------------------------------
// One paper
// ---------------------------------------------------------------------------------------------

const papers = new Map<string, FocusPaper>();
const inflight = new Map<string, Promise<FocusPaper>>();

/** Items with a colour outside the four, or a range outside the text, are left out. */
export function cleanItems(raw: unknown, textLength: number): FocusHighlight[] {
  if (!Array.isArray(raw)) return [];
  const out: FocusHighlight[] = [];
  for (const r of raw as Array<Record<string, unknown>>) {
    if (!r || !isFocusColour(r.colour)) continue;
    const start = Number(r.start);
    const end = Number(r.end);
    if (!Number.isInteger(start) || !Number.isInteger(end) || start < 0 || end <= start || end > textLength) continue;
    out.push({
      seq: Number.isInteger(r.seq) ? (r.seq as number) : out.length,
      start,
      end,
      colour: r.colour,
      quote: typeof r.quote === "string" ? r.quote : "",
      why: typeof r.why === "string" && r.why.trim() ? r.why : null,
      page: Number.isInteger(r.page) ? (r.page as number) : null,
    });
  }
  out.sort((a, b) => a.start - b.start);
  // Overlaps should not reach the viewer; if one does, the later passage is left out.
  return out.filter((h, i) => i === 0 || h.start >= out[i - 1].end);
}

/** The answer to GET /api/focus-reading?paper_id=, read defensively. */
export function readPaperPayload(status: number, data: Record<string, unknown> | null): FocusPaper {
  const kind = classifyGet(status, data);
  if (status === 404 || kind === "unconfigured" || data?.migrated === false) return { state: "none", text: null, highlights: null };
  if (kind === "failed" || !data) {
    return { state: "error", text: null, highlights: null, message: describeFailure("the full text", typeof data?.error === "string" ? data.error : undefined, status) };
  }
  const t = data.text as Record<string, unknown> | null;
  if (!t || typeof t.body !== "string") return { state: "none", text: null, highlights: null };
  const text: FocusText = {
    format_version: Number(t.format_version) || 1,
    sha256: typeof t.sha256 === "string" ? t.sha256 : String(t.body.length),
    chars: t.body.length,
    pages: typeof t.pages === "number" ? t.pages : null,
    body: t.body,
  };
  const h = data.highlights as Record<string, unknown> | null;
  const highlights: FocusHighlightSet | null = h
    ? {
        provenance: "agent_draft",
        model: typeof h.model === "string" ? h.model : null,
        prompt_version: typeof h.prompt_version === "number" ? h.prompt_version : null,
        created_at: typeof h.created_at === "string" ? h.created_at : null,
        coverage: typeof h.coverage === "number" ? h.coverage : 0,
        stale: h.stale === true,
        items: h.stale === true ? [] : cleanItems(h.items, text.body.length),
      }
    : null;
  return { state: "ok", text, highlights };
}

async function fetchPaper(paperId: string): Promise<FocusPaper> {
  try {
    const res = await fetch(`/api/focus-reading?paper_id=${encodeURIComponent(paperId)}`, { signal: timeoutSignal(30000) });
    const data = (await res.json().catch(() => null)) as Record<string, unknown> | null;
    return readPaperPayload(res.status, data);
  } catch (err) {
    return { state: "error", text: null, highlights: null, message: describeFailure("the full text", err instanceof Error ? err.message : String(err)) };
  }
}

function loadPaper(paperId: string): Promise<FocusPaper> {
  const running = inflight.get(paperId);
  if (running) return running;
  const p = fetchPaper(paperId).then((r) => {
    inflight.delete(paperId);
    // An error is not kept, so the next open tries again.
    if (r.state !== "error") papers.set(paperId, r);
    return r;
  });
  inflight.set(paperId, p);
  return p;
}

const LOADING: FocusPaper = { state: "loading", text: null, highlights: null };

/** One paper's reader text and highlights, kept in memory per paper. `retry` asks again after an error. */
export function useFocusPaper(paperId: string | null | undefined): FocusPaper & { retry: () => void } {
  const [tick, setTick] = useState(0);
  const initial = (id: string | null | undefined): FocusPaper => (id ? (papers.get(id) ?? LOADING) : { state: "none", text: null, highlights: null });
  // The state names the paper it is for, so the render after a switch never shows the last paper's text.
  const [held, setHeld] = useState<{ id: string | null | undefined; value: FocusPaper }>(() => ({ id: paperId, value: initial(paperId) }));
  const state = held.id === paperId ? held.value : initial(paperId);
  const setState = (value: FocusPaper) => setHeld({ id: paperId, value });
  useEffect(() => {
    if (!paperId) {
      setState({ state: "none", text: null, highlights: null });
      return;
    }
    if (!isLiveDataSource()) {
      setState({ state: "none", text: null, highlights: null });
      return;
    }
    const cached = papers.get(paperId);
    if (cached) {
      setState(cached);
      return;
    }
    let live = true;
    setState(LOADING);
    void loadPaper(paperId).then((r) => live && setState(r));
    return () => {
      live = false;
    };
  }, [paperId, tick]);
  return { ...state, retry: () => setTick((t) => t + 1) } as FocusPaper & { retry: () => void };
}

// ---------------------------------------------------------------------------------------------
// Preferences
// ---------------------------------------------------------------------------------------------

export const FOCUS_PREFS_KEY = "lit.focusReading.v1";

/** The Learn view's Condense box (components/learn/PdfPane.tsx). */
const LEARN_CONDENSE_KEY = "lit_learn_condense_v1";

export interface FocusPrefs {
  dim: boolean;
  hidden: FocusColour[];
  /** The PDF reader shows the whole text (true) or only the passages, with context to open (false). */
  whole: boolean;
}

export const DEFAULT_FOCUS_PREFS: FocusPrefs = { dim: true, hidden: [], whole: true };

/**
 * `wholeDefault`: what `whole` is when it was never chosen here. The PDF reader once took the Learn
 * view's Condense box, so that choice is where it starts.
 */
export function parseFocusPrefs(raw: string | null | undefined, wholeDefault = DEFAULT_FOCUS_PREFS.whole): FocusPrefs {
  if (!raw) return { ...DEFAULT_FOCUS_PREFS, whole: wholeDefault };
  try {
    const v = JSON.parse(raw) as Partial<FocusPrefs> | null;
    const hidden = Array.isArray(v?.hidden) ? FOCUS_COLOURS.filter((c) => (v!.hidden as unknown[]).includes(c)) : [];
    return {
      dim: typeof v?.dim === "boolean" ? v.dim : DEFAULT_FOCUS_PREFS.dim,
      hidden,
      whole: typeof v?.whole === "boolean" ? v.whole : wholeDefault,
    };
  } catch {
    return { ...DEFAULT_FOCUS_PREFS, whole: wholeDefault };
  }
}

export function loadFocusPrefs(): FocusPrefs {
  try {
    if (typeof localStorage === "undefined") return { ...DEFAULT_FOCUS_PREFS };
    return parseFocusPrefs(localStorage.getItem(FOCUS_PREFS_KEY), localStorage.getItem(LEARN_CONDENSE_KEY) !== "1");
  } catch {
    return { ...DEFAULT_FOCUS_PREFS };
  }
}

export function saveFocusPrefs(prefs: FocusPrefs): void {
  try {
    localStorage.setItem(FOCUS_PREFS_KEY, JSON.stringify({ dim: prefs.dim, hidden: FOCUS_COLOURS.filter((c) => prefs.hidden.includes(c)), whole: prefs.whole }));
  } catch {
    // Storage full or blocked: the choice lasts for this page only.
  }
}
