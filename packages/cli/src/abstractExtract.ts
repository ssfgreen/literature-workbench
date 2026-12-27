// Pick the abstract out of a paper's converted Markdown (the output of python/pdf_to_markdown.py).
//
// Used by `lit zotero ingest` for records no API has an abstract for: the owner fetches the PDF into
// Zotero, the worker converts it, and the text found here is what the record is screened on.
//
// Three outcomes, most trusted first:
//   "pdf"          a labelled abstract ("Abstract", "Summary", a structured abstract), or the first
//                  substantial paragraph that sits between the title block and the Introduction heading,
//                  or the executive summary of a report, which can start several pages in
//   "pdf_excerpt"  nothing could be picked out with confidence: the opening of the body text instead,
//                  clearly marked as an excerpt so that nobody mistakes it for the authors' abstract
//   null           the conversion holds too little prose to judge anything on (a scan with no text)
//
// Apart from a report's executive summary, the extractor only reads the opening pages, and prefers saying "excerpt" to guessing.

export interface ExtractedAbstract {
  text: string;
  source: "pdf" | "pdf_excerpt";
  /** How the text was found, for the job report and for debugging. */
  method: "abstract_heading" | "abstract_inline" | "structured_abstract" | "before_introduction" | "executive_summary" | "excerpt";
}

/** Bounds for a confident abstract, in characters of cleaned text. */
export const ABSTRACT_MIN_CHARS = 250;
export const ABSTRACT_MAX_CHARS = 3500;
/** Length of the fallback excerpt. */
export const EXCERPT_CHARS = 1500;
const EXCERPT_MIN_CHARS = 200;
/** Only the opening of the paper is searched: an abstract is never deep inside it. */
const HEAD_BLOCKS = 140;
const HEAD_PAGES = 3;
/** A report puts its cover, publisher page and contents before the executive summary. */
const REPORT_HEAD_PAGES = 15;
/** An executive summary runs longer than an abstract: enough for the study and its key conclusions. */
const EXECUTIVE_SUMMARY_MAX_CHARS = 5000;
const EXECUTIVE_SUMMARY_RE = /^(?:(?:\d+|[ivx]+)[.)]?\s+)?executive summary\s*[:.]?$/i;

interface Block {
  /** Cleaned text: no Markdown markers, single spaces. */
  text: string;
  heading: boolean;
  page: number;
}

const LABEL_WORDS = "abstract|summary|executive summary|synopsis";
const LABEL_ONLY_RE = new RegExp(`^(?:${LABEL_WORDS})\\s*[:.]?$`, "i");
// "Abstract: We show", "Abstract. We show", "Abstract — We show", "ABSTRACT We show" (a capitalised label then a sentence).
const LABEL_INLINE_RE = new RegExp(`^(?:${LABEL_WORDS})\\s*(?:[:.\\u2014\\u2013-]+\\s*|\\s+(?=[A-Z"\\u201c(]))`, "i");
const LABEL_INLINE_CASED_RE = /^(?:Abstract|ABSTRACT|Summary|SUMMARY)\b/;
// Elsevier's first page when it converts to one paragraph: "ARTICLE INFO ABSTRACT Handling editor: A. Name This study ..."
const ELSEVIER_INLINE_RE = /^ARTICLE ?INFO ?ABSTRACT\s+(?:Handling editor:\s+(?:[A-Z][\w.\u00C0-\u024F'-]*\s+){1,4}?(?=[A-Z][a-z]*\s+[a-z]))?/;

const INTRO_RE = /^(?:(?:\d+|[ivx]+)[.)]?\s+)?(?:introduction|background and motivation|motivation)\b/i;
/** A block that ends an abstract: the next section, or the front matter that follows it. */
const STOP_RE =
  /^(?:(?:\d+|[ivx]+)[.)]?\s+)?(?:introduction\b|key\s?words?\b|index terms\b|ccs concepts\b|additional key ?words\b|acm reference format\b|categories and subject descriptors\b|general terms\b|author keywords\b|jel classification\b|article info\b|contents\b|table of contents\b|significance statement\b|public significance\b)/i;

/** Publisher and licence boilerplate, author notes and citation lines: never part of an abstract. */
const BOILERPLATE_RE =
  /^(?:(?:fig(?:ure)?|table)\.?\s*\d|permission to make digital|\W{0,2}(?:both |all |these )?authors? contributed equally|©|\(c\)\s|copyright\b|authors?[’']?s?[’']? (?:addresses|contact|affiliations?|note)|corresponding author|\*?\s*correspondence\b|address correspondence|requests for reprints|edited by\b|reviewed by\b|received\b|accepted\b|published\b|citation\b|cite this|how to cite|to cite this|this work is licensed|this is an open[- ]access article|open access\b|contents lists available|journal homepage|check for updates|acm reference format|ccs concepts|key\s?words?\b|index terms|additional key ?words|doi\s*:|https?:\/\/|www\.|issn\b|isbn\b|preprint\b|under review\b|arxiv:|article history|available online|peer review|funding\b|acknowledge?ments?\b|conflicts? of interest|competing interests|data availability|supplementa(?:l|ry) (?:material|information)|the preparation of this|this (?:research|work|study|paper|article) was (?:supported|funded)|download(?:ed)? (?:from|by)|to link to this article|full terms|see (?:discussions|related)|all rights reserved|published (?:by|online|in)\b|presented at\b|proceedings of\b|in proceedings\b)/i;

const STRUCTURED_LABEL_RE =
  /\b(?:background|introduction|objectives?|purpose|aims?|methods?|methodology|design|results?|findings|conclusions?|discussion|implications|significance)\s*[:.—]\s/gi;

function stripMarkup(s: string): string {
  return s
    .replace(/<sup>.*?<\/sup>/gi, "")
    .replace(/<[^>]+>/g, " ")
    .replace(/!\[[^\]]*\]\([^)]*\)/g, " ")
    .replace(/\[([^\]]+)\]\((?:[^)]+)\)/g, "$1")
    .replace(/`+/g, "")
    .replace(/(\*\*|__)/g, "")
    .replace(/(^|[\s(])[*_]+(?=\S)/g, "$1")
    .replace(/(\S)[*_]+(?=[\s).,;:!?]|$)/g, "$1")
    // Letter-spaced headings as Elsevier prints them: "A B S T R A C T".
    .replace(/\b(?:[A-Z] ){3,}[A-Z]\b/g, (m) => m.replace(/ /g, ""))
    .replace(/\s+/g, " ")
    .trim();
}

/** Split the conversion into paragraph blocks, dropping what the converter added (comments, figures, tables). */
function toBlocks(md: string): Block[] {
  let body = md.replace(/^﻿?---\n[\s\S]*?\n---\n/, "");
  // Figure text recovered by the converter: a marker line followed by a fenced block or a table.
  body = body.replace(/```[\s\S]*?```/g, "\n\n").replace(/^\*\*\[Figure content[^\n]*$/gm, "");
  const blocks: Block[] = [];
  let page = 1;
  for (const raw of body.split(/\n\s*\n/)) {
    const pageMark = raw.match(/<!--\s*page\s+(\d+)\s*-->/);
    if (pageMark) page = Number(pageMark[1]);
    const chunk = raw.replace(/<!--[\s\S]*?-->/g, "").trim();
    if (!chunk) continue;
    if (/^\s*\|/.test(chunk)) {
      // Elsevier's first page converts to a two column table: "ARTICLE INFO | ABSTRACT". The abstract is one column of it.
      const rows = chunk.split("\n").map((r) => r.replace(/^\s*\|/, "").replace(/\|\s*$/, "").split("|"));
      const col = rows[0].findIndex((c) => /^\W*a\s?b\s?s\s?t\s?r\s?a\s?c\s?t\W*$/i.test(c));
      if (col !== -1) {
        const cells = rows.slice(1).filter((r) => !/^[\s:-]*$/.test(r.join(""))).map((r) => (r[col] ?? "").replace(/-?<br\s*\/?>/gi, (m) => (m.startsWith("-") ? "" : " ")));
        const text = stripMarkup(cells.join(" ").replace(/(\w)- (?=[a-z])/g, "$1"));
        blocks.push({ text: "Abstract", heading: true, page });
        if (text) blocks.push({ text, heading: false, page });
      }
      continue;
    }
    // One Markdown block can hold a heading line followed by text lines.
    let para: string[] = [];
    const flush = () => {
      const text = stripMarkup(para.join(" "));
      if (text) blocks.push({ text, heading: false, page });
      para = [];
    };
    for (const line of chunk.split("\n")) {
      const h = line.match(/^\s{0,3}#{1,6}\s+(.*)$/);
      if (h) {
        flush();
        const text = stripMarkup(h[1]);
        if (text) blocks.push({ text, heading: true, page });
      } else if (/^\s*>/.test(line)) {
        flush(); // a block quote: footnotes and author notes in these conversions
      } else {
        para.push(line.replace(/^\s*[-*+]\s+/, ""));
      }
    }
    flush();
  }
  // A short bold-only line is a heading too ("**Abstract**"); so is an all-capitals label.
  for (const b of blocks) {
    if (!b.heading && b.text.length <= 60 && (LABEL_ONLY_RE.test(b.text) || STOP_RE.test(b.text)) && !/[.!?]$/.test(b.text.replace(/[:.]$/, ""))) {
      b.heading = true;
    }
  }
  return blocks;
}

const sentenceCount = (t: string): number => (t.match(/[.!?](?:["”')\]]*)(?:\s|$)/g) ?? []).length;

/** Running text an abstract could be made of: sentences, mostly lower-case words, no address block. */
function isProse(t: string, minChars: number): boolean {
  if (t.length < minChars) return false;
  if (BOILERPLATE_RE.test(t)) return false;
  if (/\b(?:Fig(?:ure)?|Table)\.?\s*\d+[.:]/.test(t.slice(0, 60))) return false; // a caption
  const words = t.split(/\s+/);
  if (words.length < minChars / 9) return false;
  if (sentenceCount(t) < 2) return false;
  const emails = (t.match(/[\w.+-]+@[\w-]+\.[\w.-]+/g) ?? []).length;
  if (emails >= 2 || (emails === 1 && t.length < 700)) return false;
  const lower = words.filter((w) => /^[a-z][a-z'’-]*[,.;:]?$/.test(w)).length;
  if (lower / words.length < 0.55) return false; // name lists, affiliations, reference lists
  const digits = (t.match(/\d/g) ?? []).length;
  if (digits / t.length > 0.12) return false;
  return true;
}

/** Looser than isProse: words in running order, not a name list, an address block or a row of numbers. */
function looksLikeText(t: string): boolean {
  const words = t.split(/\s+/);
  const lower = words.filter((w) => /^[a-z][a-z'\u2019-]*[,.;:]?$/.test(w)).length;
  if (lower / words.length < 0.5) return false;
  if ((t.match(/[\w.+-]+@[\w-]+\.[\w.-]+/g) ?? []).length >= 1 && t.length < 700) return false;
  return (t.match(/\d/g) ?? []).length / t.length <= 0.12;
}

/** A citation of the paper itself ("Gaole He ... 2023. Knowing About Knowing ... In Proceedings of ..."). */
function isSelfCitation(t: string): boolean {
  return (
    t.length < 900 &&
    /\b(?:19|20)\d{2}[a-z]?\.\s/.test(t) &&
    /(?:\bIn\s+(?:Proceedings|\d|the\b|[A-Z])|https?:\/\/doi\.org|\bACM\b|\bpp\.|\bpages?\b|\bVol\.|\b\d+\s*\(\d+\))/.test(t)
  );
}

function tidy(text: string): string {
  return text
    .replace(/\s+/g, " ")
    .replace(/\s+([,.;:!?])/g, "$1")
    .replace(/(\w)- (?=[a-z])/g, "$1") // a word hyphenated across a line break
    .trim();
}

/** Cut at the last sentence end at or before `max` (or at `max` when there is none in reach). */
function cutAtSentence(text: string, max: number): string {
  if (text.length <= max) return text;
  const head = text.slice(0, max);
  const m = [...head.matchAll(/[.!?]["”')\]]*\s/g)].pop();
  return m && m.index !== undefined && m.index > max * 0.5 ? head.slice(0, m.index + 1).trim() : `${head.trim()}…`;
}

const CITATION_RE = /\[\d+(?:[,\u2013-]\s?\d+)*\]|\((?:[A-Z][\w\u00C0-\u024F'\u2019-]+(?: et al\.?| (?:and|&) [A-Z][\w\u00C0-\u024F'\u2019-]+)?,? (?:19|20)\d{2}[a-z]?(?:; ?)?)+\)|\(\d{1,3}(?:[,\u2013-] ?\d{1,3})*\)/;
const unfinished = (t: string): boolean => !/[.!?]["\u201d')\]]*$/.test(t.trim());

/**
 * The abstract that starts at block `start` (or with `firstText`), up to the next section.
 * A two column first page is converted with the copyright notice, and sometimes the opening of the
 * introduction, in between the halves of the abstract, so boilerplate is stepped over and a later
 * paragraph is only taken when it continues the text or (`multi`) reads as a further abstract paragraph.
 */
function collect(blocks: Block[], start: number, opts: { firstText?: string; multi: boolean }): string {
  const parts: string[] = [];
  let total = 0;
  if (opts.firstText) {
    parts.push(opts.firstText);
    total = opts.firstText.length;
  }
  const startPage = blocks[Math.max(0, start - 1)]?.page ?? 1;
  let skipped = 0;
  let strayFragment = false;
  for (let i = start; i < blocks.length; i++) {
    const b = blocks[i];
    const last = parts[parts.length - 1] ?? "";
    if (b.heading) {
      // Before any text is found, a heading that only repeats front matter the converter interleaved is skipped.
      if (parts.length === 0 && !STOP_RE.test(b.text) && !INTRO_RE.test(b.text) && b.text.length < 80) continue;
      break;
    }
    if (STOP_RE.test(b.text)) break;
    if (b.page > startPage + 1) break;
    if (BOILERPLATE_RE.test(b.text) || isSelfCitation(b.text)) {
      if (++skipped > 6) break;
      continue;
    }
    if (parts.length === 0) {
      // The paragraph under the label: taken on lighter evidence than an unlabelled one.
      if (b.text.length < 80 || !looksLikeText(b.text) || /^[a-z]/.test(b.text)) continue;
    } else {
      if (unfinished(last)) {
        // The sentence is still open: the next piece of running text continues it.
        if (b.text.split(/\s+/).length < 4 || !looksLikeText(b.text)) {
          if (++skipped > 6) break;
          continue;
        }
      } else if (/^[a-z]/.test(b.text)) {
        // A fragment of some other paragraph (the second column of the page): not part of the abstract,
        // and a sign that what follows is the body text.
        strayFragment = true;
        if (++skipped > 6) break;
        continue;
      } else {
        if (!opts.multi || strayFragment) break;
        if (!isProse(b.text, 80)) break;
        // The introduction cites; an abstract almost never does.
        if (CITATION_RE.test(b.text) && !CITATION_RE.test(parts.join(" "))) break;
      }
      if (total + b.text.length > ABSTRACT_MAX_CHARS) break;
    }
    parts.push(b.text);
    total += b.text.length;
    if (parts.length >= 8) break;
  }
  return tidy(parts.join(" "));
}

/**
 * The executive summary under the heading at `start`: whole paragraphs, across its sub-headings
 * ("The project", "Key conclusions"), until the next section or the length limit.
 */
function collectExecutiveSummary(blocks: Block[], start: number): string {
  const parts: string[] = [];
  let total = 0;
  for (const b of blocks.slice(start + 1)) {
    if (STOP_RE.test(b.text)) break;
    if (b.heading || b.text.length < 80 || BOILERPLATE_RE.test(b.text) || !looksLikeText(b.text)) continue;
    if (total + b.text.length > EXECUTIVE_SUMMARY_MAX_CHARS) break;
    parts.push(b.text);
    total += b.text.length;
  }
  return tidy(parts.join(" "));
}

const confident = (t: string): boolean => t.length >= ABSTRACT_MIN_CHARS && t.split(/\s+/).length >= 40 && sentenceCount(t) >= 2;

export function extractAbstractFromMarkdown(md: string): ExtractedAbstract | null {
  const all = toBlocks(md);
  const head = all.filter((b) => b.page <= HEAD_PAGES).slice(0, HEAD_BLOCKS);
  const done = (text: string, method: ExtractedAbstract["method"]): ExtractedAbstract => ({
    text: cutAtSentence(text, ABSTRACT_MAX_CHARS),
    source: "pdf",
    method,
  });

  // 1. A heading or a label line that says "Abstract".
  for (let i = 0; i < head.length; i++) {
    const b = head[i];
    // "ABSTRACT ACM Reference Format:" (two headings the converter merged) still starts with the label.
    const isLabel = LABEL_ONLY_RE.test(b.text) || (b.heading && new RegExp(`^(?:${LABEL_WORDS})\\b`, "i").test(b.text) && b.text.length <= 60);
    if (!isLabel) continue;
    const text = collect(head, i + 1, { multi: true });
    if (confident(text)) return done(text, "abstract_heading");
  }

  // 2. A paragraph that opens with the label: "Abstract: ...", "Abstract. ...", "ABSTRACT We ...".
  for (let i = 0; i < head.length; i++) {
    const b = head[i];
    if (b.heading) continue;
    const m = b.text.match(ELSEVIER_INLINE_RE) ?? (LABEL_INLINE_CASED_RE.test(b.text) ? b.text.match(LABEL_INLINE_RE) : null);
    if (!m) continue;
    const rest = b.text.slice(m[0].length).trim();
    if (rest.length < 80) continue;
    const text = collect(head, i + 1, { firstText: rest, multi: false });
    if (confident(text)) return done(text, "abstract_inline");
  }

  // 3. A structured abstract with no label: "Background: ... Methods: ... Results: ...".
  for (let i = 0; i < head.length; i++) {
    const b = head[i];
    if (b.heading || b.page > 2 || BOILERPLATE_RE.test(b.text)) continue;
    const near = head.slice(i, i + 4).filter((x) => !x.heading).map((x) => x.text).join(" ");
    const labels = new Set((near.match(STRUCTURED_LABEL_RE) ?? []).map((x) => x.toLowerCase().replace(/[^a-z]/g, "")));
    if (labels.size < 3 || !/^(?:background|introduction|objectives?|purpose|aims?|context|importance)\s*[:.—]/i.test(b.text)) continue;
    const parts: string[] = [];
    for (let j = i; j < head.length && parts.join(" ").length < ABSTRACT_MAX_CHARS; j++) {
      const x = head[j];
      if (x.heading || STOP_RE.test(x.text) || BOILERPLATE_RE.test(x.text)) break;
      if (j > i && !STRUCTURED_LABEL_RE.test(x.text) && !isProse(x.text, 80)) break;
      STRUCTURED_LABEL_RE.lastIndex = 0;
      parts.push(x.text);
    }
    const text = tidy(parts.join(" "));
    if (confident(text)) return done(text, "structured_abstract");
  }

  // 4. No label at all (ACM journals, older papers): the first substantial paragraph that comes before
  //    the Introduction heading. Without that heading there is no telling abstract from first paragraph.
  const introAt = head.findIndex((b) => (b.heading || b.text.length <= 40) && INTRO_RE.test(b.text));
  if (introAt > 0) {
    for (let i = 0; i < introAt; i++) {
      const b = head[i];
      if (b.heading || !isProse(b.text, 350) || isSelfCitation(b.text)) continue;
      const text = collect(head.slice(0, introAt), i + 1, { firstText: b.text, multi: true });
      if (confident(text) && text.length >= 400) return done(text, "before_introduction");
      break;
    }
  }

  // 5. A report: the executive summary, past the pages an abstract is looked for on.
  const reportHead = all.filter((b) => b.page <= REPORT_HEAD_PAGES);
  for (let i = 0; i < reportHead.length; i++) {
    if (!reportHead[i].heading || !EXECUTIVE_SUMMARY_RE.test(reportHead[i].text)) continue;
    const text = collectExecutiveSummary(reportHead, i);
    if (confident(text)) return { text, source: "pdf", method: "executive_summary" };
  }

  // 6. Not confident: the opening of the body text, marked as an excerpt.
  const parts: string[] = [];
  let total = 0;
  let started = false;
  for (const b of all.slice(0, 400)) {
    if (b.heading) continue;
    if (BOILERPLATE_RE.test(b.text) || isSelfCitation(b.text)) continue;
    if (!started && !isProse(b.text, EXCERPT_MIN_CHARS)) continue;
    if (started && !isProse(b.text, 80)) continue;
    started = true;
    parts.push(b.text);
    total += b.text.length;
    if (total >= EXCERPT_CHARS) break;
  }
  const excerpt = tidy(parts.join(" "));
  if (excerpt.length < EXCERPT_MIN_CHARS) return null;
  return { text: cutAtSentence(excerpt, EXCERPT_CHARS), source: "pdf_excerpt", method: "excerpt" };
}
