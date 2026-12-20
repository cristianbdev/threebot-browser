// Pure policy helpers for the service worker (mirrors shared/browser-protocol.mts v2).
// Kept dependency-free so Node tests can import it directly.

export const PROTOCOL_VERSION = 2;

export const BLOCKED_SCHEMES = Object.freeze(new Set([
  "chrome:",
  "chrome-extension:",
  "brave:",
  "edge:",
  "vivaldi:",
  "opera:",
  "about:",
  "file:",
  "view-source:",
  "devtools:",
  "javascript:",
  "data:",
]));

export const GROUP_COLORS = Object.freeze(["purple", "blue", "cyan", "green", "orange", "pink", "yellow", "red", "grey"]);

export function colorForBotSlug(botSlug) {
  let hash = 0;
  const slug = String(botSlug || "");
  for (let i = 0; i < slug.length; i++) {
    hash = (hash * 31 + slug.charCodeAt(i)) >>> 0;
  }
  return GROUP_COLORS[hash % GROUP_COLORS.length];
}

export function groupTitleForBot(botName, shortTitle) {
  const name = String(botName || "Bot").replace(/[\r\n\t]+/g, " ").trim().slice(0, 24) || "Bot";
  const title = String(shortTitle || "").replace(/[\r\n\t]+/g, " ").trim().slice(0, 40);
  return title ? `${name} · ${title}` : `${name} · grupo del bot`;
}

export function originOf(rawUrl) {
  try {
    const u = new URL(rawUrl);
    if (u.protocol !== "http:" && u.protocol !== "https:") return null;
    return u.origin;
  } catch {
    return null;
  }
}

export function hostOf(rawUrl) {
  try {
    const u = new URL(rawUrl);
    if (u.protocol !== "http:" && u.protocol !== "https:") return null;
    return u.hostname.toLowerCase() || null;
  } catch {
    return null;
  }
}

function hostMatchesAny(host, domains) {
  for (const raw of domains || []) {
    const d = String(raw || "").trim().toLowerCase().replace(/^\.+/, "");
    if (!d) continue;
    if (host === d || host.endsWith(`.${d}`)) return true;
  }
  return false;
}

/** Hard scheme denylist (always) + user blockedDomains. */
export function checkUrl(rawUrl, blockedDomains = []) {
  let u;
  try {
    u = new URL(rawUrl);
  } catch {
    return { blocked: true, reason: "invalid_url", scheme: true, origin: null, host: null };
  }
  const proto = u.protocol.toLowerCase();
  if (BLOCKED_SCHEMES.has(proto) || (proto !== "http:" && proto !== "https:")) {
    return { blocked: true, reason: `scheme:${proto}`, scheme: true, origin: null, host: null };
  }
  const host = u.hostname.toLowerCase();
  if (hostMatchesAny(host, blockedDomains)) {
    return { blocked: true, reason: `domain:${host}`, scheme: false, origin: u.origin, host };
  }
  return { blocked: false, reason: null, scheme: false, origin: u.origin, host };
}

export function isSensitiveDomain(rawUrl, sensitiveDomains = []) {
  if (!sensitiveDomains || sensitiveDomains.length === 0) return false;
  const host = hostOf(rawUrl);
  if (!host) return false;
  return hostMatchesAny(host, sensitiveDomains);
}

export function sanitizeUntrustedTitle(raw) {
  const s = typeof raw === "string" ? raw : "";
  return s.replace(/[\r\n\t]+/g, " ").replace(/\s+/g, " ").trim().slice(0, 80);
}

export function stripUrlForSummary(rawUrl) {
  const origin = originOf(rawUrl);
  if (!origin) return "";
  try {
    return `${origin}${new URL(rawUrl).pathname}`;
  } catch {
    return origin;
  }
}

// --- Sensitive fields (Ada §3.5): redacted on read, blocked on write. ---

const SENSITIVE_NAME_RE = /(pass|pwd|otp|cvc|cvv|card|iban|pin|secret|token)/i;
const SENSITIVE_AUTOCOMPLETE_PREFIXES = ["current-password", "new-password", "one-time-code", "cc-"];

export function isSensitiveField(field = {}) {
  const type = String(field.type || "").toLowerCase();
  if (type === "password") return true;
  const autocomplete = String(field.autocomplete || "").toLowerCase();
  if (SENSITIVE_AUTOCOMPLETE_PREFIXES.some((p) => autocomplete.startsWith(p))) return true;
  const name = String(field.name || "");
  const id = String(field.id || "");
  return SENSITIVE_NAME_RE.test(name) || SENSITIVE_NAME_RE.test(id);
}

// --- Consequential-action heuristic (Ada §3.5b): a floor, not a guarantee. ---

export const CONSEQUENTIAL_VERBS = Object.freeze([
  // es
  "enviar", "publicar", "pagar", "comprar", "borrar", "eliminar", "subir", "descargar",
  "aceptar", "confirmar", "compartir", "permisos",
  // en
  "send", "publish", "pay", "buy", "delete", "upload", "download", "accept", "confirm", "share", "permissions",
  // no
  "betal", "kjøp", "bestill", "slett", "fjern", "last opp", "bekreft", "dele",
]);

function nameMatchesVerb(name) {
  const text = String(name || "").toLowerCase();
  if (!text) return false;
  return CONSEQUENTIAL_VERBS.some((verb) => text.includes(verb));
}

/**
 * Whether an action needs the user's confirmation before executing.
 * `consequential` is the bot's own declaration; the rest is the local heuristic.
 */
export function needsConfirmation({ accessibleName = "", consequential = false, sensitiveDomain = false, isFileInput = false } = {}) {
  if (consequential) return { needed: true, reason: "bot_declared" };
  if (sensitiveDomain) return { needed: true, reason: "sensitive_domain" };
  if (isFileInput) return { needed: true, reason: "file_input" };
  if (nameMatchesVerb(accessibleName)) return { needed: true, reason: "verb_match" };
  return { needed: false, reason: null };
}

export function parseDomainLines(text) {
  return String(text || "")
    .split(/[\n,]+/)
    .map((line) => line.trim().toLowerCase().replace(/^https?:\/\//, "").split("/")[0].replace(/^\.+/, ""))
    .filter(Boolean)
    .slice(0, 200);
}
