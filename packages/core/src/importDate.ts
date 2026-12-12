// When a screening record entered the log, for the viewer's Added column. A record's own `date` moves
// whenever its decision changes (abstract backfill, reopen, apply), so its search run's date is used first.

/** The run that holds the owner's Zotero picks. It is rewritten with the sync's date each time, so its date is not an import date. */
export const ZOTERO_LIBRARY_RUN_ID = "Z-zotero-library";

/** Search run id to the date it ran, leaving out the Zotero library run. */
export function runDatesOf(runs: ReadonlyArray<{ id: string; date?: string }>): Map<string, string> {
  return new Map(runs.filter((r) => r.date && r.id !== ZOTERO_LIBRARY_RUN_ID).map((r) => [r.id, r.date!]));
}

/** The record's import date: its search run's date, else its own date. */
export function importDateOf(rec: { run_id?: string; date?: string }, runDates: ReadonlyMap<string, string>): string | undefined {
  return (rec.run_id ? runDates.get(rec.run_id) : undefined) || rec.date || undefined;
}
