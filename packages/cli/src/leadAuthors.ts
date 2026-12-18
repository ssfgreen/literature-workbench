// Lead authors: the first author plus anyone a paper marks as an equal contributor.
//
// Read deterministically from the converted full text (_markdown/). A paper flags equal contribution
// with a footnote on its first pages ("* Equal contribution.", "†These authors contributed equally")
// and the same mark beside names in the author block ("Mrinank Sharma<sup>∗</sup>, Meg Tong<sup>∗</sup>").
// Some name them instead ("H.B., O.B., and A.S. contributed equally", "Both authors contributed
// equally"). No model is involved: a statement the rules cannot attribute is reported as unresolved and
// the paper keeps its first author only.
//
// `lit authors leads` writes `equal_contribution` (the group found), `lead_authors` (joint first
// authors: the group, when it starts with the first author) and `lead_authors_evidence` (the statement
// relied on) onto each paper in data/papers.jsonl. Names are exactly as in `authors`, in author order.
import fs from "node:fs";
import path from "node:path";
import type { Paper } from "@lit-workbench/core/schema";
import { PATHS } from "./config.ts";
import { loadPapers, savePapers } from "./store.ts";

export interface LeadResult {
  /** Equal-contribution authors found, names as in the paper's authors list. Two or more. */
  equal: string[];
  /** The statement relied on, trimmed. */
  evidence: string;
  /** How the authors were found: marks in the author block, names or initials in the statement, or "both"/"all" authors. */
  method: "marker" | "named" | "all";
  /**
   * Joint first authors: the run of equal contributors that starts with the first author, in author
   * order. Null when the first author is not among them (a second-author or senior group), so only
   * the first author leads.
   */
  lead: string[] | null;
}

/** The equal contributors that run unbroken from the first author. */
export function leadRun(equal: string[], authors: string[]): string[] | null {
  const set = new Set(equal);
  const run: string[] = [];
  for (const a of authors) {
    if (!set.has(a)) break;
    run.push(a);
  }
  return run.length >= 2 ? run : null;
}

const done = (equal: string[], authors: string[], evidence: string, method: LeadResult["method"]): LeadOutcome => ({
  result: { equal, evidence, method, lead: leadRun(equal, authors) },
});

export interface LeadOutcome {
  result: LeadResult | null;
  /** An equal-contribution statement was found on the first pages but could not be tied to authors. */
  unresolved?: string;
}

const PHRASE = /(equal(ly)?[\s-]+contribut|contributed\s+equally|equal\s+contributors|joint\s+first|co-?first\s+author|shared\s+first\s+author)/i;
// Statements about other roles: they name senior or advising authors, not leads.
const NOT_LEAD = /(senior|advis|supervis|last\s+author|listed\s+as\s+(third|last)|last\s+two)/i;
// Marks used for footnotes. The asterisk family is one mark: PDF converters swap * ∗ ⋆ freely.
const STAR = new Set(["*", "∗", "⋆", "★", "✱", "＊"]);
const MARKS = "*∗⋆★✱＊†‡§¶#♠♣♦♥♮⊗⊕◊△▽○●♯";

const fold = (s: string) =>
  s
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase();
const canonMark = (m: string) => (STAR.has(m) ? "*" : m);

/** The text before the abstract, and the first two pages (where title-page footnotes sit). */
function regions(md: string): { header: string; firstPages: string } {
  // Spacing accents a converter split off their letters ("Gligori´c", "Lukoši¯ut˙e") are dropped.
  const body = md.replace(/^---\n[\s\S]*?\n---\n/, "").replace(/[´`¨˙¯˜ˆ˘˚¸˛ˇ]/g, "");
  const pageBreaks = [...body.matchAll(/<!--\s*page\s+(\d+)\s*-->/g)];
  const third = pageBreaks.find((m) => Number(m[1]) >= 3);
  const firstPages = third ? body.slice(0, third.index) : body.slice(0, 12000);
  const abs = firstPages.search(/(^|\n)\s*(#+\s*)?(\*\*|_)?\s*(abstract|a\s*b\s*s\s*t\s*r\s*a\s*c\s*t)\b/i);
  const header = abs > 0 ? firstPages.slice(0, abs) : firstPages.slice(0, 3000);
  return { header, firstPages };
}

/**
 * The mark a statement is keyed to: the symbol or number just before the sentence that says "equal
 * contribution" ("…USA.⁹ These authors contributed equally"), else the one opening the footnote.
 */
function markOf(clean: string): string | null {
  const at = clean.search(PHRASE);
  const before = at > 0 ? clean.slice(0, at) : "";
  const lead = before.replace(/[\p{L}\s'’-]+$/u, "").trimEnd();
  const last = lead.slice(-1);
  if (last && (MARKS.includes(last) || /\d/.test(last))) return canonMark(last);
  const m = clean.match(new RegExp(`^([${MARKS}]|\\d{1,2}(?=\\s*[A-Z])|[a-z](?=\\s*[A-Z]))`, "u"));
  return m ? canonMark(m[1]) : null;
}

/** Equal-contribution statements on the first pages, one per line, with the mark that opens each (if any). */
function statements(firstPages: string): Array<{ text: string; mark: string | null }> {
  const out: Array<{ text: string; mark: string | null }> = [];
  for (const rawLine of firstPages.split("\n")) {
    // A line can carry several footnotes ("*Equal contribution; † Equal advising."): split before each mark.
    const pieces = rawLine.split(new RegExp(`(?=(?:<sup>)?[_\\s]*[${MARKS}])`, "u"));
    for (const piece of pieces) {
      if (!PHRASE.test(piece)) continue;
      const clean = piece
        .replace(/<\/?sup>/g, "")
        .replace(/^[\s>\-–•]+/, "")
        .replace(/[_`]/g, "")
        .trim();
      if (NOT_LEAD.test(clean.split(/[.;]/)[0] ?? clean)) continue;
      out.push({ text: clean.slice(0, 300), mark: markOf(clean) });
    }
  }
  return out;
}

interface NameHit {
  author: string;
  start: number;
  end: number;
}

/** Where each author's name sits in the header: the full name if written out, else the surname. */
function locateAuthors(header: string, authors: string[]): NameHit[] {
  const h = fold(header);
  const hits: NameHit[] = [];
  const surnameCount = new Map<string, number>();
  const parts = authors.map((a) => {
    const t = fold(a).trim();
    const [sur, first] = t.includes(",") ? [t.split(",")[0].trim(), t.split(",")[1]?.trim() ?? ""] : [t.split(/\s+/).pop() ?? t, t.split(/\s+/)[0] ?? ""];
    surnameCount.set(sur, (surnameCount.get(sur) ?? 0) + 1);
    return { a, t, sur, first };
  });
  for (const { a, t, sur, first } of parts) {
    const esc = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    let m: RegExpExecArray | null = null;
    if (!t.includes(",")) m = new RegExp(`(?<![\\p{L}])${esc(t).replace(/\s+/g, "[\\s*_]+")}(?![\\p{L}])`, "u").exec(h);
    if (!m && (surnameCount.get(sur) ?? 0) === 1 && sur.length >= 2) {
      // The surname alone, once, in a run of capitalised words (so a title word is not taken for a name).
      const re = new RegExp(`(?<![\\p{L}])${esc(sur)}(?![\\p{L}])`, "gu");
      const all = [...h.matchAll(re)];
      const inBlock = all.filter((x) => /[A-Z]/.test(header[x.index!] ?? ""));
      if (inBlock.length >= 1) m = inBlock[inBlock.length - 1] as unknown as RegExpExecArray;
    }
    if (!m && first && first.length >= 1) {
      const re = new RegExp(`(?<![\\p{L}])${esc(first[0])}[\\p{L}.]*[\\s.]+(?:[\\p{L}.]+\\s+)?${esc(sur)}(?![\\p{L}])`, "u");
      m = re.exec(h);
    }
    if (m) hits.push({ author: a, start: m.index!, end: m.index! + m[0].length });
  }
  return hits.sort((x, y) => x.start - y.start);
}

/** The marks written right after a name: superscripts, symbols, digits and formatting, up to the next word. */
function marksAfter(header: string, from: number, to: number): string[] {
  const tail = header.slice(from, Math.min(to, from + 60));
  const out: string[] = [];
  const sup = [...tail.matchAll(/<sup>([\s\S]*?)<\/sup>/g)].map((m) => m[1]);
  // Plain marks before the first real word (two letters) outside a superscript.
  const plain = tail.replace(/<sup>[\s\S]*?<\/sup>/g, " ").split(/[\p{L}]{2,}/u)[0] ?? "";
  for (const raw of [...sup, plain]) {
    // Bold (**…**) and italic (_…_) wrappers are formatting; a lone * is a mark.
    const s = raw.replace(/\*\*([^*]*)\*\*/g, "$1").replace(/\*\*/g, "").replace(/_/g, "");
    for (const ch of s) {
      if (MARKS.includes(ch)) out.push(canonMark(ch));
      else if (/\d/.test(ch)) out.push(ch);
    }
    // Lettered marks inside a superscript ("A∗", "a,b").
    if (sup.includes(raw)) for (const ch of s) if (/[a-zA-Z]/.test(ch)) out.push(ch);
  }
  return out;
}

const initialsOf = (author: string): string => {
  const t = fold(author).replace(/[^\p{L}\s,-]/gu, " ");
  const [sur, first] = t.includes(",") ? [t.split(",")[0], t.split(",")[1] ?? ""] : [t.split(/\s+/).filter(Boolean).pop() ?? "", t.split(/\s+/).filter(Boolean).slice(0, -1).join(" ")];
  return (first.split(/[\s-]+/).filter(Boolean).map((w) => w[0]).join("") + sur.split(/[\s-]+/).filter(Boolean).map((w) => w[0]).join("")).toUpperCase();
};

/** Authors named in the statement itself: "Tanya Nazaretsky and Moriah Ariely contributed equally", "H.B., O.B. and A.S. ...". */
function namedInStatement(text: string, authors: string[]): string[] {
  const at = text.search(PHRASE);
  const after = text.slice(at).replace(PHRASE, "");
  // "These authors contributed equally: A, B and C." names them after the phrase.
  const listed = /^[^:.;]{0,20}:/.test(after) ? after.slice(after.indexOf(":") + 1).split(/[;✉]|(?<!\b[A-Z])\.\s+(?=[A-Z][a-z])/)[0] : null;
  const before = listed ?? text.slice(0, Math.max(0, at));
  if (!listed && /^\s*(these|the|both|all|four|three|two|first|\d)/i.test(before.replace(/^[^\p{L}]*/u, ""))) return [];
  const f = fold(before);
  const found = new Set<string>();
  for (const a of authors) {
    const t = fold(a);
    const sur = t.includes(",") ? t.split(",")[0].trim() : t.split(/\s+/).pop() ?? "";
    if (sur.length >= 2 && new RegExp(`(?<![\\p{L}])${sur.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?![\\p{L}])`, "u").test(f)) found.add(a);
  }
  const inits = [...before.matchAll(/(?<![A-Za-z])((?:[A-Z]\.){2,4})/g)].map((m) => m[1].replace(/\./g, ""));
  if (inits.length) {
    for (const ini of inits) {
      const cands = authors.filter((a) => initialsOf(a) === ini || (initialsOf(a).length > 2 && initialsOf(a)[0] + initialsOf(a).slice(-1) === ini));
      if (cands.length === 1) found.add(cands[0]);
    }
  }
  return authors.filter((a) => found.has(a));
}

/** Finds the equal-contribution authors of one paper from its Markdown. */
export function findLeadAuthors(md: string, authors: string[]): LeadOutcome {
  if (authors.length < 2) return { result: null };
  const { header, firstPages } = regions(md);
  const sts = statements(firstPages);
  if (sts.length === 0) return { result: null };
  let unresolved: string | undefined;
  for (const st of sts) {
    // 1. Named in the statement.
    const named = namedInStatement(st.text, authors);
    if (named.length >= 2) return done(named, authors, st.text, "named");
    // 2. "Both authors" on a two-author paper, or "all authors".
    if ((/\bboth authors\b/i.test(st.text) && authors.length === 2) || /\ball (the )?authors contributed equally\b/i.test(st.text)) {
      const hasMarkedSubset = st.mark !== null;
      if (!hasMarkedSubset || authors.length === 2) return done([...authors], authors, st.text, "all");
    }
    // 3. The statement's mark beside names in the author block.
    if (st.mark) {
      const hits = locateAuthors(header, authors);
      const marked: string[] = [];
      for (let i = 0; i < hits.length; i++) {
        const next = hits[i + 1]?.start ?? header.length;
        const marks = marksAfter(header, hits[i].end, next);
        if (marks.includes(st.mark)) marked.push(hits[i].author);
      }
      // A digit or letter also serves as an affiliation: when every author carries it, it says nothing.
      const weakMark = /[0-9a-zA-Z]/.test(st.mark);
      if (marked.length >= 2 && !(weakMark && marked.length === authors.length)) {
        return done(authors.filter((a) => marked.includes(a)), authors, st.text, "marker");
      }
      // "Joint first author" beside the second author only: the first author's mark was lost in conversion.
      if (marked.length === 1 && marked[0] === authors[1] && /joint\s+first|co-?first/i.test(st.text)) {
        return done([authors[0], authors[1]], authors, st.text, "marker");
      }
      // Marks a converter dropped: a two-author paper whose statement says "both" or "the authors".
      if (authors.length === 2 && /\b(both|two) authors\b/i.test(st.text)) {
        return done([...authors], authors, st.text, "all");
      }
    }
    unresolved ??= st.text;
  }
  return { result: null, unresolved };
}

export interface LeadsReport {
  scanned: number;
  /** Papers with an equal-contribution group found. */
  with_equal_contribution: number;
  /** Of those, papers whose group includes the first author (joint first authors). */
  with_joint_first: number;
  unresolved: Array<{ id: string; statement: string }>;
  changed: number;
  papers: Array<{ id: string; title: string; equal_contribution: string[]; lead_authors: string[] | null; method: LeadResult["method"] }>;
}

type LeadFields = Pick<Paper, "equal_contribution" | "lead_authors" | "lead_authors_evidence">;

/**
 * Runs findLeadAuthors over every paper with converted Markdown and writes back `equal_contribution`
 * (the group found), `lead_authors` (joint first authors, when the group starts with the first author)
 * and `lead_authors_evidence` (the statement). This command owns the three fields: a paper with no
 * finding loses them.
 */
export function updateLeadAuthors(opts: { dryRun?: boolean; paperId?: string } = {}): LeadsReport {
  const papers = loadPapers();
  const report: LeadsReport = { scanned: 0, with_equal_contribution: 0, with_joint_first: 0, unresolved: [], changed: 0, papers: [] };
  for (const p of papers as Array<Paper & { markdown_path?: string }>) {
    if (opts.paperId && p.id !== opts.paperId) continue;
    if (!p.markdown_path) continue;
    const file = path.join(PATHS.repoRoot, p.markdown_path);
    if (!fs.existsSync(file)) continue;
    report.scanned++;
    const { result, unresolved } = findLeadAuthors(fs.readFileSync(file, "utf8"), p.authors ?? []);
    if (unresolved && !result) report.unresolved.push({ id: p.id, statement: unresolved });
    const next: LeadFields = result
      ? { equal_contribution: result.equal, ...(result.lead ? { lead_authors: result.lead } : {}), lead_authors_evidence: result.evidence }
      : {};
    if (result) {
      report.with_equal_contribution++;
      if (result.lead) report.with_joint_first++;
      report.papers.push({ id: p.id, title: p.title, equal_contribution: result.equal, lead_authors: result.lead, method: result.method });
    }
    const same = (k: keyof LeadFields) => JSON.stringify(p[k] ?? null) === JSON.stringify(next[k] ?? null);
    if (same("equal_contribution") && same("lead_authors") && same("lead_authors_evidence")) continue;
    report.changed++;
    delete p.equal_contribution;
    delete p.lead_authors;
    delete p.lead_authors_evidence;
    Object.assign(p, next);
  }
  if (!opts.dryRun && report.changed > 0) savePapers(papers);
  return report;
}
