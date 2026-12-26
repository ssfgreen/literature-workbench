// The way back for `lit zotero push-highlights` and `push-notes`: before either copies anything to Zotero,
// it brings in what the owner changed in Zotero on the copies made before. The rule is that the most
// recent edit wins, for each thing separately: a highlight's colour, its comment, and each part of a
// reading note (the Reading list's, and each project's).
//
// To tell which side changed, what was last the same on both sides is kept (abstract_highlights.zotero_pushed,
// zotero_note_sync.pushed_note). Changed on one side only, that change is taken; changed on both, the later
// one is, by the row's own time and Zotero's dateModified. Whatever is written over is kept in table
// zotero_overwritten, with the side it came from. What is brought in is kept there too: a page of the
// viewer that was open since before can still save the older text over it.
import { fetchZoteroItemsByKeys, type ZoteroApiItem } from "./zotero.ts";
import type { DbClient } from "./db.ts";
import { colourClassOf } from "@lit-workbench/core/highlights";
import { htmlToMarkdown } from "./htmlToMarkdown.ts";

const CREATE_OVERWRITTEN_TABLE = `CREATE TABLE IF NOT EXISTS zotero_overwritten (
  id             INTEGER PRIMARY KEY AUTOINCREMENT,
  kind           TEXT NOT NULL,
  item_id        TEXT NOT NULL,
  side           TEXT NOT NULL,
  data           TEXT NOT NULL,
  overwritten_at TEXT NOT NULL
)`;

/** Keep a text that is about to be written over, or that was brought in (side: where it stood, "viewer" or "zotero"). */
export async function keepOverwritten(db: DbClient, kind: "highlight" | "note", itemId: string, side: "viewer" | "zotero", data: unknown): Promise<void> {
  await db.execute(CREATE_OVERWRITTEN_TABLE);
  await db.execute("INSERT INTO zotero_overwritten (kind, item_id, side, data, overwritten_at) VALUES (?, ?, ?, ?, ?)", [
    kind,
    itemId,
    side,
    JSON.stringify(data),
    new Date().toISOString(),
  ]);
}

export interface LiveItem {
  key: string;
  version: number;
  data: Record<string, any>;
}

/** The items as Zotero holds them, by key; one in the bin has `data.deleted`. */
export async function liveItems(userId: string, keys: string[], label: string): Promise<Map<string, LiveItem>> {
  if (!keys.length) return new Map();
  const items: ZoteroApiItem[] = await fetchZoteroItemsByKeys(userId, keys, label, { includeTrashed: true });
  return new Map(items.map((i) => [i.key, i as unknown as LiveItem]));
}

/** `base` is what both sides last agreed on; undefined when that is not known. */
export function mergeField<T>(here: T, there: T, base: T | undefined, zoteroIsLater: boolean): { value: T; from: "same" | "viewer" | "zotero"; conflict: boolean } {
  if (here === there) return { value: here, from: "same", conflict: false };
  if (base !== undefined && there === base) return { value: here, from: "viewer", conflict: false };
  if (base !== undefined && here === base) return { value: there, from: "zotero", conflict: false };
  return zoteroIsLater ? { value: there, from: "zotero", conflict: true } : { value: here, from: "viewer", conflict: true };
}

/** True when Zotero's edit is the later one. A side with no time known is taken as the earlier. */
export function zoteroIsLater(dateModified: string | null | undefined, updatedAt: string | null | undefined): boolean {
  const there = Date.parse(dateModified ?? "");
  const here = Date.parse(updatedAt ?? "");
  return Number.isFinite(there) && (!Number.isFinite(here) || there > here);
}

/** The time to give a row for an edit made in Zotero: that edit's, but after the row's last and never in the future (a clock ahead). */
export function pulledAt(dateModified: string | null | undefined, updatedAt: string | null | undefined): string {
  const there = Math.min(Date.parse(dateModified ?? "") || 0, Date.now());
  return new Date(Math.max(there, (Date.parse(updatedAt ?? "") || 0) + 1)).toISOString();
}

// ---------------------------------------------------------------------------------------------
// Highlights
// ---------------------------------------------------------------------------------------------

export interface PushedHighlight {
  colour: string;
  comment: string;
}

export const cleanComment = (s: string | null | undefined): string => (s ?? "").replace(/\r\n?/g, "\n").trim();

export function parsePushed(raw: string | null | undefined): PushedHighlight | undefined {
  try {
    const p = JSON.parse(raw ?? "") as PushedHighlight;
    return typeof p?.colour === "string" && typeof p.comment === "string" ? p : undefined;
  } catch {
    return undefined;
  }
}

/** A highlight's colour and comment, from the viewer's row and Zotero's annotation. */
export function mergeHighlight(
  row: { colour: string; comment: string | null; updated_at: string },
  live: LiveItem,
  base: PushedHighlight | undefined
): { colour: string; comment: string; there: PushedHighlight; tookZotero: boolean; lost: Array<"viewer" | "zotero"> } {
  const there: PushedHighlight = { colour: colourClassOf(live.data.annotationColor), comment: cleanComment(live.data.annotationComment) };
  const later = zoteroIsLater(live.data.dateModified, row.updated_at);
  const colour = mergeField<string>(row.colour, there.colour, base?.colour, later);
  const here = cleanComment(row.comment);
  // Not known what was last the same: an empty comment is then no sign that the owner took it out.
  const comment = !base && Boolean(here) !== Boolean(there.comment)
    ? { value: here || there.comment, from: here ? ("viewer" as const) : ("zotero" as const), conflict: false }
    : mergeField<string>(here, there.comment, base?.comment, later);
  const both = [colour, comment];
  return {
    colour: colour.value,
    comment: comment.value,
    there,
    tookZotero: both.some((f) => f.from === "zotero"),
    lost: [
      ...(both.some((f) => f.from === "zotero") ? (["viewer"] as const) : []),
      ...(both.some((f) => f.conflict && f.from === "viewer") ? (["zotero"] as const) : []),
    ],
  };
}

const wordList = (s: string) => s.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [];

/** True when two quotes from one abstract cover some of the same text: one holds the other, or they run into each other. */
export function shareText(a: string, b: string): boolean {
  const x = wordList(a);
  const y = wordList(b);
  if (!x.length || !y.length) return false;
  const has = (long: string[], short: string[]) => ` ${long.join(" ")} `.includes(` ${short.join(" ")} `);
  if (x.join(" ") === y.join(" ")) return true;
  if (Math.min(x.length, y.length) >= 3 && (has(x, y) || has(y, x))) return true;
  const runsInto = (p: string[], q: string[]) => {
    for (let n = Math.min(p.length, q.length); n >= 3; n--) if (p.slice(-n).join(" ") === q.slice(0, n).join(" ")) return true;
    return false;
  };
  return runsInto(x, y) || runsInto(y, x);
}

// ---------------------------------------------------------------------------------------------
// Reading notes
// ---------------------------------------------------------------------------------------------

/** A note's HTML as Markdown without its title line, the same for the same note however Zotero writes its HTML. */
export function noteBody(html: string, title: string): string {
  const lines = htmlToMarkdown(html, { underline: true }).split("\n");
  const at = lines.findIndex((l) => l.trim() !== "");
  if (at >= 0 && lines[at] === `# ${title}`) lines.splice(0, at + 1);
  return lines.join("\n").trim();
}

/**
 * The parts of a note put together from several under "## <heading>" lines. Null when it is not made of
 * exactly these headings in this order (one was renamed, moved or removed, or there is text above the first).
 */
export function splitParts(body: string, headings: string[]): string[] | null {
  const lines = body.split("\n");
  // As noteBody writes them (an underscore, say, is escaped).
  const want = headings.map((h) => noteBody(`<h2>${h.replace(/&/g, "&amp;").replace(/</g, "&lt;")}</h2>`, ""));
  const at: number[] = [];
  lines.forEach((l, i) => {
    if (want.includes(l.trim())) at.push(i);
  });
  if (at.length !== want.length || at.some((i, n) => lines[i].trim() !== want[n])) return null;
  if (lines.slice(0, at[0]).some((l) => l.trim())) return null;
  return at.map((i, n) => lines.slice(i + 1, at[n + 1] ?? lines.length).join("\n").trim());
}

/** True for a note with something in it that the viewer's Markdown cannot hold: an image, a table, a citation or a quoted annotation. */
export function cannotHold(html: string): boolean {
  return /<(img|table)\b|\bdata-(citation|annotation|attachment-key)/i.test(html);
}

/**
 * A text brought in from Zotero, with every line that still says the same written as the viewer had it
 * (formulas, task boxes and escapes do not survive the way through HTML). `same` gives the text as noteBody would.
 */
export function keepSource(pulled: string, source: string, same: (md: string) => string): string {
  const written = new Map<string, string>();
  for (const l of source.split("\n")) if (l.trim()) written.set(same(l.trim()), l.trim());
  const out = pulled
    .split("\n")
    .map((l) => {
      const src = l.trim() ? written.get(l.trim()) : undefined;
      return src === undefined ? l : l.slice(0, l.length - l.trimStart().length) + src;
    })
    .join("\n");
  return same(out) === pulled ? out : pulled;
}
