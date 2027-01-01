// Vercel Serverless Function: /api/router
//
// Consolidates all /api/* routes behind a single serverless function so the deployment stays well
// under Vercel Hobby's 12-function limit, while keeping identical /api/* URLs, methods, status
// codes, headers, and JSON response shapes via vercel.json rewrites.

import abstractHighlights from "./_routes/abstract-highlights.js";
import annotations from "./_routes/annotations.js";
import citedPaper from "./_routes/cited-paper.js";
import config from "./_routes/config.js";
import extractions from "./_routes/extractions.js";
import focusReading from "./_routes/focus-reading.js";
import focusRequest from "./_routes/focus-request.js";
import graph from "./_routes/graph.js";
import ideaCards from "./_routes/idea-cards.js";
import jobs from "./_routes/jobs.js";
import learnNotes from "./_routes/learn-notes.js";
import memory from "./_routes/memory.js";
import ownFeed from "./_routes/own-feed.js";
import paperMarks from "./_routes/paper-marks.js";
import paperNotes from "./_routes/paper-notes.js";
import noteReview from "./_routes/note-review.js";
import projects from "./_routes/projects.js";
import readingList from "./_routes/reading-list.js";
import readingListSync from "./_routes/reading-list-sync.js";
import screening from "./_routes/screening.js";
import screeningScores from "./_routes/screening-scores.js";
import search from "./_routes/search.js";
import searchRunHits from "./_routes/search-run-hits.js";
import thesisIdea from "./_routes/thesis-idea.js";
import write from "./_routes/write.js";
import writeAssist from "./_routes/write-assist.js";
import zoteroPdf from "./_routes/zotero-pdf.js";
import zoteroResync from "./_routes/zotero-resync.js";
import zoteroState from "./_routes/zotero-state.js";
import zoteroStrays from "./_routes/zotero-strays.js";

export const ROUTES = {
  "abstract-highlights": abstractHighlights,
  annotations,
  "cited-paper": citedPaper,
  config,
  extractions,
  "focus-reading": focusReading,
  "focus-request": focusRequest,
  graph,
  "idea-cards": ideaCards,
  jobs,
  "learn-notes": learnNotes,
  memory,
  "own-feed": ownFeed,
  "paper-marks": paperMarks,
  "paper-notes": paperNotes,
  "note-review": noteReview,
  projects,
  "reading-list": readingList,
  "reading-list-sync": readingListSync,
  screening,
  "screening-scores": screeningScores,
  search,
  "search-run-hits": searchRunHits,
  "thesis-idea": thesisIdea,
  write,
  "write-assist": writeAssist,
  "zotero-pdf": zoteroPdf,
  "zotero-resync": zoteroResync,
  "zotero-state": zoteroState,
  "zotero-strays": zoteroStrays,
};

function parseRequestUrl(rawUrl) {
  if (typeof rawUrl !== "string" || !rawUrl) return null;
  try {
    return new URL(rawUrl, "http://localhost");
  } catch {
    return null;
  }
}

function isEmptyQueryValue(value) {
  return (
    value === undefined ||
    value === null ||
    value === "" ||
    (Array.isArray(value) && value.length === 0)
  );
}

/**
 * Populate `req.query` from `req.url` when missing or incomplete, without overwriting existing
 * non-empty keys. Supports repeated query parameters as string arrays.
 */
export function populateQuery(req) {
  if (!req || typeof req !== "object") return;
  if (!req.query || typeof req.query !== "object") req.query = {};
  const parsed = parseRequestUrl(req.url);
  if (!parsed) return;
  for (const key of new Set(parsed.searchParams.keys())) {
    if (!isEmptyQueryValue(req.query[key])) continue;
    const values = parsed.searchParams.getAll(key);
    req.query[key] = values.length > 1 ? values : values[0];
  }
}

/**
 * Resolve an incoming request to a route key in `ROUTES`, or `null` if no route matches.
 */
export function resolveRoute(req) {
  if (!req || typeof req !== "object") return null;
  const parsed = parseRequestUrl(req.url);
  const pathname = parsed
    ? parsed.pathname
    : typeof req.url === "string"
      ? req.url.split(/[?#]/)[0]
      : "";

  if (pathname.startsWith("/api/")) {
    const candidate = pathname.slice("/api/".length).replace(/\/+$/, "");
    if (candidate && candidate !== "router") {
      return Object.hasOwn(ROUTES, candidate) ? candidate : null;
    }
  } else if (pathname && pathname !== "/api") {
    return null;
  }

  const fallback =
    typeof req.query?.__route === "string"
      ? req.query.__route
      : (parsed?.searchParams.get("__route") ??
          (typeof req.query?.route === "string"
            ? req.query.route
            : parsed?.searchParams.get("route")));
  if (typeof fallback === "string") {
    const cleaned = fallback.replace(/^\/+|\/+$/g, "");
    if (Object.hasOwn(ROUTES, cleaned)) return cleaned;
  }
  return null;
}

export default async function handler(req, res) {
  populateQuery(req);
  const route = resolveRoute(req);
  if (req?.query && typeof req.query === "object") {
    delete req.query.__route;
  }
  if (!route) {
    return res.status(404).json({ ok: false, error: "Not found" });
  }
  return ROUTES[route](req, res);
}
