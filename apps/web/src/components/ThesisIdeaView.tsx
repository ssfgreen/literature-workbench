// Thesis idea: the owner's current working statement of the thesis, editable in place.
//
// The text lives in the database behind /api/thesis-idea, with every saved version kept, so the
// same text is shown on every device and a screening prompt can read it as <thesis_idea>. Where that
// endpoint does not exist (local dev, a static preview) the text is kept in this browser instead.
import React, { useCallback, useEffect, useMemo, useState } from "react";
import { THESIS_IDEA_SEED } from "../../api/_thesisIdeaSeed.js";
import { parseBlocks, type Block, type Inline } from "../utils/miniMarkdown";
import { classifyGet, describeFailure } from "../utils/storeStatus";
import { timeoutSignal } from "../utils/timeoutSignal";
import { getSavedSyncPasscode, saveSyncPasscode } from "../utils/zoteroResync";

const LOCAL_KEY = "lit_thesis_idea_v1";

interface HistoryEntry {
  version: number;
  saved_at: string;
  source: string;
  chars: number;
}

interface Doc {
  text: string;
  version: number;
  saved_at: string;
  history: HistoryEntry[];
}

type Mode = "loading" | "database" | "browser" | "error";

function readLocal(): Doc {
  try {
    const raw = JSON.parse(localStorage.getItem(LOCAL_KEY) || "null") as Partial<Doc> | null;
    if (raw && typeof raw.text === "string" && raw.text.trim()) {
      return { text: raw.text, version: Number(raw.version) || 1, saved_at: String(raw.saved_at ?? ""), history: [] };
    }
  } catch {
    // fall through to the seed
  }
  return { text: THESIS_IDEA_SEED, version: 1, saved_at: "", history: [] };
}

function writeLocal(doc: Doc): void {
  try {
    localStorage.setItem(LOCAL_KEY, JSON.stringify({ text: doc.text, version: doc.version, saved_at: doc.saved_at }));
  } catch {
    // ignore storage quota errors
  }
}

function toDoc(data: Record<string, unknown>): Doc {
  return {
    text: String(data.text ?? ""),
    version: Number(data.version) || 1,
    saved_at: String(data.saved_at ?? ""),
    history: Array.isArray(data.history) ? (data.history as HistoryEntry[]) : [],
  };
}

function when(iso: string): string {
  if (!iso) return "";
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? iso : d.toLocaleString("en-GB", { dateStyle: "medium", timeStyle: "short" });
}

const InlineView: React.FC<{ parts: Inline[] }> = ({ parts }) => (
  <>
    {parts.map((p, i) =>
      p.kind === "text" ? (
        <React.Fragment key={i}>{p.text}</React.Fragment>
      ) : p.kind === "code" ? (
        <code key={i}>{p.text}</code>
      ) : p.kind === "strong" ? (
        <strong key={i}>
          <InlineView parts={p.children} />
        </strong>
      ) : (
        <em key={i}>
          <InlineView parts={p.children} />
        </em>
      )
    )}
  </>
);

const BlockView: React.FC<{ block: Block }> = ({ block }) => {
  if (block.kind === "heading") {
    const Tag = (`h${Math.min(block.level + 1, 5)}` as unknown) as "h2";
    return (
      <Tag>
        <InlineView parts={block.children} />
      </Tag>
    );
  }
  if (block.kind === "list") {
    const items = block.items.map((item, i) => (
      <li key={i}>
        <InlineView parts={item} />
      </li>
    ));
    return block.ordered ? <ol start={block.start}>{items}</ol> : <ul>{items}</ul>;
  }
  return (
    <p>
      {block.lines.map((line, i) => (
        <React.Fragment key={i}>
          {i > 0 && <br />}
          <InlineView parts={line} />
        </React.Fragment>
      ))}
    </p>
  );
};

export const ThesisIdeaView: React.FC = () => {
  const [mode, setMode] = useState<Mode>("loading");
  const [doc, setDoc] = useState<Doc | null>(null);
  const [loadError, setLoadError] = useState<string>();
  const [attempt, setAttempt] = useState(0);

  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState("");
  /** The version the draft started from, sent with the save so a newer save elsewhere is not overwritten. */
  const [baseVersion, setBaseVersion] = useState(1);
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState<string>();
  const [needPasscode, setNeedPasscode] = useState(false);
  const [passcode, setPasscode] = useState("");
  const [viewing, setViewing] = useState<{ version: number; text: string; saved_at: string } | null>(null);

  useEffect(() => {
    let live = true;
    setMode("loading");
    (async () => {
      let status = 0;
      let data: Record<string, unknown> | null = null;
      try {
        const res = await fetch("/api/thesis-idea", { signal: timeoutSignal(20000) });
        status = res.status;
        data = (res.headers.get("content-type") || "").includes("application/json")
          ? ((await res.json()) as Record<string, unknown>)
          : null;
      } catch (err) {
        if (!live) return;
        setMode("error");
        setLoadError(describeFailure("the thesis idea", err instanceof Error ? err.message : String(err)));
        return;
      }
      if (!live) return;
      const kind = classifyGet(status, data);
      if (kind === "unconfigured") {
        setMode("browser");
        setDoc(readLocal());
      } else if (kind === "failed") {
        setMode("error");
        setLoadError(describeFailure("the thesis idea", typeof data?.error === "string" ? data.error : undefined, status));
      } else {
        setMode("database");
        setLoadError(undefined);
        setDoc(toDoc(data!));
      }
    })();
    return () => {
      live = false;
    };
  }, [attempt]);

  const blocks = useMemo(() => parseBlocks(viewing?.text ?? doc?.text ?? ""), [viewing, doc]);
  const draftChanged = editing && doc !== null && draft.replace(/\s+$/, "") !== doc.text.replace(/\s+$/, "");

  // Warn before leaving the page with unsaved edits.
  useEffect(() => {
    if (!draftChanged) return;
    const warn = (e: BeforeUnloadEvent) => {
      e.preventDefault();
      e.returnValue = "";
    };
    window.addEventListener("beforeunload", warn);
    return () => window.removeEventListener("beforeunload", warn);
  }, [draftChanged]);

  const startEdit = (text: string) => {
    if (!doc) return;
    setDraft(text);
    setBaseVersion(doc.version);
    setSaveError(undefined);
    setNeedPasscode(false);
    setViewing(null);
    setEditing(true);
  };

  const save = useCallback(
    async (passcodeOverride?: string) => {
      if (!doc) return;
      const text = draft.replace(/\r\n?/g, "\n").replace(/\s+$/, "");
      if (!text.trim()) {
        setSaveError("The thesis idea cannot be empty.");
        return;
      }
      if (mode === "browser") {
        const next: Doc = { text, version: doc.version + 1, saved_at: new Date().toISOString(), history: [] };
        writeLocal(next);
        setDoc(next);
        setEditing(false);
        return;
      }
      setSaving(true);
      setSaveError(undefined);
      try {
        const code = passcodeOverride ?? getSavedSyncPasscode();
        const res = await fetch("/api/thesis-idea", {
          method: "POST",
          headers: { "Content-Type": "application/json", ...(code ? { "x-sync-passcode": code } : {}) },
          body: JSON.stringify({ text, base_version: baseVersion }),
        });
        const data = (await res.json().catch(() => null)) as Record<string, unknown> | null;
        if (res.status === 401) {
          setNeedPasscode(true);
          return;
        }
        if (res.status === 409 && data) {
          // Someone saved in between: show their version, keep this draft in the editor.
          if (typeof data.text === "string") setDoc(toDoc(data));
          setSaveError(
            `${String(data.error ?? "The thesis idea changed elsewhere.")} The saved version is now shown above; your draft is still here. Save again to replace it with your draft.`
          );
          if (data.version) setBaseVersion(Number(data.version));
          return;
        }
        if (!res.ok || !data) {
          setSaveError(String(data?.error ?? `Save failed (HTTP ${res.status})`));
          return;
        }
        if (passcodeOverride) saveSyncPasscode(passcodeOverride);
        setNeedPasscode(false);
        setDoc(toDoc(data));
        setEditing(false);
      } catch (err) {
        setSaveError(err instanceof Error ? err.message : String(err));
      } finally {
        setSaving(false);
      }
    },
    [doc, draft, mode, baseVersion]
  );

  const openVersion = async (version: number) => {
    if (!doc || version === doc.version) {
      setViewing(null);
      return;
    }
    try {
      const res = await fetch(`/api/thesis-idea?version=${version}`, { signal: timeoutSignal(20000) });
      const data = (await res.json()) as Record<string, unknown>;
      if (!res.ok) throw new Error(String(data.error ?? `HTTP ${res.status}`));
      setViewing({ version, text: String(data.text), saved_at: String(data.saved_at ?? "") });
    } catch (err) {
      setSaveError(`Could not open version ${version}: ${err instanceof Error ? err.message : String(err)}`);
    }
  };

  if (mode === "loading") {
    return (
      <div className="hl-view">
        <div className="thesis-idea">
          <div className="hl-notice">Loading the thesis idea…</div>
        </div>
      </div>
    );
  }
  if (mode === "error" || !doc) {
    return (
      <div className="hl-view">
        <div className="thesis-idea">
          <div className="hl-notice" style={{ color: "#b91c1c" }}>
            <span>{loadError ?? "The thesis idea could not be loaded."}</span>{" "}
            <button className="tab-btn" onClick={() => setAttempt((a) => a + 1)}>
              Retry
            </button>
          </div>
        </div>
      </div>
    );
  }

  const history = doc.history;
  return (
    <div className="hl-view">
      <div className="thesis-idea">
        <div className="hl-controls">
          <h2 className="hl-title">Thesis idea</h2>
          <div className="hl-toolbar">
            {!editing && (
              <button className="tab-btn" onClick={() => startEdit(viewing?.text ?? doc.text)}>
                {viewing ? `Edit from version ${viewing.version}` : "Edit"}
              </button>
            )}
            {!editing && history.length > 1 && (
              <select
                className="thesis-idea-history"
                value={viewing?.version ?? doc.version}
                onChange={(e) => void openVersion(Number(e.target.value))}
                aria-label="Show an earlier version"
                title="Show an earlier version"
              >
                {history.map((h) => (
                  <option key={h.version} value={h.version}>
                    {h.version === doc.version ? "Current" : `Version ${h.version}`} · {when(h.saved_at)}
                    {h.source === "seed" ? " (original)" : ""}
                  </option>
                ))}
              </select>
            )}
          </div>
        </div>

        <div className="hl-faint">
          {mode === "browser"
            ? "No database here, so the thesis idea is kept in this browser only."
            : viewing
              ? `Showing version ${viewing.version}, saved ${when(viewing.saved_at)}. Edit from it to restore it as a new version.`
              : `Version ${doc.version}${doc.saved_at ? `, saved ${when(doc.saved_at)}` : ""}. Every save is kept, so earlier versions can be restored.`}
        </div>

        {editing ? (
          <div className="thesis-idea-editor">
            <textarea
              value={draft}
              onChange={(e) => setDraft(e.target.value)}
              spellCheck
              aria-label="Thesis idea (Markdown)"
              autoFocus
            />
            <div className="hl-faint">Markdown: **bold**, *italic*, `code`, lines starting "1." or "-" for lists, "#" for headings.</div>
            {needPasscode && (
              <form
                className="hl-toolbar"
                onSubmit={(e) => {
                  e.preventDefault();
                  if (passcode) void save(passcode);
                }}
              >
                <span>Passcode needed to save:</span>
                <input type="password" value={passcode} onChange={(e) => setPasscode(e.target.value)} autoFocus />
                <button className="tab-btn" type="submit" disabled={!passcode || saving}>
                  Save with passcode
                </button>
              </form>
            )}
            {saveError && (
              <div className="hl-notice" style={{ color: "#b91c1c" }}>
                {saveError}
              </div>
            )}
            <div className="hl-toolbar">
              <button className="tab-btn active" onClick={() => void save()} disabled={saving || !draftChanged}>
                {saving ? "Saving…" : "Save"}
              </button>
              <button
                className="tab-btn"
                onClick={() => {
                  if (draftChanged && !window.confirm("Discard your unsaved changes?")) return;
                  setEditing(false);
                  setSaveError(undefined);
                  setNeedPasscode(false);
                }}
                disabled={saving}
              >
                Cancel
              </button>
            </div>
          </div>
        ) : (
          <>
            {saveError && (
              <div className="hl-notice" style={{ color: "#b91c1c" }}>
                {saveError}
              </div>
            )}
            <article className="thesis-idea-text">
              {blocks.map((b, i) => (
                <BlockView key={i} block={b} />
              ))}
            </article>
          </>
        )}
      </div>
    </div>
  );
};
