import type { SizeBy } from "../components/graph/layout.ts";
import type { ReadDepth } from "../types.ts";
import { DEFAULT_AUTHOR_OPTIONS, LINKS_CHOICES, PAPERS_CHOICES, TOP_CHOICES, type AuthorCredit } from "./authorGraph.ts";
import { filtersFromParams, filtersToParams, type UnifiedFilters } from "./unifiedFilters.ts";

export type Tab = "library" | "graph" | "prisma" | "screen" | "queue" | "reading" | "highlights" | "learn" | "memory" | "evidence" | "thesis" | "write" | "paper";
export type TabKey = Tab;
export type PrismaFilter = "all" | "verified" | "unverified";
export type GraphView = "papers" | "authors";
/** The Library view shows its works (or authors) as a graph or as a table. */
export type LibraryDisplay = "graph" | "table";

/**
 * Library and Graph are one view. Its two old tab keys stay as its two displays, so old links keep
 * working: ?tab=library opens the table and ?tab=graph the graph. The home page (no tab) is Read; an
 * old graph link with no tab but graph parameters still opens the graph (see GRAPH_PARAMS).
 */
export const HOME_TAB = "reading" as const;
/** Parameters only the old graph home page wrote: a URL with one of them and no tab is a graph link. */
const GRAPH_PARAMS = ["paper", "run", "depth", "venue", "held", "prisma", "size", "q", "stage", "only", "view", "author", "atop", "apapers", "alinks", "aminw", "acredit"];
export const isLibraryTab = (t: Tab): t is "library" | "graph" => t === "library" || t === "graph";
export const displayOf = (t: Tab): LibraryDisplay => (t === "library" ? "table" : "graph");
export const tabOfDisplay = (d: LibraryDisplay): Tab => (d === "table" ? "library" : "graph");

/**
 * The top navigation groups the tabs: Browse (Library and Graph), Discover (Searches, Screening
 * and Triage), Read (Reading List, Highlights, Learn and Memory) and Write. Thesis idea sits in the "more" menu; Evidence
 * has no entry for now but its link still opens it. Every old ?tab= value keeps its page.
 */
export type NavKey = "browse" | "discover" | "read" | "write" | "thesis" | "evidence" | "paper";
export const NAV_OF: Record<Tab, NavKey> = {
  library: "browse",
  graph: "browse",
  prisma: "discover",
  screen: "discover",
  queue: "discover",
  reading: "read",
  highlights: "read",
  learn: "read",
  memory: "read",
  evidence: "evidence",
  thesis: "thesis",
  write: "write",
  paper: "paper",
};
export const NAV_LABELS: Record<NavKey, string> = {
  browse: "Browse",
  discover: "Discover",
  read: "Read",
  write: "Write",
  thesis: "Thesis idea",
  evidence: "Evidence",
  paper: "Paper",
};
export const isDiscoverTab = (t: Tab): t is "prisma" | "screen" | "queue" => NAV_OF[t] === "discover";
export const isReadTab = (t: Tab): t is "reading" | "highlights" | "learn" | "memory" => NAV_OF[t] === "read";

export interface UrlState {
  live: boolean;
  tab: Tab;
  paper: string | null;
  /** The paper page shows the paper's full text in focus reading (?reader=1, with tab=paper only). */
  reader: boolean;
  /** Focus reading opens scrolled to this character offset of the reader text (&at=, with reader=1 only). */
  at?: number | null;
  /** One of the owner's highlights to arrive at: on the abstract, or with reader=1 in the full text (&mark=, tab=paper only). */
  mark?: string | null;
  /** Learn: the lesson that is open (none: the course page). */
  lesson?: string | null;
  /** Write: the draft that is open (none: the list of drafts). */
  draft?: string | null;
  /** Memory: a review session is open (&review=1, with tab=memory only). */
  review?: boolean;
  run: string | null;
  /** The shared filters (every view's sidebar); null in a URL that carries none. */
  filters: UnifiedFilters | null;
  depth: Set<ReadDepth>;
  venues: Set<string>;
  prismaFilter: PrismaFilter;
  size: SizeBy;
  /** Graph: whether held back candidates are hidden. */
  admittedOnly: boolean;
  q: string;
  /** Pipeline stage shown in the graph: works that have reached at least this stage (2 to 7). */
  stage: number;
  /** Show only works sitting exactly at that stage. */
  stageOnly: boolean;
  /** Graph tab: a graph of papers or of authors. */
  view: GraphView;
  /** Authors mode: the selected author and the pair partner (identity ids). */
  author: string | null;
  with: string | null;
  /** Authors shown; null means the device default (150, or 60 on a phone). */
  atop: number | null;
  apapers: number;
  /** Infinity = every link */
  alinks: number;
  aminw: number;
  /** Authors mode: full credit to every co-author, or split among them. */
  acredit: AuthorCredit;
}

export const PHONE_QUERY = "(max-width: 760px)";
export const isPhoneNow = (): boolean =>
  typeof window !== "undefined" && !!window.matchMedia && window.matchMedia(PHONE_QUERY).matches;
export const PHONE_TOP = 60;
export const defaultTop = (phone: boolean): number => (phone ? PHONE_TOP : DEFAULT_AUTHOR_OPTIONS.topN);

export const DEFAULT_STAGE = 3;

export const VALID_TABS = new Set<Tab>([
  "library",
  "graph",
  "prisma",
  "screen",
  "queue",
  "reading",
  "highlights",
  "learn",
  "memory",
  "evidence",
  "thesis",
  "write",
  "paper",
]);

export const TAB_LABELS: Record<Tab, string> = {
  library: "Browse",
  graph: "Browse",
  prisma: "Searches",
  screen: "Screening",
  queue: "Triage",
  reading: "Reading List",
  highlights: "Highlights",
  learn: "Learn",
  memory: "Memory",
  evidence: "Evidence",
  thesis: "Thesis idea",
  write: "Write",
  paper: "Paper",
};

export const VALID_DEPTHS = new Set<ReadDepth>([
  "human_read_deep",
  "human_skimmed",
  "agent_extracted",
  "fulltext_unread",
  "abstract_only",
]);

function toSearchParams(search?: string | URLSearchParams): URLSearchParams {
  if (search instanceof URLSearchParams) return search;
  if (typeof search === "string") return new URLSearchParams(search);
  return new URLSearchParams(typeof window !== "undefined" ? window.location.search : "");
}

export function parseUrlState(search?: string | URLSearchParams): UrlState {
  const sp = toSearchParams(search);
  const tabRaw = sp.get("tab") as Tab | null;
  const tab: Tab =
    tabRaw && VALID_TABS.has(tabRaw)
      ? tabRaw
      : GRAPH_PARAMS.some((k) => sp.has(k)) || filtersFromParams(sp)
        ? "graph"
        : HOME_TAB;
  const depth = new Set<ReadDepth>(
    (sp.get("depth") || "")
      .split(",")
      .filter((x): x is ReadDepth => VALID_DEPTHS.has(x as ReadDepth))
  );
  const venues = new Set<string>(
    (sp.get("venue") || "")
      .split("|")
      .map((x) => x.trim())
      .filter(Boolean)
  );
  const pfRaw = sp.get("prisma");
  const prismaFilter: PrismaFilter = pfRaw === "verified" || pfRaw === "unverified" ? pfRaw : "all";
  return {
    live: sp.get("source") !== "static",
    tab,
    paper: sp.get("paper") || null,
    reader: tab === "paper" && sp.get("reader") === "1",
    ...(tab === "paper" && sp.get("reader") === "1" && /^\d{1,9}$/.test(sp.get("at") ?? "") ? { at: Number(sp.get("at")) } : {}),
    ...(tab === "paper" && /^(?:[a-z0-9-]{1,64}|zotero:[\w-]{1,40}\/[\w-]{1,40})$/.test(sp.get("mark") ?? "") ? { mark: sp.get("mark") } : {}),
    ...(tab === "learn" && sp.get("lesson") ? { lesson: sp.get("lesson") } : {}),
    ...(tab === "write" && /^[a-z0-9][a-z0-9-]{3,39}$/.test(sp.get("draft") ?? "") ? { draft: sp.get("draft") } : {}),
    ...(tab === "memory" && sp.get("review") === "1" ? { review: true } : {}),
    run: sp.get("run") || null,
    filters: filtersFromParams(sp),
    depth,
    venues,
    prismaFilter,
    size: sp.get("size") === "global" ? "global" : sp.get("size") === "prox" ? "prox" : "local",
    admittedOnly: sp.get("held") !== "1",
    q: sp.get("q") || "",
    stage: Math.min(7, Math.max(2, Number(sp.get("stage")) || DEFAULT_STAGE)),
    stageOnly: sp.get("only") === "1",
    view: sp.get("view") === "authors" ? "authors" : "papers",
    author: sp.get("author") || null,
    with: sp.get("author") ? sp.get("with") || null : null,
    atop: TOP_CHOICES.includes(Number(sp.get("atop"))) ? Number(sp.get("atop")) : null,
    apapers: PAPERS_CHOICES.includes(Number(sp.get("apapers")))
      ? Number(sp.get("apapers"))
      : DEFAULT_AUTHOR_OPTIONS.minPapers,
    alinks:
      sp.get("alinks") === "all"
        ? Infinity
        : LINKS_CHOICES.includes(Number(sp.get("alinks")))
          ? Number(sp.get("alinks"))
          : DEFAULT_AUTHOR_OPTIONS.linksPerAuthor,
    aminw: Math.min(10, Math.max(1, Math.round(Number(sp.get("aminw")) || DEFAULT_AUTHOR_OPTIONS.minWeight))),
    acredit: sp.get("acredit") === "split" || sp.get("acredit") === "lead" ? (sp.get("acredit") as AuthorCredit) : "full",
  };
}

export const readUrlState = parseUrlState;

/** The numeric author controls replace the history entry instead of pushing one, so they stay out of the nav key. */
export const navKeyOf = (s: UrlState, opts?: { phone?: boolean }): string =>
  buildSearchString(
    {
      ...s,
      // Filter changes push a history entry in the Library view only; elsewhere they replace the current one.
      filters: isLibraryTab(s.tab) ? s.filters : null,
      q: "",
      atop: null,
      apapers: DEFAULT_AUTHOR_OPTIONS.minPapers,
      alinks: DEFAULT_AUTHOR_OPTIONS.linksPerAuthor,
      aminw: DEFAULT_AUTHOR_OPTIONS.minWeight,
    },
    opts
  );

export function buildSearchString(s: UrlState, opts?: { phone?: boolean }): string {
  const sp = new URLSearchParams();
  if (!s.live) sp.set("source", "static");
  sp.set("tab", s.tab);
  if (s.paper) sp.set("paper", s.paper);
  if (s.reader && s.tab === "paper") sp.set("reader", "1");
  if (s.reader && s.tab === "paper" && typeof s.at === "number" && s.at >= 0) sp.set("at", String(Math.floor(s.at)));
  if (s.tab === "paper" && s.mark) sp.set("mark", s.mark);
  if (s.tab === "learn" && s.lesson) sp.set("lesson", s.lesson);
  if (s.tab === "write" && s.draft) sp.set("draft", s.draft);
  if (s.tab === "memory" && s.review) sp.set("review", "1");
  if (s.run) sp.set("run", s.run);
  if (s.filters) filtersToParams(s.filters, sp);
  if (s.depth.size > 0) sp.set("depth", [...s.depth].sort().join(","));
  if (s.venues.size > 0) sp.set("venue", [...s.venues].sort().join("|"));
  if (!s.admittedOnly) sp.set("held", "1");
  if (s.prismaFilter !== "all") sp.set("prisma", s.prismaFilter);
  if (s.size !== "local") sp.set("size", s.size);
  if (s.q.trim() && isLibraryTab(s.tab)) sp.set("q", s.q.trim());
  if (s.stage !== DEFAULT_STAGE) sp.set("stage", String(s.stage));
  if (s.stageOnly) sp.set("only", "1");
  if (s.view !== "papers") sp.set("view", s.view);
  if (s.author) sp.set("author", s.author);
  if (s.author && s.with) sp.set("with", s.with);
  if (s.atop !== null && s.atop !== defaultTop(opts?.phone ?? isPhoneNow())) sp.set("atop", String(s.atop));
  if (s.apapers !== DEFAULT_AUTHOR_OPTIONS.minPapers) sp.set("apapers", String(s.apapers));
  if (s.alinks !== DEFAULT_AUTHOR_OPTIONS.linksPerAuthor) {
    sp.set("alinks", s.alinks === Infinity ? "all" : String(s.alinks));
  }
  if (s.aminw !== DEFAULT_AUTHOR_OPTIONS.minWeight) sp.set("aminw", String(s.aminw));
  if (s.acredit !== "full") sp.set("acredit", s.acredit);
  // The home page needs no tab, unless other parameters would make the URL read as an old graph link.
  if (s.tab === HOME_TAB && [...sp.keys()].every((k) => k === "tab" || k === "source")) sp.delete("tab");
  const str = sp.toString();
  return str ? `?${str}` : "";
}

export function syncBrowserHistory(
  state: UrlState,
  lastNavKey: string,
  replaceNext: boolean,
  opts?: { phone?: boolean }
): string {
  const navKey = navKeyOf(state, opts);
  const nextSearch = buildSearchString(state, opts);
  if (typeof window !== "undefined" && nextSearch !== window.location.search) {
    const nextUrl = `${window.location.pathname}${nextSearch}`;
    if (navKey === lastNavKey || replaceNext) {
      window.history.replaceState(null, "", nextUrl);
    } else {
      window.history.pushState(null, "", nextUrl);
    }
  }
  return navKey;
}
