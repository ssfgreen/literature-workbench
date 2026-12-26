// A small Markdown to HTML converter for the owner's notes, written by the viewer's notes editor
// (RichNotes: paragraphs, headings, bold, italic, strike, inline code, code blocks, links, bullet and
// numbered lists, task lists, block quotes, rules, and $...$ maths). Zotero notes are HTML, so a note
// copied to Zotero goes through this first. Everything is escaped: no raw HTML from the note survives.

const escapeHtml = (s: string): string => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

const SAFE_URL = /^(https?:|mailto:|zotero:|doi:)/i;

/** Inline Markdown: code, links, bold, italic, strike, sub and superscript. Maths is kept as written. */
export function inlineToHtml(text: string): string {
  // Code spans and links are cut out first, so their insides are not read as emphasis.
  const held: string[] = [];
  const hold = (html: string) => `\u0000${held.push(html) - 1}\u0000`;
  let s = text.replace(/`([^`]+)`/g, (_, code: string) => hold(`<code>${escapeHtml(code)}</code>`));
  // Link targets may hold balanced parentheses (Wikipedia's "Foo_(bar)").
  s = s.replace(/\[([^\]]+)\]\(((?:[^()\s]|\([^()\s]*\))+)\)/g, (whole, label: string, url: string) =>
    SAFE_URL.test(url) ? hold(`<a href="${escapeHtml(url)}">${inlineToHtml(label)}</a>`) : whole
  );
  // A backslash escape is a literal character: held, so it is neither emphasis nor left with its backslash.
  s = s.replace(/\\([\\`*_{}[\]()#+\-.!<>~|$&])/g, (_, ch: string) => hold(escapeHtml(ch)));
  s = escapeHtml(s);
  s = s.replace(/\*\*(?=\S)([\s\S]*?\S)\*\*/g, "<strong>$1</strong>").replace(/__(?=\S)([\s\S]*?\S)__/g, "<strong>$1</strong>");
  s = s.replace(/(^|[^*\w])\*(?=\S)([^*]*?\S)\*(?!\*)/g, "$1<em>$2</em>").replace(/(^|[^_\w])_(?=\S)([^_]*?\S)_(?![_\w])/g, "$1<em>$2</em>");
  // The notes editor writes underlining as <u>, which Markdown has no mark for.
  s = s.replace(/&lt;u&gt;([\s\S]*?)&lt;\/u&gt;/g, "<u>$1</u>");
  s = s.replace(/~~(?=\S)([\s\S]*?\S)~~/g, "<s>$1</s>");
  return s.replace(/\u0000(\d+)\u0000/g, (_, i: string) => held[Number(i)]);
}

interface ListItem {
  indent: number;
  ordered: boolean;
  text: string[];
  task?: boolean;
  done?: boolean;
}

/** A whole note: Markdown in, HTML out (no wrapper element). */
export function markdownToHtml(md: string): string {
  const lines = md.replace(/\r\n?/g, "\n").split("\n");
  const out: string[] = [];
  let para: string[] = [];
  let list: ListItem[] = [];
  let quote: string[] | null = null;

  const flushPara = () => {
    if (para.length) out.push(`<p>${para.map(inlineToHtml).join("<br>")}</p>`);
    para = [];
  };
  const flushList = () => {
    if (list.length) out.push(renderList(list));
    list = [];
  };
  const flushQuote = () => {
    if (quote) out.push(`<blockquote>${markdownToHtml(quote.join("\n"))}</blockquote>`);
    quote = null;
  };
  const flushAll = () => {
    flushPara();
    flushList();
    flushQuote();
  };

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const fence = line.match(/^\s*(```|~~~)/);
    if (fence) {
      flushAll();
      const code: string[] = [];
      for (i++; i < lines.length && !lines[i].trimStart().startsWith(fence[1]); i++) code.push(lines[i]);
      out.push(`<pre><code>${escapeHtml(code.join("\n"))}</code></pre>`);
      continue;
    }
    const q = line.match(/^\s*>\s?(.*)$/);
    if (q) {
      flushPara();
      flushList();
      (quote ??= []).push(q[1]);
      continue;
    }
    flushQuote();
    if (!line.trim()) {
      flushPara();
      flushList();
      continue;
    }
    const h = line.match(/^\s{0,3}(#{1,6})\s+(.*?)(?:\s+#+)?\s*$/);
    if (h) {
      flushAll();
      out.push(`<h${h[1].length}>${inlineToHtml(h[2])}</h${h[1].length}>`);
      continue;
    }
    if (/^\s{0,3}([-*_])(\s*\1){2,}\s*$/.test(line)) {
      flushAll();
      out.push("<hr>");
      continue;
    }
    const li = line.match(/^(\s*)([-*+]|\d+[.)])\s+(.*)$/);
    if (li) {
      flushPara();
      const task = li[3].match(/^\[([ xX])\]\s+(.*)$/);
      list.push({
        indent: li[1].replace(/\t/g, "    ").length,
        ordered: /\d/.test(li[2]),
        text: [task ? task[2] : li[3]],
        ...(task ? { task: true, done: task[1] !== " " } : {}),
      });
      continue;
    }
    if (list.length && /^\s+\S/.test(line)) {
      list[list.length - 1].text.push(line.trim());
      continue;
    }
    flushList();
    para.push(line.trim());
  }
  flushAll();
  return out.join("\n");
}

function renderList(items: ListItem[]): string {
  let html = "";
  const stack: Array<{ indent: number; tag: string }> = [];
  for (const it of items) {
    const tag = it.ordered ? "ol" : "ul";
    while (stack.length && it.indent < stack[stack.length - 1].indent) html += `</li></${stack.pop()!.tag}>`;
    const top = stack[stack.length - 1];
    if (!top || it.indent > top.indent) {
      stack.push({ indent: it.indent, tag });
      html += `<${tag}>`;
    } else if (top.tag !== tag) {
      // Same depth, other kind of list: close this one and start the other.
      stack.pop();
      stack.push({ indent: it.indent, tag });
      html += `</li></${top.tag}><${tag}>`;
    } else {
      html += "</li>";
    }
    const box = it.task ? (it.done ? "☑ " : "☐ ") : "";
    html += `<li>${box}${it.text.map(inlineToHtml).join("<br>")}`;
  }
  while (stack.length) html += `</li></${stack.pop()!.tag}>`;
  return html;
}
