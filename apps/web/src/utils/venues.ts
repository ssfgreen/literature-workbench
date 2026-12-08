import type { PaperNode } from "../types";

export type VenueClusterId =
  | "hci_conf"
  | "nlp_ml_conf"
  | "aied_edu"
  | "cogpsy_journals"
  | "preprints"
  | "reports_books";

export interface VenueClusterMeta {
  id: VenueClusterId;
  label: string;
}

export const VENUE_CLUSTERS: VenueClusterMeta[] = [
  { id: "hci_conf", label: "HCI & Design" },
  { id: "nlp_ml_conf", label: "NLP & ML" },
  { id: "aied_edu", label: "AIEd & Education" },
  { id: "cogpsy_journals", label: "CogPsy, Science & Other Journals" },
  { id: "preprints", label: "Preprints & Working Papers" },
  { id: "reports_books", label: "Books, Theses & Reports" },
];

export interface NormalizedVenue {
  key: string;
  cluster: VenueClusterId;
}

export function normalizeVenue(node: Pick<PaperNode, "venue" | "work_type" | "arxiv_id" | "doi">): NormalizedVenue {
  const raw = (node.venue || "").replace(/&amp;/g, "&").trim();
  const v = raw.toLowerCase();
  const doi = (node.doi || "").toLowerCase();

  // Books & Theses first when work_type explicitly indicates
  if (node.work_type === "thesis") return { key: "PhD Theses", cluster: "reports_books" };
  if (node.work_type === "book") return { key: "Books", cluster: "reports_books" };

  // HCI & Design Conferences / Journals
  if (/\bchi\b|human factors in computing systems|chi\s*'?\d{2}/i.test(raw) && !/chiwork/i.test(raw)) {
    return { key: "CHI", cluster: "hci_conf" };
  }
  if (/\bdis\b|designing interactive systems/i.test(raw)) {
    return { key: "DIS", cluster: "hci_conf" };
  }
  if (/\bcscw\b|proceedings of the acm on human-computer interaction|pacm\s*hci/i.test(raw)) {
    return { key: "CSCW / PACMHCI", cluster: "hci_conf" };
  }
  if (/\biui\b|intelligent user interfaces/i.test(raw)) {
    return { key: "IUI", cluster: "hci_conf" };
  }
  if (/\bfacct\b|\bfat\*|fairness, accountability/i.test(raw)) {
    return { key: "FAccT", cluster: "hci_conf" };
  }
  if (/\baies\b|ai, ethics, and society/i.test(raw)) {
    return { key: "AIES", cluster: "hci_conf" };
  }
  if (/\buist\b|user interface software/i.test(raw)) {
    return { key: "UIST", cluster: "hci_conf" };
  }
  if (/\btochi\b|transactions on computer-human interaction/i.test(raw)) {
    return { key: "TOCHI", cluster: "hci_conf" };
  }
  if (/creativity\s*&\s*cognition|chiwork|human-computer interaction for work|acm proceedings|human-technology relations/i.test(raw)) {
    return { key: "Other HCI / ACM", cluster: "hci_conf" };
  }

  if (/ozchi|australian conference on computer-human|human-ai complementarity|computer.supported cooperative/i.test(raw)) {
    return { key: "Other HCI / ACM", cluster: "hci_conf" };
  }
  if (
    /international journal of human.computer|\bijhc[si]\b|interacting with computers|behaviou?r (&|and) information technology|^interactions\b|communications of the acm|frontiers in computer science|human.computer interaction$/i.test(
      raw
    )
  ) {
    return { key: "HCI Journals & Magazines", cluster: "hci_conf" };
  }

  // NLP & ML Conferences / Journals
  if (/transactions on machine learning research|\btmlr\b|journal of machine learning research|\bjmlr\b/i.test(raw)) {
    return { key: "TMLR / JMLR", cluster: "nlp_ml_conf" };
  }
  if (/\bemnlp\b|empirical methods in natural language/i.test(raw)) {
    return { key: "EMNLP", cluster: "nlp_ml_conf" };
  }
  if (/\bnaacl\b|north american chapter/i.test(raw)) {
    return { key: "NAACL", cluster: "nlp_ml_conf" };
  }
  if (/\bbea\b|innovative use of nlp for building educational/i.test(raw) || /bea-1/i.test(doi)) {
    return { key: "BEA", cluster: "aied_edu" };
  }
  if (/\bacl\b|association for computational linguistics/i.test(raw) && !/\btacl\b/i.test(raw)) {
    return { key: "ACL", cluster: "nlp_ml_conf" };
  }
  if (/\btacl\b|transactions of the association for computational linguistics/i.test(raw) || /10\.1162\/tacl/i.test(doi)) {
    return { key: "TACL", cluster: "nlp_ml_conf" };
  }
  if (/\biclr\b|learning representations/i.test(raw)) {
    return { key: "ICLR", cluster: "nlp_ml_conf" };
  }
  if (/\bneurips\b|neural information processing/i.test(raw)) {
    return { key: "NeurIPS", cluster: "nlp_ml_conf" };
  }
  if (/\bicml\b|international conference on machine learning/i.test(raw)) {
    return { key: "ICML", cluster: "nlp_ml_conf" };
  }
  if (/\bcolm\b|conference on language modeling/i.test(raw)) {
    return { key: "COLM", cluster: "nlp_ml_conf" };
  }
  if (
    /\bijcai\b|\baaai\b|\bkdd\b|aime-con|ai magazine|^computational linguistics$|^machine learning$|artificial intelligence( research)?$|frontiers in (robotics and ai|artificial intelligence)|neural computation|\bcoling\b|\beacl\b|\bsigdial\b|findings of/i.test(
      raw
    ) &&
    !/in education/i.test(raw)
  ) {
    return { key: "Other AI / ML", cluster: "nlp_ml_conf" };
  }

  // AIEd & Education Venues
  if (/\baied\b|\bijaied\b|artificial intelligence in education|ai-enabled education/i.test(raw)) {
    return { key: "AIED / IJAIED", cluster: "aied_edu" };
  }
  if (/l@s|learning\s*@\s*scale|learning at scale/i.test(raw)) {
    return { key: "L@S", cluster: "aied_edu" };
  }
  if (/\blak\b|learning analytics/i.test(raw)) {
    return { key: "LAK / JLA", cluster: "aied_edu" };
  }
  if (/british journal of educational technology|\bbjet\b/i.test(raw)) {
    return { key: "BJET", cluster: "aied_edu" };
  }
  if (/computers\s*(&|and)\s*education/i.test(raw)) {
    return { key: "Computers & Ed", cluster: "aied_edu" };
  }
  if (
    /teaching and teacher education|teacher education|cognition and instruction|educational|techtrends|higher education|school|learning and individual|learning and instruction|education sciences|frontiers in education|theory into practice|teachers college|english teaching|elt journal|lesson and learning|learning, media|learning technologies|\bedm\b|neuroscience and education|medical education|computing education|\bicer\b|\bsigcse\b|\biticse\b|instructional science|\beducation\b|\blearning\b|pedagog|\bteaching\b|pendidikan/i.test(
      raw
    )
  ) {
    return { key: "Education Journals", cluster: "aied_edu" };
  }

  // Cognitive Psychology, Human Factors & General Science Journals
  if (/^science\b|science advances|nature\b|nature human|nature machine|pnas\b|proceedings of the national academy|lancet|scientific reports|^npj /i.test(raw)) {
    return { key: "Science / Nature / PNAS", cluster: "cogpsy_journals" };
  }
  if (/human factors|\bahfe\b/i.test(raw)) {
    return { key: "Human Factors", cluster: "cogpsy_journals" };
  }
  if (/computers in human behavior/i.test(raw)) {
    return { key: "Comp. Human Behavior", cluster: "cogpsy_journals" };
  }
  if (/synthese|^analysis$|philosoph|erkenntnis|phenomenolog|^mind\b/i.test(raw)) {
    return { key: "Philosophy Journals", cluster: "cogpsy_journals" };
  }
  if (
    /trends in cognitive|cognitive science|cognitive research|^cognition$|experimental psychology|psycholog|memory & cognition|behaviou?ral|mind|cognitive ergonomics|decision processes|judgment and decision|child development|developmental review|consciousness and cognition|^memory$|^metacognition|human performance|^ergonomics$|sociometry|neuroscience/i.test(
      raw
    )
  ) {
    return { key: "CogSci & Psych Journals", cluster: "cogpsy_journals" };
  }
  if (/medrxiv|biorxiv|research square/i.test(raw)) {
    return { key: "SSRN / Working Papers", cluster: "preprints" };
  }
  if (/\bbmj\b|^bmc |medicine|medical|health|emergency|clinical|nursing|plos one|pubmed/i.test(raw)) {
    return { key: "Medicine & Health Journals", cluster: "cogpsy_journals" };
  }
  if (
    /ai\s*&\s*society|ethics and information|humanities and social|mis quarterly|economics|legal|societies|qualitative|journal of|review of|annual review|administrative science|academy of management|management science|sociolog|public opinion|quality and quantity|^language$|research libraries|information systems|engaging science|software/i.test(
      raw
    )
  ) {
    return { key: "Interdisciplinary Journals", cluster: "cogpsy_journals" };
  }

  // Preprints & Working Papers
  if (v === "arxiv" || /arxiv/i.test(raw) || (!raw && node.arxiv_id) || (!raw && doi.startsWith("10.48550/"))) {
    return { key: "arXiv", cluster: "preprints" };
  }
  if (/ssrn|working paper|preprint|psyarxiv|\bosf\b|open science framework|zenodo|qeios/i.test(raw) || doi.startsWith("10.2139/ssrn")) {
    return { key: "SSRN / Working Papers", cluster: "preprints" };
  }

  // Reports, Policy & Books
  if (/ebooks?\b/i.test(raw)) {
    return { key: "Books", cluster: "reports_books" };
  }
  if (/anthropic|deepmind|openai|google|unesco|eef|gallup|policy|report|documentation|knight|court|press|routledge|springer|handbook/i.test(raw)) {
    return { key: "Policy / Lab Reports", cluster: "reports_books" };
  }

  if (/^in .*\(eds?\)|speech acts|syntax and semantics|lecture notes|frontiers of theory|new series/i.test(raw) || node.work_type === "chapter") {
    return { key: "Book Chapters & Series", cluster: "reports_books" };
  }
  if (/qucosa|open research online|research archive|\bdtic\b|technical information center|apollo|digital access to scholarship|isrctn|repositor|dspace|philpapers|deep blue|electronic library|^https?:/i.test(raw)) {
    return { key: "Repositories & Registries", cluster: "reports_books" };
  }
  if (raw) {
    // A named venue no rule recognises is almost always a journal, not a book or report.
    return node.work_type === "tech_report" || node.work_type === "policy"
      ? { key: "Policy / Lab Reports", cluster: "reports_books" }
      : { key: "Other Journals", cluster: "cogpsy_journals" };
  }
  return { key: "Unspecified Venue", cluster: "reports_books" };
}
