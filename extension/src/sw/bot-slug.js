// Plain-JS mirror of shared/bot-slug.mts for the MV3 service worker (copied verbatim
// into dist by scripts/copy-assets.mjs). Zero dependencies, no Node globals. Parity
// with the shared module is asserted by test/v09-slug.test.mts.

export const BOT_SLUG_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/;

export function isBotSlug(v) {
  return typeof v === "string" && BOT_SLUG_RE.test(v);
}

export function normalizeBotSlugInput(raw) {
  if (raw === null || raw === undefined) return null;
  const s = String(raw).trim().toLowerCase();
  return isBotSlug(s) ? s : null;
}

export const DERIVED_BOT_TOKEN_RE = /^tbb1\.([a-z0-9][a-z0-9._-]{0,63})\.([0-9a-f]{64})$/;
