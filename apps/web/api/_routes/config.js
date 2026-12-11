// Vercel Serverless Function: /api/config (via api/router.js)
//
// Returns public viewer configuration from the optional `documents` row `key = 'lit_config'`,
// falling back gracefully to sensible defaults when the database is unconfigured or the row
// (or table) is absent.
//
//   GET -> { ok: true, configured: boolean, config: { projectName, ownerLabel, libraryDiscoveryUrl, ezproxyPrefix, defaultProjectTags, evidenceFacets } }

import { evidenceFacetConfigs } from "@lit-workbench/core/dist/evidence.js";
import { dbConfigured, query } from "../_db.js";

export function defaultConfig() {
  return {
    projectName: "Literature Workbench",
    ownerLabel: "Owner",
    libraryDiscoveryUrl: process.env.LIBRARY_DISCOVERY_URL ?? "",
    ezproxyPrefix: process.env.EZPROXY_PREFIX ?? process.env.UOE_PROXY_PREFIX ?? "",
    defaultProjectTags: ["reading", "core"],
    evidenceFacets: [],
  };
}

export function normalizeConfig(raw, base = defaultConfig()) {
  const obj = raw && typeof raw === "object" && !Array.isArray(raw) ? raw : {};
  const projectName =
    typeof obj.projectName === "string" && obj.projectName.trim() ? obj.projectName.trim() : base.projectName;
  const ownerLabel =
    typeof obj.ownerLabel === "string" && obj.ownerLabel.trim() ? obj.ownerLabel.trim() : base.ownerLabel;

  let libraryDiscoveryUrl = base.libraryDiscoveryUrl;
  if (obj.libraryDiscoveryUrl === null) {
    libraryDiscoveryUrl = "";
  } else if (typeof obj.libraryDiscoveryUrl === "string") {
    libraryDiscoveryUrl = obj.libraryDiscoveryUrl.trim();
  }

  let ezproxyPrefix = base.ezproxyPrefix;
  if (obj.ezproxyPrefix === null) {
    ezproxyPrefix = "";
  } else if (typeof obj.ezproxyPrefix === "string") {
    ezproxyPrefix = obj.ezproxyPrefix.trim();
  }

  let defaultProjectTags = [...base.defaultProjectTags];
  if (Array.isArray(obj.defaultProjectTags)) {
    defaultProjectTags = obj.defaultProjectTags
      .filter((t) => typeof t === "string")
      .map((t) => t.trim())
      .filter(Boolean);
  }

  const evidenceFacets = Array.isArray(obj.evidenceFacets) ? evidenceFacetConfigs(obj.evidenceFacets) : [...(base.evidenceFacets ?? [])];

  return {
    projectName,
    ownerLabel,
    libraryDiscoveryUrl,
    ezproxyPrefix,
    defaultProjectTags,
    evidenceFacets,
  };
}

function parseDocData(raw) {
  if (raw === undefined || raw === null) return null;
  if (typeof raw === "string") {
    try {
      const parsed = JSON.parse(raw);
      return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : null;
    } catch {
      return null;
    }
  }
  return typeof raw === "object" && !Array.isArray(raw) ? raw : null;
}

export function createConfigHandler({ dbConfigured: isConfigured, query: queryFn } = { dbConfigured, query }) {
  return async function handler(req, res) {
    res.setHeader("Cache-Control", "no-store");

    if (req.method !== "GET") {
      res.setHeader("Allow", "GET");
      return res.status(405).json({ ok: false, error: "Method not allowed" });
    }

    const base = defaultConfig();
    if (!isConfigured()) {
      return res.status(200).json({ ok: true, configured: false, config: base });
    }

    try {
      let rows = [];
      try {
        rows = await queryFn("SELECT data FROM documents WHERE key = ?", ["lit_config"]);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        if (/no such table/i.test(msg)) {
          return res.status(200).json({ ok: true, configured: true, config: base });
        }
        throw err;
      }
      const parsed = rows.length > 0 ? parseDocData(rows[0]?.data) : null;
      const config = normalizeConfig(parsed, base);
      return res.status(200).json({ ok: true, configured: true, config });
    } catch (err) {
      return res.status(500).json({ ok: false, error: err instanceof Error ? err.message : String(err) });
    }
  };
}

export default createConfigHandler();
