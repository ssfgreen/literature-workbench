import React, { useEffect, useRef, useState } from "react";
import { PRIORITIES, PRIORITY_LABELS } from "../../utils/projectModel";
import type { Priority } from "../../utils/projectTypes";

interface Props {
  priority: Priority;
  /** The list's own tag, for the "changed" mark and the way back. */
  listPriority: Priority;
  disabled?: boolean;
  onChange: (p: Priority | null) => void;
  /** "text": a quiet word with a caret (the Read view's meta line) in place of the filled chip. */
  variant?: "chip" | "text";
}

/** The priority chip. Its words carry the meaning; the menu changes it (stored as an override). */
export const PriorityChip: React.FC<Props> = ({ priority, listPriority, disabled, onChange, variant = "chip" }) => {
  const [open, setOpen] = useState(false);
  const wrap = useRef<HTMLSpanElement>(null);
  const changed = priority !== listPriority;
  useEffect(() => {
    if (!open) return;
    const away = (e: MouseEvent) => {
      if (!wrap.current?.contains(e.target as Node)) setOpen(false);
    };
    document.addEventListener("mousedown", away);
    return () => document.removeEventListener("mousedown", away);
  }, [open]);
  const choose = (p: Priority | null) => {
    setOpen(false);
    onChange(p);
    wrap.current?.querySelector<HTMLElement>("button")?.focus();
  };
  return (
    <span
      className="proj-chip-wrap"
      ref={wrap}
      onClick={(e) => e.stopPropagation()}
      onKeyDown={(e) => {
        if (e.key === "Escape" && open) {
          e.stopPropagation();
          setOpen(false);
          wrap.current?.querySelector<HTMLElement>("button")?.focus();
        }
      }}
    >
      <button
        type="button"
        className={variant === "text" ? `proj-chip-text proj-chip-text-${priority}` : `proj-chip proj-chip-${priority}`}
        disabled={disabled}
        aria-haspopup="menu"
        aria-expanded={open}
        aria-label={variant === "text" ? `Priority: ${PRIORITY_LABELS[priority]}${changed ? `, changed from ${PRIORITY_LABELS[listPriority]}` : ""}` : undefined}
        title={changed ? `The list says ${PRIORITY_LABELS[listPriority]}` : "Change priority"}
        onClick={() => setOpen((o) => !o)}
      >
        {PRIORITY_LABELS[priority]}
        {changed && <span className="proj-chip-dot" aria-label={`changed from ${PRIORITY_LABELS[listPriority]}`} />}
        <span aria-hidden="true" className="proj-chip-caret">▾</span>
      </button>
      {open && (
        <div
          className="proj-menu"
          role="menu"
          aria-label="Priority"
          onKeyDown={(e) => {
            // Arrow keys, Home and End move between the items, wrapping round.
            const items = [...e.currentTarget.querySelectorAll<HTMLElement>("[role^=menuitem]")];
            const at = items.indexOf(document.activeElement as HTMLElement);
            let to = -1;
            if (e.key === "ArrowDown") to = (at + 1) % items.length;
            else if (e.key === "ArrowUp") to = (at - 1 + items.length) % items.length;
            else if (e.key === "Home") to = 0;
            else if (e.key === "End") to = items.length - 1;
            if (to < 0) return;
            e.preventDefault();
            e.stopPropagation();
            items[to]?.focus();
          }}
        >
          {PRIORITIES.map((p) => (
            <button key={p} role="menuitemradio" aria-checked={p === priority} className="proj-menu-item" tabIndex={p === priority ? 0 : -1} autoFocus={p === priority} onClick={() => choose(p === listPriority ? null : p)}>
              {PRIORITY_LABELS[p]}
              {p === listPriority && <span className="proj-faint"> (the list's)</span>}
            </button>
          ))}
          {changed && (
            <button role="menuitem" tabIndex={-1} className="proj-menu-item proj-menu-back" onClick={() => choose(null)}>
              Back to the list's tag
            </button>
          )}
        </div>
      )}
    </span>
  );
};
