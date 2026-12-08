import React from "react";
import type { PaperNode } from "../../types";
import { AVAILABILITY_LABELS, type Availability } from "../../utils/projectMatch";
import { STATUSES, STATUS_LABELS, type Status } from "../../utils/projectModel";
import type { ProjectEntry } from "../../utils/projectTypes";

export const StatusSelect: React.FC<{ value: Status; disabled?: boolean; label: string; onChange: (s: Status) => void }> = ({ value, disabled, label, onChange }) => (
  <select
    className={`reading-status proj-status proj-status-${value}`}
    value={value}
    disabled={disabled}
    aria-label={`Status of ${label}`}
    onClick={(e) => e.stopPropagation()}
    onChange={(e) => onChange(e.target.value as Status)}
  >
    {STATUSES.map((s) => (
      <option key={s} value={s}>
        {STATUS_LABELS[s]}
      </option>
    ))}
  </select>
);

export const AvailChip: React.FC<{ availability: Availability }> = ({ availability }) => (
  <span className={`proj-avail proj-avail-${availability}`}>{AVAILABILITY_LABELS[availability]}</span>
);

/** The list's own notes, one labelled line each. */
export const ListNotes: React.FC<{ entry: ProjectEntry; clamp?: number }> = ({ entry, clamp }) => (
  <div className="proj-listnotes" style={clamp ? ({ "--clamp": clamp } as React.CSSProperties) : undefined}>
    {entry.notes.map((n) => (
      <p key={n.label}>
        <b>{n.label}</b> {n.text}
      </p>
    ))}
  </div>
);

/** A work object for the find it buttons, from the seed's own citation. */
export const workOf = (e: ProjectEntry): Pick<PaperNode, "title" | "authors" | "year" | "doi" | "zotero_item_key" | "zotero_status"> => ({
  title: e.title,
  authors: [e.authors],
  year: e.year,
  doi: e.doi,
});

/** "Grant and Warren-Lee 2025", "Stankowski et al. 2026": surnames from the list's APA style authors. */
export const shortLabel = (e: ProjectEntry): string => {
  const names = [...e.authors.matchAll(/(?:^|,\s*)(?:and\s+)?([^,.]+?),\s*(?:[A-Z][a-z]?\.[\s-]*)+/g)].map((m) => m[1].trim());
  const who = names.length === 0 ? e.authors : names.length === 1 ? names[0] : names.length === 2 ? `${names[0]} and ${names[1]}` : `${names[0]} et al.`;
  return `${who} ${e.year}`;
};

export const sourceLink = (e: ProjectEntry): { href: string; label: string } | null =>
  e.doi
    ? { href: `https://doi.org/${e.doi}`, label: "DOI" }
    : e.arxiv
      ? { href: `https://arxiv.org/abs/${e.arxiv}`, label: "arXiv" }
      : e.url
        ? { href: e.url, label: "Link" }
        : null;

export function copyText(text: string): Promise<boolean> {
  try {
    return navigator.clipboard.writeText(text).then(
      () => true,
      () => false
    );
  } catch {
    return Promise.resolve(false);
  }
}
