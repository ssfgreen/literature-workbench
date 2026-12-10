// HTTP helpers for the live read endpoints (graph.js, search-run-hits.js, screening-scores.js):
// ETags, the institutional proxy link, and lenient JSON column parsing. Everything else these
// endpoints compute comes from @lit-workbench/core, the same code `lit export` runs.
// (Files starting with "_" are not exposed as Vercel routes.)

import { createHash } from "node:crypto";

export function computeEtag(bodyText) {
  const hash = createHash("sha256").update(bodyText).digest("hex");
  return `"${hash}"`;
}

function stripWeakAndQuotes(tag) {
  return tag.trim().replace(/^W\//i, "").replace(/^"(.*)"$/, "$1");
}

export function matchesIfNoneMatch(headerValue, etag) {
  if (typeof headerValue !== "string" || !headerValue.trim()) return false;
  const trimmed = headerValue.trim();
  if (trimmed === "*") return true;
  const target = stripWeakAndQuotes(etag);
  return trimmed
    .split(",")
    .map(stripWeakAndQuotes)
    .some((candidate) => candidate === target);
}

export function makeProxyUrl(targetUrl) {
  const prefix = process.env.EZPROXY_PREFIX || process.env.UOE_PROXY_PREFIX || "";
  if (!prefix) return "";
  return `${prefix}${encodeURIComponent(targetUrl)}`;
}

export function parseJsonSafe(raw, fallback = null) {
  if (raw === null || raw === undefined) return fallback;
  if (typeof raw !== "string") return raw;
  try {
    return JSON.parse(raw);
  } catch {
    return fallback;
  }
}
