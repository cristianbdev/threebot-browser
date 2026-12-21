// Shared pure setup-code contract (Threebot Browser v0.8.0, Ada §2.1).
// Zero dependencies, no Node globals (no Buffer): imported by the bridge and by the
// Vite-built extension panel; the service worker uses the mirrored plain-JS copy in
// extension/src/sw/setup-code.js (parity is asserted by test/v08-setup-mcp.test.mts).

export const SETUP_CODE_PREFIX = "tbsetup1.";
export const SETUP_CODE_MAX_LEN = 1024;
export const SETUP_CODE_RE = /^[A-HJ-NP-Z2-9]{10}$/;
export const LOOPBACK_HOSTS = Object.freeze(["127.0.0.1", "localhost", "[::1]"]);
const PAYLOAD_KEYS = ["v", "threebotUrl", "bridgeWssUrl", "code", "exp"] as const;

export interface SetupCodeInput {
  threebotUrl: string;
  bridgeWssUrl: string;
  code: string;
  exp: number;
}

export interface SetupCodeValue {
  threebotUrl: string;
  bridgeWssUrl: string;
  code: string;
  exp: number;
  sameHost: boolean;
}

export interface SetupCodeError {
  ok: false;
  error: string;
}

export type SetupCodeResult = { ok: true; value: SetupCodeValue } | SetupCodeError;

export type UrlCheck =
  | { ok: true; url: string; host: string; loop: boolean }
  | { ok: false; error: string };

const B64_ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
const B64_LOOKUP: Record<string, number> = {};
for (let i = 0; i < B64_ALPHABET.length; i++) B64_LOOKUP[B64_ALPHABET[i]!] = i;

function base64UrlEncode(bytes: Uint8Array): string {
  let out = "";
  for (let i = 0; i < bytes.length; i += 3) {
    const b0 = bytes[i]!;
    const b1 = i + 1 < bytes.length ? bytes[i + 1]! : 0;
    const b2 = i + 2 < bytes.length ? bytes[i + 2]! : 0;
    out += B64_ALPHABET[b0 >> 2]!;
    out += B64_ALPHABET[((b0 & 3) << 4) | (b1 >> 4)]!;
    if (i + 1 < bytes.length) out += B64_ALPHABET[((b1 & 15) << 2) | (b2 >> 6)]!;
    if (i + 2 < bytes.length) out += B64_ALPHABET[b2 & 63]!;
  }
  return out;
}

function base64UrlDecode(input: string): Uint8Array | null {
  if (!input || input.length % 4 === 1) return null;
  const out: number[] = [];
  let acc = 0;
  let accBits = 0;
  for (const ch of input) {
    const v = B64_LOOKUP[ch];
    if (v === undefined) return null;
    acc = (acc << 6) | v;
    accBits += 6;
    if (accBits >= 8) {
      accBits -= 8;
      out.push((acc >> accBits) & 0xff);
      acc &= (1 << accBits) - 1;
    }
  }
  // Non-zero padding bits are not canonical base64url.
  if (accBits > 0 && acc !== 0) return null;
  return Uint8Array.from(out);
}

function utf8Encode(text: string): Uint8Array {
  return new TextEncoder().encode(text);
}

function utf8Decode(bytes: Uint8Array): string | null {
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    return null;
  }
}

export function isLoopbackHost(hostname: string): boolean {
  return LOOPBACK_HOSTS.includes(hostname.toLowerCase());
}

function normalizeUrl(raw: unknown, kind: "threebot" | "bridge"): UrlCheck {
  if (typeof raw !== "string") return { ok: false, error: `${kind}_invalid` };
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    return { ok: false, error: `${kind}_invalid` };
  }
  if (u.username || u.password) return { ok: false, error: `${kind}_credentials` };
  if (u.search || u.hash) return { ok: false, error: `${kind}_query` };
  const host = u.hostname.toLowerCase();
  const loop = isLoopbackHost(host);
  if (kind === "threebot") {
    if (!(u.protocol === "https:" || (u.protocol === "http:" && loop))) return { ok: false, error: "threebot_scheme" };
    if (u.pathname !== "/") return { ok: false, error: "threebot_path" };
    return { ok: true, url: `${u.origin}/`, host, loop };
  }
  if (!(u.protocol === "wss:" || (u.protocol === "ws:" && loop))) return { ok: false, error: "bridge_scheme" };
  if (u.pathname !== "/ws") return { ok: false, error: "bridge_path" };
  return { ok: true, url: `${u.protocol}//${u.host}/ws`, host, loop };
}

/** Validate and normalize a Threebot URL exactly as the setup-code contract requires. */
export function normalizeThreebotUrl(raw: unknown): UrlCheck {
  return normalizeUrl(raw, "threebot");
}

/** Validate and normalize a bridge WebSocket URL (path must be exactly /ws). */
export function normalizeBridgeWssUrl(raw: unknown): UrlCheck {
  return normalizeUrl(raw, "bridge");
}

function validatePayload(p: unknown, now: number): SetupCodeResult {
  if (!p || typeof p !== "object" || Array.isArray(p)) return { ok: false, error: "malformed" };
  const keys = Object.keys(p as Record<string, unknown>).sort();
  if (keys.join(",") !== [...PAYLOAD_KEYS].sort().join(",")) return { ok: false, error: "unexpected_keys" };
  const rec = p as Record<string, unknown>;
  if (rec.v !== 1) return { ok: false, error: "version" };
  if (typeof rec.code !== "string" || !SETUP_CODE_RE.test(rec.code)) return { ok: false, error: "code" };
  if (typeof rec.exp !== "number" || !Number.isSafeInteger(rec.exp) || rec.exp <= 0) return { ok: false, error: "exp" };
  if (now && rec.exp * 1000 < now) return { ok: false, error: "expired" };
  const t = normalizeUrl(rec.threebotUrl, "threebot");
  if (!t.ok) return { ok: false, error: t.error };
  const b = normalizeUrl(rec.bridgeWssUrl, "bridge");
  if (!b.ok) return { ok: false, error: b.error };
  if (t.loop !== b.loop) return { ok: false, error: "mixed_loopback" };
  return {
    ok: true,
    value: {
      threebotUrl: t.url,
      bridgeWssUrl: b.url,
      code: rec.code,
      exp: rec.exp,
      sameHost: t.host === b.host || (t.loop && b.loop),
    },
  };
}

export function encodeSetupCode(input: SetupCodeInput): string {
  if (!input || typeof input !== "object") throw new Error("malformed");
  const payload = {
    v: 1 as const,
    threebotUrl: input.threebotUrl,
    bridgeWssUrl: input.bridgeWssUrl,
    code: input.code,
    exp: input.exp,
  };
  const checked = validatePayload(payload, 0);
  if (!checked.ok) throw new Error(checked.error);
  const canonical = {
    v: 1 as const,
    threebotUrl: checked.value.threebotUrl,
    bridgeWssUrl: checked.value.bridgeWssUrl,
    code: checked.value.code,
    exp: checked.value.exp,
  };
  return SETUP_CODE_PREFIX + base64UrlEncode(utf8Encode(JSON.stringify(canonical)));
}

export function parseSetupCode(raw: unknown, now = Date.now()): SetupCodeResult {
  const s = String(raw ?? "").trim();
  if (s.length > SETUP_CODE_MAX_LEN) return { ok: false, error: "too_long" };
  if (!s.startsWith(SETUP_CODE_PREFIX)) return { ok: false, error: "prefix" };
  const body = s.slice(SETUP_CODE_PREFIX.length);
  if (!/^[A-Za-z0-9_-]+$/.test(body)) return { ok: false, error: "charset" };
  const bytes = base64UrlDecode(body);
  if (!bytes) return { ok: false, error: "malformed" };
  const json = utf8Decode(bytes);
  if (json === null) return { ok: false, error: "malformed" };
  let parsed: unknown;
  try {
    parsed = JSON.parse(json);
  } catch {
    return { ok: false, error: "malformed" };
  }
  return validatePayload(parsed, now);
}

/** Normalize a short pairing code (ignores spaces/hyphens, uppercases); null if invalid. */
export function normalizeShortCode(raw: unknown): string | null {
  const s = String(raw ?? "").trim().toUpperCase().replace(/[\s-]+/g, "");
  return SETUP_CODE_RE.test(s) ? s : null;
}

/** Display form ABCDE-FGHJK. */
export function formatShortCode(code: string): string {
  return `${code.slice(0, 5)}-${code.slice(5)}`;
}
