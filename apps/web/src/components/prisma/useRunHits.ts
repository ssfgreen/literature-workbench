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
} {
  const isLive = isLiveDataSource();
  const [runHitsMap, setRunHitsMap] = useState<Record<string, SearchRunHit[]> | null>(null);
  const [loadingHits, setLoadingHits] = useState(false);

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
      setRunHitsMap((prev) => (prev?.[expandedRunId] ? prev : { ...(prev ?? {}), [expandedRunId]: cached }));
      return;
    }
    let cancelled = false;
    setLoadingHits(true);
    fetch(`/api/search-run-hits?run_id=${encodeURIComponent(expandedRunId)}`)
      .then((r) => (r.ok ? r.json() : null))
      .then((json: { hits?: SearchRunHit[] } | null) => {
        if (cancelled || !json) return;
        const hits = json.hits ?? [];
        liveRunHitsCache.set(expandedRunId, hits);
        setRunHitsMap((prev) => ({ ...(prev ?? {}), [expandedRunId]: hits }));
      })
      .catch(() => {
        // ignore if unavailable
      })
      .finally(() => {
        if (!cancelled) setLoadingHits(false);
      });
    return () => {
      cancelled = true;
    };
  }, [isLive, expandedRunId]);

  return { runHitsMap, loadingHits, isLive };
}
