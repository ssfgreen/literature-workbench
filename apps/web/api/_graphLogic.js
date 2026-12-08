// Pure graph, relevance, admission, lens-inference, PRISMA, and ETag helpers
// shared by the live read endpoints (api/_routes/graph.js, search-run-hits.js, screening-scores.js).
// Mirrors literature-search/src/{export,prisma,relevance,admission,discipline,lensInfer,abstractPolicy,budget,config,zoteroReading}.ts
// so live Turso reads produce 100% lossless parity with static exports.

import { createHash } from "node:crypto";

// ---------------------------------------------------------------------------------------------
// HTTP caching / ETag helpers
// ---------------------------------------------------------------------------------------------

export function computeEtag(bodyText) {
  const hash = createHash("sha256").update(bodyText).digest("hex");
  return `"${hash}"`;
}

function stripWeakAndQuotes(tag) {
  return tag.trim().replace(/^W\//i, "").replace(/^"(.*)"$/, "$1");
}

export function matchesIfNoneMatch(headerValue, etag) {
  if (typeof headerValue !== "string" || !headerValue.trim()) return false;
  const trimmed = headerValue.trim();
  if (trimmed === "*") return true;
  const target = stripWeakAndQuotes(etag);
  return trimmed
    .split(",")
    .map(stripWeakAndQuotes)
    .some((candidate) => candidate === target);
}

// ---------------------------------------------------------------------------------------------
// Author & URL normalization (literature-search/src/config.ts)
// ---------------------------------------------------------------------------------------------

const AUTHOR_SUFFIX_RE = /^(jr\.?|sr\.?|ii|iii|iv|v|phd|ph\.d\.?|md|m\.d\.?|ed\.?|eds\.?|editor|editors|inc\.?|llc|ltd\.?|corp\.?)$/i;
const TRAILING_AUTHOR_SUFFIX_RE = /^(.*?)(\s+(?:jr\.?|sr\.?|ii|iii|iv|v))$/i;
const AUTHOR_ORG_RE =
  /\b(university|institute|foundation|center|centre|association|committee|department|ministry|council|society|organization|organisation|commission|consortium|laboratory|labs?|group|team|press|publishing|reports?|faculty|school)\b/i;

export function normalizeAuthorName(raw) {
  if (typeof raw !== "string") return "";
  const trimmed = raw.replace(/\s+/g, " ").trim();
  if (!trimmed.includes(",")) return trimmed;

  let paren = "";
  let core = trimmed;
  const parenMatch = core.match(/\s*(\([^()]*\))$/);
  if (parenMatch) {
    paren = ` ${parenMatch[1]}`;
    core = core.slice(0, parenMatch.index).trim();
  }
  if (core.includes("(") || core.includes(")")) return trimmed;

  const parts = core.split(",").map((p) => p.trim());
  if (parts.length === 2) {
    const [left, right] = parts;
    if (!left || !right) return trimmed;
    if (AUTHOR_SUFFIX_RE.test(right) || AUTHOR_ORG_RE.test(left) || AUTHOR_ORG_RE.test(right)) return trimmed;
    if (left.split(/\s+/).length > 3) return trimmed;
    const sufMatch = right.match(TRAILING_AUTHOR_SUFFIX_RE);
    if (sufMatch && sufMatch[1].trim()) {
      return `${sufMatch[1].trim()} ${left}${sufMatch[2]}${paren}`;
    }
    return `${right} ${left}${paren}`;
  }
  if (parts.length === 3 && AUTHOR_SUFFIX_RE.test(parts[2])) {
    const [left, mid, suf] = parts;
    if (left && mid && !AUTHOR_ORG_RE.test(left) && left.split(/\s+/).length <= 3) {
      return `${mid} ${left}, ${suf}${paren}`;
    }
  }
  return trimmed;
}

export function normalizeAuthors(authors) {
  if (!Array.isArray(authors)) return [];
  return authors.map(normalizeAuthorName).filter(Boolean);
}

export function makeProxyUrl(targetUrl) {
  const prefix = process.env.EZPROXY_PREFIX || process.env.UOE_PROXY_PREFIX || "";
  if (!prefix) return "";
  return `${prefix}${encodeURIComponent(targetUrl)}`;
}

// ---------------------------------------------------------------------------------------------
// Abstract policy (literature-search/src/abstractPolicy.ts)
// ---------------------------------------------------------------------------------------------

export const MIN_ABSTRACT_CHARS = 150;
export const MIN_ABSTRACT_WORDS = 20;
export const MAX_STORED_ABSTRACT_CHARS = 10_000;

const NOT_AN_ABSTRACT_RE = [
  /^\(\d{4}\)\.\s/,
  /^\[TL;DR\]/i,
  /\bVol\.\s*\d+,\s*(No\.\s*\d+|[^,]{0,60}),\s*pp\.\s*\d+/,
  /^(Thesis|Dissertation)\s*\(/i,
  /\b(Ph\.?\s?D\.?|doctoral)\s+dissertation\.\s/i,
  /^click on the article title/i,
];

export function cleanAbstract(raw) {
  if (!raw) return undefined;
  const text = String(raw)
    .replace(/<[^>]+>/g, " ")
    .replace(/&lt;[^&]*?&gt;/g, " ")
    .replace(/&amp;/g, "&")
    .replace(/&nbsp;/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .replace(/^(abstract|summary)\s*[:.]?\s+(?=[A-Z"'(])/i, "")
    .trim();
  return text || undefined;
}

export function storedAbstract(raw) {
  return cleanAbstract(raw)?.slice(0, MAX_STORED_ABSTRACT_CHARS);
}

export function extendsAbstract(stored, candidate) {
  const a = cleanAbstract(stored);
  const b = cleanAbstract(candidate);
  if (!b) return false;
  if (!a) return true;
  if (b.length <= a.length) return false;
  const key = (t) => t.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, "");
  const ka = key(a);
  const kb = key(b);
  const probe = ka.slice(0, Math.min(200, Math.max(0, ka.length - 20)));
  return probe.length > 0 && kb.startsWith(probe);
}

export function hasUsableAbstract(abstract) {
  const text = cleanAbstract(abstract);
  if (!text || text.length < MIN_ABSTRACT_CHARS) return false;
  if (text.split(/\s+/).length < MIN_ABSTRACT_WORDS) return false;
  return !NOT_AN_ABSTRACT_RE.some((re) => re.test(text));
}

export const isMissingAbstract = (s) => s.decision === "needs_abstract";

// ---------------------------------------------------------------------------------------------
// Discipline classification (literature-search/src/discipline.ts)
// ---------------------------------------------------------------------------------------------

const DISCIPLINE_RULES = [
  {
    discipline: "AIEd",
    re: /artificial intelligence in education|educational psycholog|aime-con|measurement and education|\bi?jaied\b|\baied\b|computers (and|&) education|british journal of educational technology|\bbjet\b|learning analytics|\blak\b|learning ?@ ?scale|\bl@s\b|educational data mining|\bedm\b|innovative use of nlp for building educational|\bbea\b|intelligent tutoring|transactions on learning technologies|computer science education|computing education|\bsigcse\b|\biticse\b|\bicer\b|koli calling|computer assisted learning|interactive learning environments|education and information technologies|smart learning environments|educational technology|learning sciences|teaching and teacher education|teacher education|teachers college record|review of educational research|cognition and instruction|learning and instruction|instructional science|frontiers in education|education sciences|european journal of education|higher education|medical education|\becer\b|\bjedm\b|techtrends|^recall$|language learning|\btesol\b|elt journal|english teaching|\bpedagog/i,
  },
  {
    discipline: "NLP",
    re: /association for computational linguistics|\bacl\b|\bemnlp\b|empirical methods in natural language|\bnaacl\b|north american chapter|\beacl\b|\baacl\b|\bcoling\b|\btacl\b|^computational linguistics$|\bsigdial\b|\bconll\b|\blrec\b|\bcolm\b|conference on language modeling|natural language processing|\bnlp\b|\biclr\b|learning representations|\bneurips\b|\bnips\b|neural information processing|\bicml\b|international conference on machine learning|machine learning research|\btmlr\b|\bjmlr\b|\baaai\b(?!\/acm)|\bijcai\b|\bkdd\b|knowledge discovery and data mining|\baistats\b|\buai\b|uncertainty in artificial intelligence|\bcvpr\b|\biccv\b|\beccv\b/i,
  },
  {
    discipline: "HCI",
    re: /human factors in computing systems|\bchi\b|\bchi ?'?\d{2}\b|\bchi ?20\d\d\b|\bcscw\b|computer.supported cooperative|proceedings of the acm on human.computer interaction|\bpacm ?hci\b|designing interactive systems|\bdis ?'?\d{2}\b|\bdis ?20\d\d\b|intelligent user interfaces|\biui\b|user interface software|\buist\b|transactions on computer.human interaction|\btochi\b|international journal of human.computer|\bijhc[si]\b|interacting with computers|behaviou?r (&|and) information technology|creativity (&|and) cognition|\bchiwork\b|\bozchi\b|\bnordichi\b|\bmobilehci\b|\bubicomp\b|\bimwut\b|\bassets\b|\bcui\b|conversational user interfaces|\bfacct\b|fairness, accountability,? and transparency|\baies\b|ai, ethics,? and society|human.computer interaction/i,
  },
  {
    discipline: "Philosophy",
    re: /\bsynthese\b|philosoph|\berkenntnis\b|phenomenology and the cognitive|^mind$|^analysis$|\bnous\b|\bepisteme\b|social epistemology|minds and machines/i,
  },
  {
    discipline: "CogPsy",
    re: /psycholog|cognitive science|trends in cognitive|^cognition$|cognitive research|memory (&|and) cognition|journal of memory|^memory$|^metacognition|consciousness and cognition|psychonomic|judgment and decision|decision processes|behavioral decision|human factors(?! in computing)|\bhfes\b|\bahfe\b|^ergonomics$|applied ergonomics|human performance|cognitive ergonomics|cognition, technology|nature human behaviou?r|developmental (review|science)|child development/i,
  },
];

export function disciplineFromVenue(w) {
  if (w.work_type === "book" || w.work_type === "thesis") return undefined;
  const venue = (w.venue ?? "").replace(/&amp;/g, "&").trim();
  const doi = (w.doi ?? "").toLowerCase();
  if (venue) {
    for (const r of DISCIPLINE_RULES) if (r.re.test(venue)) return r.discipline;
  }
  if (doi.startsWith("10.18653/")) return /\.bea-|bea\.\d/.test(doi) ? "AIEd" : "NLP";
  if (doi.startsWith("10.1162/tacl")) return "NLP";
  return undefined;
}

const AI_ACRONYMS = /\bA\.?I\b|\bAI(Ed|ED)?\b|\bGen ?AI\b|\bLLMs?\b|\bGPT|\bNLP\b|\bITSs?\b|\bBERT\b|\bMOOCs?\b/;
const AI_TERMS =
  /artificial intelligence|\bgenerative\b|language models?|chatgpt|chat ?bots?|conversational (agent|system|tutor)|pedagogical agents?|intelligent tutor|tutoring systems?|cognitive tutor|machine learning|deep learning|neural network|natural language processing|automated|automatic(ally)?|algorithm|learning analytics|educational data mining|predictive model|adaptive (learning|system|tutor|feedback)|recommender|copilot|robot|knowledge tracing|data[- ]driven|\bagents?\b|\bagentic\b|transformer|prompt engineering|computer[- ](assisted|supported|based)|generative-ai|alignment-and-specs|\bllm-|\bai-|-ai\b/i;

export function mentionsAi(w) {
  const tags = (w.tags ?? []).filter((t) => !t.startsWith("list:")).join(" ");
  const text = [w.title ?? "", w.abstract ?? "", tags].join(" ");
  return AI_ACRONYMS.test(text) || AI_TERMS.test(text);
}

export function splitEducation(d, w) {
  if (d !== "AIEd" && d !== "Education") return d;
  return mentionsAi(w) ? "AIEd" : "Education";
}

export function resolveDiscipline(p, fallback = "Other") {
  if (p.discipline_override) return p.discipline_override;
  return splitEducation(disciplineFromVenue(p) ?? p.discipline ?? fallback, p);
}

// ---------------------------------------------------------------------------------------------
// Pre-screen term matching (literature-search/src/prisma.ts)
// ---------------------------------------------------------------------------------------------

const DOMAIN_CONTEXT_RE =
  /\b(ai|artificial intelligence|llm|llms|large language model|language model|chatgpt|gpt-?4|gpt-?3|generative|chatbot|algorithm|automation|autonomous|assistant|tutor|copilot|agent|agentic|rlhf|dpo|post-training|teacher|teachers|teaching|pedagog\w*|classroom|school|metacognit\w*|cognitive offload\w*|extended mind|human-ai)\b/gi;

const MECHANISM_RE =
  /\b(offload\w*|metacognit\w*|reliance|overreliance|trust|calibrat\w*|deskilling|skill decay|atrophy|forcing function\w*|friction|critical thinking|agency|autonomy|sycophanc\w*|clarif\w*|abstain\w*|abstention|uncertain\w*|alignment|guardrail\w*|scaffold\w*|pedagog\w*|lesson plan\w*|relational|emotional labo\w*|connective labo\w*|orchestrat\w*|workload|deliberat\w*|authorship|ownership|cognitive load|cognitive debt|complacency|provocat\w*|reflective|competence|learning|self-regulat\w*|human-in-the-loop|decision-making|decision making|underspecif\w*)\b/gi;

function extractDistinctMatches(hay, re) {
  const out = new Set();
  for (const m of hay.matchAll(re)) {
    if (m[0]) out.add(m[0].toLowerCase());
  }
  return [...out].slice(0, 8);
}

export function preScreenCandidate(title, abstract) {
  const usable = hasUsableAbstract(abstract);
  const hay = `${title ?? ""} ${usable ? abstract : ""}`;
  const contextTerms = extractDistinctMatches(hay, DOMAIN_CONTEXT_RE);
  const mechTerms = extractDistinctMatches(hay, MECHANISM_RE);
  const hasContext = contextTerms.length > 0;
  const hasMech = mechTerms.length > 0;
  const absNote = usable ? "title + abstract" : "title only (API omitted abstract)";

  if (hasContext && hasMech) {
    return {
      decision: "maybe",
      rationale: `Passed pre-screen on ${absNote}: matched domain [${contextTerms.slice(0, 3).join(", ")}] + mechanism [${mechTerms.slice(0, 3).join(", ")}].`,
      matched_terms: { context: contextTerms, mechanism: mechTerms },
    };
  }
  return {
    decision: "exclude",
    reason: hasContext ? "no_metacognition_offloading" : "off_topic",
    rationale: hasContext
      ? `Auto-excluded on ${absNote}: matched domain [${contextTerms.slice(0, 3).join(", ")}], but 0 mechanism terms.`
      : `Auto-excluded on ${absNote}: 0 domain/AI/teaching context terms matched.`,
    matched_terms: { context: contextTerms, mechanism: mechTerms },
  };
}

// ---------------------------------------------------------------------------------------------
// Relevance scoring (literature-search/src/relevance.ts)
// ---------------------------------------------------------------------------------------------

export const RELEVANCE_WEIGHTS = {
  cited_by_included: { points: 35, saturates_at: "5 included works cite it" },
  cites_included: { points: 25, saturates_at: "it cites 8 included works" },
  queries: { points: 15, saturates_at: "3 protocol queries returned it" },
  terms: { points: 15, saturates_at: "8 distinct domain and mechanism terms in title/abstract" },
  citations: { points: 10, saturates_at: "100 citations per year" },
};

export function scoreRelevance(sig, currentYear = new Date().getFullYear()) {
  const sat = (v, at) => Math.min(1, Math.max(0, v) / at);
  const age = Math.max(1, currentYear - (sig.year ?? currentYear) + 1);
  const perYear = (sig.citation_count ?? 0) / age;
  const w = RELEVANCE_WEIGHTS;
  const parts = {
    cited_by_included: w.cited_by_included.points * sat(sig.cited_by_included, 5),
    cites_included: w.cites_included.points * sat(sig.cites_included, 8),
    queries: w.queries.points * sat(sig.queries, 3),
    terms: w.terms.points * sat(sig.terms, 8),
    citations: w.citations.points * Math.min(1, Math.log10(1 + Math.max(0, perYear)) / 2),
  };
  for (const k of Object.keys(parts)) parts[k] = Math.round(parts[k] * 10) / 10;
  const score = Math.round(Object.values(parts).reduce((s, v) => s + v, 0));
  return { score, parts };
}

export function tierFromScore(score) {
  if (score >= 60) return "tier1";
  if (score >= 30) return "tier2";
  return "tier3";
}

export function scorePapers(papers, edges, hitsByRun, knownRunIds, currentYear = new Date().getFullYear()) {
  const paperIds = new Set(papers.map((p) => p.id));
  const citedBy = new Map();
  const cites = new Map();

  for (const e of edges) {
    if (e.source_id === e.target_id || !paperIds.has(e.source_id) || !paperIds.has(e.target_id)) continue;
    let out = cites.get(e.source_id);
    if (!out) cites.set(e.source_id, (out = new Set()));
    out.add(e.target_id);
    let inc = citedBy.get(e.target_id);
    if (!inc) citedBy.set(e.target_id, (inc = new Set()));
    inc.add(e.source_id);
  }

  const queriesByPaper = new Map();
  for (const [runId, hits] of Object.entries(hitsByRun)) {
    if (knownRunIds.size > 0 && !knownRunIds.has(runId)) continue;
    for (const h of hits) {
      if (!h.paper_id || !paperIds.has(h.paper_id)) continue;
      let q = queriesByPaper.get(h.paper_id);
      if (!q) queriesByPaper.set(h.paper_id, (q = new Set()));
      q.add(runId);
    }
  }

  const out = new Map();
  for (const p of papers) {
    const cb = citedBy.get(p.id)?.size ?? 0;
    const ci = cites.get(p.id)?.size ?? 0;
    const qSet = new Set(queriesByPaper.get(p.id) ?? []);
    for (const ev of p.discovery_events ?? []) {
      if ((ev.method === "database_search" || ev.method === "counter_hypothesis") && ev.run_id) {
        qSet.add(ev.run_id);
      }
    }
    const pre = preScreenCandidate(p.title, p.abstract);
    const terms = pre.matched_terms.context.length + pre.matched_terms.mechanism.length;
    const relevance = scoreRelevance(
      {
        cited_by_included: cb,
        cites_included: ci,
        queries: qSet.size,
        terms,
        citation_count: p.citation_count,
        year: p.year,
      },
      currentYear
    );
    out.set(p.id, { relevance, cited_by_included: cb, cites_included: ci });
  }
  return out;
}

// ---------------------------------------------------------------------------------------------
// Screening admission (literature-search/src/admission.ts)
// ---------------------------------------------------------------------------------------------

export const DEFAULT_ADMISSION = {
  enabled: true,
  min_proximity: 4,
  foundation_min_lineage: 2,
  keep_zotero_picks: true,
  admit_unscored: true,
};

export function ruleId(c) {
  if (c.id) return c.id;
  if (!c.enabled) return "all-open-candidates";
  return `v5-proximity-ge-${c.min_proximity}`;
}

export function describeRule(c) {
  if (!c.enabled) return "Every open candidate is admitted (the admission rule is off).";
  const parts = [
    "a human has decided on it",
    ...(c.keep_zotero_picks ? ["it is in your Zotero library"] : []),
    ...(c.admit_unscored ? ["no agent scoring run has read it yet"] : []),
    `its agent proximity is ${c.min_proximity} or above`,
    ...(c.foundation_min_lineage !== null
      ? [`the agent suggests including it and its lineage role is ${c.foundation_min_lineage} or above (a foundation)`]
      : []),
  ];
  return `An open candidate is admitted to Screening when ${parts.slice(0, -1).join(", ")} or ${parts[parts.length - 1]}. The rest are held back: kept, not decided, and shown under "see excluded". Agent scores are drafts; the rule only orders what you see first.`;
}

export function admit(s, c = DEFAULT_ADMISSION) {
  const rule = ruleId(c);
  if (!c.enabled) return { admitted: true, rule };
  if (s.decided_by === "human_verified") return { admitted: true, rule, reason: "human decision" };
  if (c.keep_zotero_picks && s.zotero_item_key) return { admitted: true, rule, reason: "Zotero pick" };
  const a = s.agent_screen;
  if (!a) return c.admit_unscored ? { admitted: true, rule, reason: "not scored yet" } : { admitted: false, rule, reason: "not scored yet" };
  if (a.proximity >= c.min_proximity) return { admitted: true, rule, reason: `proximity ${a.proximity}` };
  if (c.foundation_min_lineage !== null && a.include === 1 && a.lineage_role >= c.foundation_min_lineage) {
    return { admitted: true, rule, reason: `foundation (lineage ${a.lineage_role})` };
  }
  return { admitted: false, rule, reason: `proximity ${a.proximity} below ${c.min_proximity}` };
}

export function summariseAdmission(candidates, c, other) {
  const counts = { admitted: 0, held_back: 0, excluded: other.excluded, needs_abstract: other.needs_abstract };
  const admittedBy = {};
  for (const s of candidates) {
    const a = admit(s, c);
    if (a.admitted) {
      counts.admitted++;
      const key = (a.reason ?? "rule off").replace(/^proximity \d+$/, "proximity").replace(/^foundation .*$/, "foundation");
      admittedBy[key] = (admittedBy[key] ?? 0) + 1;
    } else counts.held_back++;
  }
  return {
    id: ruleId(c),
    label: c.label ?? (c.enabled ? `Agent proximity ${c.min_proximity}+ or foundations, plus Zotero picks` : "All open candidates"),
    description: c.description ?? describeRule(c),
    config: c,
    counts,
    admitted_by: admittedBy,
  };
}

// ---------------------------------------------------------------------------------------------
// Lens inference (literature-search/src/lensInfer.ts)
// ---------------------------------------------------------------------------------------------

const STOP = new Set(
  (
    "a an and are as at be been between both but by can do does for from has have how in into is it its may more most new not of on or " +
    "our over than that the their these this through to under use used using via was we were what when which who why will with within " +
    "study studies paper research results findings based approach analysis data towards toward effect effects role case evidence review " +
    "also such than them they there here one two three among across about after before during while however thus hence may might could"
  ).split(" ")
);

const KEYWORD_WEIGHT = 3;
const MIN_CONFIDENCE = 0.6;
const MIN_TERMS = 3;
const MIN_TERM_WORKS = 6;
const MAX_TERM_PULL = 1.5;
const DISCIPLINE_PRIOR = 1.5;

function words(text) {
  if (!text) return [];
  return String(text)
    .toLowerCase()
    .normalize("NFKD")
    .replace(/[^a-z0-9\s-]/g, " ")
    .split(/[\s-]+/)
    .filter((w) => w.length > 2 && !STOP.has(w) && !/^\d+$/.test(w));
}

function features(input) {
  const f = new Map();
  for (const k of input.keywords ?? []) {
    const key = String(k).trim().toLowerCase();
    if (key) f.set(`k:${key}`, KEYWORD_WEIGHT);
    for (const w of words(k)) if (!f.has(`w:${w}`)) f.set(`w:${w}`, 1);
  }
  for (const w of words(input.title)) f.set(`w:${w}`, Math.max(f.get(`w:${w}`) ?? 0, 2));
  for (const w of words(input.abstract)) if (!f.has(`w:${w}`)) f.set(`w:${w}`, 1);
  return f;
}

function trainLenses(lenses, tagged) {
  const lensIds = lenses.map((l) => l.id);
  const idx = new Map(lensIds.map((id, i) => [id, i]));
  const docCount = lensIds.map(() => 0);
  const termDocs = new Map();
  const bump = (term, i, by = 1) => {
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
  lenses.forEach((l, i) => {
    const own = [l.name, l.description, ...(l.seed_queries ?? []), ...(l.counter_hypothesis_queries ?? []), ...(l.inclusion ?? [])].join(" ");
    for (const w of new Set(words(own))) bump(`w:${w}`, i, 5);
    docCount[i] += 5;
  });

  const logLik = new Map();
  for (const [term, row] of termDocs) {
    const total = row.reduce((a, b) => a + b, 0);
    if (total < MIN_TERM_WORKS) continue;
    const rates = row.map((n, i) => (n + 0.5) / (docCount[i] + 1));
    const mean = rates.reduce((a, b) => a + b, 0) / rates.length;
    logLik.set(
      term,
      rates.map((r) => Math.max(-MAX_TERM_PULL, Math.min(MAX_TERM_PULL, Math.log(r / mean))))
    );
  }
  const byDiscipline = new Map(lenses.map((l) => [l.discipline, l.id]));
  return { lensIds, logLik, byDiscipline };
}

function classifyLens(model, input, lensName) {
  const f = features(input);
  const scores = model.lensIds.map(() => 0);
  const contributions = [];
  for (const [term, weight] of f) {
    const ll = model.logLik.get(term);
    if (!ll) continue;
    const per = ll.map((v) => v * weight);
    per.forEach((v, i) => (scores[i] += v));
    contributions.push({ term, per });
  }
  if (contributions.length >= MIN_TERMS) {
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

export function inferLenses(lenses, works) {
  const out = new Map();
  if (lenses.length === 0) return out;
  const model = trainLenses(
    lenses,
    works.filter((w) => w.lens_ids.length > 0)
  );
  const names = new Map(lenses.map((l) => [l.id, l.name]));
  for (const w of works) {
    if (w.lens_ids.length > 0) continue;
    const got = classifyLens(model, w, (id) => names.get(id) ?? id);
    if (got) out.set(w.id, got);
  }
  return out;
}

export function evaluateLensInference(lenses, works) {
  const tagged = works.filter((w) => w.lens_ids.length > 0);
  if (lenses.length === 0) return { held_out: 0, decided: 0, correct: 0, accuracy: 0 };
  const model = trainLenses(
    lenses,
    tagged.filter((_, i) => i % 5 !== 0)
  );
  let held = 0;
  let decided = 0;
  let correct = 0;
  tagged.forEach((w, i) => {
    if (i % 5 !== 0) return;
    held += 1;
    const got = classifyLens(model, { ...w, discipline: undefined, lens_ids: [] }, (id) => id);
    if (!got) return;
    decided += 1;
    if (w.lens_ids.includes(got.lens_id)) correct += 1;
  });
  return { held_out: held, decided, correct, accuracy: decided ? Math.round((correct / decided) * 1000) / 1000 : 0 };
}

// ---------------------------------------------------------------------------------------------
// Pipeline, PRISMA, reading state & budget (export.ts, prisma.ts, zoteroReading.ts, budget.ts)
// ---------------------------------------------------------------------------------------------

export const PIPELINE_STAGES = [
  { stage: 1, key: "identified", label: "Identified", description: "Returned by a database query, a citation chain or a hand addition" },
  { stage: 2, key: "filtered", label: "Filtered", description: "Has an abstract and passed the automatic title/abstract pre-screen; awaiting your decision" },
  { stage: 3, key: "included", label: "Included", description: "Accepted into the catalogue" },
  { stage: 4, key: "fulltext", label: "Full text held", description: "PDF in Zotero or the library" },
  { stage: 5, key: "ingested", label: "Ingested", description: "Converted to Markdown in the store" },
  { stage: 6, key: "read", label: "Read", description: "Read or skimmed by you" },
  { stage: 7, key: "synthesised", label: "Synthesised", description: "Paper card written" },
];

export function paperStage(p, hasCard) {
  if (!p.markdown_path) return p.zotero_status === "in_zotero_pdf" ? 4 : 3;
  const read = p.read_depth === "human_skimmed" || p.read_depth === "human_read_deep";
  if (!read) return 5;
  return hasCard ? 7 : 6;
}

export function classifyPaperVerification(p) {
  const evs = p.discovery_events ?? [];
  if (evs.some((e) => e.method === "database_search" || e.method === "counter_hypothesis")) {
    return "database_verified";
  }
  if (evs.some((e) => e.method === "citation_backward" || e.method === "citation_forward")) {
    return "citation_verified";
  }
  return "unverified_curated";
}

const HUMAN_DEPTHS = new Set(["human_skimmed", "human_read_deep"]);

export function paperReadDepthFor(p, depth, machineDepth = null, hasAgentExtraction = false) {
  if (depth === "deep_read") return "human_read_deep";
  if (depth === "skimmed") return "human_skimmed";
  if (!HUMAN_DEPTHS.has(p.read_depth)) return p.read_depth;
  if (machineDepth === "agent_extracted") return "agent_extracted";
  if (machineDepth === null && hasAgentExtraction) return "agent_extracted";
  return p.markdown_path ? "fulltext_unread" : "abstract_only";
}

export function summarizeLedger(rows = []) {
  const byMeasurement = {
    exact_api: 0,
    session_log: 0,
    estimated_local: 0,
  };
  const byTask = {};
  let totalIn = 0;
  let totalOut = 0;
  let totalUsd = 0;

  for (const r of rows) {
    totalIn += r.input_tokens ?? 0;
    totalOut += r.output_tokens ?? 0;
    totalUsd += r.estimated_usd ?? 0;
    if (r.measurement) byMeasurement[r.measurement] = (byMeasurement[r.measurement] || 0) + 1;
    if (r.task_type) {
      const t = (byTask[r.task_type] ||= { runs: 0, usd: 0, input: 0, output: 0 });
      t.runs += 1;
      t.usd = Number((t.usd + (r.estimated_usd ?? 0)).toFixed(4));
      t.input += r.input_tokens ?? 0;
      t.output += r.output_tokens ?? 0;
    }
  }

  return {
    total_runs: rows.length,
    total_input_tokens: totalIn,
    total_output_tokens: totalOut,
    total_usd: Number(totalUsd.toFixed(4)),
    by_measurement: byMeasurement,
    by_task: byTask,
  };
}

export function parseJsonSafe(raw, fallback = null) {
  if (raw === null || raw === undefined) return fallback;
  if (typeof raw !== "string") return raw;
  try {
    return JSON.parse(raw);
  } catch {
    return fallback;
  }
}
