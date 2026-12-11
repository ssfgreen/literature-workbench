// Shared database access for the serverless functions: a thin wrapper over the official libSQL
// client in its HTTP only form (`@libsql/client/web`), which runs on Vercel without native modules.
//
// The Turso database is the single source of truth for review state. Connection details come from
// the environment: TURSO_DATABASE_URL (libsql://... or https://...) and TURSO_AUTH_TOKEN.
// Every statement must be parameterised: pass values through `args`, never build them into the SQL.

import { createHash, createHmac, timingSafeEqual } from "node:crypto";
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

/** Name of the HttpOnly cookie that remembers a correct sync passcode for this browser. */
export const SYNC_COOKIE = "lit_sync_auth";
const SYNC_COOKIE_MAX_AGE = 60 * 60 * 24 * 30; // 30 days, like the viewer's own session

const SYNC_COOKIE_RENEW_AFTER = 60 * 60 * 24; // re-issued at most once a day while in use

const signSync = (passcode, issuedAt) =>
  createHmac("sha256", String(passcode)).update(`lit-sync-session-v2:${issuedAt}`).digest("hex");

/**
 * The cookie holds `<issued-at seconds>.<HMAC of it keyed by the passcode>`: never the passcode.
 * The server rejects a token older than 30 days, so a copied value stops working on its own, and
 * changing SYNC_PASSCODE signs every browser out at once.
 */
export function syncSessionToken(passcode, issuedAt = Math.floor(Date.now() / 1000)) {
  return `${issuedAt}.${signSync(passcode, issuedAt)}`;
}

/** The token's age in seconds when it is genuine and unexpired, otherwise null. */
export function syncTokenAge(token, passcode, now = Math.floor(Date.now() / 1000)) {
  const m = /^(\d{1,12})\.([0-9a-f]{64})$/.exec(String(token));
  if (!m) return null;
  const issuedAt = Number(m[1]);
  const age = now - issuedAt;
  if (age < -300 || age > SYNC_COOKIE_MAX_AGE) return null;
  return constantTimeEqual(m[2], signSync(passcode, issuedAt)) ? Math.max(0, age) : null;
}

function readCookie(req, name) {
  const raw = req?.headers?.cookie;
  const header = Array.isArray(raw) ? raw.join(";") : typeof raw === "string" ? raw : "";
  for (const part of header.split(";")) {
    const i = part.indexOf("=");
    if (i > -1 && part.slice(0, i).trim() === name) return part.slice(i + 1).trim();
  }
  return "";
}

function rememberPasscode(req, res, token) {
  if (typeof res?.setHeader !== "function") return;
  const proto = req?.headers?.["x-forwarded-proto"];
  const secure = (Array.isArray(proto) ? proto[0] : proto) === "https" ? "; Secure" : "";
  const cookie = `${SYNC_COOKIE}=${token}; Path=/api; HttpOnly; SameSite=Strict; Max-Age=${SYNC_COOKIE_MAX_AGE}${secure}`;
  const existing = typeof res.getHeader === "function" ? res.getHeader("Set-Cookie") : undefined;
  const list = existing === undefined ? [] : Array.isArray(existing) ? existing : [String(existing)];
  res.setHeader("Set-Cookie", [...list, cookie]);
}

/**
 * The passcode gate shared by every write endpoint. Returns true when the request may write;
 * otherwise it has already answered 401 with `passcodeRequired` so the viewer can prompt.
 *
 * A browser proves it knows the passcode once: a correct `x-sync-passcode` header (or body
 * `passcode`) is answered with an HttpOnly `lit_sync_auth` cookie, and later writes are let
 * through on that cookie alone. The viewer therefore never keeps the passcode in localStorage.
 * Scripts can still send the header on every call.
 */
export function passcodeOk(req, res, what) {
  const required = process.env.SYNC_PASSCODE;
  if (!required) return true;
  const cookie = readCookie(req, SYNC_COOKIE);
  const age = cookie ? syncTokenAge(cookie, required) : null;
  if (age !== null) {
    // Sliding session: a browser in daily use is not asked again after 30 days.
    if (age > SYNC_COOKIE_RENEW_AFTER) rememberPasscode(req, res, syncSessionToken(required));
    return true;
  }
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
  rememberPasscode(req, res, syncSessionToken(required));
  return true;
}
