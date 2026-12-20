import React, { useEffect, useRef, useState } from "react";
import { AVAILABILITY_LABELS, entryIdentifier, type Availability } from "../../utils/projectMatch";
import { PRIORITIES, PRIORITY_LABELS, STATUSES, STATUS_LABELS, themeProgress } from "../../utils/projectModel";
import { clearFilters, setProjectNav, toggleIn } from "../../utils/projectNav";
import { enterFocusMode } from "./FocusReader";
import type { ProjectCtx } from "./ctx";
import { nothingToContinue } from "../../utils/projectTree";
import { copyText, shortLabel } from "./parts";

const AVAILABILITIES: Availability[] = ["library", "candidate", "none"];

/** Markdown of the owner's notes, grouped by theme, in the list's order. */
export function notesMarkdown(ctx: ProjectCtx): string {
  const out: string[] = [`# ${ctx.seed.title}: my notes`];
  for (const t of ctx.seed.themes) {
    const items = ctx.all.filter((it) => it.entry.theme === t.id && ctx.store.notesFor(it.entry.id).trim());
    if (items.length === 0) continue;
    out.push("", `## ${t.code}${t.title !== t.code ? ` · ${t.title}` : ""}`);
    for (const it of items) out.push("", `### ${shortLabel(it.entry)}: ${it.entry.title}`, "", ctx.store.notesFor(it.entry.id).trim());
  }
  return out.join("\n") + "\n";
}

const Group: React.FC<{ label: string; children: React.ReactNode }> = ({ label, children }) => (
  <div className="proj-fgroup" role="group" aria-label={label}>
    <span className="proj-flabel">{label}</span>
    <div className="proj-fpills">{children}</div>
  </div>
);

/** The sync passcode prompt and the notices about notes not saved. Shown in the header, or in focus mode. */
export const SaveNotices: React.FC<{ ctx: ProjectCtx }> = ({ ctx }) => {
  const { store } = ctx;
  const [passcode, setPasscode] = useState("");
  const passcodeInput = useRef<HTMLInputElement>(null);
  // Focus the passcode field when the prompt appears, but never take the focus from a field the owner is
  // typing in (the notes editor above all): the prompt can appear while an autosave is out.
  useEffect(() => {
    if (!store.needPasscode) return;
    const el = document.activeElement as HTMLElement | null;
    const typing = !!el && (el.tagName === "TEXTAREA" || el.tagName === "INPUT" || el.tagName === "SELECT" || el.isContentEditable);
    if (!typing) passcodeInput.current?.focus();
  }, [store.needPasscode]);
  return (
    <>
      {store.needPasscode && (
        <form
          className="proj-notice proj-notice-bad proj-passcode"
          role="alert"
          onSubmit={(e) => {
            e.preventDefault();
            if (passcode.trim()) {
              store.submitPasscode(passcode.trim());
              setPasscode("");
            }
          }}
        >
          <span>Enter the sync passcode to save your changes. Your notes are kept meanwhile.</span>
          <input ref={passcodeInput} className="search-input" type="password" aria-label="Sync passcode" placeholder="Passcode" value={passcode} onChange={(e) => setPasscode(e.target.value)} />
          <button className="tab-btn" type="submit">
            Save
          </button>
          <button className="tab-btn" type="button" onClick={store.dismissError}>
            Not now
          </button>
        </form>
      )}
      {store.failedIds.length > 0 && !store.needPasscode && !store.saving && (
        <p className="proj-notice proj-notice-bad" role="status">
          {store.failedIds.length} {store.failedIds.length === 1 ? "note" : "notes"} not saved ·{" "}
          <button className="proj-linkbtn" onClick={() => store.retryNotes()}>
            Retry all
          </button>
        </p>
      )}
      {store.error && !store.needPasscode && (
        <p className="proj-notice proj-notice-bad" role="alert">
          {store.error}{" "}
          <button className="tab-btn" onClick={store.dismissError}>
            Dismiss
          </button>
        </p>
      )}

    </>
  );
};

export const ProjectHeader: React.FC<{ ctx: ProjectCtx; onAbout: () => void }> = ({ ctx, onAbout }) => {
  const { seed, nav, store } = ctx;
  const [copied, setCopied] = useState<string | null>(null);
  const [filtersOpen, setFiltersOpen] = useState(false);
  const [phone, setPhone] = useState(() => typeof matchMedia === "function" && matchMedia("(max-width: 760px)").matches);
  useEffect(() => {
    const m = matchMedia("(max-width: 760px)");
    const on = () => setPhone(m.matches);
    on();
    m.addEventListener("change", on);
    return () => m.removeEventListener("change", on);
  }, []);
  // The filters fold away in the Read view and on a phone, behind one button.
  const reading = nav.view === "read" || phone;
  const active = nav.priorities.length + nav.statuses.length + nav.availability.length + (nav.find.trim() ? 1 : 0);
  const progress = themeProgress(seed, ctx.state, ctx.links, undefined, ctx.listStatuses);
  const sectionTheme = seed.themes.find((t) => t.id === ctx.section);
  const inScope = ctx.scoped.length;
  const hidden = ctx.queue.length !== inScope;
  const missing = ctx.all.filter((it) => it.availability === "none");
  const next = ctx.next ? ctx.entries.get(ctx.next) : undefined;
  const flash = (what: string) => {
    setCopied(what);
    setTimeout(() => setCopied((c) => (c === what ? null : c)), 2500);
  };
  const withNotes = ctx.all.filter((it) => store.notesFor(it.entry.id).trim()).length;

  return (
    <section className="proj-header" aria-label={`${seed.title} project`}>
      <div className="proj-title-row">
        <h2>{seed.title}</h2>
        <div className="proj-toggle" role="group" aria-label="View">
          <button className={`pill ${nav.view === "table" ? "active" : ""}`} aria-pressed={nav.view === "table"} onClick={() => setProjectNav({ view: "table" })}>
            Table
          </button>
          <button
            className={`pill ${nav.view === "read" ? "active" : ""}`}
            aria-pressed={nav.view === "read"}
            onClick={() => setProjectNav({ view: "read", entry: nav.entry ?? ctx.next })}
          >
            Read
          </button>
          <button className="pill" onClick={() => enterFocusMode(nav.entry, nav.view)} title="Full screen: one abstract and your notes, in priority order">
            Focus
          </button>
        </div>
      </div>
      {sectionTheme && (
        <p className="proj-section-line">
          Section in view: <b>{sectionTheme.code === sectionTheme.title ? sectionTheme.title : `${sectionTheme.code} ${sectionTheme.title}`}</b> ({inScope} {inScope === 1 ? "work" : "works"}) ·{" "}
          <button className="proj-linkbtn" onClick={() => setProjectNav({ section: null })}>
            Show the whole project
          </button>
        </p>
      )}
      <p className="proj-counts">
        {seed.entries.length} works
        {PRIORITIES.filter((p) => p !== "aside").map((p) => (
          <span key={p}>
            {" "}
            · {PRIORITY_LABELS[p]} {progress.byPriority[p].done}
            {p === "full" ? " of " : " of "}
            {progress.byPriority[p].total}
            {p === "full" ? " done" : ""}
          </span>
        ))}
      </p>
      <div className="proj-actions">
        {next ? (
          <button className="proj-continue" onClick={() => ctx.openRead(next.id)}>
            Continue: <b>{shortLabel(next)}</b> →
          </button>
        ) : (
          <span className="proj-faint">{nothingToContinue(ctx.queue, ctx.scoped)}</span>
        )}
        {phone && (
          <button className="tab-btn proj-focus-start" onClick={() => enterFocusMode(nav.entry, nav.view)}>
            Focus mode ⤢
          </button>
        )}
        <span className="proj-spacer" />
        {reading && (
          <button className="tab-btn" aria-expanded={filtersOpen} onClick={() => setFiltersOpen(!filtersOpen)}>
            Filters{active ? ` (${active})` : ""} {filtersOpen ? "▴" : "▾"}
          </button>
        )}
        <button className="tab-btn" onClick={onAbout}>
          About this list ▸
        </button>
        <button
          className="tab-btn"
          disabled={withNotes === 0}
          title="Copy all your notes as Markdown, grouped by theme"
          onClick={() => void copyText(notesMarkdown(ctx)).then((ok) => flash(ok ? "notes" : "notes-failed"))}
        >
          Copy my notes
        </button>
        <span className="proj-faint" role="status">
          {copied === "notes" ? "Copied." : copied === "notes-failed" ? "Could not copy." : copied === "ids" ? "Copied." : copied === "ids-failed" ? "Could not copy." : ""}
        </span>
      </div>

      {store.mode === "browser" && <p className="proj-notice">No database connection here: notes and statuses are kept in this browser only.</p>}
      {store.mode === "error" && (
        <p className="proj-notice proj-notice-bad" role="alert">
          {store.loadError ?? "Your notes could not be loaded."} You can read the list but not change it.{" "}
          <button className="tab-btn" onClick={store.retryLoad}>
            Try again
          </button>
        </p>
      )}
      {!nav.focusMode && <SaveNotices ctx={ctx} />}

      <div className="proj-filters" hidden={reading && !filtersOpen}>
        <Group label="Priority">
          {PRIORITIES.map((p) => (
            <button key={p} className={`pill ${nav.priorities.includes(p) ? "active" : ""}`} aria-pressed={nav.priorities.includes(p)} onClick={() => setProjectNav({ priorities: toggleIn(nav.priorities, p) })}>
              {PRIORITY_LABELS[p]}
            </button>
          ))}
        </Group>
        <Group label="Status">
          {STATUSES.map((s) => (
            <button key={s} className={`pill ${nav.statuses.includes(s) ? "active" : ""}`} aria-pressed={nav.statuses.includes(s)} onClick={() => setProjectNav({ statuses: toggleIn(nav.statuses, s) })}>
              {STATUS_LABELS[s]}
            </button>
          ))}
        </Group>
        <Group label="In store">
          {AVAILABILITIES.map((a) => (
            <button key={a} className={`pill ${nav.availability.includes(a) ? "active" : ""}`} aria-pressed={nav.availability.includes(a)} onClick={() => setProjectNav({ availability: toggleIn(nav.availability, a) })}>
              {AVAILABILITY_LABELS[a]}
            </button>
          ))}
          <button
            className="pill"
            disabled={missing.length === 0}
            title="Copy the DOI or link of each work the catalogue lacks, one per line, to search a store for"
            onClick={() => void copyText(missing.map((m) => entryIdentifier(m.entry)).join("\n")).then((ok) => flash(ok ? "ids" : "ids-failed"))}
          >
            Copy {missing.length} DOIs and links
          </button>
        </Group>
        <Group label="Books">
          <button
            className={`pill ${nav.hideBooks ? "active" : ""}`}
            aria-pressed={nav.hideBooks}
            title="Hide each book and list in its place the chapters to get, or the papers that stand in for it"
            onClick={() => setProjectNav({ hideBooks: !nav.hideBooks })}
          >
            Chapters and papers instead of books
          </button>
        </Group>
        <Group label="Order">
          <button className={`pill ${nav.order === "list" ? "active" : ""}`} aria-pressed={nav.order === "list"} onClick={() => setProjectNav({ order: "list" })}>
            List
          </button>
          <button className={`pill ${nav.order === "deepest" ? "active" : ""}`} aria-pressed={nav.order === "deepest"} onClick={() => setProjectNav({ order: "deepest" })}>
            Deepest first
          </button>
          <button className={`pill ${nav.order === "ranked" ? "active" : ""}`} aria-pressed={nav.order === "ranked"} onClick={() => setProjectNav({ order: "ranked" })}>
            Ranked
          </button>
        </Group>
        <div className="proj-fgroup proj-find">
          <label className="proj-flabel" htmlFor="proj-find">
            Find
          </label>
          <input id="proj-find" className="search-input" type="search" placeholder="Title, author, notes" value={nav.find} onChange={(e) => setProjectNav({ find: e.target.value })} />
        </div>
      </div>
      <p className="proj-showing" role="status" aria-live="polite">
        {hidden && (
          <>
            Showing {ctx.queue.length} of {inScope} ·{" "}
            <button className="proj-linkbtn" onClick={clearFilters}>
              Clear filters
            </button>
          </>
        )}
      </p>
    </section>
  );
};
