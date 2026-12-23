// Embed v3 postMessage bridge (extension panel side). Pure and framework-free so the
// spike and unit tests can drive it without React: closed message lists, { v: 1, type }
// envelopes, a 16 KiB ceiling, and exact-origin sends only. The panel additionally
// checks `event.source === iframe.contentWindow` and `event.origin === threebotOrigin`
// before this parser ever runs (see App.tsx).
import { isBotSlug } from "../../../shared/bot-slug.mts";

export const EMBED_PROTOCOL_VERSION = 1;
export const EMBED_MAX_MESSAGE_BYTES = 16 * 1024;

export const THREEBOT_MESSAGE_TYPES = [
  "threebot:ready",
  "threebot:context",
  "threebot:share-request",
  "threebot:share-cancel",
] as const;
export const EXTENSION_MESSAGE_TYPES = [
  "ext:hello",
  "ext:activeTab",
  "ext:tasks",
  "ext:share-result",
] as const;

export type EmbedMcpState = "registered" | "disabled" | "missing" | "unknown";

export interface EmbedTheme {
  dark: boolean;
  bg?: string;
  elevated?: string;
  card?: string;
  fg?: string;
  muted?: string;
  border?: string;
  borderStrong?: string;
  danger?: string;
  success?: string;
}

export interface ThreebotContext {
  bot: { slug: string; name: string; color: string | null; avatarUrl?: string | null } | null;
  threadId: string | null;
  mcp: EmbedMcpState;
  locale?: string;
  theme?: EmbedTheme;
}

export type ThreebotMessage =
  | { v: 1; type: "threebot:ready"; appVersion?: string; protocol?: number }
  | { v: 1; type: "threebot:context"; bot: ThreebotContext["bot"]; threadId: string | null; mcp: EmbedMcpState; locale?: string; theme?: EmbedTheme }
  | { v: 1; type: "threebot:share-request"; id: string; bot: string; threadId: string | null; tabId: number; expectedOrigin: string; clientMessageId: string }
  | { v: 1; type: "threebot:share-cancel"; taskId: string };

function isPlainRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

export function embedMessageBytes(value: unknown): number {
  try { return new TextEncoder().encode(JSON.stringify(value) ?? "").byteLength; }
  catch { return Number.POSITIVE_INFINITY; }
}

export function isWithinEmbedSizeLimit(value: unknown): boolean {
  return embedMessageBytes(value) <= EMBED_MAX_MESSAGE_BYTES;
}

const MCP_STATES = new Set(["registered", "disabled", "missing", "unknown"]);
const SAFE_CSS_COLOR_RE = /^(?:#[0-9a-fA-F]{3,8}|rgba?\(\s*\d{1,3}(?:[\s,]+\d{1,3}){2}(?:\s*[,/]\s*(?:0?\.\d+|1(?:\.0+)?|\d{1,3}%))?\s*\))$/;

function parseEmbedTheme(raw: unknown): EmbedTheme | undefined {
  if (!isPlainRecord(raw) || typeof raw.dark !== "boolean") return undefined;
  const out: EmbedTheme = { dark: raw.dark };
  for (const key of ["bg", "elevated", "card", "fg", "muted", "border", "borderStrong", "danger", "success"] as const) {
    const val = raw[key];
    if (typeof val === "string" && val.length <= 48 && SAFE_CSS_COLOR_RE.test(val.trim())) {
      out[key] = val.trim();
    }
  }
  return out;
}

/** Validate an inbound message from the Threebot iframe. Returns null for anything off-contract. */
export function parseThreebotMessage(data: unknown): ThreebotMessage | null {
  if (!isPlainRecord(data) || data.v !== EMBED_PROTOCOL_VERSION || typeof data.type !== "string") return null;
  if (!(THREEBOT_MESSAGE_TYPES as readonly string[]).includes(data.type)) return null;
  if (!isWithinEmbedSizeLimit(data)) return null;
  switch (data.type) {
    case "threebot:ready":
      return {
        v: 1, type: data.type,
        ...(typeof data.appVersion === "string" ? { appVersion: data.appVersion } : {}),
        ...(typeof data.protocol === "number" ? { protocol: data.protocol } : {}),
      };
    case "threebot:context": {
      const bot = data.bot;
      let parsedBot: ThreebotContext["bot"] | undefined;
      if (bot === null) {
        parsedBot = null;
      } else if (isPlainRecord(bot) && typeof bot.slug === "string" && typeof bot.name === "string") {
        // v0.9.0 (ADA-13): the Bot slug is a machine identity boundary. A non-canonical
        // slug (uppercase, invalid characters...) is discarded to bot:null, never trusted.
        parsedBot = isBotSlug(bot.slug)
          ? {
              slug: bot.slug,
              name: bot.name,
              color: typeof bot.color === "string" ? bot.color : null,
              ...(typeof bot.avatarUrl === "string" ? { avatarUrl: bot.avatarUrl } : {}),
            }
          : null;
      } else {
        parsedBot = undefined;
      }
      if (parsedBot === undefined) return null;
      if (!(data.threadId === null || typeof data.threadId === "string")) return null;
      if (typeof data.mcp !== "string" || !MCP_STATES.has(data.mcp)) return null;
      const locale = typeof data.locale === "string" && data.locale.trim() && data.locale.length <= 16
        ? data.locale.trim()
        : undefined;
      const theme = parseEmbedTheme(data.theme);
      return {
        v: 1, type: data.type, bot: parsedBot, threadId: data.threadId, mcp: data.mcp as EmbedMcpState,
        ...(locale ? { locale } : {}),
        ...(theme ? { theme } : {}),
      };
    }
    case "threebot:share-request": {
      if (typeof data.id !== "string" || !data.id) return null;
      if (typeof data.bot !== "string" || !data.bot) return null;
      if (!(data.threadId === null || typeof data.threadId === "string")) return null;
      if (typeof data.tabId !== "number" || !Number.isSafeInteger(data.tabId) || data.tabId < 0) return null;
      if (typeof data.expectedOrigin !== "string" || !data.expectedOrigin) return null;
      if (typeof data.clientMessageId !== "string" || !data.clientMessageId) return null;
      return {
        v: 1, type: data.type, id: data.id, bot: data.bot, threadId: data.threadId,
        tabId: data.tabId, expectedOrigin: data.expectedOrigin, clientMessageId: data.clientMessageId,
      };
    }
    case "threebot:share-cancel":
      return typeof data.taskId === "string" && data.taskId
        ? { v: 1, type: data.type, taskId: data.taskId }
        : null;
    default:
      return null;
  }
}

/** Send to the iframe with the exact Threebot origin; refuses oversized payloads. */
export function postToThreebot(
  target: { postMessage: (message: unknown, targetOrigin: string) => void } | null | undefined,
  threebotOrigin: string,
  message: Record<string, unknown>,
): boolean {
  if (!target || !threebotOrigin) return false;
  if (!isWithinEmbedSizeLimit(message)) return false;
  target.postMessage(message, threebotOrigin);
  return true;
}

export function originOf(url: string): string {
  try { return new URL(url).origin; } catch { return ""; }
}
