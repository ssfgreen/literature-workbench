// Memory (docs/specs/memory.md): the shapes shared by the store, the Memory page and the places a
// prompt is made from. Types only.
import type { MemoryDay, MemoryGrade, MemoryOrigin, MemorySchedule, MemorySourceKind, MemoryState, GradeOutcome } from "@lit-workbench/core/memory";

/** Where a prompt comes from: what a reading surface hands to composePrompt(). */
export interface PromptSource {
  kind: MemorySourceKind;
  paper_id: string;
  /** A highlight's id, "<attachment_key>/<annotation key>", "<project_id>/<card_id>", or nothing. */
  ref?: string | null;
  /** The authors' words, verbatim. Empty for kind "paper". */
  quote?: string;
  page?: number | null;
  /** A character offset of the stored reader text (the reader's &at=). */
  at?: number | null;
  /** Filled in by MemoryHost from the graph when missing. */
  paper_label?: string;
  paper_title?: string;
  /** The owner's own comment on the highlight, shown in the composer and not saved with the prompt. */
  note?: string;
}

/** A prompt as /api/memory gives it and as the browser keeps it. */
export interface MemoryPrompt extends MemorySchedule {
  id: string;
  paper_id: string;
  paper_label: string;
  paper_title: string;
  question: string;
  answer: string;
  source_kind: MemorySourceKind;
  source_ref: string | null;
  quote: string;
  page: number | null;
  at: number | null;
  origin: MemoryOrigin;
  state: MemoryState;
  created_at: string;
  updated_at: string;
}

/** One of the owner's highlights, from GET /api/memory?highlights=1. */
export interface MemoryHighlight {
  kind: "abstract" | "zotero" | "text";
  ref: string;
  paper_id: string;
  quote: string;
  comment: string | null;
  colour: string;
  page: number | null;
  when: string;
  /** The work's title, for one that is known from the screening log. */
  title?: string;
}

export interface MemoryStats {
  counted_30: number;
  remembered_30: number;
}

/** A change not yet in the database. A held grade can still be undone and is not sent. */
export type MemoryOp =
  /** `edit`: a change to a prompt that exists, which does not bring it back if it was deleted elsewhere. */
  | { op: "save"; prompt: MemoryPrompt; day: MemoryDay; edit?: true }
  | { op: "remove"; id: string }
  | { op: "grade"; review_id: string; id: string; grade: MemoryGrade; day: MemoryDay; at: string; held?: boolean; before?: MemorySchedule };

export interface StoredMemory {
  prompts: MemoryPrompt[];
  ops: MemoryOp[];
}

/** Where the prompts are kept: "passcode" when the database wants the sync passcode first. */
export type MemorySaved = "browser" | "database" | "passcode" | "error";

export interface ComposerRequest {
  source: PromptSource;
  /** The prompt being edited; null for a new one. */
  editId: string | null;
}

export interface Memory {
  /** False until the first read (this browser's copy, then the database) is done. */
  ready: boolean;
  saved: MemorySaved;
  /** Why the server would not take a change, in its own words; null otherwise. */
  problem: string | null;
  /** The database could not be read at all yet, so `prompts` may be missing some. */
  unread: boolean;
  /** Reads the database again. */
  retry: () => void;
  today: MemoryDay;
  prompts: readonly MemoryPrompt[];
  /** Reviewable and due today, in session order, not cut to the session size. */
  due: readonly MemoryPrompt[];
  stats: MemoryStats | null;
  byPaper: (paperId: string) => readonly MemoryPrompt[];
  /** A new prompt (active, first due tomorrow). Returns its id. */
  add: (source: PromptSource, question: string, answer: string) => string;
  update: (id: string, patch: { question?: string; answer?: string; state?: "active" | "paused" }) => void;
  remove: (id: string) => void;
  /** Applies the grade at once and holds it for Undo. */
  grade: (id: string, grade: MemoryGrade) => GradeOutcome;
  /** Takes the held grade back. False when there is none. */
  undoGrade: () => boolean;
  /** Sends anything held or waiting. */
  flush: () => void;
  submitPasscode: (passcode: string) => void;
  composer: ComposerRequest | null;
  compose: (source: PromptSource) => void;
  edit: (id: string) => void;
  closeComposer: () => void;
}
