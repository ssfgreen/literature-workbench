import React from "react";
import { AVAILABILITY_LABELS, type Availability } from "../../utils/projectMatch";
import { PRIORITIES, PRIORITY_LABELS, STATUSES, STATUS_LABELS } from "../../utils/projectModel";
import { activeFilterCount, clearFilters, setProjectNav, toggleIn, useProjectNav } from "../../utils/projectNav";

const AVAILABILITIES: Availability[] = ["library", "candidate", "none"];

const Group: React.FC<{ label: string; children: React.ReactNode }> = ({ label, children }) => (
  <div className="proj-fgroup" role="group" aria-label={label}>
    <span className="proj-flabel" aria-hidden="true">
      {label}
    </span>
    <div className="proj-fpills">{children}</div>
  </div>
);

/**
 * The project's filters, in the sidebar under the tree: Find, Order, Priority, Status, In store and Books.
 * The block folds away (remembered with the rest of the navigation).
 */
export const SideFilters: React.FC<{ idSuffix?: string }> = ({ idSuffix = "" }) => {
  const nav = useProjectNav();
  const active = activeFilterCount(nav);
  const open = !nav.filterFolded;
  const bodyId = `proj-sidefilter-body${idSuffix}`;
  const findId = `proj-find${idSuffix}`;
  return (
    <section className="proj-sidefilter" aria-label="Filter">
      <div className="proj-sidefilter-head">
        <button type="button" className="proj-sidefilter-toggle" aria-expanded={open} aria-controls={bodyId} onClick={() => setProjectNav({ filterFolded: open })}>
          Filter{active ? ` (${active})` : ""} <span aria-hidden="true">{open ? "▾" : "▸"}</span>
        </button>
        {active > 0 && (
          <button type="button" className="proj-linkbtn proj-sidefilter-clear" onClick={clearFilters}>
            Clear
          </button>
        )}
      </div>
      <div id={bodyId} className="proj-sidefilter-body" hidden={!open}>
        <div className="proj-fgroup proj-find">
          <label className="proj-flabel" htmlFor={findId}>
            Find
          </label>
          <input id={findId} className="search-input" type="search" placeholder="Title, author, notes" value={nav.find} onChange={(e) => setProjectNav({ find: e.target.value })} />
        </div>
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
      </div>
    </section>
  );
};
