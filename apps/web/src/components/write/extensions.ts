// The editor of the Write tab keeps two things beside the text: an id on every block, and who wrote each
// stretch of it. Text with no author mark is the owner's. Whatever they type is theirs, also in the middle
// of a sentence the assistant wrote.
import { Extension, Mark, type Editor } from "@tiptap/react";
import StarterKit from "@tiptap/starter-kit";
import { Placeholder } from "@tiptap/extensions";
import { Plugin, PluginKey, type EditorState, type Transaction } from "@tiptap/pm/state";
import { Slice, Fragment, type Node as PmNode } from "@tiptap/pm/model";
import { ReplaceStep } from "@tiptap/pm/transform";
import { Decoration, DecorationSet } from "@tiptap/pm/view";
import { countWords, writeId, type WriteBlock } from "@lit-workbench/core/write";
import { toDoc } from "./writeDoc";

/** Set on a change that did not come from the keyboard: the text brings its authors with it. */
const LOAD = "writeLoad";
/** Pasted text of at least this many words, from outside, is marked as brought in rather than as typed here. */
export const PASTE_WORDS = 12;

const Author = Mark.create({
  name: "author",
  inclusive: false,
  addAttributes() {
    return {
      by: { default: "ai", parseHTML: (el) => (el.getAttribute("data-by") === "src" ? "src" : "ai"), renderHTML: (a) => ({ "data-by": a.by as string }) },
      s: { default: null, parseHTML: (el) => el.getAttribute("data-s"), renderHTML: (a) => (a.s ? { "data-s": a.s as string } : {}) },
    };
  },
  parseHTML: () => [{ tag: "span[data-by]" }],
  renderHTML: ({ HTMLAttributes }) => ["span", HTMLAttributes, 0],
});

const blockOf = (n: PmNode) => n.type.name === "paragraph" || n.type.name === "heading";

function keepRecord(trs: readonly Transaction[], _old: EditorState, state: EditorState): Transaction | null {
  if (!trs.some((t) => t.docChanged)) return null;
  const tr = state.tr;
  const author = state.schema.marks.author!;
  trs.forEach((t, n) => {
    const ui = t.getMeta("uiEvent") as string | undefined;
    if (t.getMeta(LOAD) || t.getMeta("history$") || t.getMeta("paste") || ui === "paste" || ui === "drop") return;
    t.steps.forEach((step, i) => {
      if (!(step instanceof ReplaceStep) || !step.slice.size) return;
      const text = step.slice.content.textBetween(0, step.slice.content.size);
      // The same words put back (a split, a join): nobody wrote anything.
      if (!text || text === t.docs[i]!.textBetween(step.from, step.to)) return;
      let from = t.mapping.slice(i + 1).map(step.from, -1);
      let to = t.mapping.slice(i + 1).map(step.from + step.slice.size, 1);
      for (const later of trs.slice(n + 1)) [from, to] = [later.mapping.map(from, -1), later.mapping.map(to, 1)];
      tr.removeMark(from, to, author);
    });
  });
  // An id on every block; of two with the same one (a split), the longer keeps it.
  const first = new Map<string, { pos: number; size: number }>();
  state.doc.descendants((node, pos) => {
    if (!blockOf(node)) return true;
    const id = node.attrs.bid as string | null;
    const other = id ? first.get(id) : undefined;
    if (id && !other) first.set(id, { pos, size: node.content.size });
    else if (!id || other!.size >= node.content.size) tr.setNodeAttribute(pos, "bid", writeId());
    else {
      tr.setNodeAttribute(other!.pos, "bid", writeId());
      first.set(id, { pos, size: node.content.size });
    }
    return false;
  });
  return tr.docChanged ? tr : null;
}

const markAll = (fragment: Fragment, mark: ReturnType<PmNode["type"]["schema"]["mark"]>): Fragment => {
  const out: PmNode[] = [];
  fragment.forEach((n) => out.push(n.isText ? n.mark(mark.addToSet(n.marks)) : n.copy(markAll(n.content, mark))));
  return Fragment.fromArray(out);
};

const Record_ = Extension.create({
  name: "writeRecord",
  addGlobalAttributes() {
    return [{ types: ["paragraph", "heading"], attributes: { bid: { default: null, rendered: false, keepOnSplit: true }, locked: { default: false, rendered: false, keepOnSplit: true } } }];
  },
  addProseMirrorPlugins() {
    let inside = false;
    return [
      new Plugin({
        appendTransaction: keepRecord,
        props: {
          transformPastedHTML: (html) => {
            inside = /data-pm-slice/.test(html);
            return html;
          },
          transformPastedText: (text) => {
            inside = false;
            return text;
          },
          transformPasted: (slice, view) => {
            if (inside || view.dragging) return slice;
            if (countWords(slice.content.textBetween(0, slice.content.size, " ")) < PASTE_WORDS) return slice;
            return new Slice(markAll(slice.content, view.state.schema.marks.author!.create({ by: "src" })), slice.openStart, slice.openEnd);
          },
        },
      }),
    ];
  },
});

// ---------------------------------------------------------------------------------------------
// What is drawn over the text
// ---------------------------------------------------------------------------------------------

export interface Shown {
  /** Mark the owner's words too. */
  highlights: boolean;
  /** Where the opened panels go: after a block, or at the start (null). */
  panels: { key: string; after: string | null; host: HTMLElement }[];
}
const shownKey = new PluginKey<Shown>("writeShown");

export function blockPositions(doc: PmNode): Map<string, { pos: number; node: PmNode }> {
  const out = new Map<string, { pos: number; node: PmNode }>();
  doc.descendants((node, pos) => {
    if (!blockOf(node)) return true;
    if (node.attrs.bid) out.set(node.attrs.bid as string, { pos, node });
    return false;
  });
  return out;
}

const Drawn = Extension.create({
  name: "writeDrawn",
  addProseMirrorPlugins() {
    return [
      new Plugin<Shown>({
        key: shownKey,
        state: { init: () => ({ highlights: false, panels: [] }), apply: (tr, was) => (tr.getMeta(shownKey) as Shown | undefined) ?? was },
        props: {
          decorations(state) {
            const { highlights, panels } = shownKey.getState(state)!;
            if (!highlights && !panels.length) return DecorationSet.empty;
            const out: Decoration[] = [];
            const at = blockPositions(state.doc);
            for (const p of panels) {
              const b = p.after === null ? null : at.get(p.after);
              if (b === undefined) continue;
              out.push(Decoration.widget(b ? b.pos + b.node.nodeSize : 0, p.host, { key: p.key, side: -1, ignoreSelection: true, stopEvent: () => true }));
            }
            if (highlights)
              state.doc.descendants((n, pos) => {
                if (n.isText && n.text!.trim() && !n.marks.some((m) => m.type.name === "author")) out.push(Decoration.inline(pos, pos + n.nodeSize, { class: "w-you" }));
              });
            return DecorationSet.create(state.doc, out);
          },
        },
      }),
    ];
  },
});

export const show = (editor: Editor, shown: Shown) => editor.view.dispatch(editor.state.tr.setMeta(shownKey, shown).setMeta("addToHistory", false));
export const isLoad = (tr: Transaction): boolean => !!tr.getMeta(LOAD);

/** Puts a draft in the editor, changing only the part that differs, so the cursor and the rest stay where they are. */
export function load(editor: Editor, blocks: readonly WriteBlock[], opts: { undoable: boolean }) {
  const { state } = editor;
  const next = state.schema.nodeFromJSON(toDoc(blocks));
  const from = state.doc.content.findDiffStart(next.content);
  if (from === null) return;
  let { a, b } = state.doc.content.findDiffEnd(next.content)!;
  const over = from - Math.min(a, b);
  if (over > 0) [a, b] = [a + over, b + over];
  let tr = state.tr.replace(from, a, next.slice(from, b));
  if (!tr.doc.eq(next)) tr = state.tr.replaceWith(0, state.doc.content.size, next.content);
  editor.view.dispatch(tr.setMeta(LOAD, true).setMeta("addToHistory", opts.undoable));
}

const Kit = StarterKit.extend({
  addExtensions() {
    return (this.parent?.() ?? []).map((e) => {
      // A draft is flat: one paragraph to a list item, paragraphs only in a quotation.
      if (e.name === "listItem") return (e as ReturnType<typeof Extension.create>).extend({ content: "paragraph (bulletList | orderedList)*" } as never);
      if (e.name === "blockquote") return (e as ReturnType<typeof Extension.create>).extend({ content: "paragraph+" } as never);
      // Code would push out the author mark.
      if (e.name === "code") return (e as ReturnType<typeof Extension.create>).extend({ excludes: "" } as never);
      return e;
    });
  },
});

export const writeExtensions = (placeholder: string) => [
  Kit.configure({ codeBlock: false, horizontalRule: false, trailingNode: false, heading: { levels: [1, 2, 3] }, link: { openOnClick: false, autolink: false } }),
  Author,
  Record_,
  Drawn,
  Placeholder.configure({ placeholder }),
];
