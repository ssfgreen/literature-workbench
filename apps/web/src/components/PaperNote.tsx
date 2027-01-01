// The owner's note on a work that another paper cites: written on its card (CitedPaper.tsx) or where it is
// opened from there, in the library or not, and shown on the paper's own page once it has one.
//
// A paper on the reading list already has a note, so there the card shows that one.
import React, { useContext, useEffect, useRef, useState } from "react";
import { citedWorkId, isCitedWorkId } from "@lit-workbench/core/citedWork";
import { MAX_PAPER_NOTE, dropWaiting, isSaving, keepWaiting, knownNote, loadNote, saveNote, savesDone, waitingFor } from "../utils/paperNotes";
import { ReadingListContext } from "../utils/readingListStore";
import { ReadingNote } from "./ReadingNote";
import { RichNotes } from "./projects/RichNotes";
import "./projects/projects.css";
import "./citedPaper.css";

const SAVE_AFTER_MS = 900;

type Status = "loading" | "unread" | "idle" | "unsaved" | "saved" | "browser" | "passcode" | { failed: string } | { theirs: string };

interface Props {
  /** What things on the work are kept under. Read once: a work that joins the library meanwhile keeps its editor. */
  id: string;
  /** Other ids it may have a note under. */
  was: string[];
  title: string;
  /** The reference as a paper prints it, kept with the note so that its card can be opened again. */
  printed?: string;
  /** Show nothing unless there is a note. */
  onlyWritten?: boolean;
  frame?: (note: React.ReactNode) => React.ReactNode;
}

const PaperNote: React.FC<Props> = ({ title: name, printed, onlyWritten, frame = (note) => note, ...given }) => {
  // A reference no record was found for has no title: one that the note has already is kept.
  const title = printed?.startsWith(name) ? "" : name;
  const [id] = useState(given.id);
  const [was] = useState(() => [...new Set(given.was)].filter((x) => x !== given.id && isCitedWorkId(x)));
  const ids = [id, ...was];
  const [value, setValue] = useState(() => waitingFor([given.id, ...given.was])?.note ?? "");
  const [status, setStatus] = useState<Status>("loading");
  const [written, setWritten] = useState(false);
  const [code, setCode] = useState("");
  const now = useRef(value);
  /** The note as last saved. */
  const base = useRef("");
  /** Every text this editor has held: found in the database, it is not someone else's change. */
  const held = useRef(new Set<string>());
  /** A save failed on the way: it may have arrived all the same. */
  const unsure = useRef(false);
  const timer = useRef<number | undefined>(undefined);
  const sending = useRef(false);
  const ready = useRef(false);
  const live = useRef(true);
  const show = (s: Status) => live.current && setStatus(s);

  const send = async (passcode?: string): Promise<void> => {
    window.clearTimeout(timer.current);
    if (!ready.current || sending.current) return;
    if (isSaving(ids)) {
      sending.current = true;
      await savesDone(ids);
      sending.current = false;
    }
    const note = now.current;
    held.current.add(note);
    // Saved from elsewhere on this page (what had waited is sent again when the connection is back): this goes on from that.
    const known = knownNote(id);
    if (known !== undefined && known !== base.current && held.current.has(known)) {
      base.current = known;
      if (note !== known) keepWaiting({ id, was, title, printed, note, base: known });
    }
    if (note === base.current && !unsure.current) {
      dropWaiting(ids, note);
      if (live.current) setStatus((s) => (s === "unsaved" ? (note ? "saved" : "idle") : s));
      return;
    }
    sending.current = true;
    const r = await saveNote({ id, was, title, printed, note, base: base.current }, passcode);
    sending.current = false;
    unsure.current = r.state === "failed";
    if (r.state === "saved" || (r.state === "conflict" && held.current.has(r.theirs))) {
      base.current = r.state === "saved" ? note : r.theirs;
      if (now.current !== base.current) {
        // Closed, and the same note is being written in another editor: what that one has is the newer.
        const waiting = waitingFor([id]);
        if (!live.current && waiting && waiting.note !== now.current) return;
        keepWaiting({ id, was, title, printed, note: now.current, base: base.current });
        return send();
      }
      dropWaiting(ids, note);
      show("saved");
    } else if (r.state === "conflict") show({ theirs: r.theirs });
    else if (r.state === "passcode") show("passcode");
    else show({ failed: r.why });
  };
  const flush = useRef(send);
  flush.current = send;

  const load = async () => {
    setStatus("loading");
    const r = await loadNote(id, was);
    if (!live.current) return;
    let waiting = waitingFor(ids);
    if (waiting && waiting.id !== id) {
      // Left under another id of this work: it goes on under this one.
      dropWaiting([waiting.id], waiting.note);
      keepWaiting((waiting = { ...waiting, id, was, title, printed }));
    }
    if (r.state === "failed") {
      if (waiting) setValue(waiting.note);
      return setStatus("unread");
    }
    setWritten(!!waiting?.note || (r.state === "ok" && !!r.note));
    if (r.state === "browser") return setStatus("browser");
    ready.current = true;
    if (waiting && waiting.note !== r.note) {
      // Left unsaved: sent now, against the note it was made to.
      base.current = waiting.base;
      held.current.add(waiting.base);
      now.current = waiting.note;
      setValue(waiting.note);
      setStatus("unsaved");
      return void send();
    }
    if (waiting) dropWaiting(ids, r.note);
    base.current = now.current = r.note;
    held.current.add(r.note);
    setValue(r.note);
    setStatus("idle");
  };

  useEffect(() => {
    live.current = true;
    void load();
    const leave = () => document.visibilityState === "hidden" && void flush.current();
    document.addEventListener("visibilitychange", leave);
    return () => {
      document.removeEventListener("visibilitychange", leave);
      void flush.current();
      live.current = false;
    };
    // Once: the ids it has are the ones it was opened with.
  }, []);

  if (onlyWritten && !written && status !== "unread") return null;
  const theirs = typeof status === "object" && "theirs" in status ? status.theirs : null;

  const change = (md: string) => {
    now.current = md.trim() ? md : "";
    held.current.add(now.current);
    setValue(md);
    keepWaiting({ id, was, title, printed, note: now.current, base: base.current });
    if (status === "browser" || theirs !== null) return;
    if (status !== "passcode") setStatus("unsaved");
    window.clearTimeout(timer.current);
    if (status !== "passcode") timer.current = window.setTimeout(() => void flush.current(), SAVE_AFTER_MS);
  };
  const settle = (note: string) => {
    base.current = theirs ?? "";
    now.current = note;
    setValue(note);
    setStatus(note === base.current ? "saved" : "unsaved");
    if (note !== base.current) keepWaiting({ id, was, title, printed, note, base: base.current });
    void send();
  };

  return frame(
    <div className="paper-note">
      <RichNotes
        value={value}
        ariaLabel={`Your note on ${name}`}
        placeholder="Add a note"
        maxLength={MAX_PAPER_NOTE}
        disabled={status === "loading" || status === "unread"}
        onChange={change}
        onFocus={() => {}}
        onBlur={() => theirs === null && status !== "passcode" && void send()}
        onEscape={() => (document.activeElement as HTMLElement | null)?.blur()}
        onFinish={() => void send()}
      />
      {theirs !== null && (
        <div className="proj-conflict" role="alert">
          <p>This note was changed somewhere else. It now says:</p>
          <textarea className="proj-theirs" readOnly aria-label="The note as changed somewhere else" value={theirs || "(nothing: it was deleted)"} />
          <div className="proj-conflict-actions">
            <button type="button" className="tab-btn" onClick={() => settle(value)}>
              Keep mine
            </button>
            <button type="button" className="tab-btn" onClick={() => settle(theirs)}>
              Use that one
            </button>
          </div>
        </div>
      )}
      {status === "passcode" && (
        <form
          className="ah-problem"
          onSubmit={(e) => {
            e.preventDefault();
            if (code) void send(code);
          }}
        >
          <span>Passcode needed to save it.</span>
          <input type="password" aria-label="Sync passcode" value={code} onChange={(e) => setCode(e.target.value)} placeholder="Passcode" />
          <button type="submit" className="tab-btn">
            Save
          </button>
        </form>
      )}
      <p className="paper-note-line" role="status">
        {status === "unsaved" && "Saving..."}
        {status === "saved" && "Saved"}
        {status === "browser" && value && "Kept in this browser only"}
        {status === "unread" && (
          <>
            Your note could not be loaded.{" "}
            <button type="button" className="proj-linkbtn" onClick={() => void load()}>
              Try again
            </button>
          </>
        )}
        {typeof status === "object" && "failed" in status && (
          <>
            Not saved ({status.failed}). It is kept in this browser.{" "}
            <button type="button" className="proj-linkbtn" onClick={() => (setStatus("unsaved"), void send())}>
              Try again
            </button>
          </>
        )}
      </p>
    </div>,
  );
};

interface Work {
  id?: string;
  title: string;
  year?: number | null;
  doi?: string | null;
}

/** On a paper's page and in the side panel: the note it was given where another paper cites it, if any. */
export const CitedNote: React.FC<{ paper: Work & { id: string }; frame: (note: React.ReactNode) => React.ReactNode }> = ({ paper, frame }) => (
  <PaperNote id={paper.id} was={[citedWorkId(paper)]} title={paper.title} onlyWritten frame={frame} />
);

/** On a cited paper's card, and where it is opened: the one note of the work, to read and write. `printed` is the
 * reference as the paper prints it, which is all there is to go by when no record was found. */
export const CardNote: React.FC<{ printed: string; noteId?: string; paper: (Work & { library_id: string | null; highlight_id: string | null; was_id?: string }) | null }> = ({ printed, noteId, paper }) => {
  const list = useContext(ReadingListContext);
  const printedId = citedWorkId({ title: printed });
  const id = paper?.highlight_id ?? paper?.library_id ?? (paper ? citedWorkId(paper) : printedId);
  const was = [printedId, ...(paper ? [citedWorkId(paper)] : []), ...(paper?.was_id ? [paper.was_id] : []), ...(noteId ? [noteId] : [])];
  const title = (paper?.title ?? printed).slice(0, 500);
  // What it showed first stays: a list that loads late, or an addition, does not take the editor away.
  const listed = paper && list ? [paper.library_id, paper.highlight_id].find((x) => x && list.byId.has(x)) : undefined;
  const [own, setOwn] = useState(false);
  const waiting = !!paper?.library_id && list?.mode === "loading";
  useEffect(() => {
    if (!waiting && !listed) setOwn(true);
  }, [waiting, listed]);
  if (waiting && !own) return null;
  return (
    <section className="cite-note" aria-label="Your note">
      {listed && !own && list && <ReadingNote list={list} paperId={listed} title={title} compact />}
      <PaperNote id={id} was={was} title={title} printed={printed} onlyWritten={!!listed && !own} />
    </section>
  );
};
