// A paper's headings as an outline of sections and subsections, for the strip that says where the
// reader is (SectionTrail.tsx). A heading's depth comes from its number ("3.2" is a subsection) when
// it has one, and otherwise from its level beside the headings around it. Pure: no DOM.

export interface HeadingIn {
  text: string;
  /** The heading's level as the text gives it: smaller is higher. */
  level: number;
}

export interface OutlineItem {
  /** Which of the headings given this is. */
  at: number;
  /** 1 a section, 2 a subsection. Deeper headings are left out: they are read as part of the one above. */
  depth: 1 | 2;
  /** "3.2", or "" for a heading with no number. */
  number: string;
  title: string;
  /** The place in the outline of the section this is or is under. */
  section: number;
}

/** "3.2 Title", "3.2. Title", "A.1 Title": a number of up to two digits, or an appendix letter with a part. */
const NUMBERED = /^\s*((?:\d{1,2})(?:\.\d{1,2})*|[A-Z](?:\.\d{1,2})+)\.?\s+(\S.*)$/;
/** Lines a converter marks as headings that are not places in the paper. */
const FRONT = /^(ccs concepts|keywords|key words|acm reference format|index terms|additional key words)\b/i;
/** Closing parts: sections, whatever they follow. */
const BACK =
  /^(conclusions?|concluding remarks|limitations|discussion|acknowledge?ments?|references|bibliography|appendix|appendices|funding|author contributions|data availability|disclosure|ethic(s|al)|conflicts? of interest|declarations?|supplementary)\b/i;
const OPENING = /^(abstract|introduction)\b/i;

const clean = (s: string) => s.replace(/\s+/g, " ").trim().replace(/\.$/, "");

export function splitNumber(text: string): { number: string; title: string } {
  const t = clean(text);
  const m = NUMBERED.exec(t);
  return m ? { number: m[1], title: clean(m[2]) } : { number: "", title: t };
}

/**
 * The outline of a paper's headings. With `semantic`, a level is what the heading is (1 the paper's
 * title, 2 a section, 3 a subsection, as learnText.ts gives them); without it a level only says which
 * of two headings is higher (Markdown's #s), so a heading with no number is placed by the one before it.
 */
export function sectionOutline(headings: HeadingIn[], semantic = false): OutlineItem[] {
  const parsed = headings.map((h) => ({ ...splitNumber(h.text), level: h.level }));
  const numbered = parsed.filter((h) => /^\d+$/.test(h.number)).length >= 2;
  // In a numbered paper, what comes before its first section (the title, authors set as headings) is not a place.
  let from = 0;
  if (numbered) {
    from = parsed.findIndex((h) => h.number || OPENING.test(h.title));
    if (from < 0) from = 0;
  } else if (!semantic && parsed.length > 1) {
    // The paper's own title: a first heading higher than every other.
    const rest = Math.min(...parsed.slice(1).map((h) => h.level));
    if (parsed[0].level < rest) from = 1;
  }

  const out: OutlineItem[] = [];
  let prev: { level: number; depth: number } | null = null;
  let section = -1;
  let title = semantic && from === 0;
  /** The levels numbered headings of each depth were given, and where each numbered section is in the outline. */
  const levels = new Map<number, Set<number>>();
  const numberedAt = new Map<string, number>();
  for (let i = from; i < parsed.length; i++) {
    const h = parsed[i];
    if (!h.title || FRONT.test(h.title)) continue;
    // The paper's title: the first heading of the highest level, and only that one (a journal that sets
    // its section headings large gives them all that level).
    if (title && h.level <= 1 && !h.number) {
      title = false;
      continue;
    }
    let depth: number;
    if (h.number) {
      depth = h.number.split(".").length;
      levels.set(depth, (levels.get(depth) ?? new Set()).add(h.level));
    } else if (BACK.test(h.title) || OPENING.test(h.title)) depth = 1;
    else if (semantic) depth = Math.max(1, h.level - 1);
    else if (!prev) depth = 1;
    else {
      // Set like the numbered headings of some depths: the one nearest the heading before it, and a
      // section or subsection if it can be either (in a text where every heading has one level, a
      // heading with no number after "2.1.1" is still a place).
      const like = [...levels].filter(([, at]) => at.has(h.level)).map(([d]) => d);
      const shown = like.filter((d) => d <= 2);
      if (shown.length) depth = Math.min(Math.max(prev.depth, Math.min(...shown)), Math.max(...shown));
      else if (like.length) depth = Math.min(...like);
      else if (h.level > prev.level) depth = prev.depth + 1;
      else depth = Math.max(1, prev.depth - (prev.level - h.level));
    }
    title = false;
    prev = { level: h.level, depth };
    if (depth > 2) continue;
    // A numbered subsection belongs to the section of its number, whatever came between them.
    const own = depth === 2 && h.number ? numberedAt.get(h.number.split(".")[0]) : undefined;
    // A subsection with no section above it stands as a section.
    if (depth === 2 && section < 0 && own === undefined) depth = 1;
    if (depth === 1) {
      section = out.length;
      if (h.number) numberedAt.set(h.number, section);
    }
    out.push({ at: i, depth: depth as 1 | 2, number: h.number, title: h.title, section: own ?? section });
  }
  return out;
}

export interface Place {
  /** Places in the outline; -1 before the first section. */
  section: number;
  /** -1 in a section's opening, before its first subsection. */
  sub: number;
}

/** Where a reader is who has passed `passed` of the headings given (the last one above the reading line is `passed - 1`). */
export function placeIn(outline: OutlineItem[], passed: number): Place {
  let last = -1;
  for (let i = 0; i < outline.length && outline[i].at < passed; i++) last = i;
  if (last < 0) return { section: -1, sub: -1 };
  const item = outline[last];
  return item.depth === 1 ? { section: last, sub: -1 } : { section: item.section, sub: last };
}

/** Minutes to read `chars` letters of running text, at about 230 words a minute; never less than one. */
export const readingMinutes = (chars: number): number => Math.max(1, Math.round(chars / 6 / 230));
