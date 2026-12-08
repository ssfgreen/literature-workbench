// The shape of a project seed (public/projects/<id>.json). The JSON schema is the contract, not the parser.
export type Priority = "full" | "skim" | "cite" | "aside";
export type SourceTag = "not_in_store" | "parked" | "in_library" | "in_store";
export type NoteLabel = "Why" | "Use" | "What it does" | "Supports" | "Why set aside" | "Comes back if";

export interface ProjectIndexItem {
  id: string;
  title: string;
  file: string;
  reading_list_tag: string;
  works: number;
}

export interface ProjectSeed {
  schema: 1;
  id: string;
  title: string;
  reading_list_tag: string;
  /** `title` is the pasted document's own title; `pasted` is the date it was pasted (YYYY-MM-DD). */
  source: { title: string; pasted: string };
  brief: string;
  reading_order: string;
  tag_legend: string;
  caveat: string;
  /** The "What the cluster structure changes" table. */
  changes: Array<{ change: string; works: string; reason: string }>;
  verification: {
    intro: string[];
    rows: Array<{ work: string; used_in: string; not_confirmed: string }>;
    /** The paste cut the table's last row short. */
    truncated: boolean;
  };
  themes: ProjectTheme[];
  entries: ProjectEntry[];
}

export interface ProjectTheme {
  id: string;
  code: string;
  title: string;
  /** The theme's argument and the gap it leads to. */
  summary: string;
  priority_notes: Partial<Record<Priority, string>>;
  /** Discussion only: its four moves. */
  groups?: Array<{ id: string; title: string }>;
}

export interface ProjectCompanion {
  citation: string;
  authors: string;
  year: number;
  title: string;
  doi?: string;
}

export interface ProjectEntry {
  id: string;
  theme: string;
  priority: Priority;
  /** 1..n within the theme, in list order. */
  order: number;
  /** The printed number of a read in full item. */
  number?: number;
  group?: string;
  read_first?: boolean;
  source_tag: SourceTag;
  /** Verbatim, without the number and the status tag. */
  citation: string;
  authors: string;
  year: number;
  title: string;
  container?: string;
  doi?: string;
  arxiv?: string;
  url?: string;
  isbn?: string;
  reading_hint?: string;
  notes: Array<{ label: NoteLabel; text: string }>;
  checks?: string[];
  companions?: ProjectCompanion[];
  /** Hand override of the catalogue link (see projectMatch.ts). */
  match?: { catalogue_id: string };
}
