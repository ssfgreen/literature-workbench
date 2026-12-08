import React, { useEffect, useState } from "react";

export type LoadingStage = "connecting" | "loading_core" | "preparing";

interface LoadingOverlayProps {
  projectName?: string;
  stage: LoadingStage;
  error?: string | null;
  onRetry?: () => void;
}

const STEPS: Array<{ key: LoadingStage; label: string }> = [
  { key: "connecting", label: "Connecting to database" },
  { key: "loading_core", label: "Loading library works & citation graph" },
  { key: "preparing", label: "Preparing workspace" },
];

const STAGE_INDEX: Record<LoadingStage, number> = {
  connecting: 0,
  loading_core: 1,
  preparing: 2,
};

const STAGE_PROGRESS: Record<LoadingStage, number> = {
  connecting: 22,
  loading_core: 68,
  preparing: 92,
};

export const LoadingOverlay: React.FC<LoadingOverlayProps> = ({
  projectName = "Literature Review Workbench",
  stage,
  error = null,
  onRetry,
}) => {
  const [elapsedMs, setElapsedMs] = useState(0);

  useEffect(() => {
    if (error) return;
    const startedAt = Date.now();
    setElapsedMs(0);
    const id = window.setInterval(() => {
      setElapsedMs(Date.now() - startedAt);
    }, 100);
    return () => window.clearInterval(id);
  }, [error]);

  const activeIdx = STAGE_INDEX[stage];
  const progressPct = error ? 100 : STAGE_PROGRESS[stage];
  const elapsedLabel = `${(elapsedMs / 1000).toFixed(1)}s`;

  return (
    <div className="loading-overlay-shell" role="status" aria-live="polite">
      <div className="loading-overlay-card">
        <div className="loading-overlay-head">
          <div className="loading-overlay-title-row">
            <h1 className="loading-overlay-title">{projectName}</h1>
            <span className="loading-overlay-timer mono" aria-label="Elapsed load time">
              {elapsedLabel}
            </span>
          </div>
          <p className="loading-overlay-subtitle">
            {error ? "Could not load workspace data" : "Loading live research workspace…"}
          </p>
        </div>

        <div className="loading-progress-track" aria-hidden="true">
          <div
            className={`loading-progress-bar ${error ? "is-error" : "is-animating"}`}
            style={{ width: `${progressPct}%` }}
          />
        </div>

        <ol className="loading-steps">
          {STEPS.map((step, idx) => {
            const state = error
              ? idx < activeIdx
                ? "done"
                : idx === activeIdx
                  ? "error"
                  : "pending"
              : idx < activeIdx
                ? "done"
                : idx === activeIdx
                  ? "active"
                  : "pending";
            return (
              <li key={step.key} className={`loading-step is-${state}`}>
                <span className="loading-step-icon" aria-hidden="true">
                  {state === "done" ? (
                    <svg width="14" height="14" viewBox="0 0 16 16" fill="none">
                      <circle cx="8" cy="8" r="7" fill="var(--emerald)" />
                      <path d="M5 8.2 7.1 10.3 11.2 6.2" stroke="#fff" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" />
                    </svg>
                  ) : state === "active" ? (
                    <span className="loading-spinner" />
                  ) : state === "error" ? (
                    <svg width="14" height="14" viewBox="0 0 16 16" fill="none">
                      <circle cx="8" cy="8" r="7" fill="var(--danger)" />
                      <path d="M5.5 5.5 10.5 10.5M10.5 5.5 5.5 10.5" stroke="#fff" strokeWidth="1.5" strokeLinecap="round" />
                    </svg>
                  ) : (
                    <span className="loading-step-dot" />
                  )}
                </span>
                <span className="loading-step-label">{step.label}</span>
              </li>
            );
          })}
        </ol>

        {error ? (
          <div className="loading-error-box">
            <div className="loading-error-msg">{error}</div>
            {onRetry && (
              <button type="button" className="tab-btn active loading-retry-btn" onClick={onRetry}>
                Retry
              </button>
            )}
          </div>
        ) : (
          <p className="loading-overlay-note">
            First load fetches live data from Turso; subsequent loads open instantly from cache.
          </p>
        )}
      </div>
    </div>
  );
};
