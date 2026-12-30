// A paper's prompts under its abstract. Closed by default, so the questions are never read in place of
// the text, and nothing is asked here: that happens only in a session.
import React from "react";
import { statusLabel } from "../../utils/memoryText";
import { useMemory } from "../../utils/memoryStore";
import { QuestionToggle } from "./parts";
import "./memory.css";

export const PaperPrompts: React.FC<{ paperId: string }> = ({ paperId }) => {
  const memory = useMemory();
  const prompts = memory.byPaper(paperId);
  const write = () => memory.compose({ kind: "paper", paper_id: paperId });
  if (prompts.length === 0)
    return (
      <div className="mm-paper">
        <button type="button" className="mm-link" onClick={write}>
          Write a prompt about this paper
        </button>
      </div>
    );
  return (
    <details className="mm-paper">
      <summary>
        Prompts from this paper <span className="mm-n">{prompts.length}</span>
      </summary>
      <ul className="mm-list">
        {prompts.map((p) => (
          <li key={p.id} className="mm-item">
            <QuestionToggle prompt={p} />
            <div className="mm-acts">
              <span className="mm-faint">{statusLabel(p, memory.today)}</span>
              <button type="button" className="mm-link" aria-label={`Edit: ${p.question}`} onClick={() => memory.edit(p.id)}>
                Edit
              </button>
            </div>
          </li>
        ))}
      </ul>
      <button type="button" className="tab-btn" onClick={write}>
        Write a prompt
      </button>
    </details>
  );
};
