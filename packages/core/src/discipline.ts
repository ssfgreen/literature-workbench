/**
 * Discipline of a work, from where it was published.
 *
 * A work's discipline used to be set once, when it entered the corpus, from how it got there: the
 * lens of the search that found it, or the source list it was imported from (a paper on the
 * "Teacher AI" list became AIEd whatever it was). That labels the route, not the work, so an ACL
 * paper found while looking for teacher literature showed as AIEd.
 *
 * The publishing venue is the better signal: an ACL, EMNLP or ICLR paper is NLP/ML, a CHI or CSCW
 * paper is HCI, a Computers & Education paper is AIEd. This module maps a venue to a discipline
 * when the venue clearly belongs to one, and says nothing otherwise (arXiv, SSRN, books, broad or
 * unrecognised journals), so the label already held stands for those.
 *
 * Precedence, applied by `resolveDiscipline`:
 *   1. `discipline_override` on the record (a hand correction always wins);
 *   2. the venue, when it clearly belongs to one discipline;
 *   3. the label already held (the one set at intake).
 *
 * Education and AIEd share one family of venues (Teaching and Teacher Education publishes on teacher
 * efficacy and on ChatGPT alike), so the venue only says "education". `splitEducation` then decides
 * between the two from the work itself: AIEd when its title, abstract or tags mention AI, tutoring
 * systems, language models, analytics or other computational support for learning; Education
 * otherwise. A hand override is never split.
 *
 * Every function takes the corpus's lit.config.yaml (`config`); without one, or when it lists no
 * `disciplines`, the built-in rules below apply. The CLI wrappers (packages/cli/src/discipline.ts)
 * pass the loaded config.
 */
import type { LitConfig } from "./litConfig.ts";
import type { Discipline, Paper } from "./schema.ts";

export interface VenueFields {
  venue?: string | null;
  doi?: string | null;
  work_type?: string | null;
}

interface Rule {
  discipline: Discipline;
  re: RegExp;
}

// Order matters: the first rule that matches wins. Education venues whose names mention AI or
// computing come before the AI/ML and HCI rules; CS education conferences come before HCI (ACM).
const RULES: Rule[] = [
  // ---- AIEd & education (split into AIEd and Education by splitEducation) -------------------
  {
    discipline: "AIEd",
    re: /artificial intelligence in education|educational psycholog|aime-con|measurement and education|\bi?jaied\b|\baied\b|computers (and|&) education|british journal of educational technology|\bbjet\b|learning analytics|\blak\b|learning ?@ ?scale|\bl@s\b|educational data mining|\bedm\b|innovative use of nlp for building educational|\bbea\b|intelligent tutoring|transactions on learning technologies|computer science education|computing education|\bsigcse\b|\biticse\b|\bicer\b|koli calling|computer assisted learning|interactive learning environments|education and information technologies|smart learning environments|educational technology|learning sciences|teaching and teacher education|teacher education|teachers college record|review of educational research|cognition and instruction|learning and instruction|instructional science|frontiers in education|education sciences|european journal of education|higher education|medical education|\becer\b|\bjedm\b|techtrends|^recall$|language learning|\btesol\b|elt journal|english teaching|\bpedagog/i,
  },

  // ---- NLP & ML ------------------------------------------------------------------------------
  {
    discipline: "NLP",
    re: /association for computational linguistics|\bacl\b|\bemnlp\b|empirical methods in natural language|\bnaacl\b|north american chapter|\beacl\b|\baacl\b|\bcoling\b|\btacl\b|^computational linguistics$|\bsigdial\b|\bconll\b|\blrec\b|\bcolm\b|conference on language modeling|natural language processing|\bnlp\b|\biclr\b|learning representations|\bneurips\b|\bnips\b|neural information processing|\bicml\b|international conference on machine learning|machine learning research|\btmlr\b|\bjmlr\b|\baaai\b(?!\/acm)|\bijcai\b|\bkdd\b|knowledge discovery and data mining|\baistats\b|\buai\b|uncertainty in artificial intelligence|\bcvpr\b|\biccv\b|\beccv\b/i,
  },

  // ---- HCI -----------------------------------------------------------------------------------
  {
    discipline: "HCI",
    re: /human factors in computing systems|\bchi\b|\bchi ?'?\d{2}\b|\bchi ?20\d\d\b|\bcscw\b|computer.supported cooperative|proceedings of the acm on human.computer interaction|\bpacm ?hci\b|designing interactive systems|\bdis ?'?\d{2}\b|\bdis ?20\d\d\b|intelligent user interfaces|\biui\b|user interface software|\buist\b|transactions on computer.human interaction|\btochi\b|international journal of human.computer|\bijhc[si]\b|interacting with computers|behaviou?r (&|and) information technology|creativity (&|and) cognition|\bchiwork\b|\bozchi\b|\bnordichi\b|\bmobilehci\b|\bubicomp\b|\bimwut\b|\bassets\b|\bcui\b|conversational user interfaces|\bfacct\b|fairness, accountability,? and transparency|\baies\b|ai, ethics,? and society|human.computer interaction/i,
  },

  // ---- Philosophy ----------------------------------------------------------------------------
  {
    discipline: "Philosophy",
    re: /\bsynthese\b|philosoph|\berkenntnis\b|phenomenology and the cognitive|^mind$|^analysis$|\bnous\b|\bepisteme\b|social epistemology|minds and machines/i,
  },

  // ---- Cognitive psychology & human factors --------------------------------------------------
  {
    discipline: "CogPsy",
    re: /psycholog|cognitive science|trends in cognitive|^cognition$|cognitive research|memory (&|and) cognition|journal of memory|^memory$|^metacognition|consciousness and cognition|psychonomic|judgment and decision|decision processes|behavioral decision|human factors(?! in computing)|\bhfes\b|\bahfe\b|^ergonomics$|applied ergonomics|human performance|cognitive ergonomics|cognition, technology|nature human behaviou?r|developmental (review|science)|child development/i,
  },
];

interface CompiledDisciplineRule {
  id: string;
  venueRegexes: RegExp[];
  doiPrefixes: string[];
  splitFrom?: string;
  splitRegexes: RegExp[];
}

const compiledCache = new WeakMap<LitConfig, CompiledDisciplineRule[]>();

function getCompiledDisciplines(cfg: LitConfig | undefined): CompiledDisciplineRule[] | null {
  if (!cfg || cfg.disciplines === undefined) return null;
  let compiled = compiledCache.get(cfg);
  if (!compiled) {
    compiled = cfg.disciplines.map((d) => ({
      id: d.id,
      venueRegexes: (d.venue_patterns ?? []).map((p) => new RegExp(p, "i")),
      doiPrefixes: (d.doi_prefixes ?? []).map((p) => p.toLowerCase()).filter(Boolean),
      splitFrom: d.split_from,
      splitRegexes: (d.split_patterns ?? []).map((p) => new RegExp(p, "i")),
    }));
    compiledCache.set(cfg, compiled);
  }
  return compiled;
}

/** The discipline a venue clearly belongs to, or undefined when the venue does not say. */
export function disciplineFromVenue(w: VenueFields, cfg?: LitConfig): Discipline | undefined {
  if (w.work_type === "book" || w.work_type === "thesis") return undefined;
  const venue = (w.venue ?? "").replace(/&amp;/g, "&").trim();
  const doi = (w.doi ?? "").toLowerCase();

  const custom = getCompiledDisciplines(cfg);
  if (custom) {
    if (venue) {
      for (const r of custom) {
        if (r.venueRegexes.some((re) => re.test(venue))) return r.id;
      }
    }
    if (doi) {
      for (const r of custom) {
        if (r.doiPrefixes.some((prefix) => doi.startsWith(prefix))) return r.id;
      }
    }
    return undefined;
  }

  if (venue) {
    for (const r of RULES) if (r.re.test(venue)) return r.discipline;
  }
  // ACL Anthology DOIs (10.18653) identify NLP venues even when the venue string is missing,
  // except the BEA workshop, which is education.
  if (doi.startsWith("10.18653/")) return /\.bea-|bea\.\d/.test(doi) ? "AIEd" : "NLP";
  if (doi.startsWith("10.1162/tacl")) return "NLP";
  return undefined;
}

export interface ContentFields {
  title?: string | null;
  abstract?: string | null;
  tags?: string[] | null;
}

// Acronyms are matched case-sensitively so that "its" is not an intelligent tutoring system.
const AI_ACRONYMS = /\bA\.?I\b|\bAI(Ed|ED)?\b|\bGen ?AI\b|\bLLMs?\b|\bGPT|\bNLP\b|\bITSs?\b|\bBERT\b|\bMOOCs?\b/;
const AI_TERMS =
  /artificial intelligence|\bgenerative\b|language models?|chatgpt|chat ?bots?|conversational (agent|system|tutor)|pedagogical agents?|intelligent tutor|tutoring systems?|cognitive tutor|machine learning|deep learning|neural network|natural language processing|automated|automatic(ally)?|algorithm|learning analytics|educational data mining|predictive model|adaptive (learning|system|tutor|feedback)|recommender|copilot|robot|knowledge tracing|data[- ]driven|\bagents?\b|\bagentic\b|transformer|prompt engineering|computer[- ](assisted|supported|based)|generative-ai|alignment-and-specs|\bllm-|\bai-|-ai\b/i;

/** True when the work's title, abstract or tags mention AI or other computational support for learning. */
export function mentionsAi(w: ContentFields): boolean {
  const tags = (w.tags ?? []).filter((t) => !t.startsWith("list:")).join(" ");
  const text = [w.title ?? "", w.abstract ?? "", tags].join(" ");
  return AI_ACRONYMS.test(text) || AI_TERMS.test(text);
}

/** Within the education family (or configured split_from rules), split a broad discipline using content patterns. */
export function splitEducation(d: Discipline, w: ContentFields, cfg?: LitConfig): Discipline {
  const custom = getCompiledDisciplines(cfg);
  if (custom) {
    const tags = (w.tags ?? []).filter((t) => !t.startsWith("list:")).join(" ");
    const text = [w.title ?? "", w.abstract ?? "", tags].join(" ");
    for (const r of custom) {
      if (r.splitFrom === d && r.splitRegexes.length > 0 && r.splitRegexes.some((re) => re.test(text))) {
        return r.id;
      }
    }
    return d;
  }

  if (d !== "AIEd" && d !== "Education") return d;
  return mentionsAi(w) ? "AIEd" : "Education";
}

/** The discipline a record should show: hand override, then venue, then the label it already holds. */
export function resolveDiscipline(
  p: VenueFields & ContentFields & { discipline?: Discipline; discipline_override?: Discipline },
  fallback: Discipline = "Other",
  cfg?: LitConfig
): Discipline {
  if (p.discipline_override) return p.discipline_override;
  return splitEducation(disciplineFromVenue(p, cfg) ?? p.discipline ?? fallback, p, cfg);
}

/** Bring each paper's discipline into line with `resolveDiscipline`; returns the changes made. */
export function reclassifyDisciplines(
  papers: Paper[],
  cfg?: LitConfig
): Array<{ id: string; from: Discipline; to: Discipline; venue?: string }> {
  const changes: Array<{ id: string; from: Discipline; to: Discipline; venue?: string }> = [];
  for (const p of papers) {
    const to = resolveDiscipline(p, p.discipline, cfg);
    if (to !== p.discipline) {
      changes.push({ id: p.id, from: p.discipline, to, venue: p.venue });
      p.discipline = to;
    }
  }
  return changes;
}
