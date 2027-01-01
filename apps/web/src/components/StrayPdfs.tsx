import React, { useCallback, useEffect, useId, useState } from "react";
import { plural } from "../utils/jobs";
import { zoteroSelectUrl } from "@lit-workbench/core/zoteroLink";
import { HAND_TYPES, askStrays, byline, itemByline, loadStrays, parseAuthors, typedAuthors, type StrayItem, type StrayList, type StrayPdf, type StrayRequest } from "../utils/strayPdfs";
import "./strayPdfs.css";

// PDFs in Zotero that have no entry: what each one is thought to be, to be confirmed or corrected, and
// what was done with the others, to be undone. One line until it is opened; nothing when there are none.

type Act = (body: StrayRequest) => Promise<boolean>;

const Work: React.FC<{ title: string; by: string }> = ({ title, by }) => (
  <span className="stray-work">
    <strong>{title}</strong>
    {by && <span className="stray-by"> {by}</span>}
  </span>
);

/** Another paper than the one proposed: from the other matches, by DOI or title, or typed in. */
const Other: React.FC<{ stray: StrayPdf; busy: boolean; act: Act; find: (text: string) => Promise<StrayItem[] | null> }> = ({ stray, busy, act, find }) => {
  const [text, setText] = useState("");
  const [found, setFound] = useState<StrayItem[] | null>(null);
  const draft = stray.action === null ? stray.item : null;
  const [title, setTitle] = useState(draft?.title ?? "");
  const [authors, setAuthors] = useState(typedAuthors(draft?.creators));
  const [year, setYear] = useState(draft?.date ?? "");
  const [type, setType] = useState(draft?.itemType ?? "document");
  const [byHand, setByHand] = useState(stray.action === null);
  const shown = found ?? stray.options;

  return (
    <div className="stray-other">
      <form
        className="stray-find"
        onSubmit={(e) => {
          e.preventDefault();
          if (text.trim()) void find(text.trim()).then((r) => r && setFound(r));
        }}
      >
        <input className="search-input" value={text} onChange={(e) => setText(e.target.value)} placeholder="DOI, arXiv link or title" aria-label="DOI, arXiv link or title" />
        <button type="submit" className="discover-action" disabled={busy || !text.trim()}>
          Find
        </button>
      </form>
      {found && !found.length && <p className="stray-note">Nothing found. Check it, or enter the details below.</p>}
      {shown.length > 0 && (
        <ul className="stray-options">
          {shown.map((o, i) => (
            <li key={o.DOI ?? `${o.title}-${i}`}>
              <Work title={o.title} by={itemByline(o)} />
              <button type="button" className="discover-action" disabled={busy} onClick={() => void act({ do: "create", key: stray.key, item: o })}>
                Use this
              </button>
            </li>
          ))}
        </ul>
      )}
      {!byHand ? (
        <button type="button" className="bs-link" onClick={() => setByHand(true)}>
          Enter the details by hand
        </button>
      ) : (
        <form
          className="stray-hand"
          onSubmit={(e) => {
            e.preventDefault();
            void act({ do: "create", key: stray.key, item: { itemType: type, title: title.trim(), creators: parseAuthors(authors), date: year.trim(), ...(draft?.url ? { url: draft.url } : {}) } });
          }}
        >
          <label>
            Title
            <input className="search-input" value={title} onChange={(e) => setTitle(e.target.value)} />
          </label>
          <label>
            Authors, separated by ;
            <input className="search-input" value={authors} onChange={(e) => setAuthors(e.target.value)} />
          </label>
          <label className="stray-short">
            Year
            <input className="search-input" inputMode="numeric" value={year} onChange={(e) => setYear(e.target.value)} />
          </label>
          <label className="stray-short">
            Type
            <select className="search-input" value={type} onChange={(e) => setType(e.target.value)}>
              {HAND_TYPES.map(([v, label]) => (
                <option key={v} value={v}>
                  {label}
                </option>
              ))}
            </select>
          </label>
          <button type="submit" className="discover-action" disabled={busy || !title.trim()}>
            Make this entry
          </button>
        </form>
      )}
    </div>
  );
};

const OpenStray: React.FC<{ stray: StrayPdf; busy: boolean; act: Act; find: (text: string) => Promise<StrayItem[] | null> }> = ({ stray, busy, act, find }) => {
  const [other, setOther] = useState(stray.action === null);
  const zotero = zoteroSelectUrl(stray.key);
  const { target, item } = stray;
  return (
    <li className="stray-card" data-testid="stray-open" data-key={stray.key}>
      <div className="stray-name">{stray.name}</div>
      <div className="stray-links">
        <a href={`/api/zotero-pdf?key=${stray.key}`} target="_blank" rel="noreferrer">
          Open PDF
        </a>
        {zotero && <a href={zotero}>Show in Zotero</a>}
        {stray.pages && <span>{plural(stray.pages, "page")}</span>}
      </div>
      {stray.action === null && stray.opening && <p className="stray-opening">“{stray.opening}…”</p>}
      <p className="stray-says">
        {stray.action === "attach" && target ? (
          <>
            Looks like <Work title={target.title} by={byline(target.authors, target.year)} />, which is in Zotero already.
          </>
        ) : stray.action === "duplicate" && target ? (
          <>
            A second copy of the PDF under <Work title={target.title} by={byline(target.authors, target.year)} />.
          </>
        ) : stray.action === "create" && item ? (
          <>
            Looks like <Work title={item.title} by={itemByline(item)} />. Zotero has no entry for it yet.
          </>
        ) : (
          "Not recognised. Say what it is:"
        )}
      </p>
      {stray.action !== null && stray.action !== "duplicate" && stray.reasons.length > 0 && <p className="stray-note">Please check: {stray.reasons.join(" ")}</p>}
      {stray.action === null && stray.reasons.length > 0 && <p className="stray-note">{stray.reasons.join(" ")}</p>}
      <div className="stray-buttons">
        {stray.action === "attach" && (
          <button type="button" className="discover-action is-main" disabled={busy} onClick={() => void act({ do: "attach", key: stray.key, target: target?.key })}>
            File it there
          </button>
        )}
        {stray.action === "create" && item && (
          <button type="button" className="discover-action is-main" disabled={busy} onClick={() => void act({ do: "create", key: stray.key, item })}>
            Make the entry
          </button>
        )}
        {stray.action === "duplicate" && (
          <button type="button" className="discover-action is-main" disabled={busy} onClick={() => void act({ do: "bin", key: stray.key, target: target?.key })}>
            Move this copy to the bin
          </button>
        )}
        {stray.action !== null && stray.action !== "duplicate" && (
          <button type="button" className="discover-action" aria-expanded={other} onClick={() => setOther((v) => !v)}>
            It’s something else
          </button>
        )}
        <button type="button" className="discover-action" disabled={busy} onClick={() => void act({ do: "leave", key: stray.key })}>
          Leave it as it is
        </button>
      </div>
      {other && <Other stray={stray} busy={busy} act={act} find={find} />}
    </li>
  );
};

/** `settledJob`: the last finished import job, which may have found more. */
export const StrayPdfs: React.FC<{ settledJob?: string | null }> = ({ settledJob = null }) => {
  const [list, setList] = useState<StrayList | null>(null);
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [said, setSaid] = useState<{ text: string; bad: boolean } | null>(null);
  const [blocked, setBlocked] = useState<((code: string) => void) | null>(null);
  const [code, setCode] = useState("");
  const id = useId();

  const load = useCallback(() => loadStrays().then((l) => l && setList(l)), []);
  useEffect(() => {
    void load();
  }, [load, settledJob]);

  /** `again`: what to do with the passcode once it is typed. */
  const ask = async (body: StrayRequest, passcode: string | undefined, again: (code: string) => void) => {
    setBusy(true);
    setSaid(null);
    const r = await askStrays(body, passcode);
    setBusy(false);
    if (r.passcodeRequired) setBlocked(() => again);
    else setBlocked(null);
    if (!r.ok && !(r.passcodeRequired && !passcode)) setSaid({ text: r.error || "That did not work. Try again.", bad: true });
    return r;
  };
  const act = async (body: StrayRequest, passcode?: string) => {
    const r = await ask(body, passcode, (c) => void act(body, c));
    if (r.passcodeRequired) return false;
    if (r.ok && r.under && body.do !== "bin") setSaid({ text: `Filed under “${r.under}”${r.existing ? ", which Zotero had already" : ""}. The next Zotero sync brings it in here.`, bad: false });
    else if (r.ok && body.do === "bin") setSaid({ text: "Moved to Zotero’s bin.", bad: false });
    else if (r.ok && body.do === "undo") setSaid({ text: r.entryKept ? "Put back. The entry was kept, as it has been used since." : "Put back as it was.", bad: false });
    await load();
    return r.ok;
  };
  const find = (text: string) =>
    new Promise<StrayItem[] | null>((resolve) => {
      const go = async (passcode?: string) => {
        const r = await ask({ do: "find", text }, passcode, (c) => void go(c));
        if (!r.passcodeRequired) resolve(r.ok ? (r.records ?? []) : null);
      };
      void go();
    });

  if (!list || !list.strays.length) return null;
  const waiting = list.strays.filter((s) => s.state === "open");
  const done = list.strays.filter((s) => s.state !== "open");

  return (
    <section className="stray" data-testid="stray-pdfs" aria-label="PDFs with no entry in Zotero">
      <button type="button" className="stray-line" aria-expanded={open} aria-controls={id} onClick={() => setOpen((v) => !v)}>
        <span className={waiting.length ? "stray-count" : undefined}>
          {waiting.length ? `${plural(waiting.length, "PDF")} in Zotero ${waiting.length === 1 ? "has" : "have"} no entry` : `${plural(done.length, "PDF")} with no entry dealt with`}
        </span>
        <span className="stray-toggle">{open ? "Close" : waiting.length ? "Review" : "Show"}</span>
      </button>
      <div id={id} hidden={!open}>
        {said && (
          <p role="status" className={`discover-line ${said.bad ? "is-bad" : "is-good"}`}>
            {said.text}
          </p>
        )}
        {blocked && (
          <form
            className="discover-passcode"
            onSubmit={(e) => {
              e.preventDefault();
              if (code.trim()) blocked(code.trim());
              setCode("");
            }}
          >
            <strong>Sync passcode:</strong>
            <input type="password" className="search-input" autoFocus value={code} onChange={(e) => setCode(e.target.value)} aria-label="Sync passcode" />
            <button type="submit" className="discover-action">
              Unlock
            </button>
          </form>
        )}
        {waiting.length > 0 && (
          <ul className="stray-list">
            {waiting.map((s) => (
              // (Not by when it was updated: the worker does that each run, and a form being filled in would be cleared.)
              <OpenStray key={`${s.key}-${s.action}-${s.target?.key ?? s.item?.title ?? ""}`} stray={s} busy={busy} act={act} find={find} />
            ))}
          </ul>
        )}
        {done.length > 0 && (
          <ul className="stray-done">
            {done.map((s) => (
              <li key={s.key} data-testid="stray-done" data-key={s.key}>
                <span>
                  {s.state === "filed" ? (
                    <>
                      {s.decided_by === "auto" ? "Filed for you" : "Filed"}: <strong>{s.name}</strong> under {s.under}
                    </>
                  ) : s.state === "binned" ? (
                    <>
                      In the bin: <strong>{s.name}</strong>
                    </>
                  ) : (
                    <>
                      Left as it is: <strong>{s.name}</strong>
                    </>
                  )}
                </span>
                <button type="button" className="bs-link" disabled={busy} onClick={() => void act({ do: s.state === "left" ? "reopen" : "undo", key: s.key })}>
                  {s.state === "left" ? "Ask again" : "Undo"}
                </button>
              </li>
            ))}
          </ul>
        )}
        <label className="stray-auto">
          <input type="checkbox" checked={list.auto} disabled={busy} onChange={(e) => void act({ do: "auto", on: e.target.checked })} />
          File a PDF without asking when its paper is certain
        </label>
      </div>
    </section>
  );
};
