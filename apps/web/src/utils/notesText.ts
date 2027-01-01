// Notes are kept as Markdown. For a one line preview (the Table), the text without its marks.

const ESC = /\\([\\`*_{}[\]()#+\-.!>~|<$&])/g;

export function notesPlain(md: string): string {
  // Escaped characters are put aside first, so "task\_load\_index" is not read as emphasis.
  const kept: string[] = [];
  return md
    .replace(ESC, (_m, c: string) => `\u0001${kept.push(c) - 1}\u0002`)
    .replace(/&nbsp;/g, " ")
    .replace(/<\/?(u|sub|sup)>/gi, "")
    .replace(/^\s{0,3}(#{1,6}\s+|>\s?|[-*+]\s+|\d+[.)]\s+)/gm, "")
    .replace(/^```.*$/gm, "")
    .replace(/\$\$/g, "")
    // Emphasis only where Markdown sees it: not inside a word ("NASA_TLX", "2*3*4" stay as they are).
    .replace(/(^|[^\w*_~])(\*\*|__|~~)(?=\S)([\s\S]*?\S)\2(?![\w*_~])/g, "$1$3")
    .replace(/(^|[^\w*_])(\*|_)(?=\S)([^*_\n]*?\S)\2(?![\w*_])/g, "$1$3")
    .replace(/`([^`\n]+)`/g, "$1")
    .replace(/\u0001(\d+)\u0002/g, (_m, i: string) => kept[Number(i)])
    .replace(/\s+/g, " ")
    .trim();
}

/** Characters put aside for others that mean something: an escaped "*" is not the start of emphasis. */
const ASIDE = 0xe000;
/**
 * A note's Markdown for miniMarkdown.ts, which knows paragraphs, lists, bold, italics and code: what else the
 * editor writes is left as its words. Each piece of text then goes through `unescaped`.
 */
export function simplerNote(md: string): string {
  return md
    .replace(ESC, (_m, c: string) => String.fromCharCode(ASIDE + c.charCodeAt(0)))
    .replace(/&nbsp;/g, " ")
    .replace(/<\/?(?:u|sub|sup)>/gi, "")
    .replace(/!\[[^\]\n]*\]\([^)\n]*\)/g, "")
    .replace(/\[([^\]\n]+)\]\([^)\n]*\)/g, "$1")
    .replace(/~~(?=\S)([^~\n]*\S)~~/g, "$1")
    .replace(/^```.*$/gm, "")
    .replace(/\$\$/g, "");
}
export const unescaped = (s: string): string => s.replace(/[\ue020-\ue07e]/g, (c) => String.fromCharCode(c.charCodeAt(0) - ASIDE));

// The editor reads and writes Markdown with raw HTML allowed, which suits <u>, <sub> and <sup> but
// would swallow a "<b>" or "<br>" typed as plain text, and it writes "<", ">" and "&" as entities.
// These two keep the stored text plain: a "<" that does not open one of those three tags is read as
// a literal character, and the entities are written back as the characters (escaped where needed).

const KEPT_TAG = /<(?!\/?(?:u|sub|sup)>)/gi;

/** Calls `fn` on the parts of `md` outside code (fenced blocks and inline code), leaving code as it is. */
function outsideCode(md: string, fn: (s: string) => string): string {
  const parts = md.split(/(^ {0,3}(?:```|~~~)[^\n]*\n[\s\S]*?(?:^ {0,3}(?:```|~~~)[ \t]*$|(?![\s\S]))|(`+)[^`]*?[^`]\2(?!`)|`+[^`\n]+`+)/m);
  let out = "";
  for (let i = 0; i < parts.length; i++) {
    const p = parts[i];
    if (p === undefined) continue;
    // split() puts captured groups in between: odd positions are code, the inner group is noise.
    const kind = i % 3;
    if (kind === 0) out += fn(p);
    else if (kind === 1) out += p;
  }
  return out;
}

/** Stored notes, ready for the editor. */
export function toEditorMarkdown(stored: string): string {
  return outsideCode(stored, (s) => s.replace(/\\</g, "\u0000").replace(KEPT_TAG, "\\<").replace(/\u0000/g, "\\<"));
}

/** The editor's Markdown, ready to store. */
export function fromEditorMarkdown(md: string): string {
  return outsideCode(md, (s) =>
    s
      .replace(/^[ \t]*&nbsp;[ \t]*$/gm, "")
      .replace(/&lt;/g, "\\<")
      // A ">" that starts a block's text (after any list or quote markers) would open a quote.
      .replace(/^((?:[ \t]*(?:[-*+]|\d+[.)])[ \t]+|[ \t]*>[ \t]?)*[ \t]*)&gt;/gm, "$1\\>")
      .replace(/&gt;/g, ">")
      // "&" before something that reads as an entity stays escaped, so "&lt;" typed as text stays text.
      .replace(/&amp;(?=#?\w+;)/g, "\\&")
      .replace(/&amp;/g, "&")
  ).replace(/\s+$/, "");
}
