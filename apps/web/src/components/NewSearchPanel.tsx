import React, { useEffect, useRef, useState } from "react";
import { JobProgressBar, JobRunLink, JobShell, JobSpinnerRow } from "./JobPanel";
import { ago, isActiveJob, plural, type JobsState } from "../utils/jobs";
import {
  FALLBACK_SEARCH_CONFIG,
  describeRequest,
  fetchSearchConfig,
  sourceLabel,
  submitSearch,
  summariseSearch,
  type SearchConfig,
  type SearchJob,
  type SearchRequest,
} from "../utils/searchJobs";

interface ModalProps {
  open: boolean;
  onClose: () => void;
  jobs: JobsState<SearchJob>;
  /** Called once a search has been queued, with the confirmation to show beside the job in the Log. */
  onQueued: (message: string) => void;
}

interface JobsProps {
  jobs: JobsState<SearchJob>;
  /** Run ids in the graph.json snapshot this page was built from. */
  knownRunIds: ReadonlySet<string>;
  onOpenRun: (runId: string) => void;
  onOpenScreening?: () => void;
  onOpenMissingAbstracts: () => void;
}

const fieldStyle: React.CSSProperties = {
  padding: "6px 9px",
  borderRadius: 6,
  border: "1px solid var(--border)",
  font: "inherit",
  fontSize: 12.5,
  background: "#fff",
  color: "var(--ink)",
};
const labelStyle: React.CSSProperties = { display: "block", fontSize: 11.5, fontWeight: 600, color: "var(--ink-muted)", marginBottom: 3 };
const hintStyle: React.CSSProperties = { fontSize: 11, color: "var(--ink-faint)", marginTop: 2 };

/**
 * "+ New search" in PRISMA & Audit: a modal over the Log with the form that queues a search
 * (POST /api/search) and the passcode prompt. It stays mounted while closed, so a half typed
 * query survives closing it. The jobs themselves are shown at the top of the Log (SearchJobsList).
 */
export const NewSearchModal: React.FC<ModalProps> = ({ open, onClose, jobs, onQueued }) => {
  const queryRef = useRef<HTMLInputElement>(null);
  const [config, setConfig] = useState<SearchConfig | null>(null);
  const [configLoaded, setConfigLoaded] = useState(false);
  const cfg = config ?? FALLBACK_SEARCH_CONFIG;

  const [query, setQuery] = useState("");
  const [sources, setSources] = useState<string[]>(FALLBACK_SEARCH_CONFIG.defaults.sources);
  const [lensId, setLensId] = useState("");
  const [limit, setLimit] = useState(String(FALLBACK_SEARCH_CONFIG.defaults.limit));
  const [fromYear, setFromYear] = useState("");
  const [note, setNote] = useState("");

  const [submitting, setSubmitting] = useState(false);
  const [status, setStatus] = useState<{ text: string; tone: "info" | "ok" | "error"; details?: string[] } | null>(null);
  const [needPasscode, setNeedPasscode] = useState(false);
  const [passcodeInput, setPasscodeInput] = useState("");

  useEffect(() => {
    let cancelled = false;
    void fetchSearchConfig().then((c) => {
      if (cancelled) return;
      setConfigLoaded(true);
      if (!c?.ok) return;
      setConfig(c);
      setSources(c.defaults.sources);
      setLimit(String(c.defaults.limit));
    });
    return () => {
      cancelled = true;
    };
  }, []);

  useEffect(() => {
    if (!open) return;
    queryRef.current?.focus();
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [open, onClose]);

  const thisYear = new Date().getFullYear();
  const q = query.replace(/\s+/g, " ").trim();
  const limitNum = Number(limit);
  const yearNum = fromYear.trim() ? Number(fromYear) : undefined;
  const problems: string[] = [];
  if (q.length < cfg.limits.min_query_chars) problems.push(`Enter a query of at least ${cfg.limits.min_query_chars} characters.`);
  if (q.length > cfg.limits.max_query_chars) problems.push(`The query is longer than ${cfg.limits.max_query_chars} characters.`);
  if (!sources.length) problems.push("Tick at least one source.");
  if (!Number.isInteger(limitNum) || limitNum < 1 || limitNum > cfg.limits.max_limit) problems.push(`The limit must be a whole number from 1 to ${cfg.limits.max_limit}.`);
  if (yearNum !== undefined && (!Number.isInteger(yearNum) || yearNum < cfg.limits.min_year || yearNum > thisYear)) problems.push(`"From year" must be a year from ${cfg.limits.min_year} to ${thisYear}.`);
  const unavailable = configLoaded && !config;
  const notConfigured = config && (!config.databaseConfigured || !config.githubConfigured);

  const submit = async (passcodeOverride?: string) => {
    if (problems.length || submitting) return;
    const request: SearchRequest = {
      query: q,
      sources: cfg.sources.map((s) => s.id).filter((id) => sources.includes(id)),
      limit: limitNum,
      ...(lensId ? { lens_id: lensId } : {}),
      ...(yearNum !== undefined ? { from_year: yearNum } : {}),
      ...(note.trim() ? { note: note.trim() } : {}),
    };
    setSubmitting(true);
    setStatus({ text: "Queuing the search...", tone: "info" });
    const res = await submitSearch(request, passcodeOverride);
    setSubmitting(false);
    if (res.passcodeRequired) {
      setNeedPasscode(true);
      setStatus({ text: passcodeOverride ? "That passcode was not accepted. Try again." : "Enter your sync passcode to start the search.", tone: passcodeOverride ? "error" : "info" });
      return;
    }
    setNeedPasscode(false);
    setPasscodeInput("");
    if (res.job) jobs.refresh(res.job);
    if (res.ok) {
      const ahead = res.ahead ?? 0;
      setStatus(null);
      setQuery("");
      setNote("");
      onQueued(`Search queued${ahead ? `, behind ${plural(ahead, "other search", "other searches")}` : ""}. Its progress shows here; you can close this page.`);
      onClose();
      return;
    }
    setStatus({
      text: res.duplicate ? "The same search is already queued or running (see the top of the Log). It was not queued a second time." : res.error || "The search could not be queued.",
      tone: "error",
      details: res.errors && res.errors.length > 1 ? res.errors : undefined,
    });
  };

  const toggleSource = (id: string) => setSources((prev) => (prev.includes(id) ? prev.filter((s) => s !== id) : [...prev, id]));
  const activeCount = jobs.jobs.filter((j) => isActiveJob(j) && !j.stale).length;

  return (
    <div className="modal-backdrop" hidden={!open} onMouseDown={(e) => e.target === e.currentTarget && onClose()}>
    <div data-testid="new-search" className="modal" role="dialog" aria-modal="true" aria-labelledby="ns-title">
      <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 10 }}>
        <h3 id="ns-title" style={{ margin: 0, fontFamily: "var(--font-serif)", fontSize: 16 }}>New search</h3>
        <button type="button" className="modal-close" data-testid="ns-close" onClick={onClose} aria-label="Close">
          ×
        </button>
      </div>
      <div style={{ fontSize: 12, color: "var(--ink-faint)", marginTop: 2, marginBottom: 12 }}>
        Enter keywords. A worker searches the chosen databases, records the search as a PRISMA-S run, removes duplicates and records already known,
        and screens the rest. Records with no abstract in any source are not screened: they go to the Missing Abstract list for you to fetch.
        Results appear in the Log, Screening and the Missing Abstract list after the viewer redeploys, a minute or two after a search finishes.
      </div>

      <form
        onSubmit={(e) => {
          e.preventDefault();
          void submit();
        }}
        style={{ display: "grid", gap: 12 }}
      >
        <div>
          <label htmlFor="ns-query" style={labelStyle}>
            Query
          </label>
          <input
            id="ns-query"
            ref={queryRef}
            data-testid="ns-query"
            type="text"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            maxLength={cfg.limits.max_query_chars}
            placeholder="for example: teacher cognitive offloading generative AI"
            style={{ ...fieldStyle, width: "100%", boxSizing: "border-box" }}
            autoComplete="off"
          />
          <div style={hintStyle}>Plain keywords, sent as they are to each database's relevance search.</div>
        </div>

        <fieldset style={{ border: "none", padding: 0, margin: 0 }}>
          <legend style={{ ...labelStyle, padding: 0 }}>Sources</legend>
          <div style={{ display: "flex", gap: "6px 16px", flexWrap: "wrap" }}>
            {cfg.sources.map((s) => (
              <label key={s.id} style={{ display: "inline-flex", alignItems: "center", gap: 5, fontSize: 12.5, cursor: "pointer" }}>
                <input type="checkbox" data-testid={`ns-source-${s.id}`} checked={sources.includes(s.id)} onChange={() => toggleSource(s.id)} />
                {s.label}
              </label>
            ))}
          </div>
        </fieldset>

        <div style={{ display: "flex", gap: 14, flexWrap: "wrap" }}>
          <div>
            <label htmlFor="ns-limit" style={labelStyle}>
              Limit per source
            </label>
            <input
              id="ns-limit"
              data-testid="ns-limit"
              type="number"
              min={1}
              max={cfg.limits.max_limit}
              value={limit}
              onChange={(e) => setLimit(e.target.value)}
              style={{ ...fieldStyle, width: 96 }}
            />
            <div style={hintStyle}>1 to {cfg.limits.max_limit}</div>
          </div>
          <div>
            <label htmlFor="ns-year" style={labelStyle}>
              From year (optional)
            </label>
            <input
              id="ns-year"
              data-testid="ns-year"
              type="number"
              min={cfg.limits.min_year}
              max={thisYear}
              value={fromYear}
              onChange={(e) => setFromYear(e.target.value)}
              placeholder="any"
              style={{ ...fieldStyle, width: 96 }}
            />
          </div>
          <div>
            <label htmlFor="ns-lens" style={labelStyle}>
              Lens (optional)
            </label>
            <select id="ns-lens" data-testid="ns-lens" value={lensId} onChange={(e) => setLensId(e.target.value)} style={{ ...fieldStyle, minWidth: 190 }}>
              <option value="">None</option>
              {cfg.lenses.map((l) => (
                <option key={l} value={l}>
                  {l}
                </option>
              ))}
            </select>
          </div>
        </div>

        <div>
          <label htmlFor="ns-note" style={labelStyle}>
            Note (optional)
          </label>
          <input
            id="ns-note"
            data-testid="ns-note"
            type="text"
            value={note}
            onChange={(e) => setNote(e.target.value)}
            maxLength={cfg.limits.max_note_chars}
            placeholder="Why this search; kept with the run in the Log"
            style={{ ...fieldStyle, width: "100%", boxSizing: "border-box" }}
            autoComplete="off"
          />
        </div>

        <div style={{ fontSize: 11.5, color: "var(--ink-muted)", background: "var(--bg)", border: "1px solid var(--border)", borderRadius: 6, padding: "7px 10px" }}>
          <strong>Screening is a keyword pre-screen, not a language model.</strong> It keeps a record as a candidate when its title and abstract
          mention both the domain and a mechanism of interest, and excludes it otherwise. You make the real decision in the Screening tab.
          {/* LLM HOOK POINT (disabled): a language model screening step would be switched on here, and sent as a field of the request. */}
          <label style={{ display: "flex", alignItems: "center", gap: 5, marginTop: 5, color: "var(--ink-faint)", cursor: "not-allowed" }} title="Not built yet: the worker has a marked, disabled step for it">
            <input type="checkbox" data-testid="ns-llm" disabled checked={false} readOnly />
            Also screen with a language model (not available yet)
          </label>
        </div>

        <div style={{ display: "flex", gap: 10, alignItems: "center", flexWrap: "wrap" }}>
          <button
            type="submit"
            data-testid="ns-submit"
            className="pill active"
            style={{ fontSize: 12.5, padding: "6px 14px", fontWeight: 600 }}
            disabled={submitting || problems.length > 0 || unavailable || Boolean(notConfigured)}
            title={problems[0] ?? "Queue this search"}
          >
            {submitting ? "Queuing..." : "Search and screen"}
          </button>
          {query.trim() !== "" && problems.length > 0 && (
            <span data-testid="ns-problem" style={{ fontSize: 11.5, color: "#92400e" }}>
              {problems[0]}
            </span>
          )}
          {activeCount > 0 && <span style={{ fontSize: 11.5, color: "var(--ink-faint)" }}>{plural(activeCount, "search", "searches")} under way. A new one waits its turn.</span>}
        </div>

        {unavailable && (
          <div data-testid="ns-unavailable" style={{ fontSize: 11.5, color: "#92400e" }}>
            Submitting needs the live site: this is a static preview without the /api/search endpoint.
          </div>
        )}
        {notConfigured && (
          <div data-testid="ns-unavailable" style={{ fontSize: 11.5, color: "#92400e" }}>
            This deployment cannot start a search: {!config?.databaseConfigured ? "the database is not configured (TURSO_DATABASE_URL)" : "GITHUB_DISPATCH_TOKEN is not set"}.
          </div>
        )}

        {status && (
          <div
            data-testid="ns-status"
            role="status"
            style={{ fontSize: 12, fontWeight: 500, color: status.tone === "error" ? "#991b1b" : status.tone === "ok" ? "#065f46" : "var(--ink-muted)" }}
          >
            {status.tone === "ok" ? "✓ " : ""}
            {status.details ? "The search was not queued:" : status.text}
            {status.details && (
              <ul style={{ margin: "4px 0 0", paddingLeft: 18, fontWeight: 400 }}>
                {status.details.map((d) => (
                  <li key={d}>{d}</li>
                ))}
              </ul>
            )}
          </div>
        )}

        {needPasscode && (
          <div
            data-testid="ns-passcode"
            style={{ background: "#fffbeb", border: "1px solid #fcd34d", borderRadius: 6, padding: "7px 10px", fontSize: 11.5, display: "inline-flex", gap: 6, alignItems: "center", flexWrap: "wrap", justifySelf: "start" }}
          >
            <strong>Sync passcode:</strong>
            <input
              type="password"
              autoFocus
              data-testid="ns-passcode-input"
              value={passcodeInput}
              onChange={(e) => setPasscodeInput(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter") {
                  e.preventDefault();
                  if (passcodeInput.trim()) void submit(passcodeInput.trim());
                }
              }}
              placeholder="Enter passcode..."
              style={{ padding: "3px 7px", borderRadius: 4, border: "1px solid var(--border)", fontSize: 11.5, width: 160 }}
            />
            <button type="button" className="pill active" style={{ fontSize: 11 }} data-testid="ns-passcode-submit" onClick={() => passcodeInput.trim() && void submit(passcodeInput.trim())}>
              Unlock &amp; search
            </button>
          </div>
        )}
      </form>

    </div>
    </div>
  );
};

/**
 * A finished job still worth showing above the Log: it ended in the last day, or in the last week
 * and its run has not reached this build yet.
 */
const DAY_MS = 24 * 60 * 60 * 1000;
const isCurrent = (job: SearchJob, knownRunIds: ReadonlySet<string>) => {
  if (isActiveJob(job)) return true;
  const age = Date.now() - Date.parse(job.finished_at || job.created_at);
  if (!Number.isFinite(age)) return false;
  if (age < DAY_MS) return true;
  return age < 7 * DAY_MS && job.status === "succeeded" && Boolean(job.result?.run_id) && !knownRunIds.has(job.result!.run_id!);
};

/**
 * The search jobs at the top of the Log: anything queued or running, and searches that finished
 * recently or whose run has not reached this build yet. Older ones are behind a toggle.
 */
export const SearchJobsList: React.FC<JobsProps> = ({ jobs, knownRunIds, onOpenRun, onOpenScreening, onOpenMissingAbstracts }) => {
  const [showEarlier, setShowEarlier] = useState(false);
  const [config, setConfig] = useState<SearchConfig | null>(null);
  useEffect(() => {
    let cancelled = false;
    void fetchSearchConfig().then((c) => {
      if (!cancelled && c?.ok) setConfig(c);
    });
    return () => {
      cancelled = true;
    };
  }, []);
  if (!jobs.available || jobs.jobs.length === 0) return null;
  const cfg = config ?? FALLBACK_SEARCH_CONFIG;
  const current = jobs.jobs.filter((j) => isCurrent(j, knownRunIds));
  const earlier = jobs.jobs.filter((j) => !isCurrent(j, knownRunIds));
  const shown = showEarlier ? jobs.jobs : current;
  const activeCount = jobs.jobs.filter((j) => isActiveJob(j) && !j.stale).length;

  return (
    <div data-testid="search-jobs" style={{ marginBottom: 18 }}>
      <div style={{ display: "flex", alignItems: "baseline", gap: 10, flexWrap: "wrap", marginBottom: 6 }}>
        <h4 style={{ margin: 0, fontFamily: "var(--font-serif)", fontSize: 14 }}>
          {activeCount > 0 ? `Current ${activeCount === 1 ? "search" : "searches"}` : "Recent searches"}
        </h4>
        {earlier.length > 0 && (
          <button type="button" className="pill" style={{ fontSize: 11 }} data-testid="search-jobs-earlier" onClick={() => setShowEarlier((v) => !v)} aria-expanded={showEarlier}>
            {showEarlier ? "Hide earlier searches" : `Show ${plural(earlier.length, "earlier search", "earlier searches")}`}
          </button>
        )}
      </div>
      {shown.length > 0 && (
        <div style={{ display: "grid", gap: 8 }}>
          {shown.map((job) => (
            <SearchJobCard
              key={job.id}
              job={job}
              config={cfg}
              runInSnapshot={Boolean(job.result?.run_id && knownRunIds.has(job.result.run_id))}
              onOpenRun={onOpenRun}
              onOpenScreening={onOpenScreening}
              onOpenMissingAbstracts={onOpenMissingAbstracts}
            />
          ))}
        </div>
      )}
    </div>
  );
};

const SearchJobCard: React.FC<{
  job: SearchJob;
  config: SearchConfig;
  runInSnapshot: boolean;
  onOpenRun: (runId: string) => void;
  onOpenScreening?: () => void;
  onOpenMissingAbstracts: () => void;
}> = ({ job, config, runInSnapshot, onOpenRun, onOpenScreening, onOpenMissingAbstracts }) => {
  const [showMissing, setShowMissing] = useState(false);
  const r = job.result ?? {};
  const runLink = <JobRunLink job={job} workflowUrl={config.workflowUrl} />;
  const sourceErrors = r.source_errors ?? [];
  const missing = r.missing_abstract_records ?? [];
  const asked = describeRequest(job.payload, config);
  const done = job.status === "succeeded";

  return (
    <JobShell job={job} testId="search-job" warnings={sourceErrors.length > 0 || Boolean(r.backfill_error)}>
      <div style={{ fontWeight: 600, color: "var(--ink)", overflowWrap: "anywhere" }}>{job.payload?.query ?? r.query ?? job.id}</div>
      {asked && <div style={{ fontSize: 11, opacity: 0.85, marginBottom: 3 }}>{asked}</div>}

      {job.stale ? (
        <div>
          <strong>Search {job.status}, but no worker is reporting.</strong> It was {job.status === "queued" ? "queued" : "started"}{" "}
          {ago(job.started_at || job.created_at)}. Check the run on GitHub; submitting the search again starts a fresh job. {runLink}
        </div>
      ) : job.status === "queued" ? (
        <JobSpinnerRow>
          <strong>Queued</strong> {ago(job.created_at)}. Waiting for the worker to start on GitHub Actions (usually under a minute; longer when
          another search or import is ahead of it). {runLink}
        </JobSpinnerRow>
      ) : job.status === "running" ? (
        <JobSpinnerRow>
          <strong>Running</strong> (started {ago(job.started_at)}): {r.progress?.text ?? "starting up"}. {runLink}
          <JobProgressBar progress={r.progress} />
        </JobSpinnerRow>
      ) : done ? (
        <div>
          <strong>✓ Finished</strong> {ago(job.finished_at)}: <span data-testid="search-job-summary">{summariseSearch(r)}</span>. {runLink}
          <div style={{ marginTop: 3, opacity: 0.9 }}>
            {(r.per_source ?? []).map((s) => `${sourceLabel(s.source, config)} ${s.returned}`).join(", ")}
            {r.duplicates_between_sources ? `; ${plural(r.duplicates_between_sources, "duplicate")} between sources merged` : ""}
            {(r.already_in_catalogue ?? 0) + (r.already_screened?.total ?? 0) > 0
              ? `. Already known: ${r.already_in_catalogue ?? 0} in the catalogue, ${r.already_screened?.total ?? 0} screened by an earlier search`
              : ""}
            {r.abstracts_backfilled ? `. ${plural(r.abstracts_backfilled, "abstract")} found in another source` : ""}.
          </div>
          {sourceErrors.map((e) => (
            <div key={e.source} data-testid="search-job-source-error" style={{ marginTop: 3 }}>
              <strong>{sourceLabel(e.source, config)} did not answer</strong> ({e.error}): its records are not in this run.
            </div>
          ))}
          {r.backfill_error && (
            <div style={{ marginTop: 3 }}>
              <strong>The abstract lookups failed</strong> ({r.backfill_error}): more records than usual are on the Missing Abstract list.
            </div>
          )}
        </div>
      ) : (
        <div>
          <strong>Failed</strong> {ago(job.finished_at)}: {job.error || "the worker did not say why"} {runLink}
        </div>
      )}

      {done && (
        <div style={{ marginTop: 6, display: "flex", gap: 6, alignItems: "center", flexWrap: "wrap" }}>
          {r.run_id &&
            (runInSnapshot ? (
              <button className="pill" style={{ fontSize: 11 }} data-testid="search-job-open-run" onClick={() => onOpenRun(r.run_id!)}>
                Go to run <span className="mono">{r.run_id}</span>
              </button>
            ) : (
              <span data-testid="search-job-run-pending" style={{ fontSize: 11 }}>
                Run <span className="mono">{r.run_id}</span> appears in the Log once the viewer has redeployed: reload in a minute or two.
              </span>
            ))}
          {runInSnapshot && (r.new_candidates ?? 0) > 0 && onOpenScreening && (
            <button className="pill" style={{ fontSize: 11 }} onClick={onOpenScreening}>
              Screening
            </button>
          )}
          {runInSnapshot && (r.missing_abstract ?? 0) > 0 && (
            <button className="pill" style={{ fontSize: 11 }} onClick={onOpenMissingAbstracts}>
              Missing Abstract list
            </button>
          )}
          {missing.length > 0 && (
            <button className="pill" style={{ fontSize: 11 }} data-testid="search-job-show-missing" onClick={() => setShowMissing((v) => !v)} aria-expanded={showMissing}>
              {showMissing ? "Hide" : "Show"} the {plural(r.missing_abstract ?? missing.length, "record")} to fetch
            </button>
          )}
        </div>
      )}
      {done && showMissing && (
        <ul style={{ margin: "6px 0 0", paddingLeft: 18 }}>
          {missing.map((m) => (
            <li key={m.id}>
              {m.title}
              {m.year ? ` (${m.year})` : ""}
              {m.doi && (
                <>
                  {" "}
                  <a href={`https://doi.org/${m.doi}`} target="_blank" rel="noreferrer" style={{ color: "inherit" }}>
                    {m.doi}
                  </a>
                </>
              )}
            </li>
          ))}
          {(r.missing_abstract ?? 0) > missing.length && <li>and {(r.missing_abstract ?? 0) - missing.length} more (see the Missing Abstract list).</li>}
        </ul>
      )}
    </JobShell>
  );
};
