// The papers a paper cites: its reference list read from its own text, and the places in the text that
// cite an entry of it ("[62, 64]", "(Risko & Gilbert, 2016)"), so that a tap on one can say what it is.
//
// Works on blocks of plain text, so that the PDF reader (learnText.ts) and the Markdown reader
// (readerBlocks.ts) share it. A citation is only found when its entry is in the list: a number or a
// year in brackets that names no entry is left as text.

/** A block of a paper's text, as either reader has it. */
export interface PlainBlock {
  heading: boolean;
  text: string;
}

/** One entry of the reference list. */
export interface Reference {
  /** Its number, in a numbered list. */
  n?: number;
  /** The entry as the paper prints it, without its number. */
  text: string;
  /** What a note on the work is known to be under, when it is opened from that note. */
  noteId?: string;
}

export interface ReferenceList {
  refs: Reference[];
  /** The texts of the blocks the list was read from: nothing in them is a citation. */
  listed: ReadonlySet<string>;
}

/** A stretch of a block's text that cites. */
export interface Citation {
  from: number;
  /** Exclusive. */
  to: number;
  /** The entries it names, as places in the list. */
  refs: number[];
  /** The entries of the whole bracket it is in, for moving between them. */
  group: number[];
}

export const NO_REFERENCES: ReferenceList = { refs: [], listed: new Set() };
const NO_CITATIONS: Citation[] = [];

const LIST_NAME = "(?:references(?: and notes| cited)?|reference list|bibliography|works cited|literature cited)";
const LIST_HEADING = new RegExp(`^(?:\\d+(?:\\.\\d+)*\\.?\\s*)?${LIST_NAME}\\s*:?$`, "i");
/** A heading the PDF's text runs into the first entry ("REFERENCES 1. Alexander, C. ..."). */
const RUN_IN = /^(?:REFERENCES|References|BIBLIOGRAPHY|Bibliography)\s+(?=[[\d\p{Lu}])/u;
const YEAR = /\b(?:19|20)\d\d[a-z]?\b/;
/** A year, or what stands in its place. */
const DATED = /\b(?:19|20)\d\d[a-z]?\b|\((?:in press|forthcoming|n\.\s?d\.)\)/i;
/** Entries a list must have before its numbers are believed. */
const MIN_ENTRIES = 3;
const MAX_ENTRY = 1500;

const fold = (s: string): string =>
  s
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/[’‘]/g, "'")
    .toLowerCase();

/** Stops at the year that follows the authors ("... and F. Paulovich. 2012."): its title is still to come. */
const AT_ITS_YEAR = /(?:\.\s|\()(?:19|20)\d\d[a-z]?\)?\.?$/;
/** Whether an entry could end where it does: it has its year, and something besides. */
const complete = (s: string): boolean => {
  const t = s.trim();
  return t.length >= 60 && DATED.test(t) && /[.?!\d/)\]]$/.test(t) && !AT_ITS_YEAR.test(t);
};

/** Entries numbered "[1]" or "1.", in order; the numbers must run on from 1, a few may be missing. */
function numbered(blocks: PlainBlock[], marker: RegExp): { refs: Reference[]; listed: Set<string> } {
  const refs: Reference[] = [];
  const listed = new Set<string>();
  let last = 0;
  // Once the next heading is reached only a further number carries the list on.
  let closed = false;
  const marks = blocks.flatMap((b, block) => [...b.text.matchAll(marker)].map((m) => ({ block, n: Number(m[1]), at: m.index, end: m.index + m[0].length })));
  const kept = marks.filter((m, i) => {
    // The very next number, or a little further on when the next is nowhere below (the PDF lost it).
    const next = m.n === last + 1 || (last > 0 && m.n > last && m.n <= last + 4 && !marks.slice(i + 1).some((o) => o.n > last && o.n < m.n));
    if (next) last = m.n;
    return next;
  });
  for (const [i, b] of blocks.entries()) {
    const found = kept.filter((m) => m.block === i);
    const before = (found.length ? b.text.slice(0, found[0].at) : b.text).trim();
    const open = refs[refs.length - 1];
    if (b.heading && !found.length) {
      closed = true;
      continue;
    }
    // Words before the first number carry on the entry above, unless it was finished: then they are a
    // running head, a footnote or the end of a column.
    if (before && open && !closed && !complete(open.text)) {
      open.text = `${open.text} ${before}`.slice(0, MAX_ENTRY);
      listed.add(b.text);
    }
    found.forEach((f, i) => {
      refs.push({ n: f.n, text: b.text.slice(f.end, found[i + 1]?.at).trim().slice(0, MAX_ENTRY) });
      listed.add(b.text);
      closed = false;
    });
  }
  return { refs, listed };
}

/** "Risko, E. F.", "Myra Cheng, Sunny Yu", "OpenAI.", "van Dijck, J.": a line that can begin an entry. */
const ENTRY_START = /^(?:\[[^\]]{3,60}\]\s*)?(?:(?:van|von|de|der|den|di|da|la|le|del|dos|ten|ter)\s+){0,3}\p{Lu}[\p{L}.'’ -]{1,80}?(?:[,.(&]|\sand\s|\set\sal)/u;

/** Where one entry ends and the next begins inside a block: "... 1085. Baranski, J. V., & Petrusic, W. M. (1994)." */
const NEXT_ENTRY = /(?<=[.\d]\s)(?=\p{Lu}[\p{L}'’-]+,\s\p{Lu}\.[^()]{0,250}\((?:19|20)\d\d[a-z]?\))/u;

/** Entries with no numbers: one to a block, or several that the reader ran together. */
function unnumbered(blocks: PlainBlock[], headed: boolean): { refs: Reference[]; listed: Set<string> } {
  const refs: Reference[] = [];
  const listed = new Set<string>();
  // The entry the last block was part of, which the next may carry on.
  let running = false;
  const pieces = blocks.flatMap((b) => (b.heading ? [b] : b.text.trim().split(NEXT_ENTRY).map((text) => ({ heading: false, text, whole: b.text }))));
  for (const b of pieces) {
    const text = b.text.trim();
    if (b.heading) {
      running = false;
      // The first heading after some entries ends the list (an appendix).
      if (headed && refs.length >= MIN_ENTRIES) break;
      continue;
    }
    const open = refs[refs.length - 1];
    const starts = ENTRY_START.test(text);
    // Without a heading to say where the list is, an entry must look like one: a year near its authors.
    const sure = starts && YEAR.test(text) && (headed || (text.length < 900 && /^[^()]{3,300}\((?:19|20)\d\d[a-z]?\)[.,]?(?:\s|$)/.test(text)));
    if (sure && !(open && headed && !DATED.test(open.text))) refs.push({ text: text.slice(0, MAX_ENTRY) });
    else if ((headed || running) && open && !complete(open.text)) open.text = `${open.text} ${text}`.slice(0, MAX_ENTRY);
    else if (headed && starts) refs.push({ text: text.slice(0, MAX_ENTRY) });
    else {
      running = false;
      continue;
    }
    running = true;
    listed.add("whole" in b ? (b.whole as string) : b.text);
  }
  // A label the list prints before each entry ("[Askell et al., 2021] Askell, A., ...").
  return { refs: refs.filter((r) => YEAR.test(r.text)).map((r) => ({ text: r.text.replace(/^\[[^\]]{3,60}\]\s*/, "") })), listed };
}

/** The reference list of a paper, from its blocks in reading order. Empty when it has none that can be read. */
export function referenceList(blocks: readonly PlainBlock[]): ReferenceList {
  let start = -1;
  let rest: PlainBlock[] = [];
  for (let i = blocks.length - 1; i >= 0 && start < 0; i--) {
    const t = blocks[i].text.trim();
    if (LIST_HEADING.test(t)) {
      start = i;
      rest = blocks.slice(i + 1);
    } else if (!blocks[i].heading && RUN_IN.test(t)) {
      start = i;
      rest = [{ heading: false, text: t.replace(RUN_IN, "") }, ...blocks.slice(i + 1)];
    }
  }
  const headed = start >= 0;
  const from = headed ? rest : blocks.slice(Math.floor(blocks.length / 3));
  for (const marker of [/\[(\d{1,3})\]\s*/g, /(?<![,:(–-]\s?|\d)(?<!\bno\.\s?)\b(\d{1,3})\.\s*(?=[\p{Lu}"“‘'])/gu]) {
    const got = numbered(from, marker);
    // (Without a heading, the first numbers met are the text's own citations or its sections.)
    if (got.refs.length >= MIN_ENTRIES && headed && got.refs.filter((r) => YEAR.test(r.text)).length >= got.refs.length * 0.6)
      return withHead(got, blocks[start].text);
  }
  const got = unnumbered(from, headed);
  return got.refs.length >= MIN_ENTRIES ? withHead(got, headed ? blocks[start].text : "") : NO_REFERENCES;
}

const withHead = (got: { refs: Reference[]; listed: Set<string> }, head: string): ReferenceList => ({ refs: got.refs, listed: got.listed.add(head) });

/** The surname an entry is filed under, folded: the last word of its first author's surname or name. */
export function firstSurnameOf(entry: string): string {
  const head = entry.split(/,|\(|\s(?:and|et)\s|\s?&\s?|(?<=\p{L}{3})\.(?:\s|$)|\b(?:19|20)\d\d/u)[0];
  const words = head.split(/\s+/).filter((w) => w && !/^(?:\p{Lu}\.?-?){1,3}$/u.test(w));
  return fold(words[words.length - 1] ?? "").replace(/[^a-z']/g, "");
}

/** The years an entry has: `own`, where its date is printed, and `any` elsewhere in it. Links, DOIs and
 * the day a page was read have years of their own, which are not the entry's. */
function yearsOf(entry: string): { own: string[]; any: string[] } {
  const clean = entry.replace(/https?:\s?\/\/\S+|\b10\.\d{4,9}\/\S+|\(?\b(?:accessed|retrieved|last visited)\b.{0,40}?(?:19|20)\d\d\)?/gi, " ");
  const any = clean.match(/\b(?:19|20)\d\d[a-z]?\b/g) ?? [];
  const own = /\(((?:19|20)\d\d[a-z]?)\b[^)]{0,20}\)|\.\s((?:19|20)\d\d[a-z]?)\.\s/.exec(clean);
  // ("... Computational Linguistics, 50(1):237–291, 2024.": with no year after the authors, the last one.)
  const date = own?.[1] ?? own?.[2] ?? any[any.length - 1];
  return { own: date ? [date] : [], any };
}

/** A name as surnames are filed: folded, letters only, without a possessive. */
const nameKey = (s: string): string => fold(s).replace(/'s?$/, "").replace(/[^a-z']/g, "");

export interface CitationIndex {
  byNumber: ReadonlyMap<number, number>;
  bySurname: ReadonlyMap<string, number[]>;
  refs: readonly Reference[];
  years: ReadonlyArray<{ own: string[]; any: string[] }>;
  listed: ReadonlySet<string>;
}

export function citationIndex(list: ReferenceList): CitationIndex {
  const byNumber = new Map<number, number>();
  const bySurname = new Map<string, number[]>();
  list.refs.forEach((r, i) => {
    if (r.n !== undefined) byNumber.set(r.n, i);
    else {
      const s = firstSurnameOf(r.text);
      if (s.length > 1) bySurname.set(s, [...(bySurname.get(s) ?? []), i]);
    }
  });
  return { byNumber, bySurname, refs: list.refs, years: list.refs.map((r) => yearsOf(r.text)), listed: list.listed };
}

/** "[55]", "[62, 64]", "[12–15]", "[e.g., 7, 27]", "[55, p. 20]". */
const BRACKET = /\[((?:(?:see|also|e\.g\.|i\.e\.|cf\.)[\s,]*)*)(\d{1,3}(?:\s*[,;–—-]\s*\d{1,3})*)((?:,\s*(?:pp?\.|§|ch\.|sec\.)[^\]]{1,20})?)\]/gi;
const NAME = "\\p{Lu}[\\p{L}\\u0300-\\u036f'’‐-]+";
const ONE_NAME = new RegExp(NAME, "gu");
const PARTICLES = "(?:(?:van|von|de|der|den|di|da|la|le|del|dos|ten|ter)\\s){0,3}";
/** "Risko & Gilbert, 2016", "Risko and Gilbert (2016)", "Cheng et al., 2025a, 2026". */
const AUTHOR_YEAR = new RegExp(
  `(${NAME})((?:,\\s${PARTICLES}(?!and\\b)${NAME})*,?\\s(?:and|&)\\s${PARTICLES}${NAME}|,?\\set\\sal\\.?)?(?:['’]s?)?,?\\s*[([]?\\s*((?:19|20)\\d\\d[a-z]?(?:\\s*,\\s*(?:(?:19|20)\\d\\d[a-z]?|[a-h](?![\\p{L}])))*)(?![\\d\\p{L}])`,
  "gu",
);

const MAX_RANGE = 40;

/** Where a block's text cites an entry of the list, in order and never overlapping. */
export function citationsIn(text: string, index: CitationIndex): Citation[] {
  if (!index.refs.length || index.listed.has(text)) return NO_CITATIONS;
  return index.byNumber.size ? numberCitations(text, index) : authorCitations(text, index);
}

function numberCitations(text: string, index: CitationIndex): Citation[] {
  const out: Citation[] = [];
  for (const m of text.matchAll(BRACKET)) {
    const base = m.index + 1 + m[1].length;
    const parts: Citation[] = [];
    let known = true;
    for (const p of m[2].matchAll(/(\d{1,3})(?:\s*[–—-]\s*(\d{1,3}))?/g)) {
      const a = Number(p[1]);
      const b = p[2] ? Number(p[2]) : a;
      const refs: number[] = [];
      for (let n = a; n <= b && n - a < MAX_RANGE; n++) {
        const at = index.byNumber.get(n);
        if (at !== undefined) refs.push(at);
      }
      // "[0, 1]" is an interval: every number has to be in the list.
      if (b < a || !index.byNumber.has(a) || !index.byNumber.has(b)) known = false;
      parts.push({ from: base + p.index, to: base + p.index + p[0].length, refs, group: [] });
    }
    if (!known || !parts.length) continue;
    const group = [...new Set(parts.flatMap((p) => p.refs))];
    // Together they cover the whole bracket, so that a fingertip beside a number still finds it.
    parts.forEach((p, i) => {
      p.group = group;
      p.from = i ? parts[i - 1].to : m.index;
      p.to = i === parts.length - 1 ? m.index + m[0].length : p.to + 1;
    });
    out.push(...parts);
  }
  return out;
}

function authorCitations(text: string, index: CitationIndex): Citation[] {
  const out: Citation[] = [];
  for (const m of text.matchAll(AUTHOR_YEAR)) {
    const own = index.bySurname.get(nameKey(m[1]));
    if (!own) continue;
    // Every author named has to be in the entry: "Boldt, Schiffer, & Yeung, 2019" is not another Boldt 2019.
    const others = (m[2]?.match(ONE_NAME) ?? []).map(nameKey);
    const named = others.length ? own.filter((i) => others.every((o) => fold(index.refs[i].text).replace(/[^a-z']/g, "").includes(o))) : own;
    const refs: number[] = [];
    let year = "";
    for (const y of m[3].split(/\s*,\s*/)) {
      // "2019a, b": the letter belongs to the year before it.
      year = y.length === 1 ? `${year.slice(0, 4)}${y}` : y;
      // Where the entry's date is first, then a year anywhere in it; the letter too, then without it.
      const has = (want: string, where: "own" | "any") =>
        named.filter((i) => index.years[i][where].some((have) => (want.length === 4 ? have.slice(0, 4) : have) === want));
      const fits = [has(year, "own"), has(year, "any"), has(year.slice(0, 4), "own"), has(year.slice(0, 4), "any")].find((f) => f.length);
      for (const i of fits ?? []) if (!refs.includes(i)) refs.push(i);
    }
    if (refs.length) out.push({ from: m.index, to: m.index + m[0].length, refs, group: refs });
  }
  return out;
}

/** Pieces of a block's text cut at its citations; `cite` is the citation's place in `cites`. */
export function splitByCitations<T extends { text: string }>(pieces: readonly T[], cites: readonly Citation[]): Array<T & { cite?: number }> {
  if (!cites.length) return pieces as Array<T & { cite?: number }>;
  const out: Array<T & { cite?: number }> = [];
  let at = 0;
  let k = 0;
  for (const p of pieces) {
    const end = at + p.text.length;
    let pos = at;
    while (pos < end) {
      while (k < cites.length && cites[k].to <= pos) k++;
      const c = cites[k];
      const inside = !!c && c.from <= pos;
      const stop = Math.min(end, !c ? end : inside ? c.to : c.from);
      const piece = { ...p, text: p.text.slice(pos - at, stop - at) };
      out.push(inside ? { ...piece, cite: k } : piece);
      pos = stop;
    }
    at = end;
  }
  return out;
}
