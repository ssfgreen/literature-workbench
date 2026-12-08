import { Subscript } from "@tiptap/extension-subscript";
import { Superscript } from "@tiptap/extension-superscript";

// Markdown has no subscript or superscript, so these are kept as <sub> and <sup> tags in the text,
// the way underline is kept as <u>.

function tagMarkdown(tag: "sub" | "sup") {
  const open = `<${tag}>`;
  const close = new RegExp(`\\\\[\\s\\S]|\`+|</${tag}>`, "gi");
  return {
    renderMarkdown(node: unknown, helpers: { renderChildren: (n: unknown) => string }) {
      return `${open}${helpers.renderChildren(node)}</${tag}>`;
    },
    parseMarkdown(token: { tokens?: unknown[] }, helpers: { applyMark: (n: string, c: unknown) => unknown; parseInline: (t: unknown[]) => unknown }) {
      return helpers.applyMark(tag === "sub" ? "subscript" : "superscript", helpers.parseInline(token.tokens ?? []));
    },
    markdownTokenizer: {
      name: tag === "sub" ? "subscript" : "superscript",
      level: "inline" as const,
      start: (src: string) => src.toLowerCase().indexOf(open),
      tokenize(src: string, _tokens: unknown, lexer: { inlineTokens: (s: string) => unknown[] }) {
        if (!src.toLowerCase().startsWith(open)) return undefined;
        close.lastIndex = open.length;
        for (let m = close.exec(src); m; m = close.exec(src)) {
          if (m[0].startsWith("`")) {
            const span = /^(`+)([^`]|[^`][\s\S]*?[^`])\1(?!`)/.exec(src.slice(m.index));
            if (span) close.lastIndex = m.index + span[0].length;
          } else if (!m[0].startsWith("\\")) {
            const text = src.slice(open.length, m.index);
            if (!text) return undefined;
            return { type: tag === "sub" ? "subscript" : "superscript", raw: src.slice(0, close.lastIndex), text, tokens: lexer.inlineTokens(text) };
          }
        }
        return undefined;
      },
    },
  };
}

export const NotesSubscript = Subscript.extend(tagMarkdown("sub") as never);
export const NotesSuperscript = Superscript.extend(tagMarkdown("sup") as never);
