// Lens inference for works that no lens search found (hand-added lists, snowballing, imports).
//
// A work found by a search run carries that run's lens. Everything else has none, so the viewer's
// lens filter would hide it. `inferLenses` gives each such work its best-matching lens, learnt from
// the works that do have one: a naive Bayes over keywords and title/abstract words, seeded with each
// lens's own description and queries. When the text gives no clear answer it falls back to the lens
// of the work's discipline. Inferred assignments are marked `inferred: true` and are only written to
// the exported graph, never to papers.jsonl, so they are recomputed on every export.
import type { Discipline, LensConfig } from "./schema.ts";

export interface LensInferInput {
  id: string;
  title?: string;
  abstract?: string;
  keywords?: string[];
  discipline?: Discipline | string;
  /** Lens ids assigned by a search run or by hand. Works with any are training data, not targets. */
  lens_ids: string[];
}

export interface InferredLens {
  lens_id: string;
  inferred: true;
  /** How it was decided: by matching terms, or by the discipline fallback. */
  method: "keywords" | "discipline";
  /** 0 to 1: posterior share of the winning lens (keywords) or a fixed low value (discipline). */
  confidence: number;
  rationale: string;
}

const STOP = new Set(
  ("a an and are as at be been between both but by can do does for from has have how in into is it its may more most new not of on or " +
    "our over than that the their these this through to under use used using via was we were what when which who why will with within " +
    "study studies paper research results findings based approach analysis data towards toward effect effects role case evidence review " +
    "also such than them they there here one two three among across about after before during while however thus hence may might could")
    .split(" ")
);

/** Keyword phrases count for more than loose words: they are curated topic labels. */
const KEYWORD_WEIGHT = 3;
/** The winning lens must hold at least this share of the posterior for a text match to stand. */
const MIN_CONFIDENCE = 0.6;
/** A work needs at least this many informative terms before its text is trusted. */
const MIN_TERMS = 3;
/** A term must appear in this many tagged works to count: rarer ones are noise. */
const MIN_TERM_WORKS = 6;
/** No single term may pull harder than this (log ratio), so one odd word cannot decide a work. */
const MAX_TERM_PULL = 1.5;
/** Head start for the lens of the work's own discipline: the two agree for 96% of tagged works. */
const DISCIPLINE_PRIOR = 1.5;

function words(text: unknown): string[] {
  if (!text) return [];
  return String(text)
    .toLowerCase()
    .normalize("NFKD")
    .replace(/[^a-z0-9\s-]/g, " ")
    .split(/[\s-]+/)
    .filter((w) => w.length > 2 && !STOP.has(w) && !/^\d+$/.test(w));
}

/** Feature weights of one work: `k:` keyword phrases and `w:` words from the title and abstract. */
function features(input: { title?: string; abstract?: string; keywords?: string[] }): Map<string, number> {
  const f = new Map<string, number>();
  for (const k of input.keywords ?? []) {
    const key = String(k ?? "").trim().toLowerCase();
    if (key) f.set(`k:${key}`, KEYWORD_WEIGHT);
    // A keyword's words also count as plain words, so "cognitive offloading" matches text that says it.
    for (const w of words(k)) if (!f.has(`w:${w}`)) f.set(`w:${w}`, 1);
  }
  for (const w of words(input.title)) f.set(`w:${w}`, Math.max(f.get(`w:${w}`) ?? 0, 2));
  for (const w of words(input.abstract)) if (!f.has(`w:${w}`)) f.set(`w:${w}`, 1);
  return f;
}

interface Model {
  lensIds: string[];
  /** term -> per-lens log likelihood ratio against the other lenses */
  logLik: Map<string, number[]>;
  byDiscipline: Map<string, string>;
}

function train(lenses: LensConfig[], tagged: LensInferInput[]): Model {
  const lensIds = lenses.map((l) => l.id);
  const idx = new Map(lensIds.map((id, i) => [id, i]));
  const docCount = lensIds.map(() => 0);
  const termDocs = new Map<string, number[]>();
  const bump = (term: string, i: number, by = 1) => {
    let row = termDocs.get(term);
    if (!row) termDocs.set(term, (row = lensIds.map(() => 0)));
    row[i] += by;
  };
  for (const d of tagged) {
    const f = features(d);
    for (const id of d.lens_ids) {
      const i = idx.get(id);
      if (i === undefined) continue;
      docCount[i] += 1;
      for (const term of f.keys()) bump(term, i);
    }
  }
  // The lens's own words (description, queries, criteria) act as a prior worth a handful of works,
  // so a lens with few tagged works still has a vocabulary.
  lenses.forEach((l, i) => {
    const own = [l.name, l.description, ...(l.seed_queries ?? []), ...(l.counter_hypothesis_queries ?? []), ...(l.inclusion ?? [])].join(" ");
    for (const w of new Set(words(own))) bump(`w:${w}`, i, 5);
    docCount[i] += 5;
  });

  const logLik = new Map<string, number[]>();
  for (const [term, row] of termDocs) {
    const total = row.reduce((a, b) => a + b, 0);
    if (total < MIN_TERM_WORKS) continue; // too rare to say anything
    // Presence rate per lens, smoothed; scored against the mean rate so common words cancel out.
    const rates = row.map((n, i) => (n + 0.5) / (docCount[i] + 1));
    const mean = rates.reduce((a, b) => a + b, 0) / rates.length;
    logLik.set(term, rates.map((r) => Math.max(-MAX_TERM_PULL, Math.min(MAX_TERM_PULL, Math.log(r / mean)))));
  }
  const byDiscipline = new Map(lenses.map((l) => [l.discipline as string, l.id]));
  return { lensIds, logLik, byDiscipline };
}

function classify(model: Model, input: LensInferInput, lensName: (id: string) => string): InferredLens | null {
  const f = features(input);
  const scores = model.lensIds.map(() => 0);
  const contributions: Array<{ term: string; per: number[] }> = [];
  for (const [term, weight] of f) {
    const ll = model.logLik.get(term);
    if (!ll) continue;
    const per = ll.map((v) => v * weight);
    per.forEach((v, i) => (scores[i] += v));
    contributions.push({ term, per });
  }
  if (contributions.length >= MIN_TERMS) {
    // Words in one abstract are far from independent, so the summed evidence is tempered by the
    // square root of its weight; otherwise every work would come out as near certain.
    const totalWeight = contributions.reduce((a, c) => a + (f.get(c.term) ?? 1), 0);
    const temper = 1 / Math.sqrt(totalWeight);
    for (let i = 0; i < scores.length; i++) scores[i] *= temper * 2;
    const home = input.discipline ? model.lensIds.indexOf(model.byDiscipline.get(input.discipline) ?? "") : -1;
    if (home >= 0) scores[home] += DISCIPLINE_PRIOR;
    const max = Math.max(...scores);
    const exp = scores.map((s) => Math.exp(s - max));
    const sum = exp.reduce((a, b) => a + b, 0);
    const best = scores.indexOf(max);
    const confidence = exp[best] / sum;
    if (confidence >= MIN_CONFIDENCE) {
      const top = contributions
        .filter((c) => c.per[best] > 0)
        .sort((a, b) => b.per[best] - a.per[best])
        .slice(0, 4)
        .map((c) => c.term.slice(2))
        .filter((t, i, all) => all.indexOf(t) === i);
      return {
        lens_id: model.lensIds[best],
        inferred: true,
        method: "keywords",
        confidence: Math.round(confidence * 100) / 100,
        rationale: `Inferred from its keywords and text (${top.join(", ")}).`,
      };
    }
  }
  const fallback = input.discipline ? model.byDiscipline.get(input.discipline) : undefined;
  if (fallback) {
    return {
      lens_id: fallback,
      inferred: true,
      method: "discipline",
      confidence: 0.4,
      rationale: `Inferred from its discipline (${input.discipline}): no clear keyword match, so it is filed under ${lensName(fallback)}.`,
    };
  }
  return null;
}

/** Best lens for every work that has none. Works that already have a lens are the training set. */
export function inferLenses(lenses: LensConfig[], works: LensInferInput[]): Map<string, InferredLens> {
  const out = new Map<string, InferredLens>();
  if (lenses.length === 0) return out;
  const model = train(lenses, works.filter((w) => w.lens_ids.length > 0));
  const names = new Map(lenses.map((l) => [l.id, l.name]));
  for (const w of works) {
    if (w.lens_ids.length > 0) continue;
    const got = classify(model, w, (id) => names.get(id) ?? id);
    if (got) out.set(w.id, got);
  }
  return out;
}

/**
 * How well the text matcher recovers lenses it was not shown: every fifth tagged work is held out,
 * the rest train the model. `decided` is how many held-out works got a keyword match at all.
 */
export function evaluateLensInference(lenses: LensConfig[], works: LensInferInput[]): { held_out: number; decided: number; correct: number; accuracy: number } {
  const tagged = works.filter((w) => w.lens_ids.length > 0);
  const model = train(lenses, tagged.filter((_, i) => i % 5 !== 0));
  let held = 0;
  let decided = 0;
  let correct = 0;
  tagged.forEach((w, i) => {
    if (i % 5 !== 0) return;
    held += 1;
    const got = classify(model, { ...w, discipline: undefined, lens_ids: [] }, (id) => id);
    if (!got) return;
    decided += 1;
    if (w.lens_ids.includes(got.lens_id)) correct += 1;
  });
  return { held_out: held, decided, correct, accuracy: decided ? Math.round((correct / decided) * 1000) / 1000 : 0 };
}
