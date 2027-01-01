// The Write tab (docs/specs/write.md): drafts of your own, an assistant beside them, and a record of who
// wrote what that you can open as far as you need to.
import React, { useCallback, useContext, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { assistantMarks, blocksAfter, fromMarkdown, percents, restoreRemoved, revertChanged, sameBlock, shareOf, toMarkdown, type WriteFlag, type WriteStep } from "@lit-workbench/core/write";
import { CatalogueContext } from "../../utils/paperWorks";
import { NotConfigured, PasscodeNeeded, assistConfigured, runAssist, runCheck } from "../../utils/writeAssist";
import { WriteSession, listDrafts, type DraftSummary } from "../../utils/writeSession";
import { AssistantPane, type Running } from "./AssistantPane";
import { ChangedPanel, RemovedPanel } from "./ChangePanel";
import { HistoryStrip } from "./HistoryStrip";
import { BlocksView, Donut, plural, when } from "./parts";
import { WriteEditor, changedKey, removedKey, type Picked, type Seams } from "./WriteEditor";
import "./write.css";

const SEAMS_KEY = "lit.writeSeams";
const LOOK_EVERY_MS = 15_000;

interface Props {
  draftId: string | null;
  onOpen: (id: string | null) => void;
}

const WriteView: React.FC<Props> = ({ draftId, onOpen }) => {
  const [session, setSession] = useState<WriteSession | null>(null);
  const [error, setError] = useState("");
  const made = useRef<WriteSession | null>(null);

  useEffect(() => {
    setError("");
    if (!draftId) return setSession(null);
    let live = true;
    let mine: WriteSession | null = made.current?.doc.id === draftId ? made.current : null;
    made.current = null;
    if (mine) setSession(mine);
    else {
      setSession(null);
      WriteSession.open(draftId).then(
        (s) => {
          if (!live) return s?.close();
          mine = s;
          if (s) setSession(s);
          else setError("There is no draft at this address. It may have been removed.");
        },
        (err: Error) => live && setError(err.message)
      );
    }
    return () => {
      live = false;
      mine?.close();
    };
  }, [draftId]);

  const start = (s: WriteSession) => {
    made.current = s;
    onOpen(s.doc.id);
  };
  if (!draftId) return <DraftList onOpen={onOpen} onStart={start} />;
  if (error)
    return (
      <div className="w-list">
        <p className="w-error" role="alert">{error}</p>
        <button type="button" className="tab-btn" onClick={() => onOpen(null)}>All drafts</button>
      </div>
    );
  return session ? <Draft key={session.doc.id} session={session} onLeave={() => onOpen(null)} /> : <div className="learn-loading">Opening the draft…</div>;
};
export default WriteView;

// ---------------------------------------------------------------------------------------------

const DraftList: React.FC<{ onOpen: (id: string) => void; onStart: (s: WriteSession) => void }> = ({ onOpen, onStart }) => {
  const [list, setList] = useState<{ mode: "database" | "browser"; drafts: DraftSummary[] } | null>(null);
  const [error, setError] = useState("");
  const [bring, setBring] = useState(false);
  const [text, setText] = useState("");
  const [mine, setMine] = useState(true);
  useEffect(() => {
    let live = true;
    listDrafts().then((l) => live && setList(l), (e: Error) => live && setError(e.message));
    return () => {
      live = false;
    };
  }, []);
  const from = () => {
    const blocks = fromMarkdown(text, mine ? "you" : "src");
    const head = blocks[0]?.k === "h1" ? blocks.shift()! : null;
    const s = WriteSession.create(list!.mode, head ? head.runs.map((r) => r.t).join("") : "", blocks);
    onStart(s);
  };
  return (
    <div className="w-list">
      <header>
        <h2>Your drafts</h2>
        <button type="button" className="tab-btn active" disabled={!list} onClick={() => onStart(WriteSession.create(list!.mode))}>New draft</button>
        <button type="button" className="tab-btn" disabled={!list} aria-expanded={bring} onClick={() => setBring(!bring)}>Start from a text</button>
      </header>
      {bring && (
        <div className="w-bring">
          <textarea rows={8} value={text} aria-label="Text to start from" placeholder="Paste the text here. Markdown keeps its headings and lists." onChange={(e) => setText(e.target.value)} />
          <fieldset>
            <legend>Who wrote it?</legend>
            <label><input type="radio" name="w-who" checked={mine} onChange={() => setMine(true)} /> I did</label>
            <label><input type="radio" name="w-who" checked={!mine} onChange={() => setMine(false)} /> Someone else, or a mix (shown in grey)</label>
          </fieldset>
          <button type="button" className="tab-btn active" disabled={!text.trim() || !list} onClick={from}>Start the draft</button>
        </div>
      )}
      {error ? <p className="w-error" role="alert">{error}</p> : !list ? <p className="w-small">Loading your drafts…</p> : null}
      {list?.mode === "browser" && <p className="w-small">This site has no database, so drafts are kept in this browser only.</p>}
      {list && !list.drafts.length && <p className="w-hello">Nothing here yet. A draft is yours to write; the assistant helps where you ask, and what it changes stays visible.</p>}
      <ul>
        {list?.drafts.map((d) => (
          <li key={d.id}>
            <button type="button" onClick={() => onOpen(d.id)}>
              {d.share && <Donut share={d.share} size={22} />}
              <span className="w-list-title">{d.title || "Untitled"}</span>
              <span className="w-small">{d.share ? `${plural(d.share.words, "word")} · ${shareLine(d.share)} · ` : ""}{when(d.updated_at)}</span>
            </button>
          </li>
        ))}
      </ul>
    </div>
  );
};

const shareLine = (s: NonNullable<DraftSummary["share"]>): string => {
  const p = percents(s);
  return [`You ${p.you}%`, `AI ${p.ai}%`, ...(s.src ? [`brought in ${p.src}%`] : [])].join(", ");
};

// ---------------------------------------------------------------------------------------------

const Draft: React.FC<{ session: WriteSession; onLeave: () => void }> = ({ session, onLeave }) => {
  useSyncExternalStore(session.subscribe, session.snapshot);
  const papers = useContext(CatalogueContext);
  const { doc, steps } = session;
  const marks = useMemo(() => assistantMarks(doc.blocks, steps), [doc.blocks, steps]);
  const share = useMemo(() => shareOf(doc.blocks), [doc.blocks]);
  const p = percents(share);

  const [seams, setSeams] = useState<Seams>(() => {
    const kept = localStorage.getItem(SEAMS_KEY);
    return kept === "off" || kept === "highlights" ? kept : "inline";
  });
  const chooseSeams = (s: Seams) => {
    setSeams(s);
    try {
      localStorage.setItem(SEAMS_KEY, s);
    } catch {
      // Not remembered, then.
    }
  };
  const [open, setOpen] = useState<ReadonlySet<string>>(new Set());
  const toggle = (key: string, on?: boolean) =>
    setOpen((was) => {
      const next = new Set(was);
      if (on ?? !was.has(key)) next.add(key);
      else next.delete(key);
      return next;
    });
  const [picked, setPicked] = useState<Picked | null>(null);
  const [running, setRunning] = useState<Running | null>(null);
  const [checking, setChecking] = useState<string | null>(null);
  const [askError, setAskError] = useState("");
  const [configured, setConfigured] = useState<boolean | null>(null);
  const [history, setHistory] = useState(false);
  const [at, setAt] = useState<number | null>(null);
  const [menu, setMenu] = useState(false);
  const [shares, setShares] = useState(false);
  const [side, setSide] = useState<"draft" | "chat">("draft");
  const [said, setSaid] = useState("");
  const [retry, setRetry] = useState<{ run: (passcode: string) => void } | null>(null);
  const stop = useRef<AbortController | null>(null);

  useEffect(() => void assistConfigured().then(setConfigured), []);
  useEffect(() => () => stop.current?.abort(), []);
  // Claude may be at work on this draft from the project: look for its changes while the page is in view.
  useEffect(() => {
    const look = () => document.visibilityState === "visible" && void session.look();
    const timer = setInterval(look, LOOK_EVERY_MS);
    const leaving = () => document.visibilityState === "hidden" && void session.flush();
    document.addEventListener("visibilitychange", look);
    document.addEventListener("visibilitychange", leaving);
    return () => {
      clearInterval(timer);
      document.removeEventListener("visibilitychange", look);
      document.removeEventListener("visibilitychange", leaving);
    };
  }, [session]);

  const check = useCallback(
    async (stepId: string, passcode?: string) => {
      const index = session.steps.findIndex((s) => s.id === stepId);
      const step = session.steps[index];
      if (!step?.request || !step.changes.length) return;
      setChecking(stepId);
      try {
        const before = blocksAfter(session.doc.blocks, session.steps, index - 1);
        session.checked(stepId, await runCheck(step, before, { passcode }));
      } catch (err) {
        if (err instanceof PasscodeNeeded) setRetry({ run: (code) => void check(stepId, code) });
        else setAskError(`The changes were made, but not checked: ${(err as Error).message}`);
      } finally {
        setChecking(null);
      }
    },
    [session]
  );

  const ask = async (request: string, about: Picked | null, passcode?: string) => {
    const base = session.doc.blocks;
    const abort = new AbortController();
    stop.current = abort;
    setAskError("");
    setRunning({ request, log: [] });
    try {
      const r = await runAssist({
        title: doc.title,
        blocks: base,
        request,
        about: about ?? undefined,
        canDelete: session.doc.settings.canDelete,
        earlier: session.steps.filter((s) => s.by === "ai" && s.request && s.reply).slice(-6).map((s) => ({ request: s.request!, reply: s.reply! })),
        papers,
        onLog: (log) => setRunning({ request, log }),
        signal: abort.signal,
        passcode,
      });
      const clashes = session.assisted(base, r.blocks, r.why, { ...r.step, request, ...(about ? { about: about.text } : {}) });
      if (clashes.length) setAskError(`You changed ${plural(clashes.length, "passage")} while the assistant was working on ${clashes.length === 1 ? "it" : "them"}. Yours stayed.`);
      setRunning(null);
      await check(r.step.id);
    } catch (err) {
      setRunning(null);
      if (abort.signal.aborted) setAskError("Stopped. Nothing was changed.");
      else if (err instanceof PasscodeNeeded) setRetry({ run: (code) => void ask(request, about, code) });
      else if (err instanceof NotConfigured) setConfigured(false);
      else setAskError((err as Error).message);
    }
  };

  // --- markers ---
  const findChanged = (key: string) => marks.changed.find((m) => changedKey(m) === key);
  const findRemoved = (key: string) => marks.removed.find((m) => removedKey(m) === key);
  const panel = (key: string): React.ReactNode => {
    const close = () => toggle(key, false);
    const c = findChanged(key);
    if (c) {
      const acts = {
        onUndo: () => (session.replaceWith(revertChanged(session.doc.blocks, c)), close()),
        onKeep: () => (session.keep(c.refs.map((r) => ({ step: r.step.id, id: r.change.id }))), close()),
        onClose: close,
      };
      return <ChangedPanel mark={c} now={doc.blocks.find((b) => b.id === c.id) ?? null} {...acts} />;
    }
    const r = findRemoved(key);
    return r ? (
      <RemovedPanel
        mark={r}
        onUndo={() => (session.replaceWith(restoreRemoved(session.doc.blocks, r)), close())}
        onKeep={() => (session.keep(r.blocks.map((b) => ({ step: r.step.id, id: b.id }))), close())}
        onClose={close}
      />
    ) : null;
  };
  const keysOf = (step: WriteStep, flag: WriteFlag) => [
    ...marks.changed.filter((m) => flag.ids.includes(m.id)).map(changedKey),
    ...marks.removed.filter((m) => m.step.id === step.id && m.blocks.some((b) => flag.ids.includes(b.id))).map(removedKey),
  ];
  const setFlag = (step: WriteStep, flag: WriteFlag, done: NonNullable<WriteFlag["done"]>) =>
    session.patchStep(step.id, (s) => ({ ...s, flags: s.flags?.map((f) => (f.title === flag.title && f.detail === flag.detail ? { ...f, done } : f)) }));
  const viewFlag = (step: WriteStep, flag: WriteFlag) => {
    const keys = keysOf(step, flag);
    if (!keys.length) return setFlag(step, flag, "restored");
    if (seams === "off") chooseSeams("inline");
    setAt(null);
    setSide("draft");
    keys.forEach((k) => toggle(k, true));
    requestAnimationFrame(() => requestAnimationFrame(() => document.querySelector(`.w-spot[data-key="${CSS.escape(keys[0]!)}"]`)?.scrollIntoView({ block: "center", behavior: "smooth" })));
  };
  const restoreFlag = (step: WriteStep, flag: WriteFlag) => {
    // Only what this step did to the passages the card names.
    let blocks = session.doc.blocks;
    for (const m of marks.removed) if (m.step.id === step.id) {
      const back = m.blocks.filter((b) => flag.ids.includes(b.id));
      if (back.length) blocks = restoreRemoved(blocks, { after: m.after, blocks: back });
    }
    for (const c of step.changes) if (c.after && flag.ids.includes(c.id)) blocks = revertChanged(blocks, { id: c.id, before: c.before });
    session.replaceWith(blocks);
    setFlag(step, flag, "restored");
  };
  const letStand = (step: WriteStep, flag: WriteFlag) => {
    session.keep(flag.ids.map((id) => ({ step: step.id, id })));
    setFlag(step, flag, "resolved");
  };

  // --- the draft as a file ---
  const asMarkdown = () => `${doc.title ? `# ${doc.title}\n\n` : ""}${toMarkdown(doc.blocks)}`;
  const copy = async () => {
    setMenu(false);
    try {
      await navigator.clipboard.writeText(asMarkdown());
      setSaid("Copied.");
    } catch {
      setSaid("This browser did not allow copying. Download it instead.");
    }
  };
  const download = () => {
    setMenu(false);
    const url = URL.createObjectURL(new Blob([asMarkdown()], { type: "text/markdown" }));
    const a = Object.assign(document.createElement("a"), { href: url, download: `${(doc.title || "draft").replace(/[^\p{L}\p{N} -]+/gu, "").trim().slice(0, 80) || "draft"}.md` });
    a.click();
    setTimeout(() => URL.revokeObjectURL(url), 10_000);
  };
  const remove = async () => {
    setMenu(false);
    if (await session.remove()) onLeave();
  };
  const [sure, setSure] = useState(false);

  const then = useMemo(() => (at === null ? null : blocksAfter(doc.blocks, steps, at)), [at, doc.blocks, steps]);
  const unasked = marks.changed.filter((m) => m.unasked).length + marks.removed.filter((m) => m.unasked).length;
  const toCheck = marks.changed.filter((m) => !m.kept).length + marks.removed.length;
  const saving = session.save === "saved" ? (session.mode === "browser" ? "Kept in this browser" : "Saved") : session.save === "saving" ? "Saving…" : session.save === "waiting" ? (session.message ? "Not sent yet" : "Saving…") : "Not saved";

  return (
    <div className={`w-view is-${side}`}>
      <header className="w-head">
        <button type="button" className="w-back" onClick={onLeave} aria-label="All drafts">‹ Drafts</button>
        <input className="w-title" value={doc.title} maxLength={300} placeholder="Untitled" aria-label="Title" onChange={(e) => session.rename(e.target.value)} />
        <span className={`w-saved is-${session.save}`} role="status" title={session.message || undefined}>{saving}</span>
        <div className="w-sides" role="group" aria-label="Show">
          <button type="button" aria-pressed={side === "draft"} onClick={() => setSide("draft")}>Draft</button>
          <button type="button" aria-pressed={side === "chat"} onClick={() => setSide("chat")}>Assistant</button>
        </div>
        <div className="w-menu">
          <button type="button" className="tab-btn" aria-haspopup="menu" aria-expanded={menu} aria-label="More" onClick={() => (setMenu(!menu), setSure(false))}>…</button>
          {menu && (
            <div className="topbar-overflow-menu" role="menu">
              <button type="button" role="menuitem" className="topbar-overflow-item" onClick={() => void copy()}>Copy as Markdown</button>
              <button type="button" role="menuitem" className="topbar-overflow-item" onClick={download}>Download as Markdown</button>
              <button type="button" role="menuitem" className="topbar-overflow-item" onClick={() => void navigator.clipboard?.writeText(doc.id).then(() => (setMenu(false), setSaid(`Copied ${doc.id}. Give it to Claude in your project to have it work on this draft.`)))}>Copy the draft's id for Claude</button>
              <button type="button" role="menuitem" className="topbar-overflow-item w-danger" onClick={() => (sure ? void remove() : setSure(true))}>{sure ? "Remove it: are you sure?" : "Remove this draft"}</button>
            </div>
          )}
        </div>
      </header>
      {(said || session.notice || (session.message && session.save !== "passcode")) && (
        <p className="w-notice" role="status">
          {said || session.message || session.notice}
          <button type="button" aria-label="Close" onClick={() => (setSaid(""), (session.notice = ""), (session.message = ""))}>×</button>
        </p>
      )}
      {(session.save === "passcode" || retry) && (
        <Passcode
          why={session.save === "passcode" ? session.message : "Enter the sync passcode to ask the assistant."}
          onCode={(code) => {
            if (session.save === "passcode") void session.flush(code);
            if (retry) (setRetry(null), retry.run(code));
          }}
        />
      )}
      <div className="w-body">
        <AssistantPane
          steps={steps}
          running={running}
          checking={checking}
          error={askError}
          configured={configured}
          picked={picked}
          empty={!share.words}
          draftId={doc.id}
          canDelete={doc.settings.canDelete}
          onCanDelete={(canDelete) => session.set({ canDelete })}
          onAsk={(r, about) => void ask(r, about)}
          onStop={() => stop.current?.abort()}
          onUnpick={() => setPicked(null)}
          onCheck={(s) => (setAskError(""), void check(s.id))}
          onView={viewFlag}
          onRestore={restoreFlag}
          onResolve={letStand}
        />
        <main className="w-main">
          <WriteEditor
            session={session}
            loads={session.loads}
            seams={seams}
            changed={marks.changed}
            removed={marks.removed}
            open={open}
            onToggle={toggle}
            panel={panel}
            onPick={setPicked}
            hidden={then !== null}
            tools={
              <div className="w-seams">
                <div className="w-seg" role="group" aria-label="Show who wrote what">
                  {(["off", "inline", "highlights"] as const).map((s) => (
                    <button key={s} type="button" aria-pressed={seams === s} title={{ off: "Only the text", inline: "Marks in the margin where the assistant changed or removed something", highlights: "Every word in the colour of who wrote it" }[s]} onClick={() => chooseSeams(s)}>
                      {{ off: "Off", inline: "Margin", highlights: "Highlights" }[s]}
                    </button>
                  ))}
                </div>
                <div className="w-share">
                  <button type="button" aria-expanded={shares} aria-label={`Who wrote it: ${shareLine(share)}`} onClick={() => setShares(!shares)}>
                    <span className="w-c-ai">AI {p.ai}%</span>
                    <Donut share={share} />
                    <span className="w-c-you">{p.you}% You</span>
                    {share.src > 0 && <span className="w-c-src">{p.src}% brought in</span>}
                  </button>
                  {shares && (
                    <div className="w-shares">
                      <p><i className="w-key is-you" /> You wrote {p.you}%</p>
                      <p><i className="w-key is-ai" /> AI wrote {p.ai}%</p>
                      {share.src > 0 && <p><i className="w-key is-src" /> Brought in {p.src}%</p>}
                      <p className="w-small">{plural(share.words, "word")}, by letters. {toCheck ? `${plural(toCheck, "change")} by AI to look at${unasked ? `, ${unasked} not asked for` : ""}.` : "No changes by AI waiting for you."}</p>
                      <p className="w-small">What was removed has no share: see the red triangles and the history.</p>
                      {seams !== "highlights" && share.words > 0 && <button type="button" className="w-link" onClick={() => (chooseSeams("highlights"), setShares(false))}>Show it in the text</button>}
                    </div>
                  )}
                </div>
                <button type="button" className="w-hist-btn" aria-pressed={history} onClick={() => (setHistory(!history), setAt(null))}>History</button>
              </div>
            }
          />
          {then && (
            <div className="w-scroll">
              <div className="w-page w-seams-highlights">
                <BlocksView blocks={then} />
              </div>
            </div>
          )}
          {history && (
            <HistoryStrip
              steps={steps}
              at={at}
              onPick={setAt}
              onBack={() => {
                if (then && !(then.length === doc.blocks.length && then.every((b, i) => b.id === doc.blocks[i]!.id && sameBlock(b, doc.blocks[i])))) session.replaceWith(then);
                setAt(null);
              }}
            />
          )}
        </main>
      </div>
    </div>
  );
};

const Passcode: React.FC<{ why: string; onCode: (code: string) => void }> = ({ why, onCode }) => {
  const [code, setCode] = useState("");
  return (
    <form
      className="w-notice"
      onSubmit={(e) => {
        e.preventDefault();
        if (code) onCode(code);
        setCode("");
      }}
    >
      <label>
        {why} <input type="password" autoComplete="current-password" value={code} onChange={(e) => setCode(e.target.value)} />
      </label>
      <button type="submit" className="tab-btn">Go on</button>
    </form>
  );
};
