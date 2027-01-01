// `lit zotero strays`: PDFs in Zotero with no parent item. Finds them, works out what paper each one is, and
// keeps the list in the database (table zotero_strays), where the site shows it. With `--file-sure`, or once
// the owner has turned that on in the site, the sure ones are filed under their entry. The rules, and the
// change itself, are in packages/core/src/zoteroStray.ts.
//
// It runs before `lit zotero sync` in the Zotero worker, so a PDF filed here is picked up by the same run.
// A PDF is downloaded and read once; where it belongs is worked out afresh each time, since the entry it
// lacks may have been added meanwhile. What the owner decided (left alone, or undone) is never asked again.
import crypto from "node:crypto";
import { openDb, type DbClient } from "./db.ts";
import { cachedFetchJson, cachedFetchText, sleep } from "./apis/http.ts";
import { readFirstPages } from "./pdf/firstPages.ts";
import { fetchAllZoteroParallel, getZoteroHeaders, resolveZoteroUserId, zoteroApiBase, type ZoteroApiItem } from "./zotero.ts";
import {
  CREATE_STRAYS_TABLE,
  STRAY_MODE_KEY,
  StrayGoneError,
  draftItem,
  fileStray,
  identifyStray,
  isStray,
  planStray,
  recoverStray,
  undoStray,
  type StrayDone,
  type StrayEvidence,
  type StrayFound,
  type StrayLibrary,
  type StrayProposal,
  type StraySources,
  type StrayState,
  type ZoteroCall,
} from "@lit-workbench/core/zoteroStray";

/** A PDF larger than this is not downloaded to be read: its name and address have to do. */
const MAX_MB = 60;
/** How much of each page is kept: enough to find the title and authors on it again. */
const KEEP_CHARS = 3000;
/** No further PDF is started after this long: the worker's step is stopped at 6 minutes. The rest wait for the next run. */
const BUDGET_MS = 4 * 60_000;

export interface StraysResult {
  strays: number;
  /** Read and identified in this run. */
  identified: number;
  filed: Array<{ key: string; name: string; under: string; created: boolean }>;
  open: Array<{ key: string; name: string; action: StrayProposal["action"]; sure: boolean; to: string | null; reasons: string[] }>;
  failed: Array<{ key: string; name: string; reason: string }>;
  /** Not reached in the time there is. */
  waiting: number;
  auto: boolean;
  dry_run: boolean;
}

/** A Zotero request with the waits Zotero asks for. A POST carries a write token, so a repeat never makes a second item. */
export function zoteroCall(userId: string): ZoteroCall {
  return async (method, path, body, version) => {
    const headers: Record<string, string> = { ...getZoteroHeaders(), "Content-Type": "application/json" };
    if (version !== undefined) headers["If-Unmodified-Since-Version"] = String(version);
    if (method === "POST") headers["Zotero-Write-Token"] = crypto.randomBytes(16).toString("hex");
    for (let attempt = 0; ; attempt++) {
      const r = await fetch(`${zoteroApiBase()}/users/${userId}${path}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body), signal: AbortSignal.timeout(60_000) });
      if ((r.status === 429 || r.status >= 500) && attempt < 3) {
        await sleep(Number(r.headers.get("Retry-After") || "2") * 1000);
        continue;
      }
      const text = await r.text();
      let json: unknown = null;
      try {
        json = text ? JSON.parse(text) : null;
      } catch {
        json = null;
      }
      return { status: r.status, json };
    }
  };
}

const sources: StraySources = {
  async getJson(url) {
    const r = await cachedFetchJson<unknown>(url);
    if (!r.ok && r.status !== 404) throw new Error(`${new URL(url).hostname} did not answer (HTTP ${r.status})`);
    return r.data;
  },
  async getText(url) {
    const r = await cachedFetchText(url);
    if (!r.ok && r.status !== 404) throw new Error(`${new URL(url).hostname} did not answer (HTTP ${r.status})`);
    return r.ok ? r.text : null;
  },
};

async function download(userId: string, key: string): Promise<Uint8Array | null> {
  const r = await fetch(`${zoteroApiBase()}/users/${userId}/items/${key}/file`, { headers: getZoteroHeaders(), signal: AbortSignal.timeout(120_000) });
  if (r.status === 404) return null;
  if (!r.ok) throw new Error(`The PDF could not be downloaded (HTTP ${r.status}).`);
  if (Number(r.headers.get("Content-Length") ?? 0) > MAX_MB * 1024 * 1024) {
    await r.body?.cancel();
    return null;
  }
  return new Uint8Array(await r.arrayBuffer());
}

export async function readEvidence(userId: string, stray: ZoteroApiItem): Promise<StrayEvidence> {
  const bytes = await download(userId, stray.key);
  const read = bytes ? readFirstPages(bytes) : null;
  return {
    ...(read ?? { pages: [] }),
    pages: (read?.pages ?? []).map((p) => p.slice(0, KEEP_CHARS)),
    url: stray.data.url || undefined,
    title: stray.data.title || undefined,
    filename: stray.data.filename || undefined,
  };
}

interface Row {
  state: StrayState;
  evidence: StrayEvidence;
  found: StrayFound;
  done: StrayDone | null;
  updated: string;
}

async function loadRows(db: DbClient): Promise<Map<string, Row>> {
  try {
    const { rows } = await db.execute("SELECT attachment_key, state, evidence, found, done, updated_at FROM zotero_strays");
    return new Map(rows.map((r) => [String(r[0]), { state: String(r[1]) as StrayState, evidence: JSON.parse(String(r[2])), found: JSON.parse(String(r[3])), done: r[4] ? JSON.parse(String(r[4])) : null, updated: String(r[5]) }]));
  } catch (err) {
    if (/no such table/i.test(err instanceof Error ? err.message : String(err))) return new Map();
    throw err;
  }
}

async function readAuto(db: DbClient): Promise<boolean> {
  try {
    return String((await db.execute("SELECT value FROM meta WHERE key = ?", [STRAY_MODE_KEY])).rows[0]?.[0] ?? "") === "auto";
  } catch (err) {
    if (/no such table/i.test(err instanceof Error ? err.message : String(err))) return false;
    throw err;
  }
}

const whereTo = (p: StrayProposal): string | null =>
  p.target ? `${p.target.title} (${[p.target.authors[0], p.target.year].filter(Boolean).join(", ")})` : p.action === "create" ? `new ${p.item?.itemType}: ${p.item?.title} ${p.item?.DOI ?? ""}`.trim() : null;

export async function runStrays(opts: { dryRun?: boolean; fileSure?: boolean; only?: string } = {}): Promise<StraysResult> {
  const db = openDb();
  const { userId } = await resolveZoteroUserId();
  const base = `${zoteroApiBase()}/users/${userId}`;
  const call = zoteroCall(userId);
  const auto = Boolean(opts.fileSure) || (await readAuto(db));
  const result: StraysResult = { strays: 0, identified: 0, filed: [], open: [], failed: [], waiting: 0, auto, dry_run: Boolean(opts.dryRun) };

  const until = Date.now() + BUDGET_MS;
  // The list before the library: what the owner does on the site in between is then seen in Zotero, not undone here.
  const rows = await loadRows(db);
  const attachments = (await fetchAllZoteroParallel<ZoteroApiItem>(`${base}/items?itemType=attachment`, "attachments", 4, { consistent: true })).items;
  const strays = attachments.filter((a) => isStray(a) && (!opts.only || a.key === opts.only));
  result.strays = strays.length;
  const now = () => new Date().toISOString();
  if (!opts.dryRun) {
    await db.execute(CREATE_STRAYS_TABLE);
    // Filed or deleted by hand in Zotero since.
    const still = new Set(attachments.filter(isStray).map((a) => a.key));
    const move = (key: string, row: Row, state: StrayState, done: StrayDone | null, by: string | null) =>
      db.execute("UPDATE zotero_strays SET state = ?, done = ?, decided_by = ?, updated_at = ? WHERE attachment_key = ? AND state = ? AND updated_at = ?", [state, done ? JSON.stringify(done) : null, by, now(), key, row.state, row.updated]);
    for (const [key, row] of rows) {
      // Filed or binned here and put back in Zotero: the owner's decision, so it is left alone from now on.
      if ((row.state === "filed" || row.state === "binned") && still.has(key)) {
        // Or an undo that was cut short: the entry made for it goes too, if nothing has been done with it.
        const cleared = !row.done?.created || (await undoStray(call, key, row.done).then(() => true, () => false));
        if (cleared) await move(key, row, "left", null, "owner");
      }
      if (row.state === "open" && !still.has(key)) {
        // (Undefined: Zotero did not answer, so the row waits for the next run.)
        const done = row.done ? await recoverStray(call, key, row.done).catch(() => undefined) : null;
        if (done === undefined) continue;
        if (done) await move(key, row, done.kind === "bin" ? "binned" : "filed", done, done.by ?? "owner");
        else await move(key, row, "gone", null, null);
      }
    }
  }
  const todo = strays.filter((s) => {
    const state = rows.get(s.key)?.state;
    return !state || state === "open" || state === "gone";
  });
  if (!todo.length) return result;

  const entries = (await fetchAllZoteroParallel<ZoteroApiItem>(`${base}/items/top?itemType=-attachment`, "entries", 4, { consistent: true })).items.filter(
    (i) => !i.data.deleted && !i.data.parentItem && !["attachment", "note", "annotation"].includes(i.data.itemType)
  );
  const lib: StrayLibrary = { entries, attachments };

  for (const [n, stray] of todo.entries()) {
    if (Date.now() > until) {
      result.waiting = todo.length - n;
      break;
    }
    const name = stray.data.title || stray.data.filename || stray.key;
    try {
      const had = rows.get(stray.key);
      let evidence = had?.evidence;
      let found = had?.found;
      // Nothing to read the last time (the file was not uploaded yet): look again.
      if (!evidence || !found || !evidence.pages.length) {
        evidence = await readEvidence(userId, stray);
        found = await identifyStray(evidence, sources);
        result.identified++;
      }
      const proposal = planStray(stray, evidence, found, lib);
      const t = now();
      if (!opts.dryRun) {
        await db.execute(
          `INSERT INTO zotero_strays (attachment_key, state, name, evidence, found, proposal, created_at, updated_at) VALUES (?, 'open', ?, ?, ?, ?, ?, ?)
           ON CONFLICT (attachment_key) DO UPDATE SET state = 'open', name = excluded.name, evidence = excluded.evidence, found = excluded.found, proposal = excluded.proposal, done = NULL, updated_at = excluded.updated_at
           WHERE zotero_strays.state IN ('open', 'gone')`,
          [stray.key, name, JSON.stringify(evidence), JSON.stringify(found), JSON.stringify(proposal), t, t]
        );
      }
      if (auto && proposal.sure && !opts.dryRun && (proposal.action === "attach" || proposal.action === "create")) {
        const title = proposal.target?.title ?? proposal.item?.title;
        const done = await fileStray(call, stray.key, proposal.action === "attach" ? { kind: "attach", itemKey: proposal.target!.key } : { kind: "create", item: proposal.item! }, async (intent) => {
          // The owner may have settled it on the site since: then it is theirs.
          const { affected } = await db.execute("UPDATE zotero_strays SET done = ? WHERE attachment_key = ? AND state = 'open' AND updated_at = ?", [JSON.stringify({ ...intent, title, by: "auto" }), stray.key, t]);
          if (!affected) throw new StrayGoneError("Settled on the site meanwhile.");
        });
        await recordDone(db, stray.key, { ...done, title });
        // The next PDF of this run may be of the same paper.
        stray.data.parentItem = done.itemKey;
        if (done.created) entries.push({ key: done.itemKey!, version: done.itemVersion ?? 0, data: { ...(proposal.item as ZoteroApiItem["data"]), key: done.itemKey! } });
        result.filed.push({ key: stray.key, name, under: whereTo(proposal) ?? "", created: Boolean(done.created) });
        continue;
      }
      result.open.push({ key: stray.key, name, action: proposal.action, sure: proposal.sure, to: whereTo(proposal), reasons: proposal.reasons });
    } catch (err) {
      if (err instanceof StrayGoneError) continue;
      const reason = err instanceof Error ? err.message : String(err);
      result.failed.push({ key: stray.key, name, reason });
      // On the list all the same, for the owner to name by hand; with no pages kept it is read again next time.
      if (!opts.dryRun && !rows.has(stray.key)) {
        const proposal: StrayProposal = { action: null, sure: false, reasons: [`It could not be looked up yet, and will be tried again: ${reason}`], item: draftItem({ pages: [], title: stray.data.title, filename: stray.data.filename, url: stray.data.url || undefined }), options: [] };
        await db
          .execute("INSERT OR IGNORE INTO zotero_strays (attachment_key, state, name, evidence, found, proposal, created_at, updated_at) VALUES (?, 'open', ?, ?, ?, ?, ?, ?)", [stray.key, name, JSON.stringify({ pages: [] }), JSON.stringify({ records: [], sure: false, reasons: [] }), JSON.stringify(proposal), now(), now()])
          .catch(() => undefined);
      }
    }
  }
  return result;
}

async function recordDone(db: DbClient, key: string, done: StrayDone): Promise<void> {
  await db.execute("UPDATE zotero_strays SET state = 'filed', done = ?, decided_by = 'auto', updated_at = ? WHERE attachment_key = ?", [
    JSON.stringify(done),
    new Date().toISOString(),
    key,
  ]);
}

/** `lit zotero strays --undo <attachment key>`: the PDF stands alone again, and is then left alone. */
export async function undoStrayRun(key: string): Promise<{ undone: string; entry_kept: boolean }> {
  const db = openDb();
  const row = (await db.execute("SELECT done FROM zotero_strays WHERE attachment_key = ? AND state IN ('filed', 'binned')", [key])).rows[0];
  if (!row?.[0]) throw new Error(`${key} was not filed by the workbench.`);
  const { userId } = await resolveZoteroUserId();
  const { entryKept } = await undoStray(zoteroCall(userId), key, JSON.parse(String(row[0])) as StrayDone);
  await db.execute("UPDATE zotero_strays SET state = 'left', done = NULL, decided_by = 'owner', updated_at = ? WHERE attachment_key = ?", [new Date().toISOString(), key]);
  return { undone: key, entry_kept: entryKept };
}
