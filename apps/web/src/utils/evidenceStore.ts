import { classifyGet, describeFailure } from "./storeStatus";
import { timeoutSignal } from "./timeoutSignal";

// Client for the Evidence Table's read of /api/extractions?facets=1: each extraction's facet values
// only. Sealed extractions are listed only when the owner asks (reveal), as on the paper page.

export interface EvidenceApiRow {
  paper_id: string;
  sealed: boolean;
  provenance: "agent_draft";
  quotes_passed: number;
  quotes_failed: number;
  facets: Record<string, unknown> | null;
}

export type EvidenceLoad =
  | { ok: true; rows: EvidenceApiRow[]; sealedCount: number }
  | { ok: false; failed: boolean; message: string };

export async function loadEvidence(reveal: boolean): Promise<EvidenceLoad> {
  try {
    const res = await fetch(`/api/extractions?facets=1${reveal ? "&reveal=1" : ""}`, { signal: timeoutSignal(20000) });
    const contentType = res.headers.get("content-type") || "";
    const data = contentType.includes("application/json") ? ((await res.json()) as Record<string, unknown>) : null;
    const kind = classifyGet(res.status, data, contentType);
    if (kind === "failed") {
      return { ok: false, failed: true, message: describeFailure("the Evidence Table", String(data?.error ?? `HTTP ${res.status}`), res.status) };
    }
    if (kind === "unconfigured" || !data) {
      return { ok: false, failed: false, message: "The Evidence Table reads extractions from the live database, which this deployment or preview does not have." };
    }
    if (data.migrated === false) {
      return { ok: false, failed: false, message: "The database has no extractions table yet: run `lit db migrate` and push extractions with `lit db push`." };
    }
    const rows = Array.isArray(data.rows) ? (data.rows as EvidenceApiRow[]).filter((r) => r && typeof r.paper_id === "string") : [];
    return { ok: true, rows, sealedCount: Number(data.sealed_count ?? 0) };
  } catch (err) {
    return { ok: false, failed: true, message: describeFailure("the Evidence Table", err instanceof Error ? err.message : String(err)) };
  }
}
