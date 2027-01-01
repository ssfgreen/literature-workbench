// What the paper page says about its AI highlights, worked out from the request's state. Pure, so it is
// tested without a browser (test/focusRequestApi.test.ts).
import type { Job } from "./jobs";

export type FocusJob = Pick<Job<{ paper_id?: string }, { kept?: number }>, "id" | "status" | "result" | "error" | "run_url" | "created_at" | "stale">;

/** The answer to GET /api/focus-request?paper_id=. */
export interface FocusRequestStatus {
  configured: boolean;
  can_start: boolean;
  has_text: boolean;
  job: FocusJob | null;
}

export type FocusRequestView =
  | { kind: "hidden" }
  | { kind: "ready"; kept: number }
  | { kind: "busy"; text: string }
  | { kind: "opening"; text: string }
  | { kind: "no_text"; text: string }
  | { kind: "ask"; label: string; problem?: string };

export const isBusy = (job: FocusJob | null | undefined): boolean => !!job && !job.stale && (job.status === "queued" || job.status === "running");

/** `opening`: the reading is done, and the list that says so has not been read yet. */
export function focusRequestView(kept: number | null | undefined, status: FocusRequestStatus | null, hasPdf: boolean, opening = false): FocusRequestView {
  if (kept) return { kind: "ready", kept };
  if (!status || !status.configured) return { kind: "hidden" };
  const { job } = status;
  if (job && isBusy(job)) return { kind: "busy", text: job.status === "queued" ? "Requested. Waiting to start." : `${job.result?.progress?.text ?? "Starting"}…` };
  if (opening) return { kind: "opening", text: "Made. Loading the highlights…" };
  if (!status.has_text) {
    return {
      kind: "no_text",
      text: hasPdf
        ? "AI highlights need this paper's text, and its PDF has not been converted yet. The nightly Zotero sync converts it."
        : "AI highlights need this paper's text. Add its PDF in Zotero, and the nightly sync converts it.",
    };
  }
  if (!status.can_start) return { kind: "hidden" };
  if (job?.stale) return { kind: "ask", label: "Request again", problem: "The last request stopped without an answer." };
  if (job?.status === "failed") return { kind: "ask", label: "Request again", problem: job.error || "The last request failed." };
  return { kind: "ask", label: "Request AI highlights" };
}
