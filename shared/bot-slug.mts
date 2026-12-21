// Shared canonical bot-slug contract (Threebot Browser v0.9.0, Ada §3.1).
// Zero dependencies, no Node globals: imported by the bridge, the Vite-built
// extension panel and the service worker mirror in extension/src/sw/bot-slug.js
// (parity is asserted by test/v09-slug.test.mts).

/** Canonical lowercase bot slug. No `/i`: uppercase is NOT a valid identity. */
export const BOT_SLUG_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/;

export function isBotSlug(v: unknown): v is string {
  return typeof v === "string" && BOT_SLUG_RE.test(v);
}

/** Human-entry policy: trim + lowercase, then validate. Returns null if invalid. */
export function normalizeBotSlugInput(raw: unknown): string | null {
  if (raw === null || raw === undefined) return null;
  const s = String(raw).trim().toLowerCase();
  return isBotSlug(s) ? s : null;
}

/** Derived tbb1 bot token: strict slug + lowercase hex MAC. No `/i`. */
export const DERIVED_BOT_TOKEN_RE = /^tbb1\.([a-z0-9][a-z0-9._-]{0,63})\.([0-9a-f]{64})$/;
