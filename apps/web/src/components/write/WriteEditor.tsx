// The text itself, with the margin beside it: a bar where the assistant changed a line, a red triangle
// where it took text out. A marker opens in place. Nothing in the margin is in the way of reading, and all
// of it can be switched off.
import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { EditorContent, useEditor, useEditorState, type Editor } from "@tiptap/react";
import { textOf, type ChangedMark, type RemovedMark } from "@lit-workbench/core/write";
import type { WriteSession } from "../../utils/writeSession";
import { blockPositions, isLoad, load, show, writeExtensions } from "./extensions";
import { fromDoc, type DocNode } from "./writeDoc";

export type Seams = "off" | "inline" | "highlights";
export interface Picked {
  text: string;
  ids: string[];
}
export const changedKey = (m: Pick<ChangedMark, "id">) => `changed:${m.id}`;
export const removedKey = (m: Pick<RemovedMark, "key">) => `removed:${m.key}`;

interface Props {
  session: WriteSession;
  loads: number;
  seams: Seams;
  changed: ChangedMark[];
  removed: RemovedMark[];
  open: ReadonlySet<string>;
  onToggle: (key: string) => void;
  panel: (key: string) => React.ReactNode;
  onPick: (picked: Picked | null) => void;
  hidden?: boolean;
  tools: React.ReactNode;
}
type Spot = { key: string; top: number; height: number; kind: "ai" | "both" | "removed" | "lock"; unasked?: boolean; kept?: boolean; label: string };

export const WriteEditor: React.FC<Props> = ({ session, loads, seams, changed, removed, open, onToggle, panel, onPick, hidden, tools }) => {
  const box = useRef<HTMLDivElement>(null);
  const pick = useRef(onPick);
  pick.current = onPick;
  const current = useRef(session);
  current.current = session;
  const [drawn, setDrawn] = useState(0);
  const editor = useEditor({
    extensions: useMemo(() => writeExtensions("Write here. Select some words to ask about them alone."), []),
    editorProps: { attributes: { class: "w-doc", role: "textbox", "aria-multiline": "true", "aria-label": "Draft", spellcheck: "true" } },
    onUpdate: ({ editor: ed, transaction }) => {
      if (!isLoad(transaction)) current.current.typed(fromDoc(ed.getJSON() as DocNode));
      setDrawn((n) => n + 1);
    },
    onSelectionUpdate: ({ editor: ed }) => {
      const { from, to, empty } = ed.state.selection;
      const text = empty ? "" : ed.state.doc.textBetween(from, to, "\n").trim();
      if (!text) return pick.current(null);
      const ids: string[] = [];
      ed.state.doc.nodesBetween(from, to, (n) => void (n.attrs.bid && ids.push(n.attrs.bid as string)));
      pick.current({ text, ids });
    },
  });

  const loaded = useRef<WriteSession | null>(null);
  useLayoutEffect(() => {
    if (!editor) return;
    // A change by the assistant can be taken back with Ctrl+Z; opening the draft cannot.
    load(editor, session.doc.blocks, { undoable: loaded.current === session });
    loaded.current = session;
  }, [editor, session, loads]);

  // The opened panels are set in the text, in elements of their own that React fills.
  const hosts = useRef(new Map<string, HTMLElement>());
  const panels = useMemo(() => {
    if (seams === "off") return [];
    const places: { key: string; after: string | null }[] = [...removed.map((m) => ({ key: removedKey(m), after: m.after })), ...changed.map((m) => ({ key: changedKey(m), after: m.id }))];
    return places
      .filter((p) => open.has(p.key))
      .map((p) => {
        let host = hosts.current.get(p.key);
        if (!host) {
          host = document.createElement("div");
          host.className = "w-panel-host";
          hosts.current.set(p.key, host);
        }
        return { ...p, host };
      });
  }, [changed, removed, open, seams]);
  const placesKey = panels.map((p) => `${p.key}>${p.after}`).join("|");
  useLayoutEffect(() => {
    if (editor) show(editor, { highlights: seams === "highlights", panels });
    setDrawn((n) => n + 1);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [editor, placesKey, seams]);

  const [spots, setSpots] = useState<Spot[]>([]);
  const measure = useCallback(() => {
    if (!editor || !box.current) return;
    const top0 = box.current.getBoundingClientRect().top;
    const at = blockPositions(editor.state.doc);
    const rect = (id: string) => {
      const p = at.get(id);
      const el = p && editor.view.nodeDOM(p.pos);
      if (!(el instanceof HTMLElement)) return null;
      const r = el.getBoundingClientRect();
      return { top: r.top - top0, bottom: r.bottom - top0 };
    };
    const out: Spot[] = [];
    if (seams !== "off") {
      for (const m of changed) {
        const r = rect(m.id);
        if (r) out.push({ key: changedKey(m), top: r.top, height: r.bottom - r.top, kind: m.who, unasked: m.unasked, kept: m.kept, label: `${m.who === "both" ? "Changed by AI, with words of yours" : "Written by AI"}${m.unasked ? ", not asked for" : ""}. Show the change` });
      }
      for (const m of removed) {
        const r = m.after === null ? { bottom: 0 } : rect(m.after);
        if (r) out.push({ key: removedKey(m), top: r.bottom, height: 0, kind: "removed", unasked: m.unasked, label: `AI removed text here${m.unasked ? ", not asked for" : ""}. Show it` });
      }
    }
    for (const [id, p] of at) if (p.node.attrs.locked) {
      const r = rect(id);
      if (r) out.push({ key: `lock:${id}`, top: r.top, height: 0, kind: "lock", label: "Locked: the assistant cannot change this" });
    }
    setSpots((was) => (JSON.stringify(was) === JSON.stringify(out) ? was : out));
  }, [editor, changed, removed, seams]);
  useLayoutEffect(measure, [measure, drawn, hidden]);
  useEffect(() => {
    if (!box.current || typeof ResizeObserver === "undefined") return;
    const seen = new ResizeObserver(() => measure());
    seen.observe(box.current);
    return () => seen.disconnect();
  }, [measure]);

  return (
    <>
      <div className="w-tools">
        {editor && !hidden && <Format editor={editor} />}
        {tools}
      </div>
      <div className="w-scroll" hidden={hidden}>
        <div className={`w-page w-seams-${seams}`} ref={box}>
          <div className="w-gutter">
            {spots.map((s) =>
              s.kind === "lock" ? (
                <span key={s.key} className="w-lock" style={{ top: s.top }} role="img" aria-label={s.label} title={s.label}>
                  <LockIcon />
                </span>
              ) : (
                <button
                  key={s.key}
                  type="button"
                  className={`w-spot is-${s.kind} ${s.unasked ? "is-unasked" : ""} ${s.kept ? "is-kept" : ""}`}
                  style={{ top: s.top, height: s.height || undefined }}
                  aria-label={s.label}
                  title={s.label}
                  aria-expanded={open.has(s.key)}
                  data-key={s.key}
                  onClick={() => onToggle(s.key)}
                />
              )
            )}
          </div>
          <EditorContent editor={editor} />
          {panels.map((p) => createPortal(panel(p.key), p.host, p.key))}
        </div>
      </div>
    </>
  );
};

const LockIcon = () => (
  <svg width="11" height="11" viewBox="0 0 12 12" aria-hidden="true">
    <rect x="2" y="5" width="8" height="6" rx="1.2" fill="currentColor" />
    <path d="M3.8 5V3.6a2.2 2.2 0 0 1 4.4 0V5" fill="none" stroke="currentColor" strokeWidth="1.3" />
  </svg>
);

const MOD = typeof navigator !== "undefined" && /Mac|iPhone|iPad/.test(navigator.platform || navigator.userAgent) ? "⌘" : "Ctrl+";

const Format: React.FC<{ editor: Editor }> = ({ editor }) => {
  const s = useEditorState({
    editor,
    selector: ({ editor: e }) => ({
      h1: e.isActive("heading", { level: 1 }), h2: e.isActive("heading", { level: 2 }), h3: e.isActive("heading", { level: 3 }),
      ul: e.isActive("bulletList"), ol: e.isActive("orderedList"), quote: e.isActive("blockquote"),
      b: e.isActive("bold"), i: e.isActive("italic"), u: e.isActive("underline"),
      locked: !!(e.getAttributes("paragraph").locked || e.getAttributes("heading").locked),
    }),
  });
  const c = () => editor.chain().focus();
  const lock = () => {
    const { from, to } = editor.state.selection;
    const tr = editor.state.tr;
    editor.state.doc.nodesBetween(from, to, (n, pos) => {
      if (n.attrs.bid && textOf([{ t: n.textContent }]).trim()) tr.setNodeAttribute(pos, "locked", !s.locked);
    });
    if (tr.docChanged) editor.view.dispatch(tr);
  };
  const buttons: [string, React.ReactNode, boolean, () => void][] = [
    ["Heading 1", "H1", s.h1, () => c().toggleHeading({ level: 1 }).run()],
    ["Heading 2", "H2", s.h2, () => c().toggleHeading({ level: 2 }).run()],
    ["Heading 3", "H3", s.h3, () => c().toggleHeading({ level: 3 }).run()],
    ["Bulleted list", "•", s.ul, () => c().toggleBulletList().run()],
    ["Numbered list", "1.", s.ol, () => c().toggleOrderedList().run()],
    ["Quotation", "“", s.quote, () => c().toggleBlockquote().run()],
    [`Bold (${MOD}B)`, <b key="b">B</b>, s.b, () => c().toggleBold().run()],
    [`Italic (${MOD}I)`, <i key="i">I</i>, s.i, () => c().toggleItalic().run()],
    [`Underline (${MOD}U)`, <u key="u">U</u>, s.u, () => c().toggleUnderline().run()],
    [s.locked ? "Unlock for the assistant" : "Lock: the assistant may not change this", <LockIcon key="l" />, s.locked, lock],
  ];
  return (
    <div className="w-format" role="toolbar" aria-label="Formatting">
      {buttons.map(([name, label, on, run]) => (
        <button key={name} type="button" aria-label={name} title={name} aria-pressed={on} className={on ? "active" : ""} onMouseDown={(e) => e.preventDefault()} onClick={run}>
          {label}
        </button>
      ))}
    </div>
  );
};
