import React from "react";
import type { PaperNode } from "../types";
import { awardTier, bookKind, formatAwards } from "../utils/workGuide";
import { BookIcon, RosetteIcon } from "./ActionIcons";

type Work = Pick<PaperNode, "work_type" | "awards"> & { reading_guide?: PaperNode["reading_guide"] };

export const AWARD_COLOURS = { top: "#d4a017", mention: "#94a3b8" } as const;

/**
 * Marks shown before a work's title: a book icon for a book or a chapter in one, and a rosette for a
 * venue award (gold for best or outstanding paper, silver for an honourable mention or runner-up).
 */
export const WorkBadges: React.FC<{ work: Work; size?: number }> = ({ work, size = 14 }) => {
  const kind = bookKind(work);
  const tier = awardTier(work.awards);
  if (!kind && !tier) return null;
  const bookTitle =
    kind === "book"
      ? work.reading_guide
        ? "Book: see the reading guide for the chapters to get or a paper to read instead"
        : "Book"
      : "Chapter in a book";
  return (
    <span className="work-badges">
      {kind && (
        <span className={`work-badge work-badge-${kind}`} title={bookTitle} aria-label={kind === "book" ? "Book" : "Book chapter"} role="img">
          <BookIcon size={size} />
          <span className="work-badge-label">{kind === "book" ? "Book" : "Chapter"}</span>
        </span>
      )}
      {tier && (
        <span className="work-badge work-badge-award" title={formatAwards(work.awards)} aria-label={`Award: ${formatAwards(work.awards).replace(/\n/g, "; ")}`} role="img">
          <RosetteIcon size={size + 3} fill={AWARD_COLOURS[tier]} />
        </span>
      )}
    </span>
  );
};
