// Speed reading (one word at a time, in the same place): splitting an abstract into words, the letter
// the eye rests on, how long each word stays up, and the line or paragraph around it.

export interface SpeedWord {
  text: string;
  /** Which paragraph of the abstract the word is in, from 0. */
  para: number;
  /** Which line of its paragraph, from 0, for the "current line" periphery. */
  line: number;
  /** Which sentence of the abstract, from 0. */
  sentence: number;
  /** The second part of a hyphenated word: no space before it when shown in a line. */
  joined?: boolean;
}

/**
 * What shows round the word: nothing, the current line or paragraph faintly below it, or the sentence
 * or paragraph in place round it (the text moves so the word stays put).
 */
export type Periphery = "off" | "line" | "paragraph" | "sentence-around" | "paragraph-around";
export const PERIPHERIES: readonly Periphery[] = ["off", "line", "paragraph", "sentence-around", "paragraph-around"];
export const isAround = (p: Periphery) => p === "sentence-around" || p === "paragraph-around";

export interface SpeedSettings {
  wpm: number;
  periphery: Periphery;
  /** How strongly the text round the word shows, from MIN_DIM to MAX_DIM. */
  dim: number;
}

export const WPM_PRESETS = [200, 250, 300, 350, 400, 450, 500, 600, 700, 800] as const;
export const MIN_WPM = 100;
export const MAX_WPM = 1200;
export const WPM_STEP = 25;
export const MIN_DIM = 0.1;
export const MAX_DIM = 0.7;
export const DEFAULT_SPEED: SpeedSettings = { wpm: 300, periphery: "off", dim: 0.3 };

export function clampDim(n: number): number {
  if (!Number.isFinite(n)) return DEFAULT_SPEED.dim;
  return Math.min(MAX_DIM, Math.max(MIN_DIM, Math.round(n * 100) / 100));
}

/** Roughly how many characters make up a line of the periphery. */
export const LINE_CHARS = 64;

export function clampWpm(n: number): number {
  if (!Number.isFinite(n)) return DEFAULT_SPEED.wpm;
  return Math.min(MAX_WPM, Math.max(MIN_WPM, Math.round(n)));
}

/** Splits a hyphenated word after each hyphen between letters: "peer-reviewed" is "peer-", "reviewed". */
export function splitHyphens(word: string): string[] {
  return word.split(/(?<=[\p{L}\p{N}]-)(?=[\p{L}\p{N}])/u);
}

const ENDS_SENTENCE = /[.!?]["'”’)\]]*$/;

/** Short forms that end in a full stop without ending the sentence. */
const ABBREVIATIONS = new Set(
  ["e.g.", "i.e.", "etc.", "et al.", "al.", "vs.", "cf.", "fig.", "figs.", "eq.", "eqs.", "no.", "nos.", "vol.", "pp.", "p.", "ch.", "sec.", "approx.", "ca.", "dr.", "prof.", "mr.", "mrs.", "ms.", "st.", "jr.", "inc.", "ltd.", "co.", "resp.", "viz."]
);

/** Whether a word ends a sentence; with the next word, a stop before a lower-case word does not. */
export function endsSentence(word: string, next?: string): boolean {
  if (!ENDS_SENTENCE.test(word)) return false;
  const bare = word.toLowerCase().replace(/^[("'“‘\[]+/, "").replace(/["'”’)\]]+$/, "");
  if (bare.endsWith(".") && (ABBREVIATIONS.has(bare) || /^(\p{L}\.){2,}$/u.test(bare))) return false;
  if (next !== undefined && /^["'“‘(\[]*\p{Ll}/u.test(next)) return false;
  return true;
}

/** The abstract's words, by paragraph (a blank line, or a line break, starts a new one), and broken into lines. */
export function speedWords(text: string, lineChars = LINE_CHARS): SpeedWord[] {
  const out: SpeedWord[] = [];
  const paras = text
    .normalize("NFC")
    .split(/\n+/)
    .map((p) => p.trim())
    .filter(Boolean);
  let sentence = 0;
  paras.forEach((p, para) => {
    let line = 0;
    let used = 0;
    const all = p.split(/\s+/).filter(Boolean);
    all.forEach((whole, n) => {
      splitHyphens(whole).forEach((w, k) => {
        const gap = used > 0 && k === 0 ? 1 : 0;
        if (used > 0 && used + gap + w.length > lineChars) {
          line++;
          used = 0;
        }
        used += (used > 0 ? gap : 0) + w.length;
        out.push({ text: w, para, line, sentence, ...(k > 0 ? { joined: true } : {}) });
      });
      if (endsSentence(whole, all[n + 1])) sentence++;
    });
    // A paragraph always ends a sentence.
    if (out.length && out[out.length - 1].sentence === sentence) sentence++;
  });
  return out;
}

const LETTER = /[\p{L}\p{N}]/u;

/**
 * The letter the eye rests on (its optimal recognition point): a little left of the middle of the word,
 * leading punctuation not counted. Returns an index into the word as written.
 */
/** The word's characters as the reader sees them: an accent or emoji modifier stays with its letter. */
function graphemes(word: string): string[] {
  const Seg = (Intl as unknown as { Segmenter?: new (l?: string, o?: { granularity: string }) => { segment(s: string): Iterable<{ segment: string }> } }).Segmenter;
  if (Seg) return Array.from(new Seg(undefined, { granularity: "grapheme" }).segment(word), (g) => g.segment);
  return Array.from(word);
}

export function focusIndex(word: string): number {
  const chars = graphemes(word);
  let start = chars.findIndex((c) => LETTER.test(c));
  if (start < 0) return Math.floor((chars.length - 1) / 2);
  let end = chars.length - 1;
  while (end > start && !LETTER.test(chars[end])) end--;
  const len = end - start + 1;
  const at = len <= 1 ? 0 : len <= 5 ? 1 : len <= 9 ? 2 : len <= 13 ? 3 : 4;
  // Index in UTF-16 code units, for slicing the string.
  return chars.slice(0, start + at).join("").length;
}

/** Splits a word round its focus letter: before, the letter, after. */
export function splitAtFocus(word: string): [string, string, string] {
  const i = focusIndex(word);
  const ch = graphemes(word.slice(i))[0] ?? "";
  return [word.slice(0, i), ch, word.slice(i + ch.length)];
}

/** How long a word stays up, in ms: longer at the end of a sentence or clause, and for long words. */
export function wordDelay(word: string, wpm: number, ends = endsSentence(word)): number {
  const base = 60000 / clampWpm(wpm);
  let f = 1;
  if (ends) f = 2.2;
  else if (/[;:]["'”’)\]]*$/.test(word)) f = 1.8;
  else if (/[,)\u2013\u2014]["'”’)\]]*$/.test(word)) f = 1.4;
  const letters = word.replace(/[^\p{L}\p{N}]/gu, "").length;
  if (letters > 8) f += Math.min(0.6, (letters - 8) * 0.08);
  return Math.round(base * f);
}

/** The time left from word `from` (included) to the end, in ms. */
export function timeLeft(words: SpeedWord[], from: number, wpm: number): number {
  let t = 0;
  for (let i = Math.max(0, from); i < words.length; i++) t += wordDelay(words[i].text, wpm, sentenceEnd(words, i));
  return t;
}

/** The indices of the words shown faintly round the current one, [start, end). */
export function peripheryRange(words: SpeedWord[], i: number, mode: Periphery): [number, number] {
  const w = words[i];
  if (!w || mode === "off") return [i, i];
  const same = (o: SpeedWord) =>
    o.para === w.para &&
    (mode === "paragraph" || mode === "paragraph-around" || (mode === "sentence-around" ? o.sentence === w.sentence : o.line === w.line));
  let a = i;
  while (a > 0 && same(words[a - 1])) a--;
  let b = i + 1;
  while (b < words.length && same(words[b])) b++;
  return [a, b];
}

/** The start of the sentence before the one word `i` is in (or of its own, if `i` is well into it). */
/** Whether word `i` is the last of its sentence. */
export function sentenceEnd(words: SpeedWord[], i: number): boolean {
  return i >= 0 && i < words.length && (i === words.length - 1 || words[i + 1].sentence !== words[i].sentence);
}

export function sentenceBack(words: SpeedWord[], i: number): number {
  const ends = (k: number) => sentenceEnd(words, k);
  let s = Math.min(i, words.length - 1);
  // The start of the current sentence.
  while (s > 0 && !ends(s - 1)) s--;
  if (i - s > 2 || s === 0) return s;
  // Already at its start: go to the start of the one before.
  let p = s - 1;
  while (p > 0 && !ends(p - 1)) p--;
  return Math.max(0, p);
}

const KEY = "lw.speedRead";

export function loadSpeedSettings(): SpeedSettings {
  try {
    const raw = typeof localStorage !== "undefined" ? localStorage.getItem(KEY) : null;
    if (!raw) return { ...DEFAULT_SPEED };
    const v = JSON.parse(raw) as Partial<SpeedSettings>;
    const periphery: Periphery = PERIPHERIES.includes(v.periphery as Periphery) ? (v.periphery as Periphery) : "off";
    return { wpm: v.wpm == null ? DEFAULT_SPEED.wpm : clampWpm(Number(v.wpm)), periphery, dim: v.dim == null ? DEFAULT_SPEED.dim : clampDim(Number(v.dim)) };
  } catch {
    return { ...DEFAULT_SPEED };
  }
}

export function saveSpeedSettings(s: SpeedSettings): void {
  try {
    localStorage.setItem(KEY, JSON.stringify(s));
  } catch {
    // Private mode or full: the settings last for this visit only.
  }
}
