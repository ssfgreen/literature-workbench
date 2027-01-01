// Client side of the PDFs in Zotero that have no parent item (api/_routes/zotero-strays.js).
import { getJson } from "./jobs.ts";
import { syncPasscodeHeaders } from "./syncAuth.ts";
import { timeoutSignal } from "./timeoutSignal.ts";

export interface StrayCreator {
  creatorType?: string;
  firstName?: string;
  lastName?: string;
  name?: string;
}

/** A Zotero item's details: one an index gave, or typed by hand. */
export interface StrayItem {
  itemType: string;
  title: string;
  creators?: StrayCreator[];
  date?: string;
  DOI?: string;
  url?: string;
  publicationTitle?: string;
  proceedingsTitle?: string;
  bookTitle?: string;
  repository?: string;
  institution?: string;
  publisher?: string;
}

export interface StrayPdf {
  key: string;
  state: "open" | "filed" | "binned" | "left";
  name: string;
  /** The first words of its first page. */
  opening: string;
  pages: number | null;
  action: "attach" | "create" | "duplicate" | null;
  sure: boolean;
  reasons: string[];
  target: { key: string; title: string; authors: string[]; year: number | null; itemType: string; hasPdf: boolean } | null;
  item: StrayItem | null;
  options: StrayItem[];
  decided_by: "auto" | "owner" | null;
  /** The entry it was filed under. */
  under: string | null;
  updated_at: string;
}

export interface StrayList {
  ok: boolean;
  configured: boolean;
  auto: boolean;
  strays: StrayPdf[];
}

export type StrayRequest =
  | { do: "attach" | "bin"; key: string; target?: string }
  | { do: "leave" | "reopen" | "undo"; key: string }
  | { do: "create"; key: string; item: StrayItem }
  | { do: "find"; text: string }
  | { do: "auto"; on: boolean };

export interface StrayAnswer {
  ok: boolean;
  passcodeRequired?: boolean;
  error?: string;
  records?: StrayItem[];
  under?: string | null;
  existing?: boolean;
  entryKept?: boolean;
}

/** Null on a static preview, or when the list could not be had. */
export async function loadStrays(): Promise<StrayList | null> {
  const data = await getJson<StrayList>("/api/zotero-strays");
  return data?.ok && data.configured ? data : null;
}

export async function askStrays(body: StrayRequest, passcode?: string): Promise<StrayAnswer> {
  try {
    const res = await fetch("/api/zotero-strays", {
      method: "POST",
      headers: { "Content-Type": "application/json", ...syncPasscodeHeaders(passcode) },
      body: JSON.stringify(body),
      signal: timeoutSignal(60_000),
    });
    const data = (await res.json().catch(() => null)) as StrayAnswer | null;
    return data ?? { ok: false, error: `The site did not answer (HTTP ${res.status}). Try again.` };
  } catch {
    return { ok: false, error: "The site could not be reached. Check whether it was done before trying again." };
  }
}

const nameOf = (c: StrayCreator) => c.lastName || c.name || "";

/** "Gollwitzer, 1999" / "Autor and Thompson, 2025" / "Jo et al., 2026" */
export function byline(authors: string[], year: number | string | null | undefined): string {
  const who = authors.length > 2 ? `${authors[0]} et al.` : authors.join(" and ");
  return [who, year].filter(Boolean).join(", ");
}

export function itemByline(item: StrayItem): string {
  const authors = (item.creators ?? []).filter((c) => c.creatorType !== "editor").map(nameOf).filter(Boolean);
  const where = item.publicationTitle || item.proceedingsTitle || item.bookTitle || item.repository || item.institution || item.publisher;
  return [byline(authors, item.date?.match(/\d{4}/)?.[0]), where].filter(Boolean).join(". ");
}

/** "Ada Example; Ben Sample" as Zotero creators. */
export function parseAuthors(typed: string): StrayCreator[] {
  return typed
    .split(/\s*;\s*|\s+and\s+/)
    .map((n) => n.trim())
    .filter(Boolean)
    .map((n) => {
      const comma = n.indexOf(",");
      if (comma > 0) return { creatorType: "author", firstName: n.slice(comma + 1).trim(), lastName: n.slice(0, comma).trim() };
      const space = n.lastIndexOf(" ");
      return space < 0 ? { creatorType: "author", name: n } : { creatorType: "author", firstName: n.slice(0, space), lastName: n.slice(space + 1) };
    });
}

export const typedAuthors = (creators: StrayCreator[] | undefined) => (creators ?? []).map((c) => c.name || [c.firstName, c.lastName].filter(Boolean).join(" ")).join("; ");

export const HAND_TYPES: Array<[string, string]> = [
  ["document", "Document"],
  ["journalArticle", "Journal article"],
  ["conferencePaper", "Conference paper"],
  ["book", "Book"],
  ["bookSection", "Book chapter"],
  ["report", "Report"],
  ["presentation", "Presentation"],
  ["thesis", "Thesis"],
];
