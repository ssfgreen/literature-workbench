import React, { useEffect, useId, useRef, useState } from "react";
import { entryIdentifier } from "../../utils/projectMatch";
import { PRIORITIES, PRIORITY_LABELS, themeProgress } from "../../utils/projectModel";
import { activeFilterCount, clearFilters, setProjectNav } from "../../utils/projectNav";
import { currentItem } from "../../utils/projectTree";
import { enterFocusMode } from "./FocusReader";
import { SideOpener, openScopeSheet, useSheetAvailable, useSheetOpen, useSideAvailable } from "./ProjectScopeBar";
import type { ProjectCtx } from "./ctx";
import { copyText, shortLabel } from "./parts";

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

/** "107 works · Read in full 0 of 30 done · Skim 0 of 38 · Cite only 0 of 32": the whole project's progress. */
export function projectStats(ctx: ProjectCtx): string {
  const progress = themeProgress(ctx.seed, ctx.state, ctx.links, undefined, ctx.listStatuses);
  // A list that marks no key works does not mention them.
  const parts = PRIORITIES.filter((p) => p !== "aside" && (p !== "key" || progress.byPriority.key.total > 0)).map((p) => `${PRIORITY_LABELS[p]} ${progress.byPriority[p].done} of ${progress.byPriority[p].total}${p === "full" ? " done" : ""}`);
  return [`${ctx.seed.entries.length} works`, ...parts].join(" · ");
}

/** A section's name as the tree shows it: "B1 Lesson planning as teachers' work", or "Discussion". */
export const sectionLabel = (t: { code: string; title: string }, sep = " "): string => (t.code === t.title ? t.title : `${t.code}${sep}${t.title}`);

export interface MenuItem {
  label: string;
  onSelect: () => void;
  disabled?: boolean;
  checked?: boolean;
  title?: string;
}

/**
 * A button that drops down a short menu. Arrow keys move through the items, Escape or a click elsewhere
 * closes it and gives the focus back to the button. While it is open the Read view's single keys pause
 * (they look for .proj-menu).
 */
export const PopMenu: React.FC<{
  label: React.ReactNode;
  ariaLabel?: string;
  title?: string;
  className?: string;
  align?: "left" | "right";
  items: MenuItem[];
  note?: React.ReactNode;
  disabled?: boolean;
}> = ({ label, ariaLabel, title, className, align = "left", items, note, disabled }) => {
  const [open, setOpen] = useState(false);
  const wrap = useRef<HTMLSpanElement>(null);
  const button = useRef<HTMLButtonElement>(null);
  const menu = useRef<HTMLDivElement>(null);
  const id = useId();
  useEffect(() => {
    if (!open) return;
    // Start on the current choice where there is one.
    (menu.current?.querySelector<HTMLElement>('[aria-checked="true"]:not(:disabled)') ?? menu.current?.querySelector<HTMLElement>('[role^="menuitem"]:not(:disabled)'))?.focus();
    const onDown = (e: MouseEvent | TouchEvent) => {
      if (wrap.current && !wrap.current.contains(e.target as Node)) setOpen(false);
    };
    document.addEventListener("mousedown", onDown);
    document.addEventListener("touchstart", onDown);
    return () => {
      document.removeEventListener("mousedown", onDown);
      document.removeEventListener("touchstart", onDown);
    };
  }, [open]);
  const close = () => {
    setOpen(false);
    button.current?.focus();
  };
  const onKeyDown = (e: React.KeyboardEvent) => {
    if (e.key === "Escape") {
      e.preventDefault();
      e.stopPropagation();
      return close();
    }
    if (e.key === "Tab") return setOpen(false);
    const list = [...(menu.current?.querySelectorAll<HTMLElement>('[role^="menuitem"]:not(:disabled)') ?? [])];
    if (list.length === 0) return;
    const at = list.indexOf(document.activeElement as HTMLElement);
    let next = -1;
    if (e.key === "ArrowDown") next = (at + 1) % list.length;
    else if (e.key === "ArrowUp") next = (at - 1 + list.length) % list.length;
    else if (e.key === "Home") next = 0;
    else if (e.key === "End") next = list.length - 1;
    if (next < 0) return;
    e.preventDefault();
    e.stopPropagation();
    list[next].focus();
  };
  const checkable = items.some((i) => i.checked !== undefined);
  return (
    <span className={`proj-popmenu ${className ?? ""}`} ref={wrap} onKeyDown={open ? onKeyDown : undefined}>
      <button ref={button} type="button" className="proj-popmenu-btn" aria-haspopup="menu" aria-expanded={open} aria-controls={open ? id : undefined} aria-label={ariaLabel} title={title} disabled={disabled} onClick={() => setOpen(!open)}>
        {label}
      </button>
      {open && (
        <div id={id} ref={menu} className={`proj-menu proj-menu-${align}`} role="menu">
          {items.map((it) => (
            <button
              key={it.label}
              type="button"
              role={checkable ? "menuitemradio" : "menuitem"}
              aria-checked={checkable ? !!it.checked : undefined}
              className="proj-menu-item"
              disabled={it.disabled}
              title={it.title}
              onClick={() => {
                close();
                it.onSelect();
              }}
            >
              {it.label}
            </button>
          ))}
          {note && <div className="proj-menu-note">{note}</div>}
        </div>
      )}
    </span>
  );
};

/** The ▾ after the section's name: go to another section of the project, or the whole project. */
export const SectionMenu: React.FC<{ ctx: ProjectCtx; label?: React.ReactNode; className?: string }> = ({ ctx, label, className }) => (
  <PopMenu
    className={`proj-secmenu ${className ?? ""}`}
    label={
      <>
        {label}
        <span className="proj-caret" aria-hidden="true">
          ▾
        </span>
      </>
    }
    ariaLabel={label ? undefined : "Go to another section"}
    title="Go to another section, or the whole project"
    items={[
      { label: "The whole project", checked: ctx.section === null, onSelect: () => setProjectNav({ section: null }) },
      ...ctx.seed.themes.map((t) => ({ label: sectionLabel(t), checked: ctx.section === t.id, onSelect: () => setProjectNav({ section: t.id }) })),
    ]}
  />
);

/** What the view puts in the header row, after the breadcrumb: its position, title or progress. */
export interface HeaderSlotProps {
  ctx: ProjectCtx;
  /** The sidebar is beside the page, so it already shows the project and section. */
  sideOpen: boolean;
}

/**
 * The project page's one header row: the sidebar's menu button when it is closed, a breadcrumb (when the
 * sidebar is not there to show where you are), the view's own summary (`Slot`), then the Table, Read, Desk, Feed and
 * Focus tabs and a "..." menu with the list's other actions. Notices about saving sit under it.
 *
 * `ownsTitle`: the view's slot shows the section's name itself (the Table), so the breadcrumb stops at the project.
 */
export const ProjectHeader: React.FC<{ ctx: ProjectCtx; onAbout: () => void; Slot: React.ComponentType<HeaderSlotProps>; ownsTitle?: boolean }> = ({ ctx, onAbout, Slot, ownsTitle }) => {
  const { seed, nav, store } = ctx;
  const [copied, setCopied] = useState<string | null>(null);
  const side = useSideAvailable();
  const sheet = useSheetAvailable();
  const sheetOpen = useSheetOpen();
  const sideOpen = side && !nav.sideClosed;
  const sectionTheme = seed.themes.find((t) => t.id === ctx.section);
  const inScope = ctx.scoped.length;
  const hidden = ctx.queue.length !== inScope;
  const missing = ctx.all.filter((it) => it.availability === "none");
  const flash = (what: string) => {
    setCopied(what);
    setTimeout(() => setCopied((c) => (c === what ? null : c)), 2500);
  };
  const withNotes = ctx.all.filter((it) => store.notesFor(it.entry.id).trim()).length;

  return (
    <section className="proj-header" aria-label={`${seed.title} project`}>
      <div className="proj-headrow">
        {side && nav.sideClosed && <SideOpener />}
        {/* Phone: where you are, as the button that opens the sheet of sections and filters, in this row
            rather than a row of its own above it. */}
        {sheet && (
          <button
            type="button"
            className="proj-scope-open"
            aria-haspopup="dialog"
            aria-expanded={sheetOpen}
            onClick={openScopeSheet}
            title="Lists, projects, sections and filters; Highlights and Learn"
            aria-label={`${seed.title}${sectionTheme ? `, ${sectionTheme.code}` : ""}: open sections and filters${activeFilterCount(nav) > 0 ? " (filters are set)" : ""}`}
          >
            <span className="proj-scope-where">
              {seed.title}
              {sectionTheme ? ` · ${sectionTheme.code}` : ""}
            </span>
            {activeFilterCount(nav) > 0 && <span className="proj-side-dot" aria-hidden="true" />}
            <span className="proj-caret" aria-hidden="true">
              ▾
            </span>
          </button>
        )}
        {!sheet && !sideOpen && !(ownsTitle && ctx.section === null) && (
          <nav className="proj-crumbs" aria-label="Where you are">
            <button
              type="button"
              className="proj-crumb-project"
              aria-current={ctx.section === null ? "page" : undefined}
              title={ctx.section ? "Show the whole project" : projectStats(ctx)}
              onClick={() => setProjectNav({ section: null })}
            >
              {seed.title}
            </button>
            <span className="proj-crumb-sep" aria-hidden="true">
              /
            </span>
            {!ownsTitle && <SectionMenu ctx={ctx} className="proj-crumb-section" label={sectionTheme ? sectionLabel(sectionTheme) : "All sections"} />}
          </nav>
        )}
        <div className="proj-headslot">
          <Slot ctx={ctx} sideOpen={sideOpen} />
        </div>
        {hidden && (
          <span className="proj-showing" role="status">
            Showing {ctx.queue.length} of {inScope} ·{" "}
            <button className="proj-linkbtn" onClick={clearFilters}>
              Clear filters
            </button>
          </span>
        )}
        <span className="proj-spacer" />
        <div className="proj-viewtabs" role="group" aria-label="View">
          <button type="button" className={`proj-viewtab ${nav.view === "table" ? "active" : ""}`} aria-pressed={nav.view === "table"} onClick={() => setProjectNav({ view: "table" })}>
            Table
          </button>
          <button
            type="button"
            className={`proj-viewtab ${nav.view === "read" ? "active" : ""}`}
            aria-pressed={nav.view === "read"}
            onClick={() => setProjectNav({ view: "read", entry: nav.entry ?? ctx.next })}
          >
            Read
          </button>
          <button
            type="button"
            className={`proj-viewtab ${nav.view === "desk" ? "active" : ""}`}
            aria-pressed={nav.view === "desk"}
            onClick={() => setProjectNav({ view: "desk" })}
            title="Every idea as a card on a desk you can pan and zoom"
          >
            Desk
          </button>
          <button
            type="button"
            className={`proj-viewtab ${nav.view === "feed" ? "active" : ""}`}
            aria-pressed={nav.view === "feed"}
            onClick={() => setProjectNav({ view: "feed" })}
            title="Your own highlights and notes, a few each day, and the idea cards to scroll"
          >
            Feed
          </button>
          <button
            type="button"
            className="proj-viewtab"
            onClick={() => {
              // From the Read view: the work on screen (which may not be nav.entry), its notes sent first.
              const open = nav.view === "read" ? (currentItem(ctx.all, ctx.queue, nav.entry, ctx.section) ?? ctx.all[0])?.entry.id ?? nav.entry : nav.entry;
              if (open) store.flushNotes(open);
              enterFocusMode(open, nav.view);
            }}
            title={`Full screen: one abstract and your notes, in priority order${nav.view === "read" ? " (f)" : ""}`}
          >
            Focus
          </button>
        </div>
        <span className="proj-faint proj-copied" role="status">
          {copied === "notes" || copied === "ids" ? "Copied." : copied === "notes-failed" || copied === "ids-failed" ? "Could not copy." : ""}
        </span>
        <PopMenu
          className="proj-more"
          align="right"
          ariaLabel="More for this list"
          title="More for this list"
          label={
            <svg width="14" height="14" viewBox="0 0 16 16" aria-hidden="true">
              <circle cx="3" cy="8" r="1.5" fill="currentColor" />
              <circle cx="8" cy="8" r="1.5" fill="currentColor" />
              <circle cx="13" cy="8" r="1.5" fill="currentColor" />
            </svg>
          }
          items={[
            { label: "About this list", onSelect: onAbout },
            {
              label: "Copy my notes",
              disabled: withNotes === 0,
              title: "Copy all your notes as Markdown, grouped by theme",
              onSelect: () => void copyText(notesMarkdown(ctx)).then((ok) => flash(ok ? "notes" : "notes-failed")),
            },
            {
              label: `Copy ${missing.length} DOIs and links`,
              disabled: missing.length === 0,
              title: "Copy the DOI or link of each work the catalogue lacks, one per line, to search a store for",
              onSelect: () => void copyText(missing.map((m) => entryIdentifier(m.entry)).join("\n")).then((ok) => flash(ok ? "ids" : "ids-failed")),
            },
          ]}
          note={projectStats(ctx)}
        />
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
    </section>
  );
};
