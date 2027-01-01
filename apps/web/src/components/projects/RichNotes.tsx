import React, { forwardRef, useEffect, useImperativeHandle, useRef, useState } from "react";
import { EditorContent, useEditor, useEditorState, type Editor } from "@tiptap/react";
import StarterKit from "@tiptap/starter-kit";
import { Placeholder } from "@tiptap/extensions";
import { Markdown } from "@tiptap/markdown";
import { BlockMath } from "@tiptap/extension-mathematics";
import { NotesSubscript, NotesSuperscript } from "./richNotesMarks";
import "katex/dist/katex.min.css";
import { fromEditorMarkdown, toEditorMarkdown } from "../../utils/notesText";

// the owner's notes as formatted text, kept as Markdown so they stay readable anywhere (search, export,
// the Table). Formatting comes from the keys Zotero's note editor uses, or from the "Aa" menu.

export interface RichNotesHandle {
  focus: () => void;
  blur: () => void;
  hasFocus: () => boolean;
}

interface Props {
  value: string;
  onChange: (markdown: string) => void;
  disabled?: boolean;
  placeholder?: string;
  ariaLabel: string;
  /** Characters allowed in the Markdown; typing past it is undone. */
  maxLength: number;
  onEscape: () => void;
  /** Ctrl or Cmd with Enter. */
  onFinish: () => void;
  onFocus: () => void;
  onBlur: () => void;
  /** Shown after the notes, in the same box and scroll; not part of their text. */
  after?: React.ReactNode;
}

const IS_MAC = typeof navigator !== "undefined" && /Mac|iPhone|iPad/.test(navigator.platform || navigator.userAgent);
const MOD = IS_MAC ? "⌘" : "Ctrl+";
const ALT = IS_MAC ? "⌥" : "Alt+";
const SHIFT = IS_MAC ? "⇧" : "Shift+";

export const RichNotes = forwardRef<RichNotesHandle, Props>(
  ({ value, onChange, disabled, placeholder, ariaLabel, maxLength, onEscape, onFinish, onFocus, onBlur, after }, ref) => {
    // The Markdown this editor last sent, so a value that comes back unchanged is not loaded again.
    const sent = useRef(value);
    const undoing = useRef(false);
    const lockedRef = useRef(!!disabled);
    lockedRef.current = !!disabled;
    const cb = useRef({ onChange, onEscape, onFinish, onFocus, onBlur, maxLength });
    cb.current = { onChange, onEscape, onFinish, onFocus, onBlur, maxLength };
    const [math, setMath] = useState<{ pos: number; latex: string } | null>(null);

    const editor = useEditor({
      extensions: [
        StarterKit.configure({ link: { openOnClick: false, autolink: false }, trailingNode: false }),
        NotesSubscript,
        NotesSuperscript,
        BlockMath.configure({
          onClick: (node, pos) => {
            if (!lockedRef.current) setMath({ pos, latex: node.attrs.latex ?? "" });
          },
        }),
        Placeholder.configure({ placeholder: placeholder ?? "" }),
        Markdown.configure({ markedOptions: { gfm: true, breaks: true } }),
      ],
      content: toEditorMarkdown(value),
      contentType: "markdown",
      editable: !disabled,
      editorProps: {
        attributes: { class: "proj-rich", role: "textbox", "aria-multiline": "true", "aria-label": ariaLabel, spellcheck: "true" },
        handleKeyDown: (_view, e) => {
          if (e.key === "Escape") {
            e.preventDefault();
            cb.current.onEscape();
            return true;
          }
          if (e.key === "Enter" && (e.ctrlKey || e.metaKey)) {
            e.preventDefault();
            cb.current.onFinish();
            return true;
          }
          if ((e.ctrlKey || e.metaKey) && e.shiftKey && !e.altKey && e.code === "KeyM") {
            e.preventDefault();
            insertMath();
            return true;
          }
          return false;
        },
      },
      onUpdate: ({ editor: ed }) => {
        if (undoing.current) return;
        let md = fromEditorMarkdown(ed.getMarkdown());
        // Past the limit, a change that makes the notes longer is taken back (once); a shorter one stays.
        if (md.length > cb.current.maxLength && md.length > sent.current.length) {
          undoing.current = true;
          ed.commands.undo();
          undoing.current = false;
          md = fromEditorMarkdown(ed.getMarkdown());
          if (md === sent.current) return;
        }
        sent.current = md;
        cb.current.onChange(md);
      },
      onFocus: () => cb.current.onFocus(),
      onBlur: () => cb.current.onBlur(),
    });

    function insertMath() {
      if (!editor || !editor.isEditable) return;
      const at = editor.state.selection.from;
      editor.chain().focus().insertContent({ type: "blockMath", attrs: { latex: "" } }).run();
      // The new block sits where the cursor was, or just after the block it was in.
      let pos = -1;
      editor.state.doc.descendants((n, p) => {
        if (pos < 0 && n.type.name === "blockMath" && !n.attrs.latex && p >= at - 2) pos = p;
      });
      if (pos >= 0) setMath({ pos, latex: "" });
    }

    // Notes that change from outside (another device, "Take theirs"): load them.
    useEffect(() => {
      if (!editor || value === sent.current) return;
      sent.current = value;
      setMath(null);
      // Not in the undo history: Ctrl+Z must never take the editor back to the notes before they loaded.
      editor.chain().setMeta("addToHistory", false).setContent(toEditorMarkdown(value), { emitUpdate: false, contentType: "markdown" }).run();
    }, [editor, value]);

    useEffect(() => {
      editor?.setEditable(!disabled, false);
    }, [editor, disabled]);

    useImperativeHandle(
      ref,
      () => ({
        focus: () => editor?.commands.focus(),
        blur: () => editor?.commands.blur(),
        hasFocus: () => !!editor?.isFocused,
      }),
      [editor]
    );

    const saveMath = (latex: string | null) => {
      if (!editor || !math) return;
      setMath(null);
      if (!editor.isEditable) return;
      // The block where it was; if the notes moved under it, the block holding the same formula.
      let pos = -1;
      if (editor.state.doc.nodeAt(math.pos)?.type.name === "blockMath" && editor.state.doc.nodeAt(math.pos)?.attrs.latex === math.latex) pos = math.pos;
      else
        editor.state.doc.descendants((n, p) => {
          if (pos < 0 && n.type.name === "blockMath" && n.attrs.latex === math.latex) pos = p;
          return pos < 0;
        });
      const node = pos >= 0 ? editor.state.doc.nodeAt(pos) : null;
      if (node) {
        if (latex === null || !latex.trim()) {
          if (!node.attrs.latex) editor.chain().deleteRange({ from: pos, to: pos + node.nodeSize }).run();
        } else editor.chain().updateBlockMath({ pos, latex: latex.trim() }).run();
      }
      editor.commands.focus();
    };

    return (
      <div className={`proj-rich-wrap ${disabled ? "is-disabled" : ""}`}>
        {editor && !disabled && <FormatMenu editor={editor} onMath={insertMath} />}
        <div className="proj-rich-host">
          <EditorContent editor={editor} className="proj-rich-doc" />
          {after}
        </div>
        {math && !disabled && <MathInput key={`${math.pos}:${math.latex}`} initial={math.latex} onDone={saveMath} />}
      </div>
    );
  }
);
RichNotes.displayName = "RichNotes";

const MathInput: React.FC<{ initial: string; onDone: (latex: string | null) => void }> = ({ initial, onDone }) => {
  const [latex, setLatex] = useState(initial);
  return (
    <form
      className="proj-math-input"
      onSubmit={(e) => {
        e.preventDefault();
        onDone(latex);
      }}
    >
      <label>
        <span className="proj-flabel">Math (LaTeX)</span>
        <input
          autoFocus
          className="search-input"
          value={latex}
          placeholder="e.g. E = mc^2"
          onChange={(e) => setLatex(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Escape") {
              e.preventDefault();
              e.stopPropagation();
              onDone(null);
            }
          }}
        />
      </label>
      <button className="tab-btn" type="submit">
        Done
      </button>
    </form>
  );
};

type Item = { label: React.ReactNode; name: string; keys: string; active: boolean; run: () => void; className?: string };

/** The "Aa" button and its menu: the marks in a row, then the kinds of block, as in Zotero's note editor. */
const FormatMenu: React.FC<{ editor: Editor; onMath: () => void }> = ({ editor, onMath }) => {
  const [open, setOpen] = useState(false);
  const box = useRef<HTMLDivElement>(null);
  const s = useEditorState({
    editor,
    selector: ({ editor: e }) => ({
      bold: e.isActive("bold"),
      italic: e.isActive("italic"),
      underline: e.isActive("underline"),
      strike: e.isActive("strike"),
      sub: e.isActive("subscript"),
      sup: e.isActive("superscript"),
      code: e.isActive("code"),
      h1: e.isActive("heading", { level: 1 }),
      h2: e.isActive("heading", { level: 2 }),
      h3: e.isActive("heading", { level: 3 }),
      pre: e.isActive("codeBlock"),
      ul: e.isActive("bulletList"),
      ol: e.isActive("orderedList"),
      quote: e.isActive("blockquote"),
      math: e.isActive("blockMath"),
    }),
  });

  useEffect(() => {
    if (!open) return;
    const down = (ev: PointerEvent) => {
      if (box.current && !box.current.contains(ev.target as Node)) setOpen(false);
    };
    // Esc closes the menu first, before the editor or the page (which would leave focus mode) see it.
    const key = (ev: KeyboardEvent) => {
      if (ev.key !== "Escape") return;
      ev.preventDefault();
      ev.stopPropagation();
      setOpen(false);
      editor.commands.focus();
    };
    document.addEventListener("pointerdown", down, true);
    window.addEventListener("keydown", key, true);
    return () => {
      document.removeEventListener("pointerdown", down, true);
      window.removeEventListener("keydown", key, true);
    };
  }, [open, editor]);

  const c = () => editor.chain().focus();
  const marks: Item[] = [
    { name: "Bold", label: <b>B</b>, keys: `${MOD}B`, active: s.bold, run: () => c().toggleBold().run() },
    { name: "Italic", label: <i>I</i>, keys: `${MOD}I`, active: s.italic, run: () => c().toggleItalic().run() },
    { name: "Underline", label: <u>U</u>, keys: `${MOD}U`, active: s.underline, run: () => c().toggleUnderline().run() },
    { name: "Strikethrough", label: <s>S</s>, keys: `${MOD}${SHIFT}S`, active: s.strike, run: () => c().toggleStrike().run() },
    { name: "Subscript", label: <>X<sub>2</sub></>, keys: `${MOD},`, active: s.sub, run: () => c().toggleSubscript().run() },
    { name: "Superscript", label: <>X<sup>2</sup></>, keys: `${MOD}.`, active: s.sup, run: () => c().toggleSuperscript().run() },
    { name: "Code", label: "‹›", keys: `${MOD}E`, active: s.code, run: () => c().toggleCode().run() },
  ];
  const paragraph = !s.h1 && !s.h2 && !s.h3 && !s.pre && !s.math;
  const blocks: Item[] = [
    { name: "Heading 1", label: "Heading 1", className: "is-h1", keys: `${MOD}${ALT}1`, active: s.h1, run: () => c().toggleHeading({ level: 1 }).run() },
    { name: "Heading 2", label: "Heading 2", className: "is-h2", keys: `${MOD}${ALT}2`, active: s.h2, run: () => c().toggleHeading({ level: 2 }).run() },
    { name: "Heading 3", label: "Heading 3", className: "is-h3", keys: `${MOD}${ALT}3`, active: s.h3, run: () => c().toggleHeading({ level: 3 }).run() },
    { name: "Paragraph", label: "Paragraph", keys: `${MOD}${ALT}0`, active: paragraph && !s.ul && !s.ol && !s.quote, run: () => c().setParagraph().run() },
    { name: "Monospaced", label: "Monospaced", className: "is-mono", keys: `${MOD}${ALT}C`, active: s.pre, run: () => c().toggleCodeBlock().run() },
    { name: "Bulleted List", label: "• Bulleted List", keys: `${MOD}${SHIFT}8`, active: s.ul, run: () => c().toggleBulletList().run() },
    { name: "Numbered List", label: "1. Numbered List", keys: `${MOD}${SHIFT}7`, active: s.ol, run: () => c().toggleOrderedList().run() },
    { name: "Block Quote", label: "| Block Quote", keys: `${MOD}${SHIFT}B`, active: s.quote, run: () => c().toggleBlockquote().run() },
    { name: "Math Block", label: <><i>f</i> Math Block</>, keys: `${MOD}${SHIFT}M`, active: s.math, run: onMath },
  ];
  const pick = (it: Item) => {
    it.run();
    setOpen(false);
  };
  // Keep the cursor in the notes while a button is pressed.
  const keep = (ev: React.MouseEvent) => ev.preventDefault();

  return (
    <div className="proj-fmt" ref={box}>
      <button
        type="button"
        className="proj-fmt-btn"
        aria-haspopup="menu"
        aria-expanded={open}
        title="Formatting"
        onMouseDown={keep}
        onClick={() => setOpen(!open)}
      >
        Aa
      </button>
      {open && (
        <div
          className="proj-fmt-menu"
          role="menu"
          aria-label="Formatting"
        >
          <div className="proj-fmt-marks">
            {marks.map((m) => (
              <button
                key={m.name}
                type="button"
                role="menuitemcheckbox"
                aria-checked={m.active}
                aria-label={m.name}
                title={`${m.name} (${m.keys})`}
                className={`proj-fmt-mark ${m.active ? "active" : ""}`}
                onMouseDown={keep}
                onClick={() => pick(m)}
              >
                {m.label}
              </button>
            ))}
          </div>
          {blocks.map((b) => (
            <button
              key={b.name}
              type="button"
              role="menuitemradio"
              aria-checked={b.active}
              className={`proj-fmt-block ${b.className ?? ""}`}
              onMouseDown={keep}
              onClick={() => pick(b)}
            >
              <span className="proj-fmt-check" aria-hidden="true">
                {b.active ? "✓" : ""}
              </span>
              <span className="proj-fmt-label">{b.label}</span>
              <kbd>{b.keys}</kbd>
            </button>
          ))}
        </div>
      )}
    </div>
  );
};
