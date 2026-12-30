// Draws the composer over whatever is on screen. Mounted once in App, so any reading surface can ask
// for it with composePrompt() and needs to know nothing of the paper but its id.
import React, { useMemo, useRef } from "react";
import type { PaperNode } from "../../types";
import { paperLabel } from "../../utils/memoryText";
import { useMemory } from "../../utils/memoryStore";
import type { ComposerRequest } from "../../utils/memoryTypes";
import { useEntryPapers } from "./entryPapers";
import { PromptComposer, useComposerKeys } from "./PromptComposer";
import "./memory.css";

export const MemoryHost: React.FC<{ nodes: ReadonlyMap<string, PaperNode> }> = ({ nodes }) => {
  const memory = useMemory();
  const keys = useComposerKeys();
  // Each request is a composer of its own: a second one never inherits the words of the first.
  const last = useRef<{ request: ComposerRequest | null; seq: number }>({ request: null, seq: 0 });
  const request = memory.composer;
  if (last.current.request !== request) last.current = { request, seq: last.current.seq + 1 };
  const asked = request?.source.paper_id;
  const entry = useEntryPapers(useMemo(() => (asked ? [asked] : []), [asked]), nodes).get(asked ?? "");
  if (!request) return null;
  const paperId = entry?.paper_id ?? request.source.paper_id;
  const node = nodes.get(paperId);
  const source = {
    ...request.source,
    paper_id: paperId,
    paper_label: request.source.paper_label || (node ? paperLabel(node) : "") || entry?.paper_label || "",
    paper_title: request.source.paper_title || node?.title || entry?.paper_title || "",
  };
  return <PromptComposer key={last.current.seq} source={source} editId={request.editId} memory={memory} keys={keys} />;
};
