import React, { Suspense, lazy, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { WorkBadges } from "../WorkBadges";
import { OpenInZoteroLink, FindItButtons } from "../FindItLinks";
import { AVAILABILITY_LABELS, resolveCompanion } from "../../utils/projectMatch";
import { PRIORITY_LABELS, RELATION_LABELS, stepTarget } from "../../utils/projectModel";
import { setProjectNav } from "../../utils/projectNav";
import { currentItem } from "../../utils/projectTree";
import type { ProjectCtx } from "./ctx";
import type { HeaderSlotProps } from "./ProjectHeader";
import { NotesEditor } from "./NotesEditor";
import type { RichNotesHandle } from "./RichNotes";
import { sourceLink, workOf } from "./parts";
import { PriorityChip } from "./PriorityChip";
import { ReaderRail } from "./ReaderRail";
import { enterFocusMode } from "./FocusReader";
import { canReadPdf, type PdfSource } from "./FocusFrame";
import { FocusReadingText } from "../FocusReading";
import { useFocusIndex } from "../../utils/focusReadingStore";
import { TextHops, TextTabs, useTextViews, type TextView } from "./TextViews";
import { HighlightableAbstract } from "../HighlightableAbstract";
import type { NotedHighlight } from "../../utils/highlightNotes";
import { cancelReveal, drawnMark, revealMark } from "../../utils/revealMark";
import { notesPlain } from "../../utils/notesText";

// The paper as text from its PDF in Zotero, with the agent's passages: loaded only when it is asked for.
const FocusPdfReader = lazy(() => import("../FocusPdfReader"));

const lower = (s: string) => s.charAt(0).toLowerCase() + s.slice(1);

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
  const [shown, setShown] = useState<TextView>("abstract");
  const [checksOpen, setChecksOpen] = useState(false);
  const focusIndex = useFocusIndex();

  const current = useMemo(
    () => currentItem(ctx.all, queue, nav.entry, ctx.section) ?? ctx.all[0],
    [nav.entry, ctx.all, queue, ctx.section]
  );
  const id = current?.entry.id;
  // The checks open per work.
  useEffect(() => setChecksOpen(false), [id]);
  useEffect(() => cancelReveal, [id]);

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
      if (store.needPasscode || document.querySelector(".proj-menu, .topbar-overflow-menu, .proj-about, .proj-sheet, .ah-pop")) return;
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

  const source: PdfSource | undefined = current && (current.link?.node ?? workOf(current.entry));
  const hasText = !!current?.link && focusIndex.papers.has(current.link.node.id);
  const canRead = canReadPdf(source);
  const canFull = canRead || hasText;
  // The figures and tables are pictures of the PDF's own; without one there is only the text.
  const view: TextView = !canFull ? "abstract" : shown === "figures" && !canRead ? "text" : shown;
  const views = useTextViews(id, view, setShown);
  // Behind the abstract, the reader stays as it was left.
  const textWas = useRef<TextView>("text");
  if (view !== "abstract") textWas.current = view;
  const lastText = textWas.current;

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

  const hops = <TextHops shown={view} onShow={views.show} withFigures={canRead} off={!views.headGone} />;
  const abstract = node?.abstract ? <HighlightableAbstract paperId={node.id} text={node.abstract} className="proj-abstract" /> : undefined;
  // The stored Markdown text has a d key of its own (dimming); here d marks the work done, so its keys are off.
  const markdown = hasText && node ? <FocusReadingText paperId={node.id} workId={e.id} keysPaused abstract={abstract} hops={hops} /> : undefined;

  const openMark = (h: NotedHighlight) => {
    // On a phone the paper is behind the notes.
    setSide("paper");
    if (!drawnMark(h.id).length) views.show(h.source);
    revealMark(h.id);
  };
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
        <div className="proj-paper" ref={pane} tabIndex={-1} aria-label="The work">
          <div className="proj-meta">
            <PriorityChip variant="text" priority={current.priority} listPriority={e.priority} disabled={ctx.locked} onChange={(p) => store.setPriority(e.id, p)} />
            {e.relation && <span>· {lower(RELATION_LABELS[e.relation])}</span>}
            {e.read_first && <span>· read first</span>}
            <span title={AVAILABILITY_LABELS[current.availability]}>· {lower(AVAILABILITY_LABELS[current.availability])}</span>
            {!agrees && <span title="What the reading list said about where this work is">· the list said {LIST_SAID[e.source_tag]}</span>}
            <span title={[`${posInGroup} of ${sameGroup.length} ${PRIORITY_LABELS[current.priority]} in ${theme?.code ?? "this theme"}`, groupTitle, e.number ? `Number ${e.number} in the list` : ""].filter(Boolean).join(" · ")}>
              · {theme?.code ? `${theme.code} ` : ""}
              {posInGroup} of {sameGroup.length}
            </span>
          </div>
          <h3 className="proj-ptitle">
            {node && <WorkBadges work={node} size={16} />}
            {node?.title ?? e.title}
          </h3>
          <p className="proj-pcite">
            {node ? node.authors.join(", ") : e.authors} · {node?.year ?? e.year}
            {(node?.venue ?? e.container) ? ` · ${node?.venue ?? e.container}` : ""}
          </p>
          <div className="proj-links">
            {src && !(src.label === "DOI" && !node?.zotero_item_key && (!node || node.doi)) && (
              <a className="ext-link" href={src.href} target="_blank" rel="noreferrer">
                {src.label}
              </a>
            )}
            {node?.zotero_item_key ? <OpenInZoteroLink work={node} label="Zotero" /> : <FindItButtons work={node ?? workOf(e)} />}
            {node && (
              <>
                <button type="button" className="ext-link" onClick={() => ctx.onOpenPage(node.id)}>
                  Paper page
                </button>
                <button type="button" className="ext-link" onClick={() => ctx.onSelectPaper(node.id)} title="Show in the graph">
                  Graph
                </button>
              </>
            )}
            {!!e.checks?.length && (
              <button type="button" className="ext-link proj-checks-link" aria-expanded={checksOpen} onClick={() => setChecksOpen((o) => !o)} title={e.checks.map((c) => `Check: ${c}`).join("\n")}>
                {e.checks.length} {e.checks.length === 1 ? "check" : "checks"}
              </button>
            )}
            {node && current.availability === "library" && (
              <button
                type="button"
                className={`ext-link proj-listlink ${onList ? "is-on" : ""}`}
                disabled={ctx.list.mode === "loading" || ctx.list.mode === "error"}
                onClick={() => ctx.list.toggleProject(node.id, ctx.seed.reading_list_tag)}
                title={`${onList ? "On reading list: click to remove" : "Add to reading list"}${ctx.list.mode === "browser" ? ". No database connection here: the reading list is kept in this browser only." : ""}`}
                aria-pressed={onList}
                data-reading-toggle
              >
                {onList ? "On reading list ✓" : "Add to reading list"}
              </button>
            )}
          </div>
          {checksOpen &&
            e.checks?.map((c) => (
              <p key={c} className="proj-check">
                Check: {c}
              </p>
            ))}
          {canFull && (
            <TextTabs
              shown={view}
              onShow={views.show}
              withFigures={canRead}
              headRef={views.headRef}
              textTitle={canRead ? "Read the paper here as text from its PDF in Zotero, with the AI focus passages where there are some" : "Read the full text, with the AI focus highlights where there are some"}
            />
          )}
          {canFull && views.open && (
            <div ref={views.keptRef} className="proj-textkept" hidden={view === "abstract"}>
              {canRead ? (
                <Suspense fallback={<p className="proj-faint">Loading the paper...</p>}>
                  <FocusPdfReader
                    key={e.id}
                    workId={e.id}
                    paper={{ title: node?.title ?? e.title, doi: source?.doi, zoteroPdfKey: source?.zotero_pdf_key, zoteroPdfSynced: source?.zotero_pdf_synced }}
                    paperId={hasText ? node?.id : null}
                    promptPaper={node?.id}
                    abstract={abstract}
                    abstractText={node?.abstract}
                    dimKey={false}
                    shown={view !== "abstract"}
                    figures={lastText === "figures"}
                    hops={hops}
                    fallback={markdown}
                  />
                </Suspense>
              ) : (
                markdown
              )}
            </div>
          )}
          {view !== "abstract" ? null : node?.abstract ? (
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
          <section className="proj-fromlist" aria-label="From the reading list">
            {e.notes.map((n) => (
              <p key={n.label} className="proj-listblock">
                <span className="proj-listblock-label">{n.label}</span> {n.text}
              </p>
            ))}
            {e.reading_hint && <p className="proj-listblock proj-faint">Reading hint: {e.reading_hint}</p>}
            {e.companions?.map((c) => {
              const l = resolveCompanion(c, nodesArr);
              return (
                <p key={c.citation} className="proj-companion">
                  <span className="proj-listblock-label">Read with</span> {c.citation}{" "}
                  {l ? (
                    <button className="proj-linkbtn" onClick={() => ctx.onOpenPage(l.node.id)}>
                      Paper page →
                    </button>
                  ) : c.doi ? (
                    <a className="proj-linkbtn" href={`https://doi.org/${c.doi}`} target="_blank" rel="noreferrer">
                      DOI
                    </a>
                  ) : null}
                </p>
              );
            })}
          </section>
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
            onOpenMark={openMark}
            onEscape={() => {
              editor.current?.blur();
              // On a phone the paper is hidden behind the notes: show it before moving there.
              if (!wide) setSide("paper");
              requestAnimationFrame(() => pane.current?.focus());
            }}
            onFinish={() => {
              store.flushNotes(e.id);
              store.setStatus(e.id, "done");
              step(1, true);
            }}
            footStart={
              <>
                <button type="button" className="proj-steplink" onClick={() => step(-1)} disabled={!prevId} title="Previous work (k or ←)">
                  ← Prev
                </button>
                {/* Phone only: the bottom bar, with its Paper button, is away while typing. */}
                <button
                  type="button"
                  className="proj-steplink proj-backpaper"
                  // Keep the editor's focus until the click: blurring first brings the bottom bar back, which
                  // moves this button out from under the finger.
                  onMouseDown={(ev) => ev.preventDefault()}
                  onClick={() => {
                    editor.current?.blur();
                    setSide("paper");
                  }}
                  title="Back to the paper">
                  Paper
                </button>
              </>
            }
            footEnd={
              <>
                <button type="button" className="proj-steplink" onClick={() => step(1)} disabled={!nextId} title="Next work (j or →)">
                  Next →
                </button>
                <button type="button" className="proj-steplink proj-keyshelp" onClick={() => setHelp(true)} aria-label="Keyboard shortcuts" title="Keyboard shortcuts (?)">
                  ?
                </button>
              </>
            }
          />
        </div>
        <div className="proj-bottombar">
          <button className="tab-btn" onClick={() => step(-1)} disabled={!prevId}>
            Prev
          </button>
          {position}
          <button className="tab-btn" onClick={() => step(1)} disabled={!nextId}>
            Next
          </button>
          {/* The paper or your notes: one at a time on a phone. Focus is in the header's tabs. */}
          <button
            className="tab-btn"
            aria-pressed={side === "notes"}
            onClick={() => setSide(side === "notes" ? "paper" : "notes")}
            title={side === "notes" ? "Back to the paper" : "Your notes on this work (n)"}
          >
            {side === "notes" ? "Paper" : `Notes${store.notesFor(e.id).trim() ? " ✎" : ""}`}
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

/**
 * The Read view's part of the page header (see HeaderSlotProps in ProjectHeader.tsx): where the open work
 * is in the queue, "1 of 20". The breadcrumb before it is the header's own.
 */
export const ReadHeaderSlot: React.FC<HeaderSlotProps> = ({ ctx }) => {
  const current = currentItem(ctx.all, ctx.queue, ctx.nav.entry, ctx.section) ?? ctx.all[0];
  if (!current) return null;
  const index = ctx.queue.findIndex((q) => q.entry.id === current.entry.id);
  return (
    <span className="proj-headpos">
      {index >= 0 ? `${index + 1} of ${ctx.queue.length}` : ctx.queue.length === 0 ? "None shown" : `Not in queue (${ctx.queue.length})`}
    </span>
  );
};
