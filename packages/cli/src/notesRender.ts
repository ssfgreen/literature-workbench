// `lit notes render` / `lit notes check`: one Markdown file per paper under notes/papers/, generated
// from the owner's Zotero highlights and child notes. It is a mechanical transcription of the owner's
// own writing (allowed by the provenance rules), never an agent's prose.
//
// The output is deterministic: no sync timestamps, and every list in a fixed order, so unchanged input
// gives byte-identical files. Each file carries `generated_sha256`, the SHA-256 of the file with that
// line removed. A hand edit breaks it: `lit notes render` then refuses to overwrite the file (the edit
// would be lost; the owner's writing belongs in Zotero; exit code 3), and `lit notes check` fails. In CI
// it runs with `--fresh`, which also re-renders from the data files, so recomputing the hash line by
// This only guards notes/papers/, separate from any data/ guard.
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { PATHS, ensureDir } from "./config.ts";
import { loadPapers } from "./store.ts";
import { readZoteroAnnotationState } from "./zoteroSyncState.ts";
import type { Paper } from "./schema.ts";
import {
  COLOUR_ORDER,
  PALETTE,
  isOwnNote,
  loadAnnotations,
  loadNotes,
  loadReadingStates,
  type ColourClass,
  type PaperReadingState,
  type ZoteroAnnotation,
  type ZoteroNote,
} from "./zoteroReading.ts";

const HASH_LINE = /^generated_sha256: [0-9a-f]{64}\n/m;
const HASH_PLACEHOLDER = "generated_sha256: " + "0".repeat(64) + "\n";

export function contentHash(textWithoutHashLine: string): string {
  return crypto.createHash("sha256").update(textWithoutHashLine, "utf8").digest("hex");
}

/** "ok": generated and untouched; "edited": the hash does not match; "foreign": not a generated file. */
export function verifyGeneratedFile(text: string): "ok" | "edited" | "foreign" {
  const m = text.match(/^generated_sha256: ([0-9a-f]{64})\n/m);
  if (!m) return "foreign";
  return contentHash(text.replace(HASH_LINE, "")) === m[1] ? "ok" : "edited";
}

const yamlString = (s: string): string => JSON.stringify(s);
const oneLine = (s: string | null | undefined): string => (s ?? "").replace(/\s+/g, " ").trim();
const cmp = (a: string | null | undefined, b: string | null | undefined): number => (String(a ?? "") < String(b ?? "") ? -1 : String(a ?? "") > String(b ?? "") ? 1 : 0);

function pageOf(a: ZoteroAnnotation): string | null {
  if (a.page_label) return a.page_label;
  if (a.page_index !== null && a.page_index !== undefined) return String(a.page_index + 1);
  return null;
}

const pageSuffix = (a: ZoteroAnnotation): string => (pageOf(a) ? ` (p. ${pageOf(a)})` : "");
const anchor = (a: ZoteroAnnotation): string => `ann-${a.key}`;
const MEANING = new Map(PALETTE.map((p) => [p.cls, p.meaning]));
const label = (c: ColourClass): string => c[0].toUpperCase() + c.slice(1);

/** Escape text so that it cannot start Markdown structure of its own inside a callout or heading. */
function safeText(s: string): string {
  return s.replace(/\r\n?/g, "\n").replace(/^(\s*)([#>]|[-*+] |\d+\. )/gm, "$1\\$2");
}

function quoteBlock(text: string): string {
  return text
    .split("\n")
    .map((l) => (l.trim() ? `> ${l}` : ">"))
    .join("\n");
}

/** Annotations in reading order: the paper's main PDF first, then other attachments, each by Zotero's sort index. */
export function documentOrder(anns: ZoteroAnnotation[], primaryAttachment?: string): ZoteroAnnotation[] {
  return [...anns].sort(
    (a, b) =>
      Number(b.attachment_key === primaryAttachment) - Number(a.attachment_key === primaryAttachment) ||
      cmp(a.attachment_key, b.attachment_key) ||
      cmp(a.sort_index, b.sort_index) ||
      cmp(a.key, b.key)
  );
}

function renderCallout(a: ZoteroAnnotation): string {
  const head = `[!${a.colour_class}] ${label(a.colour_class)} · ${MEANING.get(a.colour_class)}${pageOf(a) ? ` · p. ${pageOf(a)}` : ""}`;
  const lines: string[] = [head];
  if (a.text) lines.push(...safeText(a.text.trim()).split("\n"));
  else if (a.type === "ink" || a.type === "image") lines.push(`*[${a.type} annotation]*`);
  if (a.comment) {
    if (a.text || a.type === "ink" || a.type === "image") lines.push("");
    const labelled = Boolean(a.text) || a.type === "ink" || a.type === "image";
    lines.push(...safeText(a.comment.trim()).split("\n").map((l, i) => (i === 0 && labelled ? `**Comment:** ${l}` : l)));
  }
  return `<a id="${anchor(a)}"></a>\n${quoteBlock(lines.join("\n"))}`;
}

/** Push a note's headings two levels down so that they sit under "## My notes" (outside code blocks). */
export function demoteHeadings(md: string): string {
  let fenced = false;
  return md
    .split("\n")
    .map((l) => {
      if (l.startsWith("```")) fenced = !fenced;
      if (fenced) return l;
      const m = l.match(/^(#{1,6}) (.*)$/);
      return m ? `${"#".repeat(Math.min(6, m[1].length + 2))} ${m[2]}` : l;
    })
    .join("\n");
}

const INDEX: Array<{ cls: ColourClass; title: string }> = [
  { cls: "magenta", title: "Open questions (Magenta)" },
  { cls: "blue", title: "Follow-ups (Blue)" },
  { cls: "green", title: "Quotables (Green)" },
  { cls: "orange", title: "Definitions (Orange)" },
  { cls: "red", title: "Disagreements (Red)" },
];

export interface RenderInput {
  paper: Pick<Paper, "id" | "title" | "zotero_key" | "zotero_item_key" | "zotero_pdf_key">;
  state?: Pick<PaperReadingState, "read_depth">;
  annotations: ZoteroAnnotation[];
  notes: ZoteroNote[];
}

/** The whole file for one paper. Pure: the same input always gives the same text. */
export function renderPaperNote(input: RenderInput): string {
  const { paper } = input;
  const anns = documentOrder(input.annotations, paper.zotero_pdf_key);
  const ownNotes = [...input.notes].filter(isOwnNote).sort((a, b) => cmp(a.key, b.key));
  const counts = new Map<ColourClass, number>(COLOUR_ORDER.map((c) => [c, 0]));
  for (const a of anns) counts.set(a.colour_class, (counts.get(a.colour_class) ?? 0) + 1);

  const fm = [
    "---",
    `paper_id: ${yamlString(paper.id)}`,
    `citekey: ${yamlString(paper.zotero_key ?? paper.id)}`,
    `title: ${yamlString(oneLine(paper.title))}`,
    `read_depth: ${input.state?.read_depth ?? "unread"}`,
    `zotero_item_key: ${yamlString(paper.zotero_item_key ?? "")}`,
    "colours:",
    ...COLOUR_ORDER.map((c) => `  ${c}: ${counts.get(c)}`),
    HASH_PLACEHOLDER.trimEnd(),
    "---",
  ];
  const out: string[] = [fm.join("\n"), ""];
  out.push(
    "<!-- Generated from Zotero by `lit notes render`. Do not edit this file: edit the highlights and notes in Zotero, then sync. `lit notes check` rejects hand edits. -->",
    "",
    `# ${safeText(oneLine(paper.title))}`,
    "",
    "> Generated from Zotero: edit there, not here.",
    ""
  );

  out.push("## My notes", "");
  if (ownNotes.length) out.push(ownNotes.map((n) => demoteHeadings(n.markdown.trim())).filter(Boolean).join("\n\n---\n\n"), "");
  else out.push("*No child notes in Zotero.*", "");

  out.push("## Quick index", "");
  for (const { cls, title } of INDEX) {
    const list = anns.filter((a) => a.colour_class === cls);
    const links = list.map((a, i) => `[${pageOf(a) ? `p. ${pageOf(a)}` : `#${i + 1}`}](#${anchor(a)})`);
    out.push(`- **${title}**: ${list.length}${links.length ? ` · ${links.join(", ")}` : ""}`);
  }
  out.push("");

  out.push("## Highlights in document order", "");
  if (!anns.length) out.push("*No annotations in Zotero.*", "");
  const multi = new Set(anns.map((a) => a.attachment_key)).size > 1;
  let attachment: string | null = null;
  for (const a of anns) {
    if (multi && a.attachment_key !== attachment) {
      attachment = a.attachment_key;
      out.push(`<!-- attachment ${attachment}${attachment === paper.zotero_pdf_key ? " (main PDF)" : ""} -->`, "");
    }
    if (a.colour_class === "purple" && a.text) {
      out.push(`<a id="${anchor(a)}"></a>`, `## ${safeText(oneLine(a.text))}${pageSuffix(a)}`, "");
      if (a.comment) out.push(safeText(a.comment.trim()), "");
      continue;
    }
    out.push(renderCallout(a), "");
  }

  const text = out.join("\n").replace(/\n{3,}/g, "\n\n").replace(/\s*$/, "\n");
  const withoutHash = text.replace(HASH_PLACEHOLDER, "");
  return text.replace(HASH_PLACEHOLDER, `generated_sha256: ${contentHash(withoutHash)}\n`);
}

/** Every file `lit notes render` would write: papers in Zotero with at least one annotation or child note. */
export function renderAll(): Map<string, string> {
  const papers = loadPapers();
  const annsBy = new Map<string, ZoteroAnnotation[]>();
  for (const a of loadAnnotations()) (annsBy.get(a.paper_id) ?? annsBy.set(a.paper_id, []).get(a.paper_id)!).push(a);
  const notesBy = new Map<string, ZoteroNote[]>();
  for (const n of loadNotes()) (notesBy.get(n.paper_id) ?? notesBy.set(n.paper_id, []).get(n.paper_id)!).push(n);
  const states = new Map(loadReadingStates().map((s) => [s.paper_id, s]));
  const files = new Map<string, string>();
  for (const p of [...papers].sort((a, b) => cmp(a.id, b.id))) {
    const anns = annsBy.get(p.id) ?? [];
    const notes = notesBy.get(p.id) ?? [];
    if (!p.zotero_item_key || (!anns.length && !notes.length)) continue;
    if (/[/\\]/.test(p.id) || p.id.startsWith(".")) continue;
    files.set(`${p.id}.md`, renderPaperNote({ paper: p, state: states.get(p.id), annotations: anns, notes }));
  }
  return files;
}

export interface NotesRenderResult {
  /** Set when nothing was rendered because the reading loop has not been backfilled. */
  skipped?: string;
  written: number;
  unchanged: number;
  removed: number;
  refused: string[];
  dry_run: boolean;
}

export function runNotesRender(opts: { dryRun?: boolean; force?: boolean } = {}): NotesRenderResult {
  const dir = PATHS.notesPapersDir;
  const res: NotesRenderResult = { written: 0, unchanged: 0, removed: 0, refused: [], dry_run: Boolean(opts.dryRun) };
  // Without the backfill the copy of the annotations is empty or partial: rendering from it would
  // remove or truncate files. Nothing is written until the annotation watermark exists.
  if (!readZoteroAnnotationState()) {
    res.skipped = "No annotation watermark: run `lit zotero sync --annotations-backfill` first.";
    return res;
  }
  const files = renderAll();
  const existing = fs.existsSync(dir) ? fs.readdirSync(dir).filter((f) => f.endsWith(".md")).sort() : [];
  // A file that is not exactly what an earlier render wrote is never overwritten or removed without --force.
  const guarded = (f: string): boolean => {
    const status = verifyGeneratedFile(fs.readFileSync(path.join(dir, f), "utf8"));
    if (status === "ok" || opts.force) return true;
    res.refused.push(`${f} (${status === "edited" ? "edited by hand" : "not a generated file"})`);
    return false;
  };
  if (!opts.dryRun) ensureDir(dir);
  for (const [f, text] of files) {
    const file = path.join(dir, f);
    if (fs.existsSync(file)) {
      const current = fs.readFileSync(file, "utf8");
      if (current === text) {
        res.unchanged++;
        continue;
      }
      if (!guarded(f)) continue;
    }
    if (!opts.dryRun) fs.writeFileSync(file, text, "utf8");
    res.written++;
  }
  for (const f of existing) {
    if (files.has(f) || !guarded(f)) continue;
    if (!opts.dryRun) fs.rmSync(path.join(dir, f));
    res.removed++;
  }
  return res;
}

export interface NotesCheckResult {
  files: number;
  edited: string[];
  foreign: string[];
  stale: string[];
  missing: string[];
}

/**
 * Check notes/papers/: every file must be a generated file whose hash matches (no hand edits). With
 * `fresh`, the files must also equal a render of the data files now (nothing stale, nothing missing).
 */
export function runNotesCheck(opts: { fresh?: boolean } = {}): NotesCheckResult {
  const dir = PATHS.notesPapersDir;
  const res: NotesCheckResult = { files: 0, edited: [], foreign: [], stale: [], missing: [] };
  const existing = fs.existsSync(dir) ? fs.readdirSync(dir).filter((f) => !f.startsWith(".")).sort() : [];
  for (const f of existing) {
    res.files++;
    const status = f.endsWith(".md") ? verifyGeneratedFile(fs.readFileSync(path.join(dir, f), "utf8")) : "foreign";
    if (status === "edited") res.edited.push(f);
    if (status === "foreign") res.foreign.push(f);
  }
  if (opts.fresh) {
    const files = renderAll();
    for (const [f, text] of files) {
      const file = path.join(dir, f);
      if (!fs.existsSync(file)) res.missing.push(f);
      else if (fs.readFileSync(file, "utf8") !== text && !res.edited.includes(f)) res.stale.push(f);
    }
    for (const f of existing) if (f.endsWith(".md") && !files.has(f) && !res.edited.includes(f) && !res.foreign.includes(f)) res.stale.push(f);
  }
  return res;
}
