// Write (docs/specs/write.md): a draft, who wrote each part of it, and what each step changed. Pure, no
// Node imports: the viewer, its API and `lit write` all change a draft through these functions, so the
// record of who did what is the same whichever way the assistant came in.
//
// A draft is a flat list of blocks (a heading, a paragraph, one list item, one quotation). A block's text
// is a list of runs, each with its author. A step is one piece of work by one author: the blocks it
// changed, before and after, and the order of the blocks before it. Walking the steps backwards gives the
// draft as it was at any point, so removed text is never lost.

/** you: the owner typed it. ai: an assistant wrote it. src: it was brought in (pasted or imported), author unknown. */
export type WriteAuthor = "you" | "ai" | "src";
export type WriteKind = "p" | "h1" | "h2" | "h3" | "ul" | "ol" | "quote";

export interface WriteRun {
  t: string;
  by: WriteAuthor;
  /** The step that wrote it (assistant text only). */
  s?: string;
  /** Formatting, letters in alphabetical order: b bold, c code, i italic, s strike, u underline. */
  f?: string;
  href?: string;
}
export interface WriteBlock {
  id: string;
  k: WriteKind;
  /** Depth of a list item, 0 when absent. */
  d?: number;
  runs: WriteRun[];
  /** The assistant may not change or remove this block. */
  locked?: boolean;
}
export interface WriteChange {
  id: string;
  before: WriteBlock | null;
  after: WriteBlock | null;
  /** The assistant's own reason. */
  why?: string;
  /** The second reader's view: whether the request asked for this. Absent until it was checked. */
  asked?: boolean;
  note?: string;
  /** The owner looked at it and let it stand. */
  kept?: boolean;
}
export interface WriteFlag {
  title: string;
  detail: string;
  why: string;
  ids: string[];
  done?: "resolved" | "restored";
}
export interface WriteStep {
  id: string;
  seq: number;
  by: WriteAuthor;
  at: string;
  until?: string;
  /** Block ids in order before the step. */
  order: string[];
  changes: WriteChange[];
  request?: string;
  /** The words that were selected when asking. */
  about?: string;
  reply?: string;
  model?: string;
  /** app: the assistant in the Write tab. cli: an assistant working through `lit write`. */
  via?: "app" | "cli";
  log?: string[];
  seconds?: number;
  flags?: WriteFlag[];
  checked?: boolean;
}
export interface WriteSettings {
  /** Whether the assistant may remove whole blocks. */
  canDelete: boolean;
}
export interface WriteDoc {
  id: string;
  title: string;
  blocks: WriteBlock[];
  settings: WriteSettings;
}

export const WRITE_KINDS: readonly WriteKind[] = ["p", "h1", "h2", "h3", "ul", "ol", "quote"];
export const WRITE_ID = /^[a-z0-9][a-z0-9-]{3,39}$/;
export const WRITE_LIMITS = { blocks: 3000, chars: 600_000, title: 300, request: 8000, steps: 200, changes: 3000 } as const;
export const DEFAULT_WRITE_SETTINGS: WriteSettings = { canDelete: true };

export function writeId(length = 6, random: () => number = Math.random): string {
  let out = "";
  while (out.length < length) out += Math.floor(random() * 36).toString(36);
  return out;
}

// ---------------------------------------------------------------------------------------------
// Text
// ---------------------------------------------------------------------------------------------

type Piece = { t: string; f?: string; href?: string };

export const textOf = (runs: readonly { t: string }[]): string => runs.map((r) => r.t).join("");
export const blockText = (b: WriteBlock | null): string => (b ? textOf(b.runs) : "");
const isBlank = (b: WriteBlock): boolean => !blockText(b).trim();

/** Joins neighbouring runs that differ in nothing but their text, and drops empty ones. */
export function joinRuns(runs: readonly WriteRun[]): WriteRun[] {
  const out: WriteRun[] = [];
  for (const r of runs) {
    if (!r.t) continue;
    const last = out.at(-1);
    if (last && last.by === r.by && last.s === r.s && (last.f ?? "") === (r.f ?? "") && last.href === r.href) last.t += r.t;
    else out.push({ t: r.t, by: r.by, ...(r.s ? { s: r.s } : {}), ...(r.f ? { f: r.f } : {}), ...(r.href ? { href: r.href } : {}) });
  }
  return out;
}

const addFormat = (f: string, letter: string): string => (f.includes(letter) ? f : [...f, letter].sort().join(""));
/** Links a draft may hold; anything else stays as text. */
export const safeHref = (href: string): boolean => /^(https?:\/\/|mailto:|\?|\/(?!\/)|#)/i.test(href.trim());

function closing(src: string, mark: string, from: number): number {
  for (let i = from; i < src.length; i++) {
    if (src[i] === "\\") i++;
    else if (src.startsWith(mark, i)) {
      if (mark === "*" && src[i + 1] === "*") {
        const pair = closing(src, "**", i + 2);
        if (pair < 0) return -1;
        i = pair + 1;
      } else if (i > from && !/\s/.test(src[i - 1]!)) return i;
    }
  }
  return -1;
}

/** Inline Markdown as pieces of text with their formatting. */
export function parseInline(src: string, f = "", href?: string): Piece[] {
  const out: Piece[] = [];
  let text = "";
  const flush = () => {
    if (text) out.push({ t: text, ...(f ? { f } : {}), ...(href ? { href } : {}) });
    text = "";
  };
  const wordBefore = (i: number) => i > 0 && /[\p{L}\p{N}]/u.test(src[i - 1]!);
  for (let i = 0; i < src.length; ) {
    const c = src[i]!;
    if (c === "\\" && /[\\`*_~[\]()<>#+.!|-]/.test(src[i + 1] ?? "")) {
      text += src[i + 1];
      i += 2;
      continue;
    }
    const br = /^<br\s*\/?>/i.exec(src.slice(i, i + 8));
    if (br) {
      text += "\n";
      i += br[0].length;
      continue;
    }
    const mark = src.startsWith("**", i) ? "**" : src.startsWith("~~", i) ? "~~" : src.startsWith("<u>", i) ? "<u>" : c === "*" || c === "`" || (c === "_" && !wordBefore(i)) ? c : "";
    if (mark && !/\s/.test(src[i + mark.length] ?? " ")) {
      const end = mark === "`" ? src.indexOf("`", i + 1) : closing(src, mark === "<u>" ? "</u>" : mark, i + mark.length);
      if (end > i + mark.length - 1 && !(mark === "_" && /[\p{L}\p{N}]/u.test(src[end + 1] ?? ""))) {
        flush();
        const inner = src.slice(i + mark.length, end);
        if (mark === "`") out.push({ t: inner, f: addFormat(f, "c"), ...(href ? { href } : {}) });
        else out.push(...parseInline(inner, addFormat(f, mark === "**" ? "b" : mark === "~~" ? "s" : mark === "<u>" ? "u" : "i"), href));
        i = end + (mark === "<u>" ? 4 : mark.length);
        continue;
      }
    }
    if (c === "[" && !href) {
      const link = /^\[((?:\\.|[^\]\\])+)\]\(([^()\s]*(?:\([^()\s]*\)[^()\s]*)*)\)/.exec(src.slice(i));
      if (link && safeHref(link[2]!)) {
        flush();
        out.push(...parseInline(link[1]!, f, link[2]!));
        i += link[0].length;
        continue;
      }
    }
    text += c;
    i++;
  }
  flush();
  return out;
}

const escapeInline = (t: string): string =>
  t
    .replace(/[\\*`]/g, "\\$&")
    .replace(/~~/g, "\\~\\~")
    .replace(/(^|[^\p{L}\p{N}])_/gu, "$1\\_")
    .replace(/\](?=\()/g, "\\]")
    .replace(/<(?=\/?(?:u|br)\b)/gi, "\\<")
    .replace(/\n/g, "<br>");

const WRAP: Record<string, [string, string]> = { b: ["**", "**"], i: ["*", "*"], s: ["~~", "~~"], u: ["<u>", "</u>"], c: ["`", "`"] };

export function inlineMarkdown(runs: readonly Piece[]): string {
  // Authorship does not show in Markdown, so a word written by two people is not cut in two.
  const pieces: Piece[] = [];
  for (const r of runs) {
    const last = pieces.at(-1);
    if (last && (last.f ?? "") === (r.f ?? "") && last.href === r.href) last.t += r.t;
    else pieces.push({ t: r.t, f: r.f, href: r.href });
  }
  return pieces
    .map(({ t, f = "", href }) => {
      const [, lead, body, trail] = /^(\s*)([\s\S]*?)(\s*)$/.exec(t)!;
      if (!body) return escapeInline(t);
      let md = f.includes("c") ? body.replace(/`/g, "'") : escapeInline(body);
      for (const letter of ["c", "i", "b", "s", "u"]) if (f.includes(letter)) md = WRAP[letter]![0] + md + WRAP[letter]![1];
      if (href) md = `[${md}](${href})`;
      return escapeInline(lead!) + md + escapeInline(trail!);
    })
    .join("");
}

/** One block as one line of Markdown. `n` is the number of a numbered item. */
export function blockMarkdown(b: WriteBlock, n = 1): string {
  const pad = "  ".repeat(b.d ?? 0);
  const body = inlineMarkdown(b.runs);
  switch (b.k) {
    case "h1":
    case "h2":
    case "h3":
      return `${"#".repeat(Number(b.k[1]))} ${body}`;
    case "ul":
      return `${pad}- ${body}`;
    case "ol":
      return `${pad}${n}. ${body}`;
    case "quote":
      return `> ${body}`;
    default:
      // Text that would read as another kind of block.
      return body.replace(/^(#{1,6}\s|[-+]\s|>)/, "\\$1").replace(/^(\d+)([.)]\s)/, "$1\\$2");
  }
}

/** The number each numbered item shows. */
export function listNumbers(blocks: readonly WriteBlock[]): Map<string, number> {
  const out = new Map<string, number>();
  const counts: number[] = [];
  for (const b of blocks) {
    const list = b.k === "ul" || b.k === "ol";
    const d = list ? (b.d ?? 0) : -1;
    counts.length = Math.min(counts.length, d + 1);
    if (b.k !== "ol") {
      if (b.k === "ul") counts[d] = 0;
      continue;
    }
    counts[d] = (counts[d] ?? 0) + 1;
    out.set(b.id, counts[d]!);
  }
  return out;
}

/** The whole draft as clean Markdown, with no trace of who wrote what. */
export function toMarkdown(blocks: readonly WriteBlock[]): string {
  const numbers = listNumbers(blocks);
  const isList = (b?: WriteBlock) => b?.k === "ul" || b?.k === "ol";
  let out = "";
  blocks.forEach((b, i) => {
    if (isBlank(b)) return;
    const prev = blocks.slice(0, i).reverse().find((p) => !isBlank(p));
    const tight = (isList(b) && isList(prev) && (b.k === prev!.k || (b.d ?? 0) !== (prev!.d ?? 0)));
    const quote = b.k === "quote" && prev?.k === "quote";
    if (out) out += tight ? "\n" : quote ? "\n>\n" : "\n\n";
    out += blockMarkdown(b, numbers.get(b.id));
  });
  return out ? `${out}\n` : "";
}

/** Markdown (or plain text) as blocks by one author. */
export function fromMarkdown(md: string, by: WriteAuthor, opts: { step?: string; newId?: () => string } = {}): WriteBlock[] {
  const newId = opts.newId ?? (() => writeId());
  const out: WriteBlock[] = [];
  const text = md.replace(/\r\n?/g, "\n").trim();
  // Without an empty line anywhere, each line is a paragraph of its own, as in most pasted plain text.
  const wrapped = /\n[ \t]*\n/.test(text);
  let open: { k: WriteKind; d: number; src: string } | null = null;
  const close = () => {
    if (!open) return;
    const runs = joinRuns(parseInline(open.src).map((p) => ({ ...p, by, ...(opts.step ? { s: opts.step } : {}) })));
    if (textOf(runs).trim()) out.push({ id: newId(), k: open.k, ...(open.d ? { d: open.d } : {}), runs });
    open = null;
  };
  const start = (k: WriteKind, src: string, d = 0) => {
    close();
    open = { k, d, src: src.trim() };
  };
  for (const line of text.split("\n")) {
    if (!line.trim() || /^\s*([-*_])(\s*\1){2,}\s*$/.test(line)) {
      close();
      continue;
    }
    const heading = /^\s{0,3}(#{1,6})\s+(.*?)\s*#*\s*$/.exec(line);
    const item = /^(\s*)(?:([-*+•])|(\d{1,4})[.)])\s+(.*)$/.exec(line);
    const quote = /^\s{0,3}>\s?(.*)$/.exec(line);
    if (heading) {
      start(`h${Math.min(3, heading[1]!.length)}` as WriteKind, heading[2]!);
      close();
    } else if (item) start(item[2] ? "ul" : "ol", item[4]!, Math.min(5, Math.floor(item[1]!.replace(/\t/g, "  ").length / 2)));
    else if (quote) {
      const o = open as { k: WriteKind; src: string } | null;
      if (!quote[1]!.trim()) close();
      else if (o?.k === "quote") o.src += ` ${quote[1]!.trim()}`;
      else start("quote", quote[1]!);
    } else if (open && wrapped) (open as { src: string }).src += ` ${line.trim()}`;
    else start("p", line);
  }
  close();
  return out;
}

// ---------------------------------------------------------------------------------------------
// Comparing words
// ---------------------------------------------------------------------------------------------

export interface DiffPart {
  op: "=" | "-" | "+";
  t: string;
}

const tokens = (t: string): string[] => t.match(/\s+|[\p{L}\p{N}\p{M}]+(?:['’][\p{L}\p{N}]+)*|[^\s\p{L}\p{N}]/gu) ?? [];
const words = (t: string): number => t.match(/[\p{L}\p{N}]+(?:['’-][\p{L}\p{N}]+)*/gu)?.length ?? 0;
export const countWords = words;
const MAX_TABLE = 6_000_000;

/**
 * The words kept, removed and added between two texts. A lone word that both share in the middle of a
 * rewritten stretch counts as rewritten: "the" staying where it was does not make the sentence the same.
 */
export function diffWords(a: string, b: string): DiffPart[] {
  const x = tokens(a);
  const y = tokens(b);
  let head = 0;
  while (head < x.length && head < y.length && x[head] === y[head]) head++;
  let tail = 0;
  while (tail < x.length - head && tail < y.length - head && x[x.length - 1 - tail] === y[y.length - 1 - tail]) tail++;
  const p = x.slice(head, x.length - tail);
  const q = y.slice(head, y.length - tail);
  const parts: DiffPart[] = [];
  const push = (op: DiffPart["op"], t: string) => {
    if (!t) return;
    const last = parts.at(-1);
    if (last?.op === op) last.t += t;
    else parts.push({ op, t });
  };
  push("=", x.slice(0, head).join(""));
  if (p.length * q.length > MAX_TABLE) {
    push("-", p.join(""));
    push("+", q.join(""));
  } else if (p.length || q.length) {
    const w = q.length + 1;
    const table = new Uint16Array((p.length + 1) * w);
    for (let i = p.length - 1; i >= 0; i--)
      for (let j = q.length - 1; j >= 0; j--)
        table[i * w + j] = p[i] === q[j] ? table[(i + 1) * w + j + 1]! + 1 : Math.max(table[(i + 1) * w + j]!, table[i * w + j + 1]!);
    let i = 0;
    let j = 0;
    while (i < p.length || j < q.length) {
      if (i < p.length && j < q.length && p[i] === q[j]) {
        push("=", p[i]!);
        i++;
        j++;
      } else if (i < p.length && (j >= q.length || table[(i + 1) * w + j]! >= table[i * w + j + 1]!)) push("-", p[i++]!);
      else push("+", q[j++]!);
    }
  }
  push("=", x.slice(x.length - tail).join(""));
  return settle(parts);
}

function settle(parts: DiffPart[]): DiffPart[] {
  // Changes between two kept stretches, as one removal and one addition each.
  type Gap = { del: string; ins: string };
  const kept: string[] = [""];
  const gaps: Gap[] = [];
  for (const part of parts) {
    if (part.op === "=") {
      if (gaps.length === kept.length) kept.push(part.t);
      else kept[kept.length - 1] += part.t;
    } else {
      if (gaps.length < kept.length) gaps.push({ del: "", ins: "" });
      gaps.at(-1)![part.op === "-" ? "del" : "ins"] += part.t;
    }
  }
  if (gaps.length === kept.length) kept.push("");
  for (let i = 1; i < kept.length - 1; ) {
    const n = words(kept[i]!);
    const l = gaps[i - 1]!;
    const r = gaps[i]!;
    const around = Math.min(words(l.ins) + words(l.del), words(r.ins) + words(r.del));
    if (n === 0 ? words(l.ins + l.del) > 0 && words(r.ins + r.del) > 0 : n === 1 && around >= 3) {
      gaps.splice(i - 1, 2, { del: l.del + kept[i]! + r.del, ins: l.ins + kept[i]! + r.ins });
      kept.splice(i, 1);
      if (i > 1) i--;
    } else i++;
  }
  const out: DiffPart[] = [];
  kept.forEach((t, i) => {
    if (t) out.push({ op: "=", t });
    const g = gaps[i];
    if (g?.del) out.push({ op: "-", t: g.del });
    if (g?.ins) out.push({ op: "+", t: g.ins });
  });
  return out;
}

/** New text for a block: words that were there keep their author, new ones are `by`. Formatting alone changes no author. */
export function reattribute(old: readonly WriteRun[], next: readonly Piece[], by: WriteAuthor, step?: string): WriteRun[] {
  const owner: WriteRun[] = [];
  for (const r of old) for (let i = 0; i < r.t.length; i++) owner.push(r);
  const fresh: WriteRun = { t: "", by, ...(step ? { s: step } : {}) };
  const who: WriteRun[] = [];
  let at = 0;
  for (const part of diffWords(textOf(old), textOf(next))) {
    if (part.op === "-") at += part.t.length;
    else for (let i = 0; i < part.t.length; i++) who.push(part.op === "=" ? owner[at++]! : fresh);
  }
  const out: WriteRun[] = [];
  let n = 0;
  for (const piece of next) for (const c of piece.t.split("")) {
    const w = who[n++]!;
    out.push({ t: c, by: w.by, s: w.s, f: piece.f, href: piece.href });
  }
  return joinRuns(out);
}

// ---------------------------------------------------------------------------------------------
// Steps
// ---------------------------------------------------------------------------------------------

const look = (b: WriteBlock): string => JSON.stringify([b.k, b.d ?? 0, joinRuns(b.runs.map((r) => ({ t: r.t, by: "you" as const, f: r.f, href: r.href })))]);
/** The same words, formatting and kind; who wrote them is not compared. */
export const sameBlock = (a: WriteBlock | null | undefined, b: WriteBlock | null | undefined): boolean => a === b || (!!a && !!b && look(a) === look(b));

const byId = (blocks: readonly WriteBlock[]): Map<string, WriteBlock> => new Map(blocks.map((b) => [b.id, b]));

const shared = (a: readonly string[], b: readonly string[]): string => {
  const has = new Set(b);
  return a.filter((id) => has.has(id)).join(" ");
};
const moved = (a: readonly string[], b: readonly string[]): boolean => shared(a, b) !== shared(b, a);

export function diffBlocks(prev: readonly WriteBlock[], next: readonly WriteBlock[]): { order: string[]; changes: WriteChange[]; empty: boolean } {
  const was = byId(prev);
  const is = byId(next);
  const order = prev.map((b) => b.id);
  const changes: WriteChange[] = [];
  for (const b of next) {
    const before = was.get(b.id) ?? null;
    if (!sameBlock(before, b)) changes.push({ id: b.id, before, after: b });
  }
  for (const b of prev) if (!is.has(b.id)) changes.push({ id: b.id, before: b, after: null });
  return { order, changes, empty: !changes.length && !moved(order, next.map((b) => b.id)) };
}

/** The draft as it was before a step, given the draft just after it. */
export function undoStep(blocks: readonly WriteBlock[], step: Pick<WriteStep, "order" | "changes">): WriteBlock[] {
  const now = byId(blocks);
  const changed = new Map(step.changes.map((c) => [c.id, c]));
  return step.order.map((id) => changed.get(id)?.before ?? now.get(id)).filter((b): b is WriteBlock => !!b);
}

/** The draft just after steps[index] (-1: before the first), given the draft after the last step. */
export function blocksAfter(blocks: readonly WriteBlock[], steps: readonly WriteStep[], index: number): WriteBlock[] {
  let out = [...blocks];
  for (let i = steps.length - 1; i > index; i--) out = undoStep(out, steps[i]!);
  return out;
}

/**
 * Two sets of changes to the same draft, put together block by block. Where both changed one block, `mine`
 * stands and its id is listed in `clashes`; a block one side changed is never lost to the other's removal.
 */
export function mergeBlocks(base: readonly WriteBlock[], mine: readonly WriteBlock[], theirs: readonly WriteBlock[]): { blocks: WriteBlock[]; clashes: string[] } {
  const B = byId(base);
  const M = byId(mine);
  const T = byId(theirs);
  const clashes: string[] = [];
  const pick = (id: string): WriteBlock | null => {
    const [b, m, t] = [B.get(id), M.get(id), T.get(id)];
    if (!b) return m ?? t ?? null;
    const mineChanged = !sameBlock(b, m);
    const theirsChanged = !sameBlock(b, t);
    if (mineChanged && theirsChanged && !sameBlock(m, t)) {
      clashes.push(id);
      return m ?? t ?? null;
    }
    if (mineChanged) return m ?? null;
    // Unchanged here: theirs, with a lock set on either side.
    return t && m && !theirsChanged ? m : (t ?? null);
  };
  const iMoved = moved(base.map((b) => b.id), mine.map((b) => b.id));
  const [first, second] = iMoved ? [mine, theirs] : [theirs, mine];
  const order = first.map((b) => b.id);
  const placed = new Set(order);
  let prev: string | null = null;
  for (const b of second) {
    if (!placed.has(b.id)) {
      order.splice(prev === null ? 0 : order.indexOf(prev) + 1, 0, b.id);
      placed.add(b.id);
    }
    prev = b.id;
  }
  return { blocks: order.map(pick).filter((b): b is WriteBlock => !!b), clashes };
}

/** Steps this browser made on a draft that has since been saved elsewhere, made again on top of it. */
export function rebaseSteps(mine: readonly WriteBlock[], steps: readonly WriteStep[], theirs: readonly WriteBlock[], lastSeq: number): { blocks: WriteBlock[]; steps: WriteStep[]; clashes: string[] } {
  const states = [[...mine]];
  for (let i = steps.length - 1; i >= 0; i--) states.unshift(undoStep(states[0]!, steps[i]!));
  let now = [...theirs];
  const clashes = new Set<string>();
  const out = steps.map((step, i) => {
    const merged = mergeBlocks(states[i]!, states[i + 1]!, now);
    merged.clashes.forEach((id) => clashes.add(id));
    const { order, changes } = diffBlocks(now, merged.blocks);
    now = merged.blocks;
    return { ...step, seq: lastSeq + 1 + i, order, changes: carryNotes(step.changes, changes) };
  });
  return { blocks: now, steps: out, clashes: [...clashes] };
}

function carryNotes(from: readonly WriteChange[], to: WriteChange[]): WriteChange[] {
  const old = new Map(from.map((c) => [c.id, c]));
  return to.map((c) => {
    const { why, asked, note, kept } = old.get(c.id) ?? {};
    return { ...c, ...(why ? { why } : {}), ...(asked !== undefined ? { asked } : {}), ...(note ? { note } : {}), ...(kept ? { kept } : {}) };
  });
}

// ---------------------------------------------------------------------------------------------
// What an assistant may do
// ---------------------------------------------------------------------------------------------

export type WriteOp =
  | { op: "replace"; id: string; text: string; why?: string }
  | { op: "insert"; after: string; text: string; why?: string }
  | { op: "delete"; id: string; why?: string };
export interface OpResult {
  ok: boolean;
  message: string;
}

/** A short print of a block's text, so that an edit made from an old reading of it is refused. */
export function blockPrint(b: WriteBlock): string {
  let h = 2166136261;
  for (const c of look(b)) h = Math.imul(h ^ c.codePointAt(0)!, 16777619);
  return (h >>> 0).toString(36).slice(-4).padStart(4, "0");
}

/** The draft as an assistant reads it: one block a line, its id in brackets. With `prints`, `id~print`. */
export function draftForAssistant(blocks: readonly WriteBlock[], opts: { prints?: boolean } = {}): string {
  const numbers = listNumbers(blocks);
  return blocks
    .filter((b) => !isBlank(b))
    .map((b) => `[${b.id}${opts.prints ? `~${blockPrint(b)}` : ""}]${b.locked ? " (locked)" : ""} ${blockMarkdown(b, numbers.get(b.id))}`)
    .join("\n");
}

/** Applies an assistant's edits. A refused one changes nothing and says why; the rest still apply. */
export function applyOps(
  blocks: readonly WriteBlock[],
  ops: readonly WriteOp[],
  opts: { step: string; canDelete?: boolean; needPrints?: boolean; newId?: () => string }
): { blocks: WriteBlock[]; results: OpResult[]; why: Map<string, string> } {
  const out = [...blocks];
  const why = new Map<string, string>();
  const no = (message: string): OpResult => ({ ok: false, message });
  const touched = new Set<string>();
  const find = (ref: unknown): number | OpResult => {
    const [id, print] = String(ref ?? "").replace(/^\[|\]$/g, "").split("~");
    const at = out.findIndex((b) => b.id === id);
    if (at < 0) return no(`There is no block ${id}.`);
    // Checked against the block as it was read, so two edits of one block in a row are fine.
    if (opts.needPrints && !touched.has(id!)) {
      if (!print) return no(`Give block ${id} with its print, as shown: ${id}~xxxx.`);
      if (print !== blockPrint(out[at]!)) return no(`Block ${id} has changed since you read it. Read the draft again.`);
    }
    return at;
  };
  const results = ops.map((op): OpResult => {
    const reason = typeof op.why === "string" ? op.why.trim().slice(0, 400) : "";
    if (op.op === "insert") {
      const start = op.after === "start";
      const at = start ? -1 : op.after === "end" ? out.length - 1 : find(op.after);
      if (typeof at !== "number") return at;
      const fresh = fromMarkdown(String(op.text ?? ""), "ai", { step: opts.step, newId: opts.newId });
      if (!fresh.length) return no("There is no text to insert.");
      out.splice(at + 1, 0, ...fresh);
      for (const b of fresh) {
        touched.add(b.id);
        if (reason) why.set(b.id, reason);
      }
      return { ok: true, message: `Inserted as ${fresh.map((b) => b.id).join(", ")}.` };
    }
    if (op.op !== "replace" && op.op !== "delete") return no("An edit is replace, insert or delete.");
    const at = find(op.id);
    if (typeof at !== "number") return at;
    const old = out[at]!;
    if (old.locked) return no(`Block ${old.id} is locked by the writer. Leave it as it is.`);
    if (op.op === "delete") {
      if (opts.canDelete === false) return no("The writer has turned removing text off. Say in your reply what you would remove and why.");
      out.splice(at, 1);
      if (reason) why.set(old.id, reason);
      return { ok: true, message: `Removed ${old.id}.` };
    }
    const [head, ...rest] = fromMarkdown(String(op.text ?? "").replace(/^\[[a-z0-9~]+\]\s*(?:\(locked\)\s*)?(?=\S)/, ""), "ai", { step: opts.step, newId: opts.newId });
    if (!head) return no("The new text is empty. To remove a block, delete it.");
    const next: WriteBlock = { ...head, id: old.id, runs: reattribute(old.runs, head.runs, "ai", opts.step) };
    out.splice(at, 1, next, ...rest);
    for (const b of [next, ...rest]) {
      touched.add(b.id);
      if (reason) why.set(b.id, reason);
    }
    return { ok: true, message: rest.length ? `Replaced ${old.id}; the rest is ${rest.map((b) => b.id).join(", ")}.` : `Replaced ${old.id}.` };
  });
  return { blocks: out, results, why };
}

// ---------------------------------------------------------------------------------------------
// What is shown
// ---------------------------------------------------------------------------------------------

export interface WriteShare {
  you: number;
  ai: number;
  src: number;
  words: number;
}

/** Letters by each author, spaces left out, and the number of words. */
export function shareOf(blocks: readonly WriteBlock[]): WriteShare {
  const out: WriteShare = { you: 0, ai: 0, src: 0, words: 0 };
  for (const b of blocks) {
    out.words += words(blockText(b));
    for (const r of b.runs) out[r.by] += r.t.replace(/\s+/g, "").length;
  }
  return out;
}

/** Whole percentages that add up to 100 (or are all 0). */
export function percents(s: WriteShare): { you: number; ai: number; src: number } {
  const total = s.you + s.ai + s.src;
  if (!total) return { you: 0, ai: 0, src: 0 };
  const keys = ["you", "ai", "src"] as const;
  const exact = keys.map((k) => (s[k] / total) * 100);
  const out = exact.map(Math.floor);
  const left = 100 - out.reduce((a, b) => a + b, 0);
  const order = [0, 1, 2].sort((a, b) => exact[b]! - out[b]! - (exact[a]! - out[a]!));
  for (let i = 0; i < left; i++) out[order[i]!]!++;
  return { you: out[0]!, ai: out[1]!, src: out[2]! };
}

export interface ChangeRef {
  step: WriteStep;
  change: WriteChange;
}
export interface ChangedMark {
  id: string;
  /** both: the line has words of the owner's as well as the assistant's work. */
  who: "ai" | "both";
  before: WriteBlock | null;
  refs: ChangeRef[];
  /** The owner changed the block after the assistant did. */
  thenYou: boolean;
  unasked: boolean;
  kept: boolean;
}
export interface RemovedMark {
  key: string;
  /** The block the removed text followed; null at the start. */
  after: string | null;
  step: WriteStep;
  blocks: WriteBlock[];
  unasked: boolean;
}

/** Where an assistant changed a block that is still there, and where it took text out. */
export function assistantMarks(blocks: readonly WriteBlock[], steps: readonly WriteStep[]): { changed: ChangedMark[]; removed: RemovedMark[] } {
  const now = byId(blocks);
  const refs = new Map<string, ChangeRef[]>();
  const lastOwn = new Map<string, number>();
  const removed: RemovedMark[] = [];
  const shown = new Set<string>();
  for (const step of [...steps].reverse()) {
    if (step.by !== "ai") {
      for (const c of step.changes) if (!lastOwn.has(c.id)) lastOwn.set(c.id, step.seq);
      continue;
    }
    const gone = new Map<string, WriteChange>();
    for (const c of step.changes) {
      if (c.after && now.has(c.id)) refs.set(c.id, [{ step, change: c }, ...(refs.get(c.id) ?? [])]);
      else if (!c.after && c.before && !now.has(c.id) && !c.kept && !shown.has(c.id) && !isBlank(c.before)) gone.set(c.id, c);
    }
    let anchor: string | null = null;
    let open: RemovedMark | null = null;
    for (const id of step.order) {
      const c = gone.get(id);
      if (c) {
        shown.add(id);
        if (!open) removed.push((open = { key: `${step.id}:${id}`, after: anchor, step, blocks: [], unasked: false }));
        open.blocks.push(c.before!);
        open.unasked ||= c.asked === false;
      } else if (now.has(id)) {
        anchor = id;
        open = null;
      }
    }
  }
  const changed: ChangedMark[] = [];
  for (const b of blocks) {
    const all = refs.get(b.id);
    if (!all) continue;
    const open = all.filter((r) => !r.change.kept);
    const before = (open[0] ?? all[0]!).change.before;
    const ai = b.runs.some((r) => r.by === "ai" && r.t.trim());
    // Taken back, or written over until none of the assistant's words are left.
    if (sameBlock(before, b) || (!before && !ai)) continue;
    changed.push({
      id: b.id,
      who: b.runs.some((r) => r.by === "you" && r.t.trim()) ? "both" : "ai",
      before,
      refs: open.length ? open : all,
      thenYou: (lastOwn.get(b.id) ?? -1) > all.at(-1)!.step.seq,
      unasked: open.some((r) => r.change.asked === false),
      kept: !open.length,
    });
  }
  return { changed, removed };
}

/** Puts removed blocks back where they were, by their own authors. */
export function restoreRemoved(blocks: readonly WriteBlock[], mark: Pick<RemovedMark, "after" | "blocks">): WriteBlock[] {
  const here = new Set(blocks.map((b) => b.id));
  const out = [...blocks];
  const at = mark.after === null ? 0 : out.findIndex((b) => b.id === mark.after) + 1;
  out.splice(at, 0, ...mark.blocks.filter((b) => !here.has(b.id)));
  return out;
}

/** A block as it was before the assistant changed it; a block the assistant added goes. */
export function revertChanged(blocks: readonly WriteBlock[], mark: Pick<ChangedMark, "id" | "before">): WriteBlock[] {
  return blocks.flatMap((b) => (b.id !== mark.id ? [b] : mark.before ? [{ ...mark.before, ...(b.locked ? { locked: true } : {}) }] : []));
}

/** Words a step added and removed. */
export function stepSize(step: Pick<WriteStep, "changes">): { added: number; removed: number } {
  let added = 0;
  let removed = 0;
  for (const c of step.changes)
    for (const part of diffWords(blockText(c.before), blockText(c.after))) {
      if (part.op === "+") added += words(part.t);
      else if (part.op === "-") removed += words(part.t);
    }
  return { added, removed };
}

// ---------------------------------------------------------------------------------------------
// Storage: the same rows for /api/write and `lit write`
// ---------------------------------------------------------------------------------------------

export const WRITE_TABLES = [
  `CREATE TABLE IF NOT EXISTS write_docs (
  id TEXT PRIMARY KEY,
  title TEXT NOT NULL,
  blocks TEXT NOT NULL,
  settings TEXT NOT NULL,
  share TEXT NOT NULL,
  rev INTEGER NOT NULL,
  save_id TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  removed_at TEXT
)`,
  `CREATE TABLE IF NOT EXISTS write_steps (
  doc_id TEXT NOT NULL,
  id TEXT NOT NULL,
  seq INTEGER NOT NULL,
  author TEXT NOT NULL,
  at TEXT NOT NULL,
  data TEXT NOT NULL,
  PRIMARY KEY (doc_id, id)
)`,
];

/**
 * Saves a draft and its new or changed steps in one transaction. The draft is written only while it is
 * still at `baseRev` (0: it does not exist yet), and the steps only if the draft was: the first
 * statement's affected rows say whether the save landed.
 */
export function saveStatements(doc: WriteDoc, baseRev: number, steps: readonly WriteStep[], now: string, saveId: string): { sql: string; args: Array<string | number | null> }[] {
  const row = [doc.title, JSON.stringify(doc.blocks), JSON.stringify(doc.settings), JSON.stringify(shareOf(doc.blocks))];
  return [
    baseRev === 0
      ? {
          sql: `INSERT INTO write_docs (id, title, blocks, settings, share, rev, save_id, created_at, updated_at) VALUES (?, ?, ?, ?, ?, 1, ?, ?, ?) ON CONFLICT(id) DO NOTHING`,
          args: [doc.id, ...row, saveId, now, now],
        }
      : {
          sql: `UPDATE write_docs SET title = ?, blocks = ?, settings = ?, share = ?, rev = rev + 1, save_id = ?, updated_at = ? WHERE id = ? AND rev = ? AND removed_at IS NULL`,
          args: [...row, saveId, now, doc.id, baseRev],
        },
    ...steps.map((s) => ({
      sql: `INSERT INTO write_steps (doc_id, id, seq, author, at, data)
            SELECT ?, ?, ?, ?, ?, ? WHERE EXISTS (SELECT 1 FROM write_docs WHERE id = ? AND save_id = ?)
            ON CONFLICT(doc_id, id) DO UPDATE SET seq = excluded.seq, author = excluded.author, at = excluded.at, data = excluded.data`,
      args: [doc.id, s.id, s.seq, s.by, s.at, JSON.stringify(s), doc.id, saveId],
    })),
  ];
}

// --- checking what arrives ---

const isObj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);
const str = (v: unknown, max: number): string | undefined => (typeof v === "string" && v ? v.slice(0, max) : undefined);
const AUTHORS = new Set(["you", "ai", "src"]);

function cleanBlock(raw: unknown): WriteBlock | null {
  if (!isObj(raw) || typeof raw.id !== "string" || !WRITE_ID.test(raw.id) || !WRITE_KINDS.includes(raw.k as WriteKind) || !Array.isArray(raw.runs)) return null;
  const runs: WriteRun[] = [];
  for (const r of raw.runs) {
    if (!isObj(r) || typeof r.t !== "string" || !AUTHORS.has(r.by as string)) return null;
    runs.push({
      t: r.t,
      by: r.by as WriteAuthor,
      ...(typeof r.s === "string" && WRITE_ID.test(r.s) ? { s: r.s } : {}),
      ...(typeof r.f === "string" && /^b?c?i?s?u?$/.test(r.f) ? { f: r.f } : {}),
      ...(typeof r.href === "string" && safeHref(r.href) ? { href: r.href.slice(0, 2000) } : {}),
    });
  }
  const d = Number(raw.d);
  return { id: raw.id, k: raw.k as WriteKind, ...(Number.isInteger(d) && d > 0 && d < 9 ? { d } : {}), runs: joinRuns(runs), ...(raw.locked === true ? { locked: true } : {}) };
}

/** The blocks of a draft, or null when they are not ones this code could have written. */
export function cleanBlocks(raw: unknown): WriteBlock[] | null {
  if (!Array.isArray(raw) || raw.length > WRITE_LIMITS.blocks) return null;
  const out = raw.map(cleanBlock);
  if (out.some((b) => !b)) return null;
  const blocks = out as WriteBlock[];
  if (new Set(blocks.map((b) => b.id)).size !== blocks.length) return null;
  return blocks.reduce((n, b) => n + blockText(b).length, 0) > WRITE_LIMITS.chars ? null : blocks;
}

export function cleanStep(raw: unknown): WriteStep | null {
  if (!isObj(raw) || typeof raw.id !== "string" || !WRITE_ID.test(raw.id) || !AUTHORS.has(raw.by as string)) return null;
  if (!Number.isInteger(raw.seq) || (raw.seq as number) < 1 || typeof raw.at !== "string" || Number.isNaN(Date.parse(raw.at))) return null;
  if (!Array.isArray(raw.order) || raw.order.length > WRITE_LIMITS.blocks || !raw.order.every((id) => typeof id === "string" && WRITE_ID.test(id))) return null;
  if (!Array.isArray(raw.changes) || raw.changes.length > WRITE_LIMITS.changes) return null;
  const changes: WriteChange[] = [];
  for (const c of raw.changes) {
    if (!isObj(c) || typeof c.id !== "string") return null;
    const before = c.before === null ? null : cleanBlock(c.before);
    const after = c.after === null ? null : cleanBlock(c.after);
    if ((c.before !== null && !before) || (c.after !== null && !after) || (!before && !after) || (before ?? after)!.id !== c.id) return null;
    const why = str(c.why, 400);
    const note = str(c.note, 600);
    changes.push({ id: c.id, before, after, ...(why ? { why } : {}), ...(typeof c.asked === "boolean" ? { asked: c.asked } : {}), ...(note ? { note } : {}), ...(c.kept === true ? { kept: true } : {}) });
  }
  const until = str(raw.until, 40);
  const request = str(raw.request, WRITE_LIMITS.request);
  const about = str(raw.about, 2000);
  const reply = str(raw.reply, 20_000);
  const model = str(raw.model, 120);
  const log = Array.isArray(raw.log) ? raw.log.filter((l): l is string => typeof l === "string").slice(0, 200).map((l) => l.slice(0, 300)) : [];
  const flags = Array.isArray(raw.flags) ? cleanFlags(raw.flags) : [];
  return {
    id: raw.id,
    seq: raw.seq as number,
    by: raw.by as WriteAuthor,
    at: raw.at,
    order: raw.order as string[],
    changes,
    ...(until ? { until } : {}),
    ...(request ? { request } : {}),
    ...(about ? { about } : {}),
    ...(reply ? { reply } : {}),
    ...(model ? { model } : {}),
    ...(raw.via === "app" || raw.via === "cli" ? { via: raw.via } : {}),
    ...(log.length ? { log } : {}),
    ...(typeof raw.seconds === "number" && raw.seconds >= 0 ? { seconds: Math.round(raw.seconds) } : {}),
    ...(flags.length ? { flags } : {}),
    ...(raw.checked === true ? { checked: true } : {}),
  };
}

/** At most three: more would raise the cost of checking that the flags are meant to lower. */
export const MAX_FLAGS = 3;
function cleanFlags(raw: unknown[]): WriteFlag[] {
  return raw
    .filter(isObj)
    .map((f) => ({
      title: str(f.title, 120) ?? "",
      detail: str(f.detail, 600) ?? "",
      why: str(f.why, 600) ?? "",
      ids: Array.isArray(f.ids) ? f.ids.filter((id): id is string => typeof id === "string").slice(0, 50) : [],
      ...(f.done === "resolved" || f.done === "restored" ? { done: f.done as WriteFlag["done"] } : {}),
    }))
    .filter((f) => f.title)
    .slice(0, MAX_FLAGS);
}

export function cleanSettings(raw: unknown): WriteSettings {
  return { canDelete: !isObj(raw) || raw.canDelete !== false };
}

/** What a second reader said of a step, laid onto it. Changes it did not mention stay unchecked. */
export function applyCheck(step: WriteStep, raw: unknown): WriteStep {
  if (!isObj(raw)) return step;
  const said = new Map((Array.isArray(raw.changes) ? raw.changes : []).filter(isObj).map((c) => [String(c.id), c]));
  const ids = new Set(step.changes.map((c) => c.id));
  const flags = cleanFlags(Array.isArray(raw.flags) ? raw.flags : [])
    .map((f) => ({ ...f, ids: f.ids.filter((id) => ids.has(id)) }))
    .filter((f) => f.ids.length);
  const { flags: _old, ...rest } = step;
  return {
    ...rest,
    checked: true,
    changes: step.changes.map((c) => {
      const s = said.get(c.id);
      if (!s || typeof s.asked !== "boolean") return c;
      const note = str(s.note, 600);
      return { ...c, asked: s.asked, ...(note ? { note } : {}) };
    }),
    ...(flags.length ? { flags } : {}),
  };
}
