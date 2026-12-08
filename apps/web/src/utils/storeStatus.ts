// Tells a deployment with no database apart from a configured one whose database cannot be reached.
// The first keeps the browser only fallback; the second must show an explicit error.

export type StoreGet = "ok" | "unconfigured" | "failed";

/**
 * Classify the answer to a GET on /api/screening or /api/reading-list.
 * - only `configured: false`, a 404, or a 2xx non JSON page mean "unconfigured";
 * - a good JSON answer is "ok";
 * - everything else (5xx, 401, 403, 429, HTML error pages, JSON errors) is "failed".
 */
export function classifyGet(status: number, data: Record<string, unknown> | null, contentType = ""): StoreGet {
  if (data && data.configured === false) return "unconfigured";
  if (status >= 200 && status < 300) {
    if (data) return "ok";
    // A 2xx page that is not JSON is a static host answering for a missing endpoint.
    return "unconfigured";
  }
  if (status === 404) return "unconfigured";
  void contentType;
  return "failed";
}

export function describeFailure(what: string, detail?: string, status?: number): string {
  if (status === 401) return `Signed out: reload to sign in. Until then ${what} cannot be loaded or saved.`;
  return `The database could not be reached, so ${what} cannot be loaded or saved. This is a fault, not a preview.${detail ? ` (${detail})` : ""}`;
}
