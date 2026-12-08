import React, { useEffect, useRef } from "react";
import type { ProjectSeed } from "../../utils/projectTypes";

/** The list's own framing: brief, reading order, tags, caveat, what changed and what needs checking. */
export const AboutList: React.FC<{ seed: ProjectSeed; onClose: () => void }> = ({ seed, onClose }) => {
  const ref = useRef<HTMLDivElement>(null);
  // onClose is a new function on every render of the parent: read it through a ref, so the focus
  // moves to the dialog once, when it opens, and not on every store update.
  const close = useRef(onClose);
  close.current = onClose;
  useEffect(() => {
    ref.current?.focus();
    const key = (e: KeyboardEvent) => e.key === "Escape" && close.current();
    window.addEventListener("keydown", key);
    return () => window.removeEventListener("keydown", key);
  }, []);
  return (
    <div className="proj-modal-back" onClick={onClose}>
      <div className="proj-about" role="dialog" aria-modal="true" aria-label={`About ${seed.title}`} tabIndex={-1} ref={ref} onClick={(e) => e.stopPropagation()}>
        <div className="proj-about-head">
          <h3>About this list</h3>
          <button className="tab-btn" onClick={onClose}>
            Close
          </button>
        </div>
        <p className="proj-faint">
          {seed.source.title}, pasted {seed.source.pasted}
        </p>
        <p>{seed.brief}</p>
        <p>{seed.reading_order}</p>
        <p>{seed.tag_legend}</p>
        <p className="proj-caveat">{seed.caveat}</p>
        {seed.changes.length > 0 && (
          <>
            <h4>What the cluster structure changes</h4>
            <div className="proj-scroll-x">
              <table className="proj-mini">
                <thead>
                  <tr>
                    <th>Change</th>
                    <th>Works</th>
                    <th>Reason</th>
                  </tr>
                </thead>
                <tbody>
                  {seed.changes.map((c, i) => (
                    <tr key={i}>
                      <td>{c.change}</td>
                      <td>{c.works}</td>
                      <td>{c.reason}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </>
        )}
        <h4>What needs a check</h4>
        {seed.verification.intro.map((p, i) => (
          <p key={i}>{p}</p>
        ))}
        <div className="proj-scroll-x">
          <table className="proj-mini">
            <thead>
              <tr>
                <th>Work</th>
                <th>Used in</th>
                <th>Not confirmed</th>
              </tr>
            </thead>
            <tbody>
              {seed.verification.rows.map((r, i) => (
                <tr key={i}>
                  <td>{r.work}</td>
                  <td>{r.used_in}</td>
                  <td>{r.not_confirmed}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        {seed.verification.truncated && <p className="proj-faint">The pasted table ends here.</p>}
      </div>
    </div>
  );
};
