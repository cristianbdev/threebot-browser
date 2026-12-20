// DevTools output redaction & bounds helpers (pure, zero external dependencies).
// Ensures mybrowser_evaluate, mybrowser_console, mybrowser_network, and mybrowser_inspect
// never leak cookies, auth headers, tokens, JWTs, API keys, card numbers, or sensitive
// input values into the LLM conversation.

export const MAX_EVAL_EXPRESSION_BYTES = 16 * 1024;
export const MAX_EVAL_OUTPUT_BYTES = 16 * 1024;
export const MAX_EVAL_TIMEOUT_MS = 10_000;
export const DEFAULT_EVAL_TIMEOUT_MS = 5_000;
export const MAX_CONSOLE_ENTRIES = 200;
export const MAX_NETWORK_ENTRIES = 200;
export const MAX_CONSOLE_ENTRY_CHARS = 1024;

const SENSITIVE_HEADER_RE = /^(?:cookie|set-cookie|authorization|proxy-authorization|x-api-key|x-auth-token|x-access-token|x-csrf-token|x-xsrf-token|x-threebot-device|x-session-token)$/i;
const SENSITIVE_QUERY_PARAM_RE = /(?:token|secret|password|passwd|pwd|api[_-]?key|auth|session|sid|jwt|signature|sig|credential|code|otp)/i;

const SECRET_PATTERNS: RegExp[] = [
  /\bBearer\s+[A-Za-z0-9._~+/=-]{12,}/gi,
  /\beyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g,
  /\b(?:sk|pk)_(?:live|test)_[A-Za-z0-9]{16,}\b/g,
  /\bsk-[A-Za-z0-9_-]{20,}\b/g,
  /\bgh[pousr]_[A-Za-z0-9]{20,}\b/g,
  /\bxox[baprs]-[A-Za-z0-9-]{12,}\b/g,
  /\bAIza[0-9A-Za-z_-]{25,}\b/g,
  /\bAKIA[0-9A-Z]{16}\b/g,
];

function passesLuhn(digits: string): boolean {
  let sum = 0;
  let alt = false;
  for (let i = digits.length - 1; i >= 0; i--) {
    let n = digits.charCodeAt(i) - 48;
    if (alt) {
      n *= 2;
      if (n > 9) n -= 9;
    }
    sum += n;
    alt = !alt;
  }
  return sum % 10 === 0;
}

/** Redact tokens, JWTs, API keys, Luhn-valid card numbers, and any known sensitive page input values. */
export function redactSecretText(raw: string, extraSecrets: readonly string[] = []): string {
  if (!raw) return raw;
  let out = raw;
  for (const secret of extraSecrets) {
    if (typeof secret === "string" && secret.length >= 4) {
      out = out.split(secret).join("[redactado]");
    }
  }
  for (const re of SECRET_PATTERNS) {
    out = out.replace(re, "[redactado]");
  }
  // Redact 13-19 digit card-like sequences that pass Luhn.
  out = out.replace(/\b(?:\d[ -]?){13,19}\b/g, (match) => {
    const digits = match.replace(/\D/g, "");
    if (digits.length >= 13 && digits.length <= 19 && passesLuhn(digits)) {
      return "[redactado]";
    }
    return match;
  });
  return out;
}

/** Redact sensitive request/response headers (never expose cookies or auth headers). */
export function redactHeaders(headers: Record<string, string> | null | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  if (!headers || typeof headers !== "object") return out;
  for (const [k, v] of Object.entries(headers)) {
    if (SENSITIVE_HEADER_RE.test(k)) {
      out[k.toLowerCase()] = "[redactado]";
    } else if (typeof v === "string") {
      const clean = redactSecretText(v);
      out[k.toLowerCase()] = clean.length > 512 ? `${clean.slice(0, 512)}…` : clean;
    }
  }
  return out;
}

/** Keep URL origin/path and redact sensitive query parameters. */
export function redactUrlForDevtools(rawUrl: string): string {
  try {
    const u = new URL(rawUrl);
    if (u.protocol !== "http:" && u.protocol !== "https:") return `${u.protocol}//[redacted]`;
    const params = new URLSearchParams();
    for (const [k, v] of u.searchParams.entries()) {
      params.append(k, SENSITIVE_QUERY_PARAM_RE.test(k) ? "[redactado]" : redactSecretText(v).slice(0, 120));
    }
    const qs = params.toString();
    return `${u.origin}${u.pathname}${qs ? `?${qs}` : ""}`;
  } catch {
    return "";
  }
}

export function truncateUtf8Text(text: string, maxBytes: number): { text: string; truncated: boolean; bytes: number } {
  const buf = Buffer.from(text, "utf8");
  if (buf.byteLength <= maxBytes) return { text, truncated: false, bytes: buf.byteLength };
  return {
    text: buf.subarray(0, maxBytes).toString("utf8"),
    truncated: true,
    bytes: buf.byteLength,
  };
}
