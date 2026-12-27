import React, { useEffect, useId, useMemo, useState } from "react";
import { FindItButtons, ZoteroOrFindIt } from "../FindItLinks";
import { notesPlain } from "../../utils/notesText";
import { isFullRead, PRIORITIES, PRIORITY_LABELS, RELATION_LABELS, themeProgress, type QueueItem } from "../../utils/projectModel";
import { setProjectNav } from "../../utils/projectNav";
import { copyText, AvailChip, ListNotes, StatusSelect, shortLabel, sourceLink, workOf } from "./parts";
import { PriorityChip } from "./PriorityChip";
import type { ProjectCtx } from "./ctx";
import { SectionMenu, projectStats, sectionLabel, type HeaderSlotProps } from "./ProjectHeader";
import type { Priority, ProjectTheme } from "../../utils/projectTypes";
import { HighlightableAbstract } from "../HighlightableAbstract";
import { WorkBadges } from "../WorkBadges";
import { bookKind, coreChapters, chapterSearchWork, shortCite } from "../../utils/workGuide";
import type { PaperNode } from "../../types";

interface Section {
  id: string;
  title: string;
  code?: string;
  theme?: ProjectTheme;
  priority?: Priority;
  items: QueueItem[];
}

const clip = (s: string, n: number) => (s.length > n ? `${s.slice(0, n).trimEnd()}...` : s);

const ThemeBar: React.FC<{ ctx: ProjectCtx; themeId: string }> = ({ ctx, themeId }) => {
  const p = themeProgress(ctx.seed, ctx.state, ctx.links, themeId, ctx.listStatuses);
  return (
    <div className="proj-bar-wrap">
      <div className="proj-bar" aria-hidden="true">
        {(["key", "full", "skim", "cite"] as const).map((k) => (
          <span key={k} className={`proj-seg proj-seg-${k}`} style={{ flexGrow: p.byPriority[k].total || 0 }}>
            <i style={{ width: `${p.byPriority[k].total ? (100 * p.byPriority[k].done) / p.byPriority[k].total : 0}%` }} />
          </span>
        ))}
      </div>
      <span className="proj-faint">
        {p.byPriority.key.done + p.byPriority.full.done} of {p.byPriority.key.total + p.byPriority.full.total} read in full done
      </span>
    </div>
  );
};

const Summary: React.FC<{ text: string }> = ({ text }) => {
  const [open, setOpen] = useState(false);
  return (
    <p className={`proj-summary ${open ? "open" : ""}`}>
      {text}{" "}
      <button className="proj-linkbtn" onClick={() => setOpen(!open)} aria-expanded={open}>
        {open ? "less" : "more"}
      </button>
    </p>
  );
};

/**
 * A priority group's row that also carries the section's summary: "Read in full (7) · Ordered by ... More".
 * More opens the summary in a full-width row under it.
 */
const SummaryGroupRow: React.FC<{ name: string; summary: string; children: React.ReactNode }> = ({ name, summary, children }) => {
  const [open, setOpen] = useState(false);
  const id = useId();
  return (
    <>
      <tr className="proj-sub">
        <th colSpan={7} scope="colgroup">
          {children}{" "}
          <button className="proj-linkbtn proj-sub-more" aria-expanded={open} aria-controls={id} aria-label={`${open ? "Less" : "More"} about ${name}`} onClick={() => setOpen(!open)}>
            {open ? "Less" : "More"}
          </button>
        </th>
      </tr>
      <tr className="proj-sub proj-sub-summary" id={id} hidden={!open}>
        <td colSpan={7}>
          <p className="proj-sub-summary-text">{summary}</p>
        </td>
      </tr>
    </>
  );
};

const Row: React.FC<{ ctx: ProjectCtx; item: QueueItem; showTheme: boolean; rankNum?: number }> = ({ ctx, item, showTheme, rankNum }) => {
  const [open, setOpen] = useState(false);
  const { entry: e, link } = item;
  const { store } = ctx;
  const notes = store.notesFor(e.id);
  const src = sourceLink(e);
  const theme = ctx.seed.themes.find((t) => t.id === e.theme);
  const node = link?.node;
  const label = shortLabel(e);
  return (
    <tr
      className={`proj-row ${item.status === "done" ? "is-done" : ""} ${item.priority === "aside" ? "is-aside" : ""} ${open ? "is-open" : ""}`}
      data-entry={e.id}
      onClick={(ev) => {
        if ((ev.target as HTMLElement).closest("button, a, select, input, [role=menu]")) return;
        setOpen(!open);
      }}
    >
      <td className="proj-c-num" data-label="#" title={e.read_first ? "The list says to read this one first" : undefined}>
        {rankNum ?? e.number ?? ""}
        {e.read_first && <span className="proj-sr"> (read first)</span>}
      </td>
      <td className="proj-c-work" data-label="Work">
        <button className="proj-title" onClick={() => ctx.openRead(e.id)} title="Open in the Read view">
          {node && <WorkBadges work={node} />}
          {node?.title ?? e.title}
        </button>
        <div className="proj-faint proj-workmeta">
          {label}
          {(node?.venue ?? e.container) ? ` · ${node?.venue ?? e.container}` : ""}
          {showTheme && theme ? ` · ${theme.code}` : ""}
        </div>
      </td>
      <td className="proj-c-prio" data-label="Priority">
        <PriorityChip priority={item.priority} listPriority={e.priority} disabled={ctx.locked} onChange={(p) => store.setPriority(e.id, p)} />
        {e.relation && <div className="proj-relation">{RELATION_LABELS[e.relation]}</div>}
      </td>
      <td className="proj-c-list" data-label="The list's notes">
        {/* Closed: the first of the list's notes (its WHY), clamped. Open: all of them, then the rest. */}
        <ListNotes entry={open ? e : { ...e, notes: e.notes.slice(0, 1) }} clamp={open ? undefined : 3} />
        <span className="proj-moreline">
          <button className="proj-linkbtn proj-morebtn" aria-expanded={open} aria-label={`${open ? "Less" : "More"} on ${label}`} onClick={() => setOpen(!open)}>
            {open ? "Less" : "More"}
          </button>
          {!open && e.checks && e.checks.length > 0 && (
            <span className="proj-checkmark" title={e.checks.join("\n")}>
              check
            </span>
          )}
        </span>
        {open && (
          <div className="proj-expand">
            {e.read_first && <p className="proj-faint">The list says to read this one first.</p>}
            <p className="proj-expand-flags">
              <AvailChip availability={item.availability} />
              {node && (
                <button className="proj-linkbtn" onClick={() => ctx.onOpenPage(node.id)}>
                  Paper page →
                </button>
              )}
            </p>
            {e.reading_hint && <p className="proj-faint">Reading hint: {e.reading_hint}</p>}
            {e.companions?.map((c) => (
              <p key={c.citation} className="proj-faint">
                Read with: {c.citation}
              </p>
            ))}
            {e.checks?.map((c) => (
              <p key={c} className="proj-check">
                Check: {c}
              </p>
            ))}
            {node?.abstract && (
              <>
                <h5>Abstract</h5>
                <HighlightableAbstract paperId={node.id} text={node.abstract} />
              </>
            )}
          </div>
        )}
      </td>
      <td className="proj-c-status" data-label="Status">
        <StatusSelect value={item.status} disabled={ctx.locked} label={label} onChange={(s) => store.setStatus(e.id, s)} />
      </td>
      <td className="proj-c-notes" data-label="My notes">
        <button className={`proj-notesbtn ${notes ? "has" : ""}`} onClick={() => ctx.openRead(e.id, true)} aria-label={`${notes ? "Open" : "Add"} notes on ${label}`}>
          <span className="proj-pencil" aria-hidden="true">
            ✎
          </span>
          {notes ? <span className="proj-notes-preview">{clip(notesPlain(notes), 400)}</span> : "Add note"}
        </button>
        {store.failedIds.includes(e.id) && <span className="proj-flag proj-flag-bad">Not saved</span>}
      </td>
      <td className="proj-c-src" data-label="Source">
        {node?.zotero_item_key ? (
          <ZoteroOrFindIt work={node} />
        ) : node ? (
          <div className="link-row">
            {src && !(src.label === "DOI" && node.doi) && (
              <a className="ext-link" href={src.href} target="_blank" rel="noreferrer">
                {src.label}
              </a>
            )}
            <FindItButtons work={node} />
          </div>
        ) : (
          // Not in the store: always the find links (DiscoverEd, and the DOI or a Google search),
          // plus the list's own arXiv id or link when it has one.
          <div className="link-row">
            {src && src.label !== "DOI" && (
              <a className="ext-link" href={src.href} target="_blank" rel="noreferrer">
                {src.label}
              </a>
            )}
            <FindItButtons work={workOf(e)} />
          </div>
        )}
      </td>
    </tr>
  );
};

/**
 * A book, hidden: in its place the chapters its reading guide says to get and the papers that stand in for
 * it, one line each. A book with no guide yet says so, so it is not lost from the list.
 */
const BookStandIns: React.FC<{ ctx: ProjectCtx; item: QueueItem; book: PaperNode }> = ({ ctx, item, book }) => {
  const guide = book.reading_guide;
  const chapters = coreChapters(guide);
  const proxies = guide?.proxies ?? [];
  const byDoi = useMemo(() => {
    const m = new Map<string, PaperNode>();
    for (const n of ctx.nodes.values()) if (n.doi) m.set(n.doi.toLowerCase(), n);
    return m;
  }, [ctx.nodes]);
  const cite = shortCite(book);
  const done = item.status === "done";
  return (
    <tr className={`proj-row proj-standin-row ${done ? "is-done" : ""}`} data-entry={item.entry.id}>
      <td className="proj-c-num" data-label="#">
        {item.entry.number ?? ""}
      </td>
      <td colSpan={6} className="proj-standin">
        <div className="proj-standin-head">
          <span className="proj-faint">In place of the book</span>{" "}
          <button className="proj-linkbtn" onClick={() => ctx.onOpenPage(book.id)} title={book.title}>
            <WorkBadges work={book} size={12} />
            {cite}, {book.title}
          </button>
        </div>
        {chapters.length === 0 && proxies.length === 0 ? (
          <p className="proj-faint proj-standin-none">No chapters or papers to read instead yet: the book has no reading guide.</p>
        ) : (
          <ul className="proj-standin-list">
            {chapters.map((c) => {
              const work = c.doi ? byDoi.get(c.doi.toLowerCase()) : undefined;
              return (
                <li key={`c:${c.label}:${c.title}`}>
                  <span className="proj-standin-kind">Chapter</span>
                  <span className="proj-standin-title">
                    {c.label && <b>{c.label} </b>}
                    {work ? (
                      <button className="proj-linkbtn" onClick={() => ctx.onOpenPage(work.id)}>
                        <WorkBadges work={work} size={12} />
                        {c.title}
                      </button>
                    ) : (
                      c.title
                    )}
                    {c.pages && <span className="proj-faint"> · pp. {c.pages}</span>}
                  </span>
                  <span className="proj-standin-links">
                    {work ? <ZoteroOrFindIt work={work} /> : <FindItButtons work={{ ...chapterSearchWork(c, book), year: book.year, doi: c.doi }} />}
                  </span>
                  {c.why && <span className="proj-faint proj-standin-why">{c.why}</span>}
                </li>
              );
            })}
            {proxies.map((p) => {
              const work = (p.item_id ? ctx.nodes.get(p.item_id) : undefined) ?? (p.doi ? byDoi.get(p.doi.toLowerCase()) : undefined);
              return (
                <li key={`p:${p.title}`}>
                  <span className="proj-standin-kind">Paper</span>
                  <span className="proj-standin-title">
                    {work ? (
                      <button className="proj-linkbtn" onClick={() => ctx.onOpenPage(work.id)}>
                        <WorkBadges work={work} size={12} />
                        {p.title}
                      </button>
                    ) : (
                      p.title
                    )}
                    <span className="proj-faint"> · {shortCite(p)}</span>
                  </span>
                  <span className="proj-standin-links">
                    {work ? (
                      <ZoteroOrFindIt work={work} />
                    ) : p.url && !p.doi ? (
                      <a className="ext-link" href={p.url} target="_blank" rel="noreferrer">
                        Link
                      </a>
                    ) : (
                      <FindItButtons work={{ title: p.title, authors: p.authors, year: p.year, doi: p.doi }} />
                    )}
                  </span>
                  {p.why && <span className="proj-faint proj-standin-why">{p.why}</span>}
                </li>
              );
            })}
          </ul>
        )}
      </td>
    </tr>
  );
};

const OrphanNotes: React.FC<{ ctx: ProjectCtx }> = ({ ctx }) => {
  const orphans = [...ctx.store.rows.values()].filter((r) => !ctx.entries.has(r.entry_id) && r.notes);
  // Notes shared with another list belong to works that list holds.
  if (orphans.length === 0 || ctx.seed.notes_from) return null;
  const text = orphans.map((r) => `${r.entry_id}\n${r.notes}`).join("\n\n");
  return (
    <details className="proj-foot">
      <summary>
        {orphans.length} {orphans.length === 1 ? "note belongs" : "notes belong"} to works no longer in this list
      </summary>
      <button className="tab-btn" onClick={() => void copyText(text)}>
        Copy these notes
      </button>
      {orphans.map((r) => (
        <div key={r.entry_id} className="proj-orphan">
          <b>{r.entry_id}</b>
          <pre>{r.notes}</pre>
        </div>
      ))}
    </details>
  );
};

export const ProjectTable: React.FC<{ ctx: ProjectCtx }> = ({ ctx }) => {
  const { seed, nav } = ctx;
  const sections = useMemo<Section[]>(() => {
    if (nav.order === "ranked") {
      return [{ id: "ranked", title: "Priority-ranked reading order", items: ctx.queue }];
    }
    if (nav.order === "deepest") {
      return PRIORITIES.map((p) => ({ id: `p-${p}`, title: PRIORITY_LABELS[p], priority: p, items: ctx.queue.filter((q) => q.priority === p) })).filter((s) => s.items.length > 0 || ctx.queue.length === 0);
    }
    return seed.themes
      .filter((t) => !ctx.section || t.id === ctx.section)
      .map((t) => ({ id: t.id, title: t.title, code: t.code, theme: t, items: ctx.queue.filter((q) => q.entry.theme === t.id) }));
  }, [seed, ctx.queue, ctx.section, nav.order]);

  // Back from the Read view ("t"): scroll to the work that was open.
  useEffect(() => {
    if (!nav.scrollTo) return;
    const el = document.querySelector(`[data-entry="${CSS.escape(nav.scrollTo)}"]`);
    if (el) el.scrollIntoView({ block: "center" });
    setProjectNav({ scrollTo: null });
  }, [nav.scrollTo]);

  const isCollapsed = (id: string) => nav.collapsed[id] ?? (id === "set-aside" && !ctx.section);
  const jump = (id: string) => {
    if (isCollapsed(id)) setProjectNav({ collapsed: { ...nav.collapsed, [id]: false } });
    requestAnimationFrame(() => document.getElementById(`proj-sec-${id}`)?.scrollIntoView({ block: "start" }));
  };

  if (ctx.queue.length === 0)
    return (
      <div className="proj-empty">
        <p>No works match these filters.</p>
      </div>
    );

  return (
    <div className="proj-table-view">
      {sections.length > 1 && <nav className="proj-jump" aria-label="Jump to">
        {sections.map((s) => (
          <button key={s.id} className="proj-linkbtn" onClick={() => jump(s.id)}>
            {s.code ?? s.title} <span className="proj-faint">{s.items.length}</span>
          </button>
        ))}
      </nav>}
      {sections.map((s) => {
        // One section of the list, chosen in the sidebar: the page header already names it and shows its
        // progress, so the table goes straight under it, with no heading of its own (and no collapsing).
        const headless = !!s.theme && s.theme.id === ctx.section && sections.length === 1;
        const collapsed = !headless && isCollapsed(s.id);
        const total = s.theme ? seed.entries.filter((e) => e.theme === s.theme!.id).length : s.items.length;
        const summary = s.theme?.summary?.trim();
        let lastPriority: Priority | null = null;
        let lastGroup: string | undefined;
        let summaryPlaced = false;
        return (
          <section key={s.id} id={`proj-sec-${s.id}`} className={`proj-section ${headless ? "is-headless" : ""}`} aria-label={headless && s.theme ? sectionLabel(s.theme, " · ") : undefined}>
            {!headless && <header className="proj-sec-head">
              <button className="proj-collapse" aria-expanded={!collapsed} onClick={() => setProjectNav({ collapsed: { ...nav.collapsed, [s.id]: !collapsed } })}>
                <span aria-hidden="true">{collapsed ? "▸" : "▾"}</span>
                <h3>
                  {s.code && s.code !== s.title ? `${s.code} · ` : ""}
                  {s.title}
                </h3>
              </button>
              <span className="proj-faint">
                {s.items.length === total ? total : `${s.items.length} of ${total}`} {total === 1 ? "work" : "works"}
              </span>
              {s.theme && <ThemeBar ctx={ctx} themeId={s.theme.id} />}
            </header>}
            {!collapsed && s.items.length === 0 && (
              <>
                {summary && <Summary text={summary} />}
                <p className="proj-faint proj-none">No works</p>
              </>
            )}
            {!collapsed && s.items.length > 0 && (
              <div className="proj-table-wrap">
                <table className="proj-table">
                  <thead>
                    <tr>
                      <th scope="col">#</th>
                      <th scope="col">Work</th>
                      <th scope="col">Priority</th>
                      <th scope="col">The list's notes</th>
                      <th scope="col">Status</th>
                      <th scope="col">My notes</th>
                      <th scope="col">Source</th>
                    </tr>
                  </thead>
                  {s.items.map((it, idx) => {
                    const subs: React.ReactNode[] = [];
                    if ((nav.order === "list" || nav.order === "ranked") && it.priority !== lastPriority) {
                      lastPriority = it.priority;
                      lastGroup = undefined;
                      const count = s.items.filter((x) => x.priority === it.priority).length;
                      // The section's summary hangs off its first group row, behind a "More".
                      const withSummary = !!summary && !summaryPlaced;
                      summaryPlaced = true;
                      subs.push(
                        withSummary ? (
                          <SummaryGroupRow key={`p-${it.priority}`} name={s.theme ? sectionLabel(s.theme, " · ") : s.title} summary={summary!}>
                            {PRIORITY_LABELS[it.priority]} ({count})
                            {s.theme?.priority_notes[it.priority] && <span className="proj-faint"> · {s.theme.priority_notes[it.priority]}</span>}
                          </SummaryGroupRow>
                        ) : (
                          <tr key={`p-${it.priority}`} className="proj-sub">
                            <th colSpan={7} scope="colgroup">
                              {PRIORITY_LABELS[it.priority]} ({count})
                              {s.theme?.priority_notes[it.priority] && <span className="proj-faint"> · {s.theme.priority_notes[it.priority]}</span>}
                            </th>
                          </tr>
                        )
                      );
                    }
                    const group = it.entry.group && isFullRead(it.priority) ? it.entry.group : undefined;
                    if (nav.order === "list" && s.theme?.groups && group && group !== lastGroup) {
                      lastGroup = group;
                      subs.push(
                        <tr key={`g-${group}`} className="proj-sub proj-sub-group">
                          <th colSpan={7}>{s.theme.groups.find((g) => g.id === group)?.title ?? group}</th>
                        </tr>
                      );
                    }
                    return (
                      <tbody key={it.entry.id} className="proj-rowgroup">
                        {subs}
                        {nav.hideBooks && it.link?.node && bookKind(it.link.node) === "book" ? (
                          <BookStandIns ctx={ctx} item={it} book={it.link.node} />
                        ) : (
                          <Row ctx={ctx} item={it} showTheme={nav.order !== "list"} rankNum={nav.order === "ranked" ? idx + 1 : undefined} />
                        )}
                      </tbody>
                    );
                  })}
                </table>
              </div>
            )}
          </section>
        );
      })}
      <TaggedElsewhere ctx={ctx} />
      <OrphanNotes ctx={ctx} />
    </div>
  );
};

/** Works tagged with the project on the plain reading list that the project does not hold. */
const TaggedElsewhere: React.FC<{ ctx: ProjectCtx }> = ({ ctx }) => {
  const tag = ctx.seed.reading_list_tag;
  const inProject = new Set([...ctx.links.values()].map((l) => l.node.id));
  const extra = ctx.list.items.filter((it) => it.projects.includes(tag) && !inProject.has(it.item_id));
  if (extra.length === 0) return null;
  return (
    <details className="proj-foot">
      <summary>
        {extra.length} {extra.length === 1 ? "work is" : "works are"} tagged {tag} on the reading list but {extra.length === 1 ? "is" : "are"} not in this project
      </summary>
      <ul>
        {extra.map((it) => {
          const n = ctx.nodes.get(it.item_id);
          return (
            <li key={it.item_id}>
              {n ? (
                <button className="proj-linkbtn" onClick={() => ctx.onOpenPage(it.item_id)}>
                  {n.title}
                </button>
              ) : (
                it.item_id
              )}
            </li>
          );
        })}
      </ul>
    </details>
  );
};

/**
 * The Table view's part of the page header (see HeaderSlotProps in ProjectHeader.tsx): the section's name
 * as a heading, its size and its progress; for the whole project, its name and progress in words.
 * The ▾ before the name goes to another section.
 */
export const TableHeaderSlot: React.FC<HeaderSlotProps> = ({ ctx }) => {
  const theme = ctx.seed.themes.find((t) => t.id === ctx.section);
  if (!theme)
    return (
      <span className="proj-headtitle-wrap">
        <SectionMenu ctx={ctx} className="proj-headcaret" />
        <h2 className="proj-headtitle">{ctx.seed.title}</h2>
        <span className="proj-faint">{projectStats(ctx)}</span>
      </span>
    );
  const total = ctx.scoped.length;
  return (
    <span className="proj-headtitle-wrap">
      <SectionMenu ctx={ctx} className="proj-headcaret" />
      <h2 className="proj-headtitle">{sectionLabel(theme, " · ")}</h2>
      <span className="proj-faint">
        {total} {total === 1 ? "work" : "works"}
      </span>
      <ThemeBar ctx={ctx} themeId={theme.id} />
    </span>
  );
};
