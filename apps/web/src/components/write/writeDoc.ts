// A draft's blocks as the editor's document, and back. Lists are nested in the editor and flat, with a
// depth, in the draft; a block's id and lock are attributes of its paragraph or heading.
import { joinRuns, writeId, type WriteBlock, type WriteKind, type WriteRun } from "@lit-workbench/core/write";

export interface DocNode {
  type: string;
  attrs?: Record<string, unknown>;
  content?: DocNode[];
  text?: string;
  marks?: { type: string; attrs?: Record<string, unknown> }[];
}

const MARK_OF: Record<string, string> = { b: "bold", c: "code", i: "italic", s: "strike", u: "underline" };
const LETTER_OF: Record<string, string> = Object.fromEntries(Object.entries(MARK_OF).map(([k, v]) => [v, k]));

function inline(runs: readonly WriteRun[]): DocNode[] {
  return runs.flatMap((r) => {
    const marks = [
      ...(r.by === "you" ? [] : [{ type: "author", attrs: { by: r.by, s: r.s ?? null } }]),
      ...[...(r.f ?? "")].map((l) => ({ type: MARK_OF[l]! })),
      ...(r.href ? [{ type: "link", attrs: { href: r.href } }] : []),
    ];
    return r.t.split("\n").flatMap((t, i): DocNode[] => [...(i ? [{ type: "hardBreak" }] : []), ...(t ? [{ type: "text", text: t, ...(marks.length ? { marks } : {}) }] : [])]);
  });
}

const isList = (k: WriteKind) => k === "ul" || k === "ol";

export function toDoc(blocks: readonly WriteBlock[]): DocNode {
  const attrs = (b: WriteBlock) => ({ bid: b.id, locked: !!b.locked });
  const para = (b: WriteBlock): DocNode => ({ type: "paragraph", attrs: attrs(b), content: inline(b.runs) });
  let at = 0;
  const lists = (depth: number): DocNode[] => {
    const out: DocNode[] = [];
    while (at < blocks.length && isList(blocks[at]!.k)) {
      const b = blocks[at]!;
      const d = b.d ?? 0;
      if (d < depth) break;
      const last = out.at(-1);
      if (d > depth && last) {
        last.content!.at(-1)!.content!.push(...lists(depth + 1));
        continue;
      }
      const type = b.k === "ul" ? "bulletList" : "orderedList";
      const item: DocNode = { type: "listItem", content: [para(b)] };
      if (last?.type === type) last.content!.push(item);
      else out.push({ type, content: [item] });
      at++;
    }
    return out;
  };
  const content: DocNode[] = [];
  while (at < blocks.length) {
    const b = blocks[at]!;
    if (isList(b.k)) {
      content.push(...lists(0));
      continue;
    }
    at++;
    if (b.k === "quote") {
      const last = content.at(-1);
      if (last?.type === "blockquote") last.content!.push(para(b));
      else content.push({ type: "blockquote", content: [para(b)] });
    } else if (b.k === "p") content.push(para(b));
    else content.push({ type: "heading", attrs: { ...attrs(b), level: Number(b.k[1]) }, content: inline(b.runs) });
  }
  return { type: "doc", content: content.length ? content : [{ type: "paragraph" }] };
}

export function fromDoc(doc: DocNode): WriteBlock[] {
  const out: WriteBlock[] = [];
  const add = (n: DocNode, k: WriteKind, d = 0) => {
    const runs: WriteRun[] = (n.content ?? []).map((c) => {
      const marks = c.marks ?? [];
      const author = marks.find((m) => m.type === "author")?.attrs;
      const href = marks.find((m) => m.type === "link")?.attrs?.href;
      const f = marks.map((m) => LETTER_OF[m.type] ?? "").sort().join("");
      return {
        t: c.type === "hardBreak" ? "\n" : (c.text ?? ""),
        by: author?.by === "ai" || author?.by === "src" ? author.by : "you",
        ...(author?.s ? { s: String(author.s) } : {}),
        ...(f ? { f } : {}),
        ...(typeof href === "string" && href ? { href } : {}),
      };
    });
    out.push({ id: String(n.attrs?.bid || writeId()), k, ...(d ? { d } : {}), runs: joinRuns(runs), ...(n.attrs?.locked ? { locked: true } : {}) });
  };
  const walk = (nodes: readonly DocNode[], k: WriteKind, d: number) => {
    for (const n of nodes) {
      if (n.type === "heading") add(n, `h${Math.min(3, Number(n.attrs?.level) || 1)}` as WriteKind);
      else if (n.type === "blockquote") walk(n.content ?? [], "quote", 0);
      else if (n.type === "bulletList" || n.type === "orderedList") {
        const kind = n.type === "bulletList" ? "ul" : "ol";
        for (const item of n.content ?? [])
          for (const c of item.content ?? []) {
            if (c.type === "paragraph") add(c, kind, d);
            else walk([c], kind, d + 1);
          }
      } else if (n.type === "paragraph") add(n, k, 0);
    }
  };
  walk(doc.content ?? [], "p", 0);
  // The empty line of an empty draft is not text.
  return out.length === 1 && !out[0]!.runs.length && out[0]!.k === "p" ? [] : out;
}
