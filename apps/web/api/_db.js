// Shared database access for the serverless functions: a thin wrapper over the official libSQL
// client in its HTTP only form (`@libsql/client/web`), which runs on Vercel without native modules.
//
// The Turso database is the single source of truth for review state. Connection details come from
// the environment: TURSO_DATABASE_URL (libsql://... or https://...) and TURSO_AUTH_TOKEN.
// Every statement must be parameterised: pass values through `args`, never build them into the SQL.

import { createHash, timingSafeEqual } from "node:crypto";
import { createClient } from "@libsql/client/web";

let client = null;

/** True when this deployment has a database to talk to. */
export function dbConfigured() {
  return Boolean(process.env.TURSO_DATABASE_URL || process.env.TURSO_DB_URL);
}

/** The shared client, created on first use and reused while the function instance stays warm. */
export function db() {
  const url = process.env.TURSO_DATABASE_URL || process.env.TURSO_DB_URL;
  if (!url) throw new Error("TURSO_DATABASE_URL is not set on this deployment.");
  if (!client) {
    client = createClient({
      url,
      authToken: process.env.TURSO_AUTH_TOKEN || undefined,
    });
  }
  return client;
}

/** Run one statement; returns its rows as plain objects. */
export async function query(sql, args = []) {
  const result = await db().execute({ sql, args });
  return result.rows.map((row) => ({ ...row }));
}

/** Run several statements in one round trip, as a single write transaction (all or nothing). */
export async function writeBatch(statements) {
  return db().batch(statements, "write");
}

/** Ids as the viewer and the CLI write them: catalogue paper ids and candidate ids. */
export const ID_PATTERN = /^[\w.:-]{1,120}$/;

/** Parse a request body into a plain object, returning {} when missing or non-object. Throws SyntaxError on invalid JSON strings. */
export function parseBody(req) {
  const raw = req?.body;
  if (raw === undefined || raw === null || raw === "") return {};
  if (typeof raw === "string") {
    if (!raw.trim()) return {};
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : {};
  }
  return typeof raw === "object" && !Array.isArray(raw) ? raw : {};
}

function constantTimeEqual(a, b) {
  const ha = createHash("sha256").update(String(a)).digest();
  const hb = createHash("sha256").update(String(b)).digest();
  return timingSafeEqual(ha, hb);
}

/**
 * The passcode gate shared by every write endpoint. Returns true when the request may write;
 * otherwise it has already answered 401 with `passcodeRequired` so the viewer can prompt.
 */
export function passcodeOk(req, res, what) {
  const required = process.env.SYNC_PASSCODE;
  if (!required) return true;
  let body = {};
  try {
    body = parseBody(req);
  } catch {
    body = {};
  }
  const header = req?.headers?.["x-sync-passcode"];
  const provided = typeof header === "string" && header ? header : typeof body.passcode === "string" ? body.passcode : "";
  if (!constantTimeEqual(provided, required)) {
    res.status(401).json({ ok: false, passcodeRequired: true, error: `Passcode required to ${what}.` });
    return false;
  }
  return true;
}
