import type { ScreeningChoice } from "../types";
import { timeoutSignal } from "./timeoutSignal";
import { classifyGet, describeFailure } from "./storeStatus";
import { getSavedSyncPasscode, saveSyncPasscode } from "./zoteroResync";

// Client for /api/screening: screening decisions are saved to the database, so they persist across
// browsers and devices. Where the endpoint does not exist (local dev, static preview, a deployment
// without database settings) the viewer falls back to this browser.

export interface ApplyRun {
  status: string;
  conclusion: string | null;
  html_url: string;
  created_at: string;
}

export interface ScreeningRemote {
  /** false when the endpoint is missing or has no database: decisions stay in this browser. */
  available: boolean;
  /** true when the deployment has a database but the request to it failed: show an error, do not fall back silently. */
  failed?: boolean;
  passcodeRequired?: boolean;
  /** Decisions saved in the database and not yet applied to the catalogue. */
  decisions?: Record<string, ScreeningChoice>;
  applyRun?: ApplyRun | null;
  error?: string;
}

export interface SaveResult {
  ok: boolean;
  passcodeRequired?: boolean;
  decisions?: Record<string, ScreeningChoice>;
  error?: string;
}

async function readJson(res: Response): Promise<Record<string, unknown> | null> {
  if (!(res.headers.get("content-type") || "").includes("application/json")) return null;
  return (await res.json()) as Record<string, unknown>;
}

export async function loadScreeningDecisions(): Promise<ScreeningRemote> {
  try {
    const res = await fetch("/api/screening", { signal: timeoutSignal(20000) });
    const data = await readJson(res);
    const kind = classifyGet(res.status, data);
    if (kind === "failed") {
      return { available: false, failed: true, error: describeFailure("screening decisions", String(data?.error ?? `HTTP ${res.status}`), res.status) };
    }
    if (kind === "unconfigured") {
      return { available: false, error: data ? String(data.error ?? "Saving to the database is not configured on this deployment.") : undefined };
    }
    return {
      available: true,
      passcodeRequired: Boolean(data?.passcodeRequired),
      decisions: (data?.decisions as Record<string, ScreeningChoice>) ?? {},
      applyRun: (data?.applyRun as ApplyRun | null) ?? null,
    };
  } catch (err) {
    return { available: false, failed: true, error: describeFailure("screening decisions", err instanceof Error ? err.message : String(err)) };
  }
}

async function post(body: Record<string, unknown>, passcodeOverride?: string): Promise<{ status: number; data: Record<string, unknown> | null }> {
  const passcode = passcodeOverride ?? getSavedSyncPasscode();
  const res = await fetch("/api/screening", {
    method: "POST",
    headers: { "Content-Type": "application/json", ...(passcode ? { "x-sync-passcode": passcode } : {}) },
    body: JSON.stringify(body),
  });
  const data = await readJson(res);
  if (res.ok && passcodeOverride) saveSyncPasscode(passcodeOverride);
  return { status: res.status, data };
}

/** Save a batch of decisions; `null` withdraws an earlier decision. */
export async function saveScreeningDecisions(
  batch: Record<string, ScreeningChoice | null>,
  passcodeOverride?: string
): Promise<SaveResult> {
  try {
    const decisions = Object.entries(batch).map(([id, c]) => (c ? { id, decision: c.decision, note: c.note } : { id, decision: "clear" }));
    const { status, data } = await post({ decisions }, passcodeOverride);
    if (status === 401) return { ok: false, passcodeRequired: true, error: "Passcode needed to save." };
    if (status !== 200 || !data) return { ok: false, error: String(data?.error ?? `Save failed (HTTP ${status})`) };
    return { ok: true, decisions: (data.decisions as Record<string, ScreeningChoice>) ?? {} };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}

/** Start the workflow that moves saved decisions into the catalogue and republishes the viewer. */
export async function applyScreeningDecisions(passcodeOverride?: string): Promise<{ ok: boolean; passcodeRequired?: boolean; workflowUrl?: string; error?: string }> {
  try {
    const { status, data } = await post({ apply: true }, passcodeOverride);
    if (status === 401) return { ok: false, passcodeRequired: true, error: "Passcode needed." };
    if (status !== 200 || !data) return { ok: false, error: String(data?.error ?? `Could not start (HTTP ${status})`) };
    return { ok: true, workflowUrl: String(data.workflowUrl ?? "") };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}
