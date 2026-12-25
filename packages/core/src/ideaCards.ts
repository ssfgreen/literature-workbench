// Idea cards: one index card per quotable idea of a paper, for a project's Desk view (docs/specs/idea-cards.md).
//
// Shared by `lit cards` (packages/cli/src/cards.ts), /api/idea-cards and the viewer's Desk. Pure: no
// Node imports, so callers compute hashes themselves.
//
// A card's quote is a verbatim span: of the paper's reader text (source "text", anchored with the same
// matching as focus reading, see quoteMatcher in focusReading.ts) or of the catalogue abstract (source
// "abstract"). What is stored is always the exact source slice, never the model's retyping of it.
// `keywords` and `idea` describe the passage; `weight` is the one judgement an agent makes here, and the
// viewer only ever draws it as a suggestion (effectiveRing).
import { normaliseForQuote, quoteMatcher, type QuoteMatcher } from "./focusReading.ts";

// ---------------------------------------------------------------------------------------------
// Constants and types
// ---------------------------------------------------------------------------------------------

export const IDEA_CARD_SCHEMA_VERSION = 1;
export const IDEA_CARD_LIMITS = {
  maxCards: 2000, // per project
  maxCardsPerPaper: 8,
  maxVocabulary: 60,
  minQuote: 20, // normalised characters
  maxQuote: 1200, // source characters of the anchored span
  maxIdea: 160,
  maxKeywords: 3,
  maxLabel: 40,
} as const;

export const IDEA_WEIGHTS = ["key", "support", "background"] as const;
export type IdeaWeight = (typeof IDEA_WEIGHTS)[number];
export const isIdeaWeight = (w: unknown): w is IdeaWeight => typeof w === "string" && (IDEA_WEIGHTS as readonly string[]).includes(w);

export const IDEA_SOURCES = ["text", "abstract"] as const;
export type IdeaSource = (typeof IDEA_SOURCES)[number];

/** A card id, `<paper_id>.<seq>`. */
export const IDEA_CARD_ID = /^[a-z0-9][a-z0-9_.:-]{0,119}$/;
export const IDEA_VOCABULARY_ID = /^[a-z0-9][a-z0-9-]{0,39}$/;
// Ten characters shorter than a card id, so that "." and the sequence number always fit.
const PAPER_ID = /^[a-z0-9][a-z0-9_.:-]{0,109}$/;
const MAX_ENTRY_ID = 120;

export interface IdeaVocabularyTerm {
  id: string;
  label: string;
}

/** One card as a model writes it: everything about the anchor is computed by `lit cards put`. */
export interface IdeaCardInput {
  paper_id: string;
  /** The project entry the card belongs to, when the model knows it. */
  entry_id?: string | null;
  /** Where the quote is from. "text" when left out. */
  source?: IdeaSource;
  quote: string;
  idea: string;
  keywords: string[];
  weight: IdeaWeight;
}

export interface IdeaCardsInput {
  schema_version: number;
  project_id?: string;
  model?: string;
  vocabulary: IdeaVocabularyTerm[];
  cards: IdeaCardInput[];
}

export interface IdeaCard {
  /** `<paper_id>.<seq>` */
  id: string;
  paper_id: string;
  entry_id: string | null;
  seq: number;
  source: IdeaSource;
  /** The exact slice of the reader text or of the abstract. */
  quote: string;
  /** UTF-16 offsets into the reader text, [start, end); null for an abstract card. */
  start: number | null;
  end: number | null;
  page: number | null;
  /** sha256 of the reader text the offsets refer to; null for an abstract card. */
  text_sha256: string | null;
  idea: string;
  keywords: string[];
  weight: IdeaWeight;
}

/** The stored file, one per project (spec section 3.1). */
export interface IdeaCardsFile {
  schema_version: number;
  project_id: string;
  provenance: "agent_draft";
  model: string | null;
  created_at: string;
  proposed: number;
  /**
   * The highest sequence number each paper's cards have ever had in this project, including cards since
   * removed. A new card is numbered above it, so it can never take the id of an idea that is gone: the
   * owner's rings and positions are stored against card ids and outlive the cards.
   */
  seq_high?: Record<string, number>;
  vocabulary: IdeaVocabularyTerm[];
  cards: IdeaCard[];
}

export type IdeaDropReason = "not_found" | "no_text" | "too_short" | "too_long" | "too_many" | "in_figure" | "duplicate";
export interface IdeaDrop {
  /** Position of the card in the array that was given. */
  index: number;
  paper_id: string;
  reason: IdeaDropReason;
  /** quote cut to 80 characters. */
  quote: string;
}
export interface IdeaAnchorResult {
  /** Papers in the order the input first names them; within a paper by seq. */
  cards: IdeaCard[];
  dropped: IdeaDrop[];
}
export interface IdeaReanchorResult extends IdeaAnchorResult {
  /** Ids of cards kept exactly as stored because their paper has no text (or abstract) to check them against. */
  unverified: string[];
  /** How many kept cards differ from what was stored. */
  changed: number;
}

/** A lookup by paper id: a Map or a plain object. */
export type ByPaper<T> = ReadonlyMap<string, T> | Readonly<Record<string, T>>;
export interface IdeaPaperText {
  text: string;
  sha256: string;
}

export const ideaCardId = (paperId: string, seq: number): string => `${paperId}.${seq}`;

// ---------------------------------------------------------------------------------------------
// Input
// ---------------------------------------------------------------------------------------------

type Parsed<T> = ({ ok: true } & T) | { ok: false; error: string };
const isObject = (v: unknown): v is Record<string, unknown> => Boolean(v) && typeof v === "object" && !Array.isArray(v);

/**
 * Check a model's JSON: shapes, limits, unique vocabulary ids, and that every keyword is in the
 * vocabulary. Quote lengths are not refused here: anchorIdeaCards drops those cards one by one.
 * Fields that `lit cards put` computes (id, seq, start, ...) are ignored, so a stored file can be put again.
 */
export function parseIdeaCardsInput(raw: unknown): Parsed<{ input: IdeaCardsInput }> {
  const L = IDEA_CARD_LIMITS;
  const fail = (error: string) => ({ ok: false as const, error });
  if (!isObject(raw)) return fail("The input must be a JSON object.");
  if (raw.schema_version !== IDEA_CARD_SCHEMA_VERSION) return fail(`schema_version must be ${IDEA_CARD_SCHEMA_VERSION}.`);
  if (raw.project_id !== undefined && typeof raw.project_id !== "string") return fail("project_id must be a string.");
  if (raw.provenance !== undefined && raw.provenance !== "agent_draft") return fail('provenance must be "agent_draft".');
  if (raw.model !== undefined && raw.model !== null && typeof raw.model !== "string") return fail("model must be a string.");

  if (!Array.isArray(raw.vocabulary)) return fail("vocabulary must be an array.");
  if (raw.vocabulary.length > L.maxVocabulary) return fail(`${raw.vocabulary.length} vocabulary terms is more than the ${L.maxVocabulary} allowed.`);
  const vocabulary: IdeaVocabularyTerm[] = [];
  const known = new Set<string>();
  for (let i = 0; i < raw.vocabulary.length; i++) {
    const t: unknown = raw.vocabulary[i];
    if (!isObject(t)) return fail(`vocabulary[${i}] must be an object.`);
    if (typeof t.id !== "string" || !IDEA_VOCABULARY_ID.test(t.id)) return fail(`vocabulary[${i}].id must match ${IDEA_VOCABULARY_ID}.`);
    if (known.has(t.id)) return fail(`vocabulary id "${t.id}" appears twice.`);
    const label = typeof t.label === "string" ? t.label.trim() : "";
    if (!label || label.length > L.maxLabel) return fail(`vocabulary[${i}].label must be 1 to ${L.maxLabel} characters.`);
    known.add(t.id);
    vocabulary.push({ id: t.id, label });
  }

  if (!Array.isArray(raw.cards)) return fail("cards must be an array.");
  if (raw.cards.length > L.maxCards) return fail(`${raw.cards.length} cards is more than the ${L.maxCards} allowed.`);
  const cards: IdeaCardInput[] = [];
  for (let i = 0; i < raw.cards.length; i++) {
    const c: unknown = raw.cards[i];
    if (!isObject(c)) return fail(`cards[${i}] must be an object.`);
    if (typeof c.paper_id !== "string" || !PAPER_ID.test(c.paper_id)) return fail(`cards[${i}].paper_id must match ${PAPER_ID}.`);
    if (c.entry_id !== undefined && c.entry_id !== null && (typeof c.entry_id !== "string" || !c.entry_id || c.entry_id.length > MAX_ENTRY_ID)) {
      return fail(`cards[${i}].entry_id must be a string of 1 to ${MAX_ENTRY_ID} characters.`);
    }
    if (c.source !== undefined && c.source !== "text" && c.source !== "abstract") return fail(`cards[${i}].source must be "text" or "abstract".`);
    if (typeof c.quote !== "string") return fail(`cards[${i}].quote must be a string.`);
    const idea = typeof c.idea === "string" ? c.idea.trim() : "";
    if (!idea || idea.length > L.maxIdea) return fail(`cards[${i}].idea must be 1 to ${L.maxIdea} characters.`);
    if (!Array.isArray(c.keywords) || c.keywords.some((k) => typeof k !== "string")) return fail(`cards[${i}].keywords must be an array of vocabulary ids.`);
    const keywords = [...new Set(c.keywords as string[])];
    if (keywords.length < 1 || keywords.length > L.maxKeywords) return fail(`cards[${i}].keywords must hold 1 to ${L.maxKeywords} vocabulary ids.`);
    const unknown = keywords.find((k) => !known.has(k));
    if (unknown !== undefined) return fail(`cards[${i}].keywords: "${unknown}" is not in the vocabulary.`);
    if (!isIdeaWeight(c.weight)) return fail(`cards[${i}].weight must be one of ${IDEA_WEIGHTS.join(", ")}.`);
    cards.push({
      paper_id: c.paper_id,
      ...(typeof c.entry_id === "string" ? { entry_id: c.entry_id } : {}),
      ...(c.source === "abstract" ? { source: "abstract" as const } : {}),
      quote: c.quote,
      idea,
      keywords,
      weight: c.weight,
    });
  }
  return {
    ok: true,
    input: {
      schema_version: IDEA_CARD_SCHEMA_VERSION,
      ...(typeof raw.project_id === "string" ? { project_id: raw.project_id } : {}),
      ...(typeof raw.model === "string" ? { model: raw.model } : {}),
      vocabulary,
      cards,
    },
  };
}

/**
 * Check a stored file (library/idea-cards/<project_id>.json), which may have been edited by hand: the
 * checks of parseIdeaCardsInput, and that every card has a unique id and the anchor fields of its source.
 * It does not check the quotes against the papers: reanchorIdeaCards does.
 */
export function parseIdeaCardsFile(raw: unknown): Parsed<{ file: IdeaCardsFile }> {
  const fail = (error: string) => ({ ok: false as const, error });
  const parsed = parseIdeaCardsInput(raw);
  if (!parsed.ok) return parsed;
  const o = raw as Record<string, unknown>;
  if (typeof o.project_id !== "string" || !o.project_id) return fail("project_id must be a string.");
  if (typeof o.created_at !== "string" || !o.created_at) return fail("created_at must be a string.");
  const rawCards = o.cards as Array<Record<string, unknown>>;
  const isInt = (v: unknown): v is number => Number.isInteger(v);
  const seen = new Set<string>();
  const perPaper = new Map<string, number>();
  const cards: IdeaCard[] = [];
  for (let i = 0; i < rawCards.length; i++) {
    const r = rawCards[i];
    const c = parsed.input.cards[i];
    if (typeof r.id !== "string" || !IDEA_CARD_ID.test(r.id)) return fail(`cards[${i}].id must match ${IDEA_CARD_ID}.`);
    if (!isInt(r.seq) || r.seq < 1) return fail(`cards[${i}].seq must be a whole number from 1.`);
    if (r.id !== ideaCardId(c.paper_id, r.seq)) return fail(`cards[${i}].id must be "${ideaCardId(c.paper_id, r.seq)}" (paper_id, a full stop, seq).`);
    if (seen.has(r.id)) return fail(`card id "${r.id}" appears twice.`);
    seen.add(r.id);
    const n = (perPaper.get(c.paper_id) ?? 0) + 1;
    if (n > IDEA_CARD_LIMITS.maxCardsPerPaper) return fail(`${c.paper_id} has more than the ${IDEA_CARD_LIMITS.maxCardsPerPaper} cards allowed for one paper.`);
    perPaper.set(c.paper_id, n);
    const source: IdeaSource = c.source ?? "text";
    const page = isInt(r.page) && r.page > 0 ? r.page : null;
    const base = { id: r.id, paper_id: c.paper_id, entry_id: c.entry_id ?? null, seq: r.seq, source, quote: c.quote };
    const rest = { idea: c.idea, keywords: c.keywords, weight: c.weight };
    if (source === "text") {
      if (!isInt(r.start) || !isInt(r.end) || r.start < 0 || r.end <= r.start) return fail(`cards[${i}] needs start and end offsets (it is a text card).`);
      if (typeof r.text_sha256 !== "string" || !r.text_sha256) return fail(`cards[${i}].text_sha256 must be a string (it is a text card).`);
      cards.push({ ...base, start: r.start, end: r.end, page, text_sha256: r.text_sha256, ...rest });
    } else {
      cards.push({ ...base, start: null, end: null, page: null, text_sha256: null, ...rest });
    }
  }
  return {
    ok: true,
    file: {
      schema_version: IDEA_CARD_SCHEMA_VERSION,
      project_id: o.project_id,
      provenance: "agent_draft",
      model: parsed.input.model ?? null,
      created_at: o.created_at,
      proposed: isInt(o.proposed) && o.proposed >= cards.length ? o.proposed : cards.length,
      vocabulary: parsed.input.vocabulary,
      cards,
      seq_high: mergeSeqHigh(readSeqHigh(o.seq_high), cards),
    },
  };
}

function readSeqHigh(raw: unknown): Record<string, number> {
  const out: Record<string, number> = {};
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return out;
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) if (typeof v === "number" && Number.isInteger(v) && v > 0) out[k] = v;
  return out;
}

/** The record of sequence numbers in use or once in use (IdeaCardsFile.seq_high), brought up to date with some cards. */
export function mergeSeqHigh(high: Readonly<Record<string, number>> | undefined, ...lists: ReadonlyArray<ReadonlyArray<Pick<IdeaCard, "paper_id" | "seq">>>): Record<string, number> {
  const out: Record<string, number> = { ...(high ?? {}) };
  for (const list of lists) for (const c of list) if (c.seq > (out[c.paper_id] ?? 0)) out[c.paper_id] = c.seq;
  return out;
}

// ---------------------------------------------------------------------------------------------
// Anchoring
// ---------------------------------------------------------------------------------------------

interface Span {
  start: number;
  end: number;
}

const cut80 = (s: string) => (s.length > 80 ? s.slice(0, 80) : s);
const lookup = <T>(m: ByPaper<T>, id: string): T | undefined =>
  m instanceof Map ? (m as ReadonlyMap<string, T>).get(id) : Object.hasOwn(m, id) ? (m as Record<string, T>)[id] : undefined;
/** One span holds the other: the two cards would show the same passage. */
const nested = (a: Span, b: Span) => (a.start <= b.start && b.end <= a.end) || (b.start <= a.start && a.end <= b.end);

/** Where the quotes of each paper are looked up, built once per paper and source. */
function sources(texts: ByPaper<IdeaPaperText>, abstracts: ByPaper<string>) {
  const cache = new Map<string, { matcher: QuoteMatcher; sha256: string | null } | null>();
  return (paperId: string, source: IdeaSource) => {
    const key = `${source}\n${paperId}`;
    let s = cache.get(key);
    if (s === undefined) {
      if (source === "text") {
        const t = lookup(texts, paperId);
        s = t && t.text ? { matcher: quoteMatcher(t.text), sha256: t.sha256 } : null;
      } else {
        const a = lookup(abstracts, paperId);
        s = typeof a === "string" && a.trim() ? { matcher: quoteMatcher(a), sha256: null } : null;
      }
      cache.set(key, s);
    }
    return { src: s, text: source === "text" ? lookup(texts, paperId)?.text ?? "" : lookup(abstracts, paperId) ?? "" };
  };
}

/**
 * Where one quote goes, or why it is dropped. `taken` are the spans of the paper's earlier cards from the
 * same source; a free, clean place is preferred, as in anchorPassages.
 */
function place(matcher: QuoteMatcher, quote: string, source: IdeaSource, taken: Span[], near?: number): Span | IdeaDropReason {
  // The exact search first; then the looser one, for a sentence quoted without the emphasis marks,
  // citation numbers or line-break hyphens of the source (QuoteMatcher.findLoose).
  let candidates = matcher.find(quote, near);
  if (!candidates.length) candidates = matcher.findLoose(quote);
  if (!candidates.length) return "not_found";
  const free = (c: Span) => !taken.some((t) => nested(t, c));
  const inFigure = (c: Span) => source === "text" && matcher.inFigure(c);
  const clean = (c: Span) => c.end - c.start <= IDEA_CARD_LIMITS.maxQuote && !inFigure(c);
  const chosen = candidates.find((c) => free(c) && clean(c)) ?? candidates.find(free) ?? candidates[0];
  if (chosen.end - chosen.start > IDEA_CARD_LIMITS.maxQuote) return "too_long";
  if (inFigure(chosen)) return "in_figure";
  if (!free(chosen)) return "duplicate";
  return chosen;
}

/**
 * Anchor a model's cards (spec section 4). `texts` gives each paper's reader text and its hash,
 * `abstracts` each paper's catalogue abstract. Cards are numbered per paper in document order, text
 * cards before abstract cards.
 *
 * `prior` are the cards the project already has. A card that lands on the passage of a prior card keeps
 * that card's id, and a new card never takes an id that was in use, because the owner's own rings and
 * positions are stored against card ids and must not move to another idea when a set is replaced.
 */
export function anchorIdeaCards(
  input: Pick<IdeaCardsInput, "cards">,
  texts: ByPaper<IdeaPaperText>,
  abstracts: ByPaper<string>,
  prior: readonly IdeaCard[] = [],
  seqHigh: Readonly<Record<string, number>> = {}
): IdeaAnchorResult {
  const sourceOf = sources(texts, abstracts);
  const dropped: IdeaDrop[] = [];
  interface Placed extends Span {
    input: IdeaCardInput;
    source: IdeaSource;
    quote: string;
    page: number | null;
    sha256: string | null;
  }
  const byPaper = new Map<string, Placed[]>();

  input.cards.forEach((card, index) => {
    const drop = (reason: IdeaDropReason) => void dropped.push({ index, paper_id: card.paper_id, reason, quote: cut80(card.quote) });
    const source: IdeaSource = card.source ?? "text";
    if (normaliseForQuote(card.quote).length < IDEA_CARD_LIMITS.minQuote) return drop("too_short");
    const { src, text } = sourceOf(card.paper_id, source);
    if (!src) return drop("no_text");
    const kept = byPaper.get(card.paper_id) ?? [];
    const span = place(src.matcher, card.quote, source, kept.filter((k) => k.source === source));
    if (typeof span === "string") return drop(span);
    if (kept.length >= IDEA_CARD_LIMITS.maxCardsPerPaper) return drop("too_many");
    kept.push({
      ...span,
      input: card,
      source,
      quote: text.slice(span.start, span.end),
      page: source === "text" ? src.matcher.pageOf(span.start) : null,
      sha256: src.sha256,
    });
    byPaper.set(card.paper_id, kept);
  });

  const cards: IdeaCard[] = [];
  for (const [paperId, kept] of byPaper) {
    kept.sort((a, b) => (a.source === b.source ? a.start - b.start : a.source === "text" ? -1 : 1));
    const before = prior.filter((p) => p.paper_id === paperId);
    const samePassage = new Map(before.map((p) => [`${p.source}\n${normaliseForQuote(p.quote)}`, p.seq]));
    // The same words can stand at two places of a paper: only the first such card takes the prior id.
    const reused = new Set<number>();
    const seqs = kept.map((k) => {
      const seq = samePassage.get(`${k.source}\n${normaliseForQuote(k.quote)}`) ?? 0;
      if (!seq || reused.has(seq)) return 0;
      reused.add(seq);
      return seq;
    });
    // Above every number the paper has ever used (seqHigh), not only those of the cards it has now.
    let next = Math.max(0, seqHigh[paperId] ?? 0, ...before.map((p) => p.seq));
    for (let i = 0; i < kept.length; i++) if (!seqs[i]) seqs[i] = ++next;
    kept.forEach((k, i) => {
      const text = k.source === "text";
      cards.push({
        id: ideaCardId(paperId, seqs[i]),
        paper_id: paperId,
        entry_id: k.input.entry_id ?? null,
        seq: seqs[i],
        source: k.source,
        quote: k.quote,
        start: text ? k.start : null,
        end: text ? k.end : null,
        page: k.page,
        text_sha256: text ? k.sha256 : null,
        idea: k.input.idea,
        keywords: [...k.input.keywords],
        weight: k.input.weight,
      });
    });
  }
  return { cards, dropped };
}

/**
 * Check stored cards against the papers as they are now, for `lit cards push`. A text card whose reader
 * text is unchanged and whose offsets still slice back to its quote is kept as it is; otherwise the quote
 * is looked up again, nearest its old place. An abstract card is looked up in the current abstract. Ids
 * and sequence numbers never change. A card whose quote is no longer there is dropped; a card whose paper
 * has no text (or no abstract) at all is kept as stored and listed under `unverified`.
 */
export function reanchorIdeaCards(cards: readonly IdeaCard[], texts: ByPaper<IdeaPaperText>, abstracts: ByPaper<string>): IdeaReanchorResult {
  const sourceOf = sources(texts, abstracts);
  const out: IdeaCard[] = [];
  const dropped: IdeaDrop[] = [];
  const unverified: string[] = [];
  let changed = 0;
  // Spans of the cards settled so far, per paper and source, in the coordinates of that source.
  const taken = new Map<string, Span[]>();

  cards.forEach((card, index) => {
    const { src, text } = sourceOf(card.paper_id, card.source);
    if (!src) {
      unverified.push(card.id);
      out.push(card);
      return;
    }
    const key = `${card.source}\n${card.paper_id}`;
    const spans = taken.get(key) ?? [];
    taken.set(key, spans);
    const isText = card.source === "text";
    if (isText && card.start !== null && card.end !== null && card.text_sha256 === src.sha256 && text.slice(card.start, card.end) === card.quote) {
      spans.push({ start: card.start, end: card.end });
      out.push(card);
      return;
    }
    const span = place(src.matcher, card.quote, card.source, spans, isText ? card.start ?? undefined : undefined);
    if (typeof span === "string") {
      dropped.push({ index, paper_id: card.paper_id, reason: span, quote: cut80(card.quote) });
      return;
    }
    spans.push(span);
    const next: IdeaCard = {
      ...card,
      quote: text.slice(span.start, span.end),
      start: isText ? span.start : null,
      end: isText ? span.end : null,
      page: isText ? src.matcher.pageOf(span.start) : null,
      text_sha256: isText ? src.sha256 : null,
    };
    if (next.quote !== card.quote || next.start !== card.start || next.end !== card.end || next.page !== card.page || next.text_sha256 !== card.text_sha256) {
      changed++;
    }
    out.push(next);
  });
  return { cards: out, dropped, unverified, changed };
}

// ---------------------------------------------------------------------------------------------
// Rings
// ---------------------------------------------------------------------------------------------

/**
 * The ring a card is drawn with. "owner" is the solid ring and only ever comes from the owner's saved
 * state; an agent's `weight: "key"` gives at most "suggested", and the owner's "none" clears that.
 */
export function effectiveRing(weight: IdeaWeight | string | null | undefined, ownerRing: "key" | "none" | null | undefined): "owner" | "suggested" | "none" {
  if (ownerRing === "key") return "owner";
  if (ownerRing === "none") return "none";
  return weight === "key" ? "suggested" : "none";
}
