// Compact column headings for the work tables. Narrow numeric columns (Cites, Lib-Ancestors,
// Lib-Descendants) show an icon on desktop, with the full name on hover and for screen readers; on
// mobile, where the headings turn into sort pills, the name shows in place of the icon.
import React from "react";
import { AncestorsIcon, CitesIcon, DescendantsIcon } from "./ActionIcons";

const COLUMN_ICONS: Record<string, React.ReactNode> = {
  Cites: <CitesIcon />,
  "Lib-Ancestors": (
    <span style={{ color: "#047857" }}>
      <AncestorsIcon />
    </span>
  ),
  "Lib-Descendants": (
    <span style={{ color: "#1d4ed8" }}>
      <DescendantsIcon />
    </span>
  ),
};

/** True when the column has an icon heading, so its th can take the th-compact class. */
export const hasColumnIcon = (label: string) => label in COLUMN_ICONS;

/** The heading content: the icon and a visually hidden name, or the plain name. */
export const ColumnLabel: React.FC<{ label: string }> = ({ label }) => {
  const icon = COLUMN_ICONS[label];
  if (!icon) return <>{label}</>;
  return (
    <>
      <span className="th-icon" aria-hidden="true">
        {icon}
      </span>
      <span className="th-label">{label}</span>
    </>
  );
};
