import React, { Suspense, lazy, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { WorkBadges } from "../WorkBadges";
import { ReadingListButton } from "../ReadingListTable";
import { ZoteroOrFindIt, FindItButtons } from "../FindItLinks";
import { AVAILABILITY_LABELS, resolveCompanion } from "../../utils/projectMatch";
import { PRIORITY_LABELS, stepTarget } from "../../utils/projectModel";
import { setProjectNav } from "../../utils/projectNav";
import { currentItem } from "../../utils/projectTree";
import type { ProjectCtx } from "./ctx";
import { NotesEditor } from "./NotesEditor";
import type { RichNotesHandle } from "./RichNotes";
import { AvailChip, ListNotes, shortLabel, sourceLink, workOf } from "./parts";
import { PriorityChip } from "./PriorityChip";
import { ReaderRail } from "./ReaderRail";
import { enterFocusMode } from "./FocusReader";
import { canReadPdf, type PdfSource } from "./FocusFrame";
import { FocusReadingText } from "../FocusReading";
import { useFocusIndex } from "../../utils/focusReadingStore";
import { HighlightableAbstract } from "../HighlightableAbstract";
import { notesPlain } from "../../utils/notesText";

// The paper as text from its PDF in Zotero, with the agent's passages: loaded only when it is asked for.
const FocusPdfReader = lazy(() => import("../FocusPdfReader"));

const LIST_SAID = { not_in_store: "not in store", parked: "parked", in_library: "in library", in_store: "in store" } as const;

/** True when the sidebar is beside the page and lists the works, so the position button needs no pop-up. */
function useWide(): boolean {
  const q = "(min-width: 761px)";
  const [wide, setWide] = useState(() => typeof matchMedia === "function" && matchMedia(q).matches);
  useEffect(() => {
    const m = matchMedia(q);
    const on = () => setWide(m.matches);
    on();
    m.addEventListener("change", on);
    return () => m.removeEventListener("change", on);
  }, []);
  return wide;
}

const TREE_KEYS = new Set(["ArrowUp", "ArrowDown", "ArrowLeft", "ArrowRight", "Home", "End", "Enter", " "]);

const isTyping = (t: EventTarget | null) => {
  const el = t as HTMLElement | null;
  return !!el && (el.tagName === "INPUT" || el.tagName === "TEXTAREA" || el.tagName === "SELECT" || el.isContentEditable);
};

export const ProjectReader: React.FC<{ ctx: ProjectCtx }> = ({ ctx }) => {
  const { store, nav, queue } = ctx;
  const editor = useRef<RichNotesHandle>(null);
  const pane = useRef<HTMLDivElement>(null);
  const [side, setSide] = useState<"paper" | "notes">("paper");
  const [railOpen, setRailOpen] = useState(false);
  const [help, setHelp] = useState(false);
  const [editing, setEditing] = useState(false);
  const wide = useWide();
  // Full text in place of the abstract, as in focus mode. The choice is kept while moving through the list.
  const [full, setFull] = useState(false);
  const focusIndex = useFocusIndex();

  const current = useMemo(
    () => currentItem(ctx.all, queue, nav.entry, ctx.section) ?? ctx.all[0],
    [nav.entry, ctx.all, queue, ctx.section]
  );
  const id = current?.entry.id;

  // Send a waiting note when leaving the Read view.
  useEffect(() => () => store.flushNotes(), [store.flushNotes]);

  const index = current ? queue.findIndex((q) => q.entry.id === id) : -1;
  const prevId = stepTarget(ctx.scoped, queue, id, -1)?.entry.id;
  const nextId = stepTarget(ctx.scoped, queue, id, 1)?.entry.id;

  const go = useCallback(
    (target: string | undefined, keepEditor?: boolean) => {
      if (!target || !current) return;
      store.flushNotes(current.entry.id);
      const inEditor = keepEditor ?? !!editor.current?.hasFocus();
      setProjectNav({ entry: target, focus: inEditor ? "editor" : null });
      setRailOpen(false);
    },
    [current, store.flushNotes]
  );
  const step = useCallback(
    (delta: 1 | -1, keepEditor?: boolean) => go(delta > 0 ? nextId : prevId, keepEditor),
    [prevId, nextId, go]
  );

  // After moving: back to the top of the paper, focus where it was.
  useEffect(() => {
    if (pane.current) pane.current.scrollTop = 0;
    if (nav.focus === "editor") {
      setSide("notes");
      editor.current?.focus();
      setProjectNav({ focus: null });
    }
  }, [id, nav.focus]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      // The tree's own keys are the tree's; j, n, d and the rest still work after clicking in it.
      if (TREE_KEYS.has(e.key) && (e.target as HTMLElement | null)?.closest?.(".proj-tree")) return;
      if (store.needPasscode || document.querySelector(".proj-menu, .proj-about, .proj-sheet, .ah-pop")) return;
      if (help) {
        if (e.key === "Escape" || e.key === "?") setHelp(false);
        return;
      }
      if (e.altKey && !e.ctrlKey && !e.metaKey && (e.code === "KeyJ" || e.code === "KeyK")) {
        e.preventDefault();
        step(e.code === "KeyJ" ? 1 : -1);
        return;
      }
      if (isTyping(e.target) || e.ctrlKey || e.metaKey || e.altKey) return;
      const k = e.key;
      if (k === "j" || k === "ArrowRight") step(1);
      else if (k === "k" || k === "ArrowLeft") step(-1);
      else if (k === "n") {
        e.preventDefault();
        setSide("notes");
        editor.current?.focus();
        // On a phone the notes pane is not shown yet: try again once it is.
        if (!editor.current?.hasFocus()) requestAnimationFrame(() => editor.current?.focus());
      } else if (k === "d" && current) store.setStatus(current.entry.id, current.status === "done" ? "to_read" : "done");
      else if (k === "t" && current) setProjectNav({ view: "table", scrollTo: current.entry.id });
      else if (k === "f" && current) {
        store.flushNotes(current.entry.id);
        enterFocusMode(current.entry.id);
      }
      else if (k === "?") setHelp(true);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [step, current, store, help]);

  const nodesArr = useMemo(() => [...ctx.nodes.values()], [ctx.nodes]);

  if (!current) return <div className="proj-empty">No works in this project.</div>;
  const e = current.entry;
  const node = current.link?.node;
  const theme = ctx.seed.themes.find((t) => t.id === e.theme);
  const sameGroup = ctx.all.filter((i) => i.entry.theme === e.theme && i.priority === current.priority);
  const posInGroup = sameGroup.findIndex((i) => i.entry.id === e.id) + 1;
  const groupTitle = theme?.groups?.find((g) => g.id === e.group)?.title;
  const listRow = node ? ctx.list.byId.get(node.id) : undefined;
  const onList = !!listRow && listRow.projects.includes(ctx.seed.reading_list_tag);
  const src = sourceLink(e);
  const agrees =
    (["in_store", "in_library"].includes(e.source_tag) && current.availability === "library") ||
    (e.source_tag === "parked" && current.availability !== "library") ||
    (e.source_tag === "not_in_store" && current.availability === "none");

  const source: PdfSource = node ?? workOf(e);
  const hasText = !!node && focusIndex.papers.has(node.id);
  const canRead = canReadPdf(source);
  const canFull = canRead || hasText;
  const showFull = full && canFull;
  const abstract = node?.abstract ? <HighlightableAbstract paperId={node.id} text={node.abstract} className="proj-abstract" /> : undefined;
  // The stored Markdown text has a d key of its own (dimming); here d marks the work done, so its keys are off.
  const markdown = hasText && node ? <FocusReadingText paperId={node.id} keysPaused abstract={abstract} /> : undefined;

  const pick = (nextId: string) => {
    setRailOpen(false);
    go(nextId);
  };
  const position = (
    <button className="proj-pos" aria-expanded={railOpen} aria-haspopup="dialog" onClick={() => setRailOpen(!railOpen)} disabled={wide}>
      {index >= 0 ? `${index + 1} of ${queue.length}` : queue.length === 0 ? "None shown" : `Not in queue (${queue.length})`}
      {!wide && <span aria-hidden="true"> ▾</span>}
    </button>
  );

  return (
    <div className={`proj-reader ${editing ? "is-editing" : ""} side-${side}`}>
      <div className="proj-reader-main">
        <div className="proj-phone-switch" role="group" aria-label="Show">
          <button className={`pill ${side === "paper" ? "active" : ""}`} aria-pressed={side === "paper"} onClick={() => setSide("paper")}>
            Paper
          </button>
          <button className={`pill ${side === "notes" ? "active" : ""}`} aria-pressed={side === "notes"} onClick={() => setSide("notes")}>
            Notes{store.notesFor(e.id).trim() ? " ✎" : ""}
          </button>
        </div>
        <div className="proj-paper" ref={pane} tabIndex={-1} aria-label="The work">
          <div className="proj-crumb">
            <span>{theme?.code}</span>
            <PriorityChip priority={current.priority} listPriority={e.priority} disabled={ctx.locked} onChange={(p) => store.setPriority(e.id, p)} />
            <span className="proj-faint">
              {posInGroup} of {sameGroup.length}
            </span>
            {groupTitle && <span className="proj-faint">· {groupTitle}</span>}
            {e.read_first && <span className="proj-first">first</span>}
          </div>
          <h3 className="proj-ptitle">
            {node && <WorkBadges work={node} size={16} />}
            {node?.title ?? e.title}
          </h3>
          <p className="proj-pcite">
            {node ? node.authors.join(", ") : e.authors} · {node?.year ?? e.year}
            {(node?.venue ?? e.container) ? ` · ${node?.venue ?? e.container}` : ""}
          </p>
          <div className="proj-flags">
            <AvailChip availability={current.availability} />
            {!agrees && <span className="proj-faint">The list said: {LIST_SAID[e.source_tag]}</span>}
            {e.number && <span className="proj-faint">Number {e.number} in the list</span>}
          </div>
          {e.checks?.map((c) => (
            <p key={c} className="proj-check">
              Check: {c}
            </p>
          ))}
          <div className="proj-links">
            {src && !(src.label === "DOI" && !node?.zotero_item_key && (!node || node.doi)) && (
              <a className="ext-link" href={src.href} target="_blank" rel="noreferrer">
                {src.label}
              </a>
            )}
            {node ? <ZoteroOrFindIt work={node} /> : <FindItButtons work={workOf(e)} />}
            {node && (
              <>
                <button className="ext-link" onClick={() => ctx.onOpenPage(node.id)}>
                  Paper page →
                </button>
                <button className="ext-link" onClick={() => ctx.onSelectPaper(node.id)}>
                  Show in graph
                </button>
              </>
            )}
            {node && current.availability === "library" && (
              <ReadingListButton mode={ctx.list.mode} onList={onList} onToggle={() => ctx.list.toggleProject(node.id, ctx.seed.reading_list_tag)} />
            )}
          </div>
          <section className="proj-fromlist" aria-label="From the reading list">
            <h4>From the reading list</h4>
            <ListNotes entry={e} />
            {e.reading_hint && <p className="proj-faint">Reading hint: {e.reading_hint}</p>}
            {e.companions?.map((c) => {
              const l = resolveCompanion(c, nodesArr);
              return (
                <p key={c.citation} className="proj-companion">
                  <b>Read with:</b> {c.citation}{" "}
                  {l ? (
                    <button className="proj-linkbtn" onClick={() => ctx.onOpenPage(l.node.id)}>
                      Paper page →
                    </button>
                  ) : c.doi ? (
                    <a className="ext-link" href={`https://doi.org/${c.doi}`} target="_blank" rel="noreferrer">
                      DOI
                    </a>
                  ) : null}
                </p>
              );
            })}
          </section>
          <div className="proj-texthead">
            <h4>{showFull ? "Full text" : "Abstract"}</h4>
            {canFull && (
              <button
                type="button"
                className="proj-linkbtn"
                aria-pressed={showFull}
                onClick={() => setFull((f) => !f)}
                title={showFull ? "Back to the abstract" : canRead ? "Read the paper here as text from its PDF in Zotero, with the AI focus passages where there are some" : "Read the full text, with the AI focus highlights where there are some"}
              >
                {showFull ? "Abstract" : "Full text"}
              </button>
            )}
          </div>
          {showFull && canRead ? (
            <Suspense fallback={<p className="proj-faint">Loading the paper...</p>}>
              <FocusPdfReader
                key={e.id}
                workId={e.id}
                paper={{ title: node?.title ?? e.title, doi: source.doi, zoteroPdfKey: source.zotero_pdf_key, zoteroPdfSynced: source.zotero_pdf_synced }}
                paperId={hasText ? node?.id : null}
                abstract={abstract}
                abstractText={node?.abstract}
                dimKey={false}
                fallback={markdown}
              />
            </Suspense>
          ) : showFull && markdown ? (
            markdown
          ) : node?.abstract ? (
            <HighlightableAbstract paperId={node.id} text={node.abstract} className="proj-abstract" showList />
          ) : node ? (
            <p className="proj-faint">No abstract held for this work.</p>
          ) : (
            <p className="proj-faint">No abstract held: this work is not in the catalogue yet.</p>
          )}
          {listRow?.note && (
            <section className="proj-listnote">
              <h4>Reading list note</h4>
              <p>{notesPlain(listRow.note)}</p>
            </section>
          )}
          <details className="proj-cited">
            <summary>As cited in the list</summary>
            <p>{e.citation}</p>
          </details>
        </div>
        <div className="proj-notes-pane">
          <NotesEditor
            key={e.id}
            ref={editor}
            ctx={ctx}
            item={current}
            onFocusChange={setEditing}
            onEscape={() => {
              editor.current?.blur();
              pane.current?.focus();
            }}
            onFinish={() => {
              store.flushNotes(e.id);
              store.setStatus(e.id, "done");
              step(1, true);
            }}
          />
          <div className="proj-stepper">
            <button className="tab-btn" onClick={() => step(-1)} disabled={!prevId}>
              ← Prev
            </button>
            {position}
            <button className="tab-btn" onClick={() => step(1)} disabled={!nextId}>
              Next →
            </button>
            <button
              className="tab-btn proj-focus-enter"
              onClick={() => {
                store.flushNotes(e.id);
                enterFocusMode(e.id);
              }}
              title="Full screen: one abstract and your notes, nothing else (f)"
            >
              Focus
            </button>
            <button className="proj-linkbtn proj-keyshelp" onClick={() => setHelp(true)} title="Keyboard shortcuts">
              Keys ?
            </button>
          </div>
        </div>
        <div className="proj-bottombar">
          <button className="tab-btn" onClick={() => step(-1)} disabled={!prevId}>
            Prev
          </button>
          {position}
          <button className="tab-btn" onClick={() => step(1)} disabled={!nextId}>
            Next
          </button>
          <button
            className="tab-btn"
            onClick={() => {
              store.flushNotes(e.id);
              enterFocusMode(e.id);
            }}
          >
            Focus
          </button>
          <button className={`tab-btn ${current.status === "done" ? "active" : ""}`} aria-pressed={current.status === "done"} disabled={ctx.locked} onClick={() => store.setStatus(e.id, current.status === "done" ? "to_read" : "done")}>
            Done
          </button>
        </div>
      </div>
      {!wide && railOpen && (
        <>
          <div className="proj-pop-back" onClick={() => setRailOpen(false)} />
          <div className="proj-pop" role="dialog" aria-label="Works in this queue" onKeyDown={(ev) => ev.key === "Escape" && setRailOpen(false)}>
            <ReaderRail ctx={ctx} currentId={e.id} onPick={pick} />
          </div>
        </>
      )}
      {help && (
        <div className="proj-modal-back" onClick={() => setHelp(false)}>
          <div className="proj-help" role="dialog" aria-modal="true" aria-label="Keyboard shortcuts" onClick={(ev) => ev.stopPropagation()}>
            <h3>Keys in the Read view</h3>
            <dl>
              <dt>j or →, k or ←</dt>
              <dd>next, previous work (not in a text field)</dd>
              <dt>Alt+J, Alt+K</dt>
              <dd>next, previous work, anywhere</dd>
              <dt>n</dt>
              <dd>write notes</dd>
              <dt>Esc</dt>
              <dd>leave the editor</dd>
              <dt>Ctrl+Enter or Cmd+Enter</dt>
              <dd>mark done and go to the next work</dd>
              <dt>d</dt>
              <dd>toggle done</dd>
              <dt>f</dt>
              <dd>focus mode: full screen, one abstract and your notes (Esc leaves)</dd>
              <dt>t</dt>
              <dd>back to the Table, at this work</dd>
              <dt>?</dt>
              <dd>this list</dd>
            </dl>
            <button className="tab-btn" autoFocus onClick={() => setHelp(false)}>
              Close
            </button>
          </div>
        </div>
      )}
    </div>
  );
};
