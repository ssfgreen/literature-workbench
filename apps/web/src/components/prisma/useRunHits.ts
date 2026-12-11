import { useEffect, useState } from "react";
import type { SearchRunHit } from "../../types";
import { isLiveDataSource } from "../../utils/dataSource";

// The records each search run returned. Live, they are fetched one run at a time from
// /api/search-run-hits as a run is expanded; in a static export they all come from
// search_run_hits.json at once. Both are cached for the life of the page, so leaving the Log
// and coming back does not fetch them again.

const liveRunHitsCache = new Map<string, SearchRunHit[]>();
let staticRunHits: Promise<Record<string, SearchRunHit[]> | null> | null = null;

function loadStaticRunHits(): Promise<Record<string, SearchRunHit[]> | null> {
  staticRunHits ??= fetch("/search_run_hits.json")
    .then((r) => (r.ok ? (r.json() as Promise<Record<string, SearchRunHit[]>>) : null))
    .catch(() => null)
    .then((json) => {
      // A failed load is not cached, so the next visit tries again.
      if (!json) staticRunHits = null;
      return json;
    });
  return staticRunHits;
}

export function useRunHits(expandedRunId: string | null): {
  runHitsMap: Record<string, SearchRunHit[]> | null;
  loadingHits: boolean;
  isLive: boolean;
  failedRuns: Record<string, string>;
  retryRun: () => void;
} {
  const isLive = isLiveDataSource();
  // Live: start from every run already fetched this visit, so the Proximity column survives leaving the Log.
  const [runHitsMap, setRunHitsMap] = useState<Record<string, SearchRunHit[]> | null>(() =>
    isLive && liveRunHitsCache.size ? Object.fromEntries(liveRunHitsCache) : null
  );
  const [loadingHits, setLoadingHits] = useState(false);
  /** Runs whose hits could not be fetched, so the table says so instead of showing an empty run. */
  const [failedRuns, setFailedRuns] = useState<Record<string, string>>({});
  const [retry, setRetry] = useState(0);

  useEffect(() => {
    if (isLive) return;
    let cancelled = false;
    setLoadingHits(true);
    loadStaticRunHits()
      .then((json) => {
        if (!cancelled && json) setRunHitsMap(json);
      })
      .finally(() => {
        if (!cancelled) setLoadingHits(false);
      });
    return () => {
      cancelled = true;
    };
  }, [isLive]);

  useEffect(() => {
    if (!isLive || !expandedRunId) return;
    const cached = liveRunHitsCache.get(expandedRunId);
    if (cached) {
      setLoadingHits(false);
      setRunHitsMap((prev) => (prev?.[expandedRunId] ? prev : { ...(prev ?? {}), [expandedRunId]: cached }));
      return;
    }
    let cancelled = false;
    setLoadingHits(true);
    setFailedRuns(({ [expandedRunId]: _gone, ...rest }) => rest);
    fetch(`/api/search-run-hits?run_id=${encodeURIComponent(expandedRunId)}`)
      .then(async (r) => {
        if (!r.ok) throw new Error(`HTTP ${r.status}`);
        return (await r.json()) as { hits?: SearchRunHit[] };
      })
      .then((json) => {
        if (cancelled) return;
        const hits = json.hits ?? [];
        liveRunHitsCache.set(expandedRunId, hits);
        setRunHitsMap((prev) => ({ ...(prev ?? {}), [expandedRunId]: hits }));
      })
      .catch((err) => {
        if (!cancelled) setFailedRuns((prev) => ({ ...prev, [expandedRunId]: err instanceof Error ? err.message : String(err) }));
      })
      .finally(() => {
        if (!cancelled) setLoadingHits(false);
      });
    return () => {
      cancelled = true;
      // A fetch left behind when the run is collapsed must not leave the next run "loading" for ever.
      setLoadingHits(false);
    };
  }, [isLive, expandedRunId, retry]);

  return { runHitsMap, loadingHits, isLive, failedRuns, retryRun: () => setRetry((n) => n + 1) };
}
