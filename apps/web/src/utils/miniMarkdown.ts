// A small, safe Markdown reader for short notes such as the thesis idea: paragraphs, headings,
// numbered and bulleted lists, **bold**, *italic* and `code`. It returns plain data that React
// renders as elements, so no HTML from the text ever reaches the page.

export type Inline =
  | { kind: "text"; text: string }
  | { kind: "code"; text: string }
  | { kind: "strong"; children: Inline[] }
  | { kind: "em"; children: Inline[] };

export type Block =
  | { kind: "heading"; level: number; children: Inline[] }
  | { kind: "paragraph"; lines: Inline[][] }
  | { kind: "list"; ordered: boolean; start: number; items: Inline[][] };

const INLINE = /(`[^`\n]+`|\*\*(?:[^*]|\*(?!\*))+?\*\*|\*[^*\n]+\*|_[^_\n]+_)/;

export function parseInline(text: string): Inline[] {
  const out: Inline[] = [];
  let rest = text;
  while (rest) {
    const m = INLINE.exec(rest);
    if (!m) {
      out.push({ kind: "text", text: rest });
      break;
    }
    if (m.index > 0) out.push({ kind: "text", text: rest.slice(0, m.index) });
    const token = m[0];
    if (token.startsWith("`")) out.push({ kind: "code", text: token.slice(1, -1) });
    else if (token.startsWith("**")) out.push({ kind: "strong", children: parseInline(token.slice(2, -2)) });
    else out.push({ kind: "em", children: parseInline(token.slice(1, -1)) });
    rest = rest.slice(m.index + token.length);
  }
  return out;
}

const HEADING = /^(#{1,4})\s+(.*)$/;
const ORDERED = /^\s*(\d+)[.)]\s+(.*)$/;
const BULLET = /^\s*[-*+]\s+(.*)$/;

export function parseBlocks(markdown: string): Block[] {
  const blocks: Block[] = [];
  let paragraph: Inline[][] | null = null;
  let list: Extract<Block, { kind: "list" }> | null = null;
  const close = () => {
    if (paragraph) blocks.push({ kind: "paragraph", lines: paragraph });
    if (list) blocks.push(list);
    paragraph = null;
    list = null;
  };
  for (const raw of markdown.replace(/\r\n?/g, "\n").split("\n")) {
    const line = raw.replace(/^>\s?/, "").trimEnd();
    if (!line.trim()) {
      close();
      continue;
    }
    const heading = HEADING.exec(line);
    if (heading) {
      close();
      blocks.push({ kind: "heading", level: heading[1].length, children: parseInline(heading[2]) });
      continue;
    }
    const ordered = ORDERED.exec(line);
    const bullet = ordered ? null : BULLET.exec(line);
    if (ordered || bullet) {
      const isOrdered = Boolean(ordered);
      const current = list as Extract<Block, { kind: "list" }> | null;
      if (!current || current.ordered !== isOrdered) {
        close();
        list = { kind: "list", ordered: isOrdered, start: ordered ? Number(ordered[1]) : 1, items: [] };
      }
      list!.items.push(parseInline(ordered ? ordered[2] : bullet![1]));
      continue;
    }
    if (list) {
      // An indented line continues the last list item; anything else ends the list.
      const current = list as Extract<Block, { kind: "list" }>;
      if (/^\s+/.test(raw)) {
        current.items[current.items.length - 1].push({ kind: "text", text: " " }, ...parseInline(line.trim()));
        continue;
      }
      close();
    }
    if (!paragraph) paragraph = [];
    paragraph.push(parseInline(line));
  }
  close();
  return blocks;
}
