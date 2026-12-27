// The Desk view's data: a project's idea cards from /api/idea-cards (an agent draft, read-only here) and
// the owner's own state for them (where each card lies, the key ring, hidden), which is the only thing
// the viewer writes. The state is kept in the browser as it changes and sent to the database at most
// once a second; with no database, or while a write is refused, the browser's copy is all there is.
import { useCallback, useEffect, useRef, useState } from "react";
import { isLiveDataSource } from "./dataSource.ts";
import type { IdeaCard, IdeaVocabularyTerm, IdeaWeight, OwnerRing } from "./deskLayout.ts";
import { classifyGet } from "./storeStatus.ts";
import { syncPasscodeHeaders } from "./syncAuth.ts";
import { timeoutSignal } from "./timeoutSignal.ts";

export interface DeskCardState {
  x: number | null;
  y: number | null;
  ring: OwnerRing;
  hidden: boolean;
  /** The Feed view's: the owner liked it, saved it, or wrote a comment on it (null: none). */
  liked: boolean;
  saved: boolean;
  comment: string | null;
}
/** A card the owner has said nothing about. */
export const BLANK_CARD_STATE: DeskCardState = { x: null, y: null, ring: null, hidden: false, liked: false, saved: false, comment: null };
/** The longest comment the API takes. */
export const MAX_COMMENT = 4000;
export type DeskStateMap = Readonly<Record<string, DeskCardState>>;

export interface IdeaCardSet {
  provenance: "agent_draft";
  model: string | null;
  created_at: string | null;
  vocabulary: IdeaVocabularyTerm[];
}

/** One card with its offsets in the reader text, and the passage around it (null for an abstract or stale card). */
export interface IdeaCardDetail {
  card: IdeaCard & { start: number | null; end: number | null };
  context: { before: string; quote: string; after: string; page: number | null } | null;
}

/** A field of a card's state. */
export type DeskField = keyof DeskCardState;
const FIELDS: readonly DeskField[] = ["x", "y", "ring", "hidden", "liked", "saved", "comment"];

/**
 * What the browser keeps: the state, the card ids changed since the last good write, which of their
 * fields changed, and a Tidy up not yet sent. Only the changed fields are sent and laid over the
 * database's row, so a move on the Desk in one browser does not undo a comment made in another. A
 * changed card with no fields listed (kept by an older build) counts as changed in every field.
 */
export interface StoredDesk {
  state: Record<string, DeskCardState>;
  dirty: string[];
  clear: boolean;
  fields?: Record<string, DeskField[]>;
}

export const DESK_STATE_KEY = (project: string): string => `lit_desk_state_v1:${project}`;
/** The API takes at most this many rows in one request. */
export const DESK_SAVE_LIMIT = 2000;
/** Moves are sent at most this often. */
export const DESK_SAVE_EVERY_MS = 1000;

const EMPTY: StoredDesk = { state: {}, dirty: [], clear: false };
const WEIGHTS: readonly IdeaWeight[] = ["key", "support", "background"];

const num = (v: unknown): number | null => (typeof v === "number" && Number.isFinite(v) ? v : null);
const str = (v: unknown): string | null => (typeof v === "string" ? v : null);

/** One saved row, tolerating anything stored or sent. */
export function asCardState(raw: unknown): DeskCardState {
  const r = (raw ?? {}) as Record<string, unknown>;
  const flag = (v: unknown): boolean => v === true || v === 1;
  const comment = typeof r.comment === "string" ? r.comment.trim().slice(0, MAX_COMMENT) : "";
  return { x: num(r.x), y: num(r.y), ring: r.ring === "key" || r.ring === "none" ? r.ring : null, hidden: flag(r.hidden), liked: flag(r.liked), saved: flag(r.saved), comment: comment || null };
}

const isBlank = (s: DeskCardState): boolean => s.x === null && s.y === null && s.ring === null && !s.hidden && !s.liked && !s.saved && s.comment === null;

export function asStateMap(raw: unknown): Record<string, DeskCardState> {
  const out: Record<string, DeskCardState> = {};
  if (raw && typeof raw === "object" && !Array.isArray(raw)) for (const [id, v] of Object.entries(raw as Record<string, unknown>)) out[id] = asCardState(v);
  return out;
}

export function asIdeaCard(raw: unknown): IdeaCard | null {
  const r = raw as Record<string, unknown> | null;
  if (!r || typeof r.id !== "string" || typeof r.paper_id !== "string" || typeof r.quote !== "string") return null;
  return {
    id: r.id,
    paper_id: r.paper_id,
    entry_id: str(r.entry_id),
    seq: num(r.seq) ?? 1,
    source: r.source === "abstract" ? "abstract" : "text",
    page: num(r.page),
    quote: r.quote,
    idea: str(r.idea) ?? "",
    keywords: Array.isArray(r.keywords) ? r.keywords.filter((k): k is string => typeof k === "string") : [],
    weight: WEIGHTS.includes(r.weight as IdeaWeight) ? (r.weight as IdeaWeight) : "support",
    stale: r.stale === true,
  };
}

export function asCardSet(raw: unknown): IdeaCardSet | null {
  const r = raw as Record<string, unknown> | null;
  if (!r || typeof r !== "object") return null;
  const vocabulary: IdeaVocabularyTerm[] = [];
  for (const t of Array.isArray(r.vocabulary) ? r.vocabulary : []) {
    const term = t as Record<string, unknown> | null;
    if (term && typeof term.id === "string") vocabulary.push({ id: term.id, label: str(term.label) ?? term.id });
  }
  return { provenance: "agent_draft", model: str(r.model), created_at: str(r.created_at), vocabulary };
}

/** Reads what the browser kept, tolerating anything stored there. */
export function parseStoredDesk(raw: string | null): StoredDesk {
  if (!raw) return EMPTY;
  try {
    const v = JSON.parse(raw) as Record<string, unknown> | null;
    if (!v || typeof v !== "object") return EMPTY;
    const state = asStateMap(v.state);
    const dirty = Array.isArray(v.dirty) ? v.dirty.filter((d): d is string => typeof d === "string" && d in state) : [];
    const fields: Record<string, DeskField[]> = {};
    if (v.fields && typeof v.fields === "object" && !Array.isArray(v.fields))
      for (const [id, list] of Object.entries(v.fields as Record<string, unknown>)) {
        const own = Array.isArray(list) ? FIELDS.filter((f) => list.includes(f)) : [];
        if (dirty.includes(id) && own.length) fields[id] = own;
      }
    return { state, dirty, clear: v.clear === true, ...(Object.keys(fields).length ? { fields } : {}) };
  } catch {
    return EMPTY;
  }
}

/** The fields of a changed card that are to be sent: the ones listed for it, else all of them. */
const changedFields = (local: StoredDesk, id: string): readonly DeskField[] => local.fields?.[id] ?? FIELDS;

/**
 * What the database holds with the browser's unsent changes laid over it: a Tidy up still to send
 * clears the database's positions, then each changed card's changed fields replace the database's.
 * Rows that say nothing are dropped, but not one with a change still to send (an unlike, a comment
 * taken away): dropping it would lose the change, and the database's row would come back.
 */
export function mergeDeskState(server: DeskStateMap, local: StoredDesk): Record<string, DeskCardState> {
  const out: Record<string, DeskCardState> = {};
  for (const [id, s] of Object.entries(server)) out[id] = local.clear ? { ...s, x: null, y: null } : s;
  for (const id of local.dirty) {
    const mine = local.state[id];
    if (!mine) continue;
    const row: DeskCardState = { ...(out[id] ?? BLANK_CARD_STATE) };
    for (const f of changedFields(local, id)) (row as unknown as Record<string, unknown>)[f] = mine[f];
    out[id] = row;
  }
  for (const id of Object.keys(out)) if (isBlank(out[id]) && !local.dirty.includes(id)) delete out[id];
  return out;
}

/** The next request to send for what is unsent: a Tidy up first and alone, then the changed rows, at most 2,000. */
export function nextDeskWrite(project: string, local: StoredDesk): { body: Record<string, unknown>; ids: string[]; clear: boolean } | null {
  if (local.clear) return { body: { project, clear: true }, ids: [], clear: true };
  const ids = local.dirty.filter((id) => local.state[id]).slice(0, DESK_SAVE_LIMIT);
  if (ids.length === 0) return null;
  const rowOf = (id: string): Record<string, unknown> => {
    const row: Record<string, unknown> = { card_id: id };
    for (const f of changedFields(local, id)) row[f] = local.state[id][f];
    return row;
  };
  return { body: { project, save: ids.map(rowOf) }, ids, clear: false };
}

function readLocal(project: string): StoredDesk {
  try {
    return parseStoredDesk(localStorage.getItem(DESK_STATE_KEY(project)));
  } catch {
    return EMPTY;
  }
}

function writeLocal(project: string, s: StoredDesk): void {
  try {
    localStorage.setItem(DESK_STATE_KEY(project), JSON.stringify(s));
  } catch {
    // Storage full or blocked: the arrangement lives for this visit only.
  }
}

/** Where the owner's arrangement is kept: "passcode" when the database wants the sync passcode first. */
export type DeskSaved = "browser" | "database" | "passcode" | "error";

export interface Desk {
  /** "error": the cards could not be loaded (the entries still show as placeholders). */
  status: "loading" | "ready" | "error";
  /** False with no database, before the migration, or on the static export: there are no idea cards. */
  hasStore: boolean;
  set: IdeaCardSet | null;
  cards: IdeaCard[];
  state: DeskStateMap;
  saved: DeskSaved;
  move: (cardId: string, x: number, y: number) => void;
  setRing: (cardId: string, ring: OwnerRing) => void;
  /** The Feed view's like, save and comment (an empty comment takes it away). */
  setLiked: (cardId: string, liked: boolean) => void;
  setSaved: (cardId: string, saved: boolean) => void;
  setComment: (cardId: string, comment: string) => void;
  /** Tidy up: every card back to its home position. Rings are kept. */
  clearPositions: () => void;
  retry: () => void;
  submitPasscode: (passcode: string) => void;
}

export function useDesk(project: string): Desk {
  const [local, setLocal] = useState<StoredDesk>(EMPTY);
  const [loaded, setLoaded] = useState<{ status: Desk["status"]; hasStore: boolean; set: IdeaCardSet | null; cards: IdeaCard[] }>({ status: "loading", hasStore: false, set: null, cards: [] });
  const [saved, setSaved] = useState<DeskSaved>("browser");
  const [attempt, setAttempt] = useState(0);
  const ref = useRef(local);
  const configured = useRef(false);
  const busy = useRef(false);
  const lastSent = useRef(0);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const live = useRef(true);

  const put = useCallback(
    (next: StoredDesk) => {
      ref.current = next;
      setLocal(next);
      writeLocal(project, next);
    },
    [project]
  );

  const send = useCallback(
    async (passcode?: string): Promise<void> => {
      if (!configured.current || busy.current) return;
      const before = ref.current;
      const write = nextDeskWrite(project, before);
      if (!write) return;
      busy.current = true;
      lastSent.current = Date.now();
      let ok = false;
      try {
        const res = await fetch("/api/idea-cards", {
          method: "POST",
          headers: { "Content-Type": "application/json", ...syncPasscodeHeaders(passcode) },
          body: JSON.stringify(write.body),
        });
        if (!live.current) return;
        if (res.status === 401) setSaved("passcode");
        else if (!res.ok) setSaved("error");
        else {
          // Rows changed again while this was on its way stay queued.
          const now = ref.current;
          const dirty = now.dirty.filter((id) => !write.ids.includes(id) || now.state[id] !== before.state[id]);
          const state = { ...now.state };
          // A row that says nothing was kept only until its change was sent.
          for (const id of write.ids) if (!dirty.includes(id) && state[id] && isBlank(state[id])) delete state[id];
          put({
            state,
            dirty,
            clear: write.clear ? false : now.clear,
            fields: Object.fromEntries(Object.entries(now.fields ?? {}).filter(([id]) => dirty.includes(id))),
          });
          setSaved("database");
          ok = true;
        }
      } catch {
        if (live.current) setSaved("error");
      } finally {
        busy.current = false;
      }
      if (ok && nextDeskWrite(project, ref.current)) schedule();
    },
    // `schedule` is declared below; it is made anew only with this function.
    [project, put]
  );

  const schedule = useCallback(() => {
    if (!configured.current || timer.current) return;
    const wait = Math.max(0, lastSent.current + DESK_SAVE_EVERY_MS - Date.now());
    timer.current = setTimeout(() => {
      timer.current = null;
      void send();
    }, wait);
  }, [send]);

  useEffect(() => {
    live.current = true;
    configured.current = false;
    setSaved("browser");
    setLoaded({ status: "loading", hasStore: false, set: null, cards: [] });
    const start = readLocal(project);
    ref.current = start;
    setLocal(start);
    const none = () => live.current && setLoaded({ status: "ready", hasStore: false, set: null, cards: [] });
    if (!isLiveDataSource()) none();
    else
      void (async () => {
        try {
          const res = await fetch(`/api/idea-cards?project=${encodeURIComponent(project)}`, { signal: timeoutSignal(20000) });
          const data = (await res.json().catch(() => null)) as Record<string, unknown> | null;
          if (!live.current) return;
          const kind = classifyGet(res.status, data);
          if (kind === "unconfigured" || (kind === "ok" && data?.migrated === false)) return none();
          if (kind === "failed" || !data) return setLoaded({ status: "error", hasStore: false, set: null, cards: [] });
          configured.current = true;
          const now = ref.current;
          put({ ...now, state: mergeDeskState(asStateMap(data.state), now) });
          const cards = (Array.isArray(data.cards) ? data.cards : []).map(asIdeaCard).filter((c): c is IdeaCard => !!c);
          setLoaded({ status: "ready", hasStore: true, set: asCardSet(data.set), cards });
          setSaved("database");
          schedule();
        } catch {
          if (live.current) setLoaded({ status: "error", hasStore: false, set: null, cards: [] });
        }
      })();
    return () => {
      live.current = false;
      if (timer.current) clearTimeout(timer.current);
      timer.current = null;
    };
  }, [project, attempt, put, schedule]);

  const change = useCallback(
    (cardId: string, patch: Partial<DeskCardState>) => {
      const now = ref.current;
      const row = { ...(now.state[cardId] ?? BLANK_CARD_STATE), ...patch };
      // A card already changed with no fields listed is changed in every field: it stays that way.
      const wasDirty = now.dirty.includes(cardId);
      const listed = now.fields?.[cardId];
      const fields = { ...(now.fields ?? {}) };
      if (!wasDirty || listed) fields[cardId] = FIELDS.filter((f) => listed?.includes(f) || f in patch);
      put({ ...now, state: { ...now.state, [cardId]: row }, dirty: wasDirty ? now.dirty : [...now.dirty, cardId], fields });
      schedule();
    },
    [put, schedule]
  );
  const move = useCallback((cardId: string, x: number, y: number) => change(cardId, { x: Math.round(x), y: Math.round(y) }), [change]);
  const setRing = useCallback((cardId: string, ring: OwnerRing) => change(cardId, { ring }), [change]);
  const setLiked = useCallback((cardId: string, liked: boolean) => change(cardId, { liked }), [change]);
  const setCardSaved = useCallback((cardId: string, saved: boolean) => change(cardId, { saved }), [change]);
  const setComment = useCallback((cardId: string, comment: string) => change(cardId, { comment: comment.trim().slice(0, MAX_COMMENT) || null }), [change]);
  const clearPositions = useCallback(() => {
    const now = ref.current;
    const state: Record<string, DeskCardState> = {};
    for (const [id, s] of Object.entries(now.state)) {
      const row = { ...s, x: null, y: null };
      // A blank row that still has an unsent change (a ring just taken off) is kept until it is sent:
      // the clear keeps rings on the server, so dropping it here would bring the ring back.
      if (!isBlank(row) || now.dirty.includes(id)) state[id] = row;
    }
    const dirty = now.dirty.filter((id) => id in state);
    put({ state, dirty, clear: true, fields: Object.fromEntries(Object.entries(now.fields ?? {}).filter(([id]) => dirty.includes(id))) });
    schedule();
  }, [put, schedule]);
  const retry = useCallback(() => setAttempt((a) => a + 1), []);
  const submitPasscode = useCallback((passcode: string) => void send(passcode), [send]);

  return { ...loaded, state: local.state, saved, move, setRing, setLiked, setSaved: setCardSaved, setComment, clearPositions, retry, submitPasscode };
}

// ---------------------------------------------------------------------------------------------
// One card's passage in context
// ---------------------------------------------------------------------------------------------

const details = new Map<string, Promise<IdeaCardDetail | null>>();

/** The card with its offsets and the passage around its quote; null when it could not be loaded (not kept: asked again next time). */
export function loadCardDetail(project: string, cardId: string): Promise<IdeaCardDetail | null> {
  const key = `${project}\n${cardId}`;
  let p = details.get(key);
  if (!p) {
    p = (async () => {
      try {
        const res = await fetch(`/api/idea-cards?project=${encodeURIComponent(project)}&card=${encodeURIComponent(cardId)}`, { signal: timeoutSignal(20000) });
        const data = (await res.json().catch(() => null)) as Record<string, unknown> | null;
        const card = res.ok && data ? asIdeaCard(data.card) : null;
        if (!card) return null;
        const raw = data!.card as Record<string, unknown>;
        const c = data!.context as Record<string, unknown> | null | undefined;
        return {
          card: { ...card, start: num(raw.start), end: num(raw.end) },
          context: c && typeof c.quote === "string" ? { before: str(c.before) ?? "", quote: c.quote, after: str(c.after) ?? "", page: num(c.page) } : null,
        };
      } catch {
        return null;
      }
    })();
    details.set(key, p);
    void p.then((d) => {
      if (!d) details.delete(key);
    });
  }
  return p;
}
