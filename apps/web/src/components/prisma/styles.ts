import type React from "react";

// Shared inline styles for the PRISMA pages.

export const boxStyle: React.CSSProperties = {
  background: "var(--panel)",
  border: "1px solid var(--border)",
  borderRadius: 8,
  padding: "12px 14px",
};

export const stageBadge: React.CSSProperties = {
  fontSize: 10,
  fontWeight: 700,
  textTransform: "uppercase",
  letterSpacing: "0.06em",
  color: "var(--ink-faint)",
  marginBottom: 4,
};
