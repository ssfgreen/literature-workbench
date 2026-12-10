import fs from "node:fs";
import path from "node:path";
import { PATHS, ensureDir } from "./config.ts";
import { sleep } from "./apis/http.ts";
import { getZoteroHeaders, zoteroApiBase, type ZoteroApiItem } from "./zotero.ts";
import {
  fetchJsonRetry,
  loadZoteroSnapshot,
  runMetadataAudit,
  type AuditFinding,
  type ZoteroSnapshot,
} from "./audit.ts";
import { titleMatchScore } from "@lit-workbench/core/match";

// ---------------------------------------------------------------------------
// Zotero fixer: rewrite preprint / DOI-less Zotero items as the official published record
// (item type, DOI, venue, date, pages, publisher) taken from Crossref. Every item is backed
// up before it is changed, and `lit zotero restore <backup>` puts the originals back.
// Attachments, notes, collections, tags and annotations are never touched.
// ---------------------------------------------------------------------------

export const TAG_FIXED = "metadata:published-version-applied";
export const TAG_DOI_ADDED = "metadata:doi-added";
export const TAG_CHECK = "audit:check-published-version";
export const TAG_NO_DOI_VENUE = "audit:published-no-doi";
export const TAG_PREPRINT_PDF = "pdf:preprint-copy";

interface CrossrefFull {
  DOI: string;
  type?: string;
  title?: string[];
  subtitle?: string[];
  author?: Array<{ given?: string; family?: string; name?: string }>;
  "container-title"?: string[];
  "short-container-title"?: string[];
  event?: { name?: string; location?: string };
  publisher?: string;
  "publisher-location"?: string;
  page?: string;
  volume?: string;
  issue?: string;
  ISBN?: string[];
  ISSN?: string[];
  published?: { "date-parts"?: number[][] };
  "published-print"?: { "date-parts"?: number[][] };
  "published-online"?: { "date-parts"?: number[][] };
  issued?: { "date-parts"?: number[][] };
}

type ZData = Record<string, unknown>;

const templateCache = new Map<string, ZData>();
async function itemTemplate(itemType: string): Promise<ZData> {
  const hit = templateCache.get(itemType);
  if (hit) return hit;
  const res = await fetch(`${zoteroApiBase()}/items/new?itemType=${encodeURIComponent(itemType)}`, {
    headers: { "Zotero-API-Version": "3" },
  });
  if (!res.ok) throw new Error(`Zotero template for ${itemType} failed: HTTP ${res.status}`);
  const tpl = (await res.json()) as ZData;
  templateCache.set(itemType, tpl);
  return tpl;
}

function clean(s?: string): string {
  return (s ?? "").replace(/<[^>]+>/g, "").replace(/&amp;/g, "&").replace(/\s+/g, " ").trim();
}

function crossrefDate(m: CrossrefFull): string {
  // The earliest of print/online is the publication date readers see on the paper.
  const parts = [m.published, m["published-online"], m["published-print"], m.issued]
    .map((d) => d?.["date-parts"]?.[0])
    .filter((p): p is number[] => Boolean(p && p[0]))
    .sort((a, b) => b.length - a.length)[0];
  if (!parts) return "";
  return parts.map((n, i) => (i === 0 ? String(n) : String(n).padStart(2, "0"))).join("-");
}

function zoteroTypeFor(m: CrossrefFull): "journalArticle" | "conferencePaper" | "bookSection" | undefined {
  const containers = (m["container-title"] ?? []).join(" | ");
  const conferenceLike = /conference|symposium|workshop|proceedings of the \d|annual meeting/i.test(containers);
  switch (m.type) {
    case "journal-article":
      // Some societies register proceedings as journals (AAAI/AIES); PACM HCI and PNAS stay journals.
      return conferenceLike && !/proceedings of the (acm on|national academy)/i.test(containers)
        ? "conferencePaper"
        : "journalArticle";
    case "proceedings-article":
      return "conferencePaper";
    case "book-chapter":
      return m.event || conferenceLike || /lecture notes|proceedings/i.test(containers) ? "conferencePaper" : "bookSection";
    default:
      return undefined;
  }
}

function fold(s: string): string {
  return s.normalize("NFKD").replace(/[̀-ͯ]/g, "").toLowerCase().replace(/[^a-z]/g, "");
}

type Creator = { creatorType: string; firstName?: string; lastName?: string; name?: string };

function chooseCreators(old: Creator[], m: CrossrefFull): Creator[] {
  // Editors, contributors and translators are kept as they are; only the author list is compared.
  const others = old.filter((c) => c.creatorType !== "author");
  return [...chooseAuthors(old, m), ...others];
}

function chooseAuthors(old: Creator[], m: CrossrefFull): Creator[] {
  const oldAuthors = old.filter((c) => c.creatorType === "author");
  const oldSurnames = oldAuthors.map((c) => fold(c.lastName ?? (c.name ?? "").split(/\s+/).pop() ?? ""));
  const cr = (m.author ?? []).filter((a) => a.family || a.name);
  const crSurnames = cr.map((a) => fold(a.family ?? (a.name ?? "").split(/\s+/).pop() ?? ""));
  const same = oldSurnames.length === crSurnames.length && oldSurnames.every((s, i) => s === crSurnames[i]);
  // Same people in the same order: keep Zotero's names (often fuller than Crossref's initials).
  if (same || cr.length === 0) return oldAuthors;
  return cr.map((a) =>
    a.family ? { creatorType: "author", firstName: a.given ?? "", lastName: a.family } : { creatorType: "author", name: a.name! }
  );
}

function withTags(old: ZoteroApiItem, extra: string[]): Array<{ tag: string }> {
  const tags = [...(old.data.tags ?? [])];
  for (const t of extra) if (!tags.some((x) => x.tag === t)) tags.push({ tag: t });
  return tags;
}

function arxivIdOf(d: ZoteroApiItem["data"]): string | undefined {
  const hay = `${d.url ?? ""} ${d.extra ?? ""} ${d.archiveID ?? ""} ${d.DOI ?? ""}`;
  return hay.match(/arxiv(?:\.org\/(?:abs|pdf)\/|[:.])\s*(\d{4}\.\d{4,5})/i)?.[1];
}

/** Build the published-version item. Returns undefined when the Crossref record cannot be mapped safely. */
async function buildPublishedItem(z: ZoteroApiItem, m: CrossrefFull, extraTags: string[]): Promise<ZData | undefined> {
  const newType = zoteroTypeFor(m);
  if (!newType) return undefined;
  const tpl = await itemTemplate(newType);
  const old = z.data as unknown as ZData;
  const out: ZData = {};
  for (const k of Object.keys(tpl)) {
    const v = old[k];
    out[k] = typeof v === "string" && v ? v : tpl[k];
  }
  out.key = z.key;
  out.version = z.version;
  out.itemType = newType;

  const mainTitle = clean(m.title?.[0]);
  const subTitle = clean(m.subtitle?.[0]);
  const crTitle = subTitle && !mainTitle.toLowerCase().includes(subTitle.toLowerCase()) ? `${mainTitle}: ${subTitle}` : mainTitle;
  // Keep Zotero's capitalisation when it is the same title; take Crossref's when it was retitled.
  out.title = z.data.title && titleMatchScore(z.data.title, crTitle) >= 0.97 ? z.data.title : crTitle || z.data.title;
  out.creators = chooseCreators((z.data.creators ?? []) as Creator[], m);
  out.date = crossrefDate(m) || (old.date as string) || "";
  out.DOI = m.DOI.toLowerCase();
  out.url = `https://doi.org/${m.DOI.toLowerCase()}`;
  out.libraryCatalog = "Crossref";

  const containers = (m["container-title"] ?? []).map(clean).filter(Boolean);
  const set = (k: string, v?: string) => {
    if (k in tpl && v) out[k] = v;
  };
  set("pages", m.page);
  set("volume", m.volume);
  set("issue", m.issue);
  if (newType === "journalArticle") {
    set("publicationTitle", containers[0]);
    set("journalAbbreviation", clean(m["short-container-title"]?.[0]));
    set("ISSN", m.ISSN?.[0]);
  } else {
    // Springer chapters list the series first ("Lecture Notes in Computer Science") then the volume title.
    const series = containers.length > 1 && /lecture notes|communications in|advances in/i.test(containers[0]) ? containers[0] : undefined;
    const volumeTitle = series ? containers[containers.length - 1] : containers[0];
    set(newType === "conferencePaper" ? "proceedingsTitle" : "bookTitle", volumeTitle);
    set("series", series);
    if (series) out.volume = ""; // the Crossref "volume" is the series number here
    if (series) set("seriesNumber", m.volume);
    set("conferenceName", clean(m.event?.name));
    set("publisher", clean(m.publisher));
    set("place", clean(m["publisher-location"]));
    set("ISBN", m.ISBN?.[0]);
  }

  // Drop "arXiv:..." lines from Extra (Better BibTeX would export them as eprint fields beside the DOI)
  // and keep the preprint link as a tag instead.
  const extraLines = String(old.extra ?? "")
    .split(/\r?\n/)
    .filter((l) => l.trim() && !/^arxiv:/i.test(l.trim()));
  out.extra = extraLines.join("\n");
  const ax = arxivIdOf(z.data);
  out.tags = withTags(z, [...extraTags, ...(ax ? [`arXiv:${ax}`] : [])]);
  out.collections = z.data.collections ?? [];
  out.relations = (old.relations as object) ?? {};
  return out;
}

/** Keep the item's type; add the DOI and fill only empty fields. */
async function buildDoiOnlyItem(z: ZoteroApiItem, m: CrossrefFull, extraTags: string[]): Promise<ZData> {
  const tpl = await itemTemplate(z.data.itemType);
  const old = z.data as unknown as ZData;
  const patch: ZData = { key: z.key, version: z.version, tags: withTags(z, extraTags) };
  const fill = (k: string, v?: string) => {
    if (k in tpl && v && !old[k]) patch[k] = v;
  };
  if ("DOI" in tpl) patch.DOI = m.DOI.toLowerCase();
  else if (!String(old.extra ?? "").includes(m.DOI)) patch.extra = [old.extra, `DOI: ${m.DOI.toLowerCase()}`].filter(Boolean).join("\n");
  const containers = (m["container-title"] ?? []).map(clean).filter(Boolean);
  fill("publicationTitle", containers[0]);
  fill("proceedingsTitle", containers[containers.length - 1]);
  fill("bookTitle", containers[containers.length - 1]);
  fill("pages", m.page);
  fill("volume", m.volume);
  fill("issue", m.issue);
  fill("publisher", clean(m.publisher));
  fill("date", crossrefDate(m));
  fill("url", `https://doi.org/${m.DOI.toLowerCase()}`);
  return patch;
}

async function postItems(userId: string, objects: ZData[]): Promise<{ ok: string[]; failed: Array<{ key: string; message: string }> }> {
  const ok: string[] = [];
  const failed: Array<{ key: string; message: string }> = [];
  const headers = { ...getZoteroHeaders(), "Content-Type": "application/json" };
  for (let i = 0; i < objects.length; i += 40) {
    const batch = objects.slice(i, i + 40);
    for (let attempt = 0; ; attempt++) {
      const res = await fetch(`${zoteroApiBase()}/users/${userId}/items`, {
        method: "POST",
        headers,
        body: JSON.stringify(batch),
      });
      if ((res.status === 429 || res.status >= 500) && attempt < 4) {
        await sleep(Number(res.headers.get("Retry-After") || "3") * 1000);
        continue;
      }
      if (!res.ok) {
        const msg = `HTTP ${res.status} ${(await res.text()).slice(0, 200)}`;
        for (const o of batch) failed.push({ key: String(o.key), message: msg });
        break;
      }
      const body = (await res.json()) as {
        successful?: Record<string, unknown>;
        unchanged?: Record<string, unknown>;
        failed?: Record<string, { message?: string; code?: number }>;
      };
      for (const idx of [...Object.keys(body.successful ?? {}), ...Object.keys(body.unchanged ?? {})]) ok.push(String(batch[Number(idx)].key));
      for (const [idx, f] of Object.entries(body.failed ?? {})) {
        failed.push({ key: String(batch[Number(idx)].key), message: `${f.code ?? ""} ${f.message ?? ""}`.trim() });
      }
      break;
    }
    await sleep(400);
  }
  return { ok, failed };
}

export interface ZoteroFixOptions {
  dryRun?: boolean;
  limit?: number;
  only?: string;
  minScore?: number;
}

export async function runZoteroFix(opts: ZoteroFixOptions = {}): Promise<unknown> {
  const minScore = opts.minScore ?? 0.9;
  const audit = await runMetadataAudit({ source: "zotero", only: opts.only });
  const snapshot: ZoteroSnapshot = await loadZoteroSnapshot();
  const byKey = new Map(snapshot.items.map((z) => [z.key, z]));

  const writes: ZData[] = [];
  const backups: ZoteroApiItem[] = [];
  const plan: Array<{ key: string; action: string; title: string; from: string; to: string; new_title?: string }> = [];
  const review: Array<{ key: string; title: string; reason: string }> = [];
  const tagOnly = new Map<string, string[]>();
  const addTag = (key: string, tag: string) => tagOnly.set(key, [...(tagOnly.get(key) ?? []), tag]);

  const isPreprintPdf = (key: string) => {
    const pdf = snapshot.pdfByParent.get(key);
    return pdf ? /arxiv|preprint|ssrn|biorxiv|psyarxiv/i.test(`${pdf.data.title ?? ""} ${pdf.data.url ?? ""}`) : false;
  };

  let candidates = audit.findings.filter((f: AuditFinding) => f.origin === "zotero");
  if (opts.limit) candidates = candidates.slice(0, opts.limit);

  for (const f of candidates) {
    const z = byKey.get(f.id);
    if (!z) continue;
    const c = f.canonical;
    const wantsFix = f.issues.includes("preprint_has_published_version") || f.issues.includes("missing_doi");
    if (f.issues.includes("pdf_is_preprint_copy")) addTag(z.key, TAG_PREPRINT_PDF);
    if (f.issues.includes("preprint_published_no_doi")) addTag(z.key, TAG_NO_DOI_VENUE);
    if (f.issues.includes("possible_published_version")) addTag(z.key, TAG_CHECK);
    if (!wantsFix || !c) continue;

    if (!c.surname_match || c.score < minScore) {
      const why = c.surname_match ? `title match ${c.score} is below ${minScore}` : "first author does not match";
      review.push({ key: z.key, title: z.data.title ?? "", reason: `${why}: ${c.doi} "${c.title.slice(0, 80)}"` });
      addTag(z.key, TAG_CHECK);
      continue;
    }
    const full = (await fetchJsonRetry<{ message?: CrossrefFull }>(`https://api.crossref.org/works/${encodeURIComponent(c.doi)}`))?.message;
    if (!full) {
      review.push({ key: z.key, title: z.data.title ?? "", reason: `Crossref record unavailable for ${c.doi}` });
      continue;
    }
    const doiOnly = ["journalArticle", "conferencePaper", "bookSection", "magazineArticle"].includes(z.data.itemType);
    // Items typed as articles but imported from arXiv still carry the preprint's date and no
    // volume/pages, so they get the full published record too.
    const arxivSourced =
      /arxiv/i.test(`${z.data.libraryCatalog ?? ""} ${z.data.url ?? ""} ${z.data.repository ?? ""}`) ||
      /^10\.48550\//i.test(z.data.DOI ?? "");
    const convert = ["preprint", "document", "manuscript"].includes(z.data.itemType) || (doiOnly && arxivSourced);
    if (!convert && !doiOnly) {
      review.push({ key: z.key, title: z.data.title ?? "", reason: `${z.data.itemType} item matches published ${c.doi}; left for you to decide` });
      addTag(z.key, TAG_CHECK);
      continue;
    }
    const pdfTag = isPreprintPdf(z.key) ? [TAG_PREPRINT_PDF] : [];
    let obj: ZData | undefined;
    let action: string;
    if (convert) {
      obj = await buildPublishedItem(z, full, [TAG_FIXED, ...pdfTag]);
      action = `${z.data.itemType} -> ${String(obj?.itemType ?? "?")}`;
      if (!obj) {
        review.push({ key: z.key, title: z.data.title ?? "", reason: `Crossref type '${full.type}' not converted automatically: ${c.doi}` });
        addTag(z.key, TAG_CHECK);
        continue;
      }
    } else {
      obj = await buildDoiOnlyItem(z, full, [TAG_DOI_ADDED, ...pdfTag]);
      action = `${z.data.itemType}: DOI added`;
    }
    writes.push(obj);
    backups.push(z);
    plan.push({
      key: z.key,
      action,
      title: (z.data.title ?? "").slice(0, 90),
      from: z.data.DOI || z.data.url || "(no DOI)",
      to: `${c.doi} | ${c.venue ?? ""}`.slice(0, 120),
      ...(obj.title && obj.title !== z.data.title ? { new_title: String(obj.title) } : {}),
    });
  }

  // Tag-only updates for items that are not being rewritten.
  const rewritten = new Set(writes.map((w) => String(w.key)));
  const tagWrites: ZData[] = [];
  for (const [key, tags] of tagOnly) {
    if (rewritten.has(key)) continue;
    const z = byKey.get(key)!;
    const next = withTags(z, tags);
    if (next.length === (z.data.tags ?? []).length) continue;
    tagWrites.push({ key, version: z.version, tags: next });
    backups.push(z);
  }

  const summary = {
    dry_run: Boolean(opts.dryRun),
    items_to_rewrite: writes.length,
    converted_to_published: plan.filter((p) => p.action.includes("->")).length,
    doi_added: plan.filter((p) => p.action.includes("DOI added")).length,
    tag_only_updates: tagWrites.length,
    needs_review: review.length,
  };

  if (opts.dryRun) return { ...summary, plan, review, sample_new_item: writes[0] };

  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  const backupDir = path.join(PATHS.dataDir, "zotero_backups");
  ensureDir(backupDir);
  const backupFile = path.join(backupDir, `zotero-fix-${stamp}.json`);
  fs.writeFileSync(
    backupFile,
    JSON.stringify({ created_at: new Date().toISOString(), user_id: snapshot.userId, items: backups.map((z) => ({ key: z.key, version: z.version, data: z.data })) }, null, 1) + "\n",
    "utf8"
  );
  process.stderr.write(`Backed up ${backups.length} original items to ${backupFile}\n`);

  const res1 = await postItems(snapshot.userId, writes);
  const res2 = await postItems(snapshot.userId, tagWrites);
  const logFile = path.join(backupDir, `zotero-fix-${stamp}.log.json`);
  fs.writeFileSync(logFile, JSON.stringify({ summary, plan, review, failed: [...res1.failed, ...res2.failed] }, null, 1) + "\n", "utf8");
  return {
    ...summary,
    written: res1.ok.length,
    tags_written: res2.ok.length,
    failed: [...res1.failed, ...res2.failed],
    backup: path.relative(PATHS.repoRoot, backupFile),
    log: path.relative(PATHS.repoRoot, logFile),
    review,
  };
}

/** Put original items back from a backup written by `lit zotero fix`. */
export async function runZoteroRestore(backupPath: string, only?: string): Promise<unknown> {
  const backup = JSON.parse(fs.readFileSync(backupPath, "utf8")) as {
    user_id: string;
    items: Array<{ key: string; version: number; data: ZData }>;
  };
  const headers = getZoteroHeaders();
  const objects: ZData[] = [];
  const unreadable: Array<{ key: string; message: string }> = [];
  for (const it of backup.items) {
    if (only && it.key !== only) continue;
    // The current version number is needed to write; retry throttling and server errors, and report
    // anything that still cannot be read instead of skipping it silently.
    let current: ZoteroApiItem | undefined;
    let lastStatus = 0;
    for (let attempt = 0; attempt < 5 && !current; attempt++) {
      try {
        const cur = await fetch(`${zoteroApiBase()}/users/${backup.user_id}/items/${it.key}`, { headers });
        lastStatus = cur.status;
        if (cur.ok) current = (await cur.json()) as ZoteroApiItem;
        else if (cur.status === 429 || cur.status >= 500) await sleep(Number(cur.headers.get("Retry-After") || "2") * 1000 * (attempt + 1));
        else break;
      } catch {
        await sleep(2000 * (attempt + 1));
      }
    }
    if (!current) {
      unreadable.push({ key: it.key, message: `could not read current item (HTTP ${lastStatus || "network error"})` });
      continue;
    }
    const data = { ...it.data } as ZData;
    delete data.dateAdded;
    delete data.dateModified;
    objects.push({ ...data, key: it.key, version: current.version });
    await sleep(120);
  }
  const res = await postItems(backup.user_id, objects);
  return { restored: res.ok.length, failed: [...unreadable, ...res.failed] };
}
