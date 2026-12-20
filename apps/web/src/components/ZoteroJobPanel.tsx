import React, { useId, useState } from "react";
import { JobProgressBar, JobRunLink, JobShell, JobSpinnerRow } from "./JobPanel";
import { ago, plural } from "../utils/jobs";
import { ZOTERO_STATE_COLORS, isActiveJob, type ZoteroJob, type ZoteroState } from "../utils/zoteroJobs";

const DISMISSED_KEY = "lit_zotero_job_dismissed_v1";

function readDismissed(): string {
  try {
    return localStorage.getItem(DISMISSED_KEY) || "";
  } catch {
    return "";
  }
}

/** "12 papers converted, 3 abstracts recovered (2 now in Screening, 1 excluded), 4 new Zotero items in Screening, 1 failed" */
function summarise(job: ZoteroJob): string {
  const r = job.result ?? {};
  const recovered = (r.abstracts_recovered?.pdf ?? 0) + (r.abstracts_recovered?.pdf_excerpt ?? 0) + (r.abstracts_recovered?.zotero ?? 0);
  const parts = [`${plural(r.papers_converted?.length ?? 0, "paper")} converted`];
  if (recovered || r.records_rescreened) {
    const excerpts = r.abstracts_recovered?.pdf_excerpt ?? 0;
    parts.push(
      `${plural(recovered, "abstract")} recovered (${r.became_candidates ?? 0} now in Screening, ${r.excluded ?? 0} excluded${
        excerpts ? `; ${excerpts} screened on an excerpt of the PDF` : ""
      })`
    );
  }
  const zs = r.zotero_screening;
  if (zs && (zs.queued || zs.queued_missing_abstract || zs.reopened)) {
    const fresh = `${plural(zs.queued + zs.reopened, "new Zotero item")} in Screening`;
    parts.push(zs.queued_missing_abstract ? `${fresh} (${zs.queued_missing_abstract} more waiting for an abstract)` : fresh);
  }
  if (r.failures?.length) parts.push(`${r.failures.length} failed`);
  const left = (r.remaining?.papers ?? 0) + (r.remaining?.screening ?? 0);
  if (left) parts.push(`${left} left for the next run (click Resync Zotero to start it)`);
  return parts.join(", ");
}

/** "2 large PDFs deferred for local ingest (run lit queue)", or null. Not a failure: shown in neutral text. */
function deferredNote(job: ZoteroJob): string | null {
  const n = job.result?.deferred_local?.length ?? 0;
  return n ? `${plural(n, "large PDF")} deferred for local ingest (run lit queue)` : null;
}

/** The deferred note, in muted text rather than the warning tone of failures. */
const DeferredNote: React.FC<{ job: ZoteroJob }> = ({ job }) => {
  const note = deferredNote(job);
  return note ? (
    <div data-testid="zotero-job-deferred" style={{ marginTop: 3, color: "var(--ink-muted)" }}>
      {note}.
    </div>
  ) : null;
};

interface Props {
  job: ZoteroJob | null;
  /**
   * Triage's quiet form: a finished import is one line ("✓ Import finished 42 h ago: 12 converted, 48 left.
   * View run →") with its explanation behind a "?"; a job under way, stale or failed keeps the coloured box.
   */
  quiet?: boolean;
}

/** "12 converted, 48 left" (and "3 failed"), for the quiet one-line form. */
function shortSummary(job: ZoteroJob): string {
  const r = job.result ?? {};
  const parts = [`${(r.papers_converted?.length ?? 0).toLocaleString()} converted`];
  const recovered = (r.abstracts_recovered?.pdf ?? 0) + (r.abstracts_recovered?.pdf_excerpt ?? 0) + (r.abstracts_recovered?.zotero ?? 0);
  if (recovered) parts.push(`${plural(recovered, "abstract")} recovered`);
  if (r.failures?.length) parts.push(`${r.failures.length.toLocaleString()} failed`);
  const left = (r.remaining?.papers ?? 0) + (r.remaining?.screening ?? 0);
  parts.push(`${left.toLocaleString()} left`);
  return parts.join(", ");
}

/**
 * The state of the latest Zotero import job, next to the Resync button: queued, running (with the
 * worker's progress text), succeeded (with counts) or failed (with the error and a link to the run).
 * It is read from the database, so it is still there after a reload. A finished job can be dismissed.
 */
export const ZoteroJobPanel: React.FC<Props> = ({ job, quiet = false }) => {
  const [dismissed, setDismissed] = useState(readDismissed);
  const [showFailures, setShowFailures] = useState(false);
  const [showDeferred, setShowDeferred] = useState(false);
  const [showHelp, setShowHelp] = useState(false);
  const helpId = useId();
  if (!job || (!isActiveJob(job) && dismissed === job.id)) return null;

  const dismiss = () => {
    setDismissed(job.id);
    try {
      localStorage.setItem(DISMISSED_KEY, job.id);
    } catch {
      // ignore
    }
  };
  const runLink = <JobRunLink job={job} workflowUrl={job.run_url ?? ""} />;
  const counts = job.payload?.counts;
  const queuedFor = counts
    ? `${plural(counts.papers, "PDF")} to convert${counts.screening ? `, ${plural(counts.screening, "abstract")} to recover` : ""}`
    : "everything outstanding";
  const progress = job.result?.progress;
  const failures = job.result?.failures ?? [];
  const deferred = job.result?.deferred_local ?? [];

  if (quiet && job.status === "succeeded" && !job.stale) {
    return (
      <div data-testid="zotero-job-panel" data-job-id={job.id} data-job-status={job.status} className={`discover-jobline ${failures.length ? "is-warn" : "is-good"}`}>
        <div className="discover-jobline-row">
          <span>
            ✓ Import finished {ago(job.finished_at)}: {shortSummary(job)}.
          </span>
          {job.run_url && (
            <a href={job.run_url} target="_blank" rel="noreferrer" className="discover-jobline-run">
              View run →
            </a>
          )}
          <button type="button" className="discover-help" aria-expanded={showHelp} aria-controls={helpId} aria-label="About this import" title="About this import" onClick={() => setShowHelp((v) => !v)}>
            ?
          </button>
          {failures.length > 0 && (
            <button type="button" className="bs-link" onClick={() => setShowFailures((v) => !v)} aria-expanded={showFailures}>
              {showFailures ? "Hide" : "Show"} the {plural(failures.length, "failure")}
            </button>
          )}
          {deferred.length > 0 && (
            <button type="button" className="bs-link" onClick={() => setShowDeferred((v) => !v)} aria-expanded={showDeferred}>
              {showDeferred ? "Hide" : "Show"} the deferred {deferred.length === 1 ? "PDF" : "PDFs"}
            </button>
          )}
          <button type="button" className="bs-link" onClick={dismiss}>
            Dismiss
          </button>
        </div>
        <div id={helpId} className="discover-helptext" hidden={!showHelp}>
          {summarise(job)}.
          <DeferredNote job={job} />
          <div style={{ marginTop: 3 }}>
            The site data refreshes when the viewer redeploys, a minute or two after the run: reload the page then. Until it has, the Zotero column below
            already shows the live state from the database.
          </div>
        </div>
        {showFailures && failures.length > 0 && (
          <ul className="discover-joblist">
            {failures.slice(0, 40).map((f) => (
              <li key={`${f.kind}-${f.id}`}>
                <strong>{f.title}</strong>: {f.reason}
              </li>
            ))}
            {failures.length > 40 && <li>and {failures.length - 40} more (see the run log).</li>}
          </ul>
        )}
        {showDeferred && deferred.length > 0 && (
          <ul className="discover-joblist">
            {deferred.slice(0, 40).map((d) => (
              <li key={`${d.kind}-${d.id}`}>
                <strong>{d.title}</strong>: {d.reason}
              </li>
            ))}
            {deferred.length > 40 && <li>and {deferred.length - 40} more (see the run log).</li>}
          </ul>
        )}
      </div>
    );
  }

  return (
    <JobShell job={job} testId="zotero-job-panel" warnings={failures.length > 0} style={{ marginTop: 8 }}>
      {job.stale ? (
        <div>
          <strong>Import job {job.status}, but no worker is reporting.</strong> It was {job.status === "queued" ? "queued" : "started"}{" "}
          {ago(job.started_at || job.created_at)}. Check the run on GitHub; clicking Resync Zotero again starts a fresh job. {runLink}
        </div>
      ) : job.status === "queued" ? (
        <JobSpinnerRow>
          <strong>Import queued</strong> {ago(job.created_at)}: {queuedFor}. Waiting for the worker to start on GitHub Actions (usually under a
          minute; longer when a search or another run is ahead of it). {runLink}
        </JobSpinnerRow>
      ) : job.status === "running" ? (
        <JobSpinnerRow>
          <strong>Import running</strong> (started {ago(job.started_at)}): {progress?.text ?? "starting up"}. {runLink}
          <JobProgressBar progress={progress} />
          <div style={{ marginTop: 4, opacity: 0.85 }}>You can close this page: the job carries on, and this panel picks it up again when you return.</div>
        </JobSpinnerRow>
      ) : job.status === "succeeded" ? (
        <div>
          <strong>✓ Import finished</strong> {ago(job.finished_at)}: {summarise(job)}. {runLink}
          <DeferredNote job={job} />
          <div style={{ marginTop: 3 }}>
            The site data refreshes when the viewer redeploys, a minute or two after the run: reload the page then. Until it has, the Zotero column
            below already shows the live state from the database.
          </div>
        </div>
      ) : (
        <div>
          <strong>Import failed</strong> {ago(job.finished_at)}: {job.error || "the worker did not say why"} {runLink}
          {job.result?.papers_converted || job.result?.records_rescreened ? (
            <div style={{ marginTop: 3 }}>Before it stopped: {summarise(job)}. That work is saved; a new resync carries on from there.</div>
          ) : null}
          <DeferredNote job={job} />
        </div>
      )}

      {!isActiveJob(job) && (
        <div style={{ marginTop: 5, display: "flex", gap: 6, alignItems: "center", flexWrap: "wrap" }}>
          {failures.length > 0 && (
            <button className="pill" style={{ fontSize: 11 }} onClick={() => setShowFailures((v) => !v)} aria-expanded={showFailures}>
              {showFailures ? "Hide" : "Show"} the {plural(failures.length, "failure")}
            </button>
          )}
          {deferred.length > 0 && (
            <button className="pill" style={{ fontSize: 11 }} onClick={() => setShowDeferred((v) => !v)} aria-expanded={showDeferred}>
              {showDeferred ? "Hide" : "Show"} the deferred {deferred.length === 1 ? "PDF" : "PDFs"}
            </button>
          )}
          <button className="pill" style={{ fontSize: 11 }} onClick={dismiss}>
            Dismiss
          </button>
        </div>
      )}
      {showFailures && failures.length > 0 && !isActiveJob(job) && (
        <ul style={{ margin: "6px 0 0", paddingLeft: 18 }}>
          {failures.slice(0, 40).map((f) => (
            <li key={`${f.kind}-${f.id}`}>
              <strong>{f.title}</strong>: {f.reason}
            </li>
          ))}
          {failures.length > 40 && <li>and {failures.length - 40} more (see the run log).</li>}
        </ul>
      )}
      {showDeferred && deferred.length > 0 && !isActiveJob(job) && (
        <ul style={{ margin: "6px 0 0", paddingLeft: 18, color: "var(--ink-muted)" }}>
          {deferred.slice(0, 40).map((d) => (
            <li key={`${d.kind}-${d.id}`}>
              <strong>{d.title}</strong>: {d.reason}
            </li>
          ))}
          {deferred.length > 40 && <li>and {deferred.length - 40} more (see the run log).</li>}
        </ul>
      )}
    </JobShell>
  );
};

/** The small badge that says where one work stands between Zotero and the converted text. */
export const ZoteroStateBadge: React.FC<{ state: ZoteroState; quiet?: boolean }> = ({ state, quiet = false }) => {
  const [color, background, border] = ZOTERO_STATE_COLORS[state.key];
  if (quiet) {
    // Plain text in the state's colour ("Not in Zotero" muted), its detail on hover.
    return (
      <span className="zstate-quiet" data-zotero-state={state.key} title={state.detail} style={{ color: state.key === "not_in_zotero" ? "var(--ink-faint)" : color }}>
        {state.label}
      </span>
    );
  }
  return (
    <span
      className="badge"
      data-zotero-state={state.key}
      title={state.detail}
      style={{ color, background, borderColor: border, whiteSpace: "nowrap", cursor: "help" }}
    >
      {state.label}
    </span>
  );
};
