// Whether a work is in the owner's Zotero library, for every view that says so. The rule is written out
// in packages/core/src/zoteroLink.ts: the record's own Zotero item, else that of another record of the
// same work (inheritZoteroLinks, applied to the whole list of works in App.tsx), else Zotero itself,
// asked there and then through /api/zotero-pdf (askZotero). A view of one work uses useZoteroLink, which
// does all three; a long list shows what the records say.
//
// No view builds a zotero:// link or asks /api/zotero-pdf where a paper is by itself: they go through
// this file, so that they cannot disagree (test/zoteroLink.test.ts holds them to it).
import { useEffect, useState } from "react";
import { firstSurname } from "@lit-workbench/core/match";
import { workIdentityKeys, zoteroSelectUrl, ZOTERO_KEY_PATTERN } from "@lit-workbench/core/zoteroLink";
import { timeoutSignal } from "./timeoutSignal.ts";

export { inheritZoteroLinks, zoteroSelectUrl } from "@lit-workbench/core/zoteroLink";

/** What is needed to find a work in Zotero. */
export interface ZoteroWork {
  title: string;
  authors?: readonly string[] | null;
  year?: number | null;
  doi?: string | null;
  arxiv_id?: string | null;
  zotero_item_key?: string | null;
  zotero_pdf_key?: string | null;
  zotero_pdf_synced?: boolean | null;
}

export type ZoteroLink =
  /** `from`: the records said so, or Zotero did just now. `pdfKey` only when the file can be fetched. */
  | { state: "linked"; key: string; url: string; pdfKey: string | null; from: "records" | "zotero" }
  | { state: "checking" }
  /** Zotero was asked and has no such item. */
  | { state: "absent" }
  /** Zotero could not be asked: nothing is known either way. `connected: false`: this site has no Zotero key. */
  | { state: "unknown"; why: string; connected: boolean };

/** What Zotero answered, with what a reader of the PDF needs besides. */
export type ZoteroAnswer =
  | { state: "linked"; key: string; pdfKey: string | null; pdfSynced: boolean }
  | { state: "absent" }
  | { state: "unknown"; why: string; connected: boolean };

/** The link the records give, or null when they have none. */
export function storedZoteroLink(work: ZoteroWork | null | undefined): Extract<ZoteroLink, { state: "linked" }> | null {
  const url = zoteroSelectUrl(work?.zotero_item_key);
  if (!work?.zotero_item_key || !url) return null;
  const pdfKey = work.zotero_pdf_key && work.zotero_pdf_synced !== false && ZOTERO_KEY_PATTERN.test(work.zotero_pdf_key) ? work.zotero_pdf_key : null;
  return { state: "linked", key: work.zotero_item_key, url, pdfKey, from: "records" };
}

/** How long an answer is kept. A paper saved to Zotero a moment ago must not stay "not in Zotero" for long. */
const KEEP_LINKED_MS = 30 * 60_000;
const KEEP_ABSENT_MS = 60_000;
const answers = new Map<string, { answer: ZoteroAnswer; until: number }>();
const asking = new Map<string, Promise<ZoteroAnswer>>();

/**
 * One work, one cache entry, whichever view asks: by its DOI or arXiv id, else its title, year and first
 * author (two chapters called "Introduction" in one year are two works).
 */
export function zoteroWorkKey(work: ZoteroWork): string {
  const title = work.title.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim();
  return workIdentityKeys(work)[0] ?? `title:${title}|${work.year ?? ""}|${(firstSurname([...(work.authors ?? [])]) ?? "").toLowerCase()}`;
}

/**
 * Asks Zotero itself whether it has the work (the server looks by DOI, arXiv id, title, first author and
 * year, with the same match rule as the sync). `item`: the item the records link it to, read first.
 * Never throws: a failure is the answer "unknown", which is not kept.
 */
export async function askZotero(work: ZoteroWork, opts: { afresh?: boolean } = {}): Promise<ZoteroAnswer> {
  const key = zoteroWorkKey(work);
  const had = answers.get(key);
  if (!opts.afresh && had && Date.now() < had.until) return had.answer;
  const running = asking.get(key);
  if (running) return running;
  const run = (async (): Promise<ZoteroAnswer> => {
    const q = new URLSearchParams({ title: work.title.slice(0, 400) });
    if (work.doi) q.set("doi", work.doi);
    if (work.arxiv_id) q.set("arxiv", work.arxiv_id);
    if (work.authors?.[0]) q.set("author", work.authors[0]);
    if (work.year) q.set("year", String(work.year));
    if (work.zotero_item_key && ZOTERO_KEY_PATTERN.test(work.zotero_item_key)) q.set("item", work.zotero_item_key);
    try {
      // As long as the route may take: it waits when Zotero asks for a pause.
      const res = await fetch(`/api/zotero-pdf?${q}`, { cache: "no-store", signal: timeoutSignal(60_000) });
      const data = (await res.json().catch(() => null)) as Record<string, unknown> | null;
      // A static copy of the site has no API at all: as a site with no Zotero key, it shows what the records say.
      if (res.status === 404 && !data) return { state: "unknown", why: "This site is not connected to Zotero.", connected: false };
      if (!res.ok || !data?.ok) return { state: "unknown", why: String(data?.error ?? `Zotero could not be asked (HTTP ${res.status}).`), connected: true };
      if (data.configured === false) return { state: "unknown", why: "This site is not connected to Zotero.", connected: false };
      const item = typeof data.zoteroItemKey === "string" && ZOTERO_KEY_PATTERN.test(data.zoteroItemKey) ? data.zoteroItemKey : null;
      const answer: ZoteroAnswer =
        data.found && item
          ? { state: "linked", key: item, pdfKey: typeof data.zoteroPdfKey === "string" ? data.zoteroPdfKey : null, pdfSynced: data.pdfSyncedToCloud === true }
          : { state: "absent" };
      answers.set(key, { answer, until: Date.now() + (answer.state === "linked" ? KEEP_LINKED_MS : KEEP_ABSENT_MS) });
      return answer;
    } catch (err) {
      return { state: "unknown", why: err instanceof Error ? err.message : String(err), connected: true };
    }
  })();
  asking.set(key, run);
  try {
    return await run;
  } finally {
    asking.delete(key);
  }
}

/** For tests: forget every answer. */
export function forgetZoteroAnswers(): void {
  answers.clear();
  asking.clear();
}

const toLink = (a: ZoteroAnswer): ZoteroLink =>
  a.state === "linked" ? { state: "linked", key: a.key, url: zoteroSelectUrl(a.key)!, pdfKey: a.pdfSynced ? a.pdfKey : null, from: "zotero" } : a;

/**
 * Where one work is in Zotero: what the records say, and where they have no item for it, what Zotero
 * itself says. `retry` asks again (after "unknown", or once the paper has been saved to Zotero).
 */
export function useZoteroLink(work: ZoteroWork | null | undefined): { link: ZoteroLink; retry: () => void } {
  const stored = storedZoteroLink(work);
  const id = work ? zoteroWorkKey(work) : "";
  const [asked, setAsked] = useState<{ id: string; link: ZoteroLink } | null>(null);
  // A retry belongs to the work it was pressed for: the next work is asked as usual, from what is kept.
  const [again, setAgain] = useState<{ id: string; n: number }>({ id: "", n: 0 });
  const tries = again.id === id ? again.n : 0;
  useEffect(() => {
    if (!work || stored) return;
    let on = true;
    setAsked((was) => (was?.id === id && tries === 0 ? was : { id, link: { state: "checking" } }));
    void askZotero(work, { afresh: tries > 0 }).then((a) => on && setAsked({ id, link: toLink(a) }));
    return () => {
      on = false;
    };
    // The work is named by `id`: a new object for the same work is not a reason to ask again.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [id, !!stored, tries]);
  const link: ZoteroLink = stored ?? (asked?.id === id ? asked.link : work ? { state: "checking" } : { state: "unknown", why: "No work.", connected: false });
  return { link, retry: () => setAgain({ id, n: tries + 1 }) };
}

/** The words for a link's state: the same on every screen. */
export function zoteroLabel(link: ZoteroLink): string {
  if (link.state === "linked") return "Open in Zotero";
  if (link.state === "checking") return "Checking Zotero…";
  if (link.state === "absent") return "Not in Zotero";
  return link.connected ? "Zotero not checked" : "Not in Zotero";
}

/** And what to say on hover. */
export function zoteroHint(link: ZoteroLink): string {
  if (link.state === "linked") return "Open in Zotero";
  if (link.state === "checking") return "Asking Zotero whether it has this paper";
  if (link.state === "absent") return "Not in Zotero: where to find it";
  return link.connected ? `Zotero could not be asked (${link.why}). Press to try again.` : "Not in Zotero at the last sync: where to find it";
}
