import { useCallback, useEffect, useRef, useState } from "react";

// Long running work (a Zotero import, a search) is a row in the database's `jobs` table that a
// worker on GitHub Actions reports on. The viewer reads it through /api/jobs and polls while a job
// is queued or running, so the state survives a page reload and is the same on every device.

export interface JobProgress {
  text: string;
  done?: number;
  total?: number;
  updated_at?: string;
}

/** A job as /api/jobs returns it. While it runs, `result` holds only `progress`. */
export interface Job<P = unknown, R = unknown> {
  id: string;
  type: string;
  status: "queued" | "running" | "succeeded" | "failed";
  payload: P | null;
  result: (R & { progress?: JobProgress }) | null;
  error: string | null;
  run_url: string | null;
  created_at: string;
  started_at: string | null;
  finished_at: string | null;
  /** Queued or running, but no worker seems to be on it. */
  stale?: boolean;
}

type AnyJob = Pick<Job, "id" | "status">;

export const isActiveJob = (job: AnyJob | null | undefined): boolean => Boolean(job && (job.status === "queued" || job.status === "running"));

const ACTIVE_POLL_MS = 4000;
const IDLE_POLL_MS = 60000;

/** JSON from one of the site's endpoints, or null when there is none (a static preview answers with HTML). */
export async function getJson<T>(url: string): Promise<T | null> {
  try {
    const res = await fetch(url);
    if (!res.ok || !(res.headers.get("content-type") || "").includes("application/json")) return null;
    return (await res.json()) as T;
  } catch {
    return null;
  }
}

export interface JobsState<J> {
  /** false on a static preview or a deployment without a database: there are no jobs to show. */
  available: boolean;
  /** The most recent jobs of the type, newest first. */
  jobs: J[];
  /** Fetch now (after a job has been queued). An optional job is shown at once, before the fetch returns. */
  refresh: (optimistic?: J | null) => void;
}

/**
 * The most recent jobs of one type, kept fresh: polled every few seconds while any is queued or
 * running, and once a minute otherwise (a run started from GitHub shows up without a reload).
 * `onSettled` runs for each job that was active and is seen to have finished.
 */
export function useJobs<J extends AnyJob>(type: string, limit: number, onSettled?: (job: J) => void): JobsState<J> {
  const [jobs, setJobs] = useState<J[]>([]);
  const [available, setAvailable] = useState(false);
  const activeIds = useRef<Set<string>>(new Set());
  const settled = useRef(onSettled);
  settled.current = onSettled;
  const timer = useRef<number | undefined>(undefined);

  const load = useCallback(async () => {
    const data = await getJson<{ ok: boolean; configured?: boolean; jobs?: J[] }>(`/api/jobs?type=${encodeURIComponent(type)}&limit=${limit}`);
    window.clearTimeout(timer.current);
    if (!data?.ok || data.configured === false) {
      setAvailable(false);
      return;
    }
    setAvailable(true);
    const list = data.jobs ?? [];
    setJobs(list);
    for (const job of list) {
      if (isActiveJob(job)) activeIds.current.add(job.id);
      else if (activeIds.current.delete(job.id)) settled.current?.(job);
    }
    timer.current = window.setTimeout(load, list.some(isActiveJob) ? ACTIVE_POLL_MS : IDLE_POLL_MS);
  }, [type, limit]);

  useEffect(() => {
    void load();
    return () => window.clearTimeout(timer.current);
  }, [load]);

  const refresh = useCallback(
    (optimistic?: J | null) => {
      if (optimistic) {
        setAvailable(true);
        setJobs((prev) => [optimistic, ...prev.filter((j) => j.id !== optimistic.id)].slice(0, limit));
        if (isActiveJob(optimistic)) activeIds.current.add(optimistic.id);
      }
      void load();
    },
    [load, limit]
  );

  return { available, jobs, refresh };
}

/** "3 min ago" */
export function ago(iso: string | null): string {
  if (!iso) return "";
  const mins = Math.max(0, Math.round((Date.now() - Date.parse(iso)) / 60000));
  if (mins < 1) return "just now";
  if (mins < 60) return `${mins} min ago`;
  const hours = Math.round(mins / 60);
  if (hours < 48) return `${hours} h ago`;
  return `${Math.round(hours / 24)} days ago`;
}

export const plural = (n: number, one: string, many = `${one}s`) => `${n.toLocaleString()} ${n === 1 ? one : many}`;
