// Write authorisation for the viewer.
//
// The sync passcode is typed once, sent once as `x-sync-passcode`, and the API answers with an
// HttpOnly `lit_sync_auth` cookie (see api/_db.js passcodeOk). Later writes ride on that cookie,
// so the passcode itself is never kept in the browser. Signing out at /__logout clears it.

/** Where older builds kept the passcode in plain text. Removed on start-up. */
export const LEGACY_PASSCODE_STORAGE_KEY = "lit_sync_passcode_v1";

/** Request headers for a write: the passcode only when the user has just typed one. */
export function syncPasscodeHeaders(passcode?: string): Record<string, string> {
  return passcode ? { "x-sync-passcode": passcode } : {};
}

/** Drop the plain-text passcode that older builds saved in localStorage. */
export function forgetLegacySyncPasscode(storage: Pick<Storage, "removeItem"> | undefined = globalThis.localStorage): void {
  try {
    storage?.removeItem(LEGACY_PASSCODE_STORAGE_KEY);
  } catch {
    // Storage can be unavailable (private mode, blocked cookies): nothing to forget then.
  }
}
