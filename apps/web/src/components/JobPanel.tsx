import React from "react";
import { RefreshIcon } from "./ActionIcons";
import { isActiveJob, type Job, type JobProgress } from "../utils/jobs";

// The parts every job panel shares (the Zotero import next to the Resync button, the searches in
// "New search"): the coloured box, the link to the run on GitHub, the spinner row and the progress bar.

export const JOB_TONES = {
  active: { background: "#eff6ff", border: "#bfdbfe", color: "#1e3a8a" },
  good: { background: "#ecfdf5", border: "#6ee7b7", color: "#065f46" },
  bad: { background: "#fef2f2", border: "#fecaca", color: "#991b1b" },
  warn: { background: "#fffbeb", border: "#fcd34d", color: "#78350f" },
};

type AnyJob = Pick<Job, "id" | "status" | "stale" | "run_url">;

/** Blue while it is under way, green when it succeeded (amber with `warnings`), red when it failed, amber when stale. */
export function jobTone(job: AnyJob, warnings = false) {
  if (job.stale) return JOB_TONES.warn;
  if (isActiveJob(job)) return JOB_TONES.active;
  if (job.status === "succeeded") return warnings ? JOB_TONES.warn : JOB_TONES.good;
  return JOB_TONES.bad;
}

export const JobShell: React.FC<{
  job: AnyJob;
  testId: string;
  warnings?: boolean;
  style?: React.CSSProperties;
  children: React.ReactNode;
}> = ({ job, testId, warnings, style, children }) => {
  const tone = jobTone(job, warnings);
  return (
    <div
      data-testid={testId}
      data-job-id={job.id}
      data-job-status={job.stale ? "stale" : job.status}
      style={{
        background: tone.background,
        border: `1px solid ${tone.border}`,
        color: tone.color,
        borderRadius: 8,
        padding: "8px 11px",
        fontSize: 12,
        lineHeight: 1.45,
        maxWidth: 760,
        ...style,
      }}
    >
      {children}
    </div>
  );
};

/** The run on GitHub once the worker has reported its URL; until then the workflow's list of runs. */
export const JobRunLink: React.FC<{ job: AnyJob; workflowUrl: string }> = ({ job, workflowUrl }) => {
  const href = job.run_url || workflowUrl;
  if (!href) return null;
  return (
    <a href={href} target="_blank" rel="noreferrer" style={{ color: "inherit", textDecoration: "underline", whiteSpace: "nowrap" }}>
      {job.run_url ? "View run →" : "Workflow runs →"}
    </a>
  );
};

/** A line with the turning icon in front, for a job that is queued or running. */
export const JobSpinnerRow: React.FC<{ children: React.ReactNode }> = ({ children }) => (
  <div style={{ display: "flex", gap: 7, alignItems: "flex-start" }}>
    <span style={{ marginTop: 2 }}>
      <RefreshIcon spinning />
    </span>
    <div style={{ flex: 1 }}>{children}</div>
  </div>
);

export const JobProgressBar: React.FC<{ progress?: JobProgress }> = ({ progress }) =>
  progress?.total ? (
    <div
      role="progressbar"
      aria-valuemin={0}
      aria-valuemax={progress.total}
      aria-valuenow={progress.done ?? 0}
      style={{ marginTop: 6, height: 5, borderRadius: 3, background: "#dbeafe", overflow: "hidden" }}
    >
      <div style={{ width: `${Math.min(100, Math.round(((progress.done ?? 0) / progress.total) * 100))}%`, height: "100%", background: "#2563eb" }} />
    </div>
  ) : null;
