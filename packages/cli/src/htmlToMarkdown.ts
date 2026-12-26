// A small, dependency free HTML to Markdown converter for Zotero notes.
//
// Zotero stores a note as a fragment of HTML produced by its own note editor, so the tag set is small:
// p, br, h1-h6, strong/b, em/i, u, s/del, sup, sub, a, ul/ol/li, blockquote, pre/code, span (highlights
// and citations), img, hr, table. The output is deterministic: the same HTML always gives the same
// Markdown, which `lit notes render` relies on for byte-identical files.

export interface HtmlNode {
  tag: string; // "#text" for text nodes, "#root" for the root
  attrs: Record<string, string>;
  children: HtmlNode[];
  text?: string;
}

const VOID = new Set(["br", "img", "hr", "meta", "link", "input", "col", "wbr"]);
const BLOCK = new Set(["p", "div", "h1", "h2", "h3", "h4", "h5", "h6", "ul", "ol", "li", "blockquote", "pre", "table", "tr", "hr"]);

const NAMED: Record<string, string> = {
  amp: "&",
  lt: "<",
  gt: ">",
  quot: '"',
  apos: "'",
  nbsp: " ",
  ndash: "-",
  mdash: "-",
  hellip: "...",
  lsquo: "‘",
  rsquo: "’",
  ldquo: "“",
  rdquo: "”",
};

export function decodeEntities(s: string): string {
  return s.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (m, e: string) => {
    if (e[0] === "#") {
      const code = e[1] === "x" || e[1] === "X" ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
      return Number.isFinite(code) && code > 0 ? String.fromCodePoint(code) : m;
    }
    return NAMED[e.toLowerCase()] ?? m;
  });
}

function parseAttrs(src: string): Record<string, string> {
  const attrs: Record<string, string> = {};
  const re = /([^\s=/]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+)))?/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(src))) attrs[m[1].toLowerCase()] = decodeEntities(m[2] ?? m[3] ?? m[4] ?? "");
  return attrs;
}

/** Parse an HTML fragment into a tree. Tolerant: unknown end tags are ignored, open tags are closed at the end. */
export function parseHtml(html: string): HtmlNode {
  const root: HtmlNode = { tag: "#root", attrs: {}, children: [] };
  const stack: HtmlNode[] = [root];
  const re = /<!--[\s\S]*?-->|<\/?([a-zA-Z][a-zA-Z0-9]*)([^>]*)>|[^<]+|</g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(html))) {
    const tok = m[0];
    const top = stack[stack.length - 1];
    if (tok.startsWith("<!--")) continue;
    if (m[1]) {
      const tag = m[1].toLowerCase();
      if (tok.startsWith("</")) {
        const idx = stack.map((n) => n.tag).lastIndexOf(tag);
        if (idx > 0) stack.length = idx;
        continue;
      }
      // A new <p> or <li> closes an open one of the same kind (HTML's implied end tags).
      if ((tag === "p" || tag === "li") && top.tag === tag) stack.pop();
      const node: HtmlNode = { tag, attrs: parseAttrs(m[2] ?? ""), children: [] };
      stack[stack.length - 1].children.push(node);
      if (!VOID.has(tag) && !/\/\s*$/.test(m[2] ?? "")) stack.push(node);
      continue;
    }
    top.children.push({ tag: "#text", attrs: {}, children: [], text: decodeEntities(tok) });
  }
  return root;
}

export function textContent(n: HtmlNode): string {
  if (n.tag === "#text") return n.text ?? "";
  if (n.tag === "br") return "\n";
  return n.children.map(textContent).join("");
}

const escapeInline = (s: string): string => s.replace(/([\\`*_[\]])/g, "\\$1");

/** What the caller wants beyond the plain conversion: `underline` keeps <u>, which Markdown has no mark for. */
export interface MarkdownOptions {
  underline?: boolean;
}

function inline(nodes: HtmlNode[], o: MarkdownOptions): string {
  let out = "";
  for (const n of nodes) {
    if (n.tag === "#text") {
      out += escapeInline((n.text ?? "").replace(/\s+/g, " "));
      continue;
    }
    const inner = () => inline(n.children, o);
    switch (n.tag) {
      case "br":
        out += "  \n";
        break;
      case "strong":
      case "b": {
        const t = inner().trim();
        if (t) out += `**${t}**`;
        break;
      }
      case "em":
      case "i": {
        const t = inner().trim();
        if (t) out += `*${t}*`;
        break;
      }
      case "s":
      case "del":
      case "strike": {
        const t = inner().trim();
        if (t) out += `~~${t}~~`;
        break;
      }
      case "code":
        out += "`" + textContent(n).replace(/`/g, "'") + "`";
        break;
      case "sup":
        out += `^${inner()}^`;
        break;
      case "sub":
        out += `~${inner()}~`;
        break;
      case "a": {
        const t = inner().trim();
        const href = n.attrs.href ?? "";
        out += href && /^(https?:|mailto:|zotero:)/i.test(href) ? `[${t || href}](${href.replace(/\)/g, "%29")})` : t;
        break;
      }
      case "img":
        out += n.attrs.alt ? `[image: ${escapeInline(n.attrs.alt)}]` : "[image]";
        break;
      case "u": {
        const t = inner().trim();
        out += o.underline && t ? `<u>${t}</u>` : inner();
        break;
      }
      default:
        // span (highlight, citation, underline), u, font, and anything unknown: keep the text.
        out += inner();
    }
  }
  return out;
}

function hasBlockChild(n: HtmlNode): boolean {
  return n.children.some((c) => BLOCK.has(c.tag));
}

function blocks(nodes: HtmlNode[], o: MarkdownOptions, listDepth = 0): string[] {
  const out: string[] = [];
  let pendingInline: HtmlNode[] = [];
  const flush = () => {
    const t = inline(pendingInline, o).trim();
    if (t) out.push(t);
    pendingInline = [];
  };
  for (const n of nodes) {
    if (!BLOCK.has(n.tag)) {
      pendingInline.push(n);
      continue;
    }
    flush();
    switch (n.tag) {
      case "h1":
      case "h2":
      case "h3":
      case "h4":
      case "h5":
      case "h6": {
        const t = inline(n.children, o).replace(/\s*\n\s*/g, " ").trim();
        if (t) out.push(`${"#".repeat(Number(n.tag[1]))} ${t}`);
        break;
      }
      case "p":
      case "div":
        if (hasBlockChild(n)) out.push(...blocks(n.children, o, listDepth));
        else {
          const t = inline(n.children, o).trim();
          if (t) out.push(t);
        }
        break;
      case "blockquote": {
        const inner = blocks(n.children, o, listDepth).join("\n\n");
        if (inner) out.push(inner.split("\n").map((l) => (l ? `> ${l}` : ">")).join("\n"));
        break;
      }
      case "pre":
        out.push("```\n" + textContent(n).replace(/\n+$/, "") + "\n```");
        break;
      case "hr":
        out.push("---");
        break;
      case "ul":
      case "ol": {
        const lines: string[] = [];
        let i = 1;
        for (const li of n.children) {
          if (li.tag !== "li") continue;
          const bullet = n.tag === "ol" ? `${i++}.` : "-";
          const inlineKids = li.children.filter((c) => !(c.tag === "ul" || c.tag === "ol"));
          const nested = li.children.filter((c) => c.tag === "ul" || c.tag === "ol");
          const body = blocks(inlineKids, o, listDepth + 1).join(" ").replace(/\n+/g, " ").trim();
          lines.push(`${"  ".repeat(listDepth)}${bullet} ${body}`);
          for (const sub of nested) lines.push(...blocks([sub], o, listDepth + 1));
        }
        if (lines.length) out.push(lines.join("\n"));
        break;
      }
      case "li": {
        const t = blocks(n.children, o, listDepth).join(" ").trim();
        if (t) out.push(`- ${t}`);
        break;
      }
      case "table": {
        const rows: string[][] = [];
        const walk = (x: HtmlNode) => {
          if (x.tag === "tr") rows.push(x.children.filter((c) => c.tag === "td" || c.tag === "th").map((c) => inline(c.children, o).replace(/\|/g, "\\|").trim()));
          else x.children.forEach(walk);
        };
        walk(n);
        if (rows.length) {
          const width = Math.max(...rows.map((r) => r.length));
          const pad = (r: string[]) => `| ${[...r, ...Array(width - r.length).fill("")].join(" | ")} |`;
          out.push([pad(rows[0]), `|${" --- |".repeat(width)}`, ...rows.slice(1).map(pad)].join("\n"));
        }
        break;
      }
      case "tr":
        out.push(inline(n.children, o).trim());
        break;
    }
  }
  flush();
  return out.filter((b) => b.length > 0);
}

/** Convert a Zotero note's HTML to Markdown. */
export function htmlToMarkdown(html: string, options: MarkdownOptions = {}): string {
  const tree = parseHtml(html ?? "");
  return blocks(tree.children, options)
    .join("\n\n")
    .replace(/[ \t]+$/gm, (m) => (m === "  " ? m : ""))
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}
