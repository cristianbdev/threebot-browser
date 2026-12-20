// Embed v3 postMessage bridge (extension panel side). Pure and framework-free so the
// spike and unit tests can drive it without React: closed message lists, { v: 1, type }
// envelopes, a 16 KiB ceiling, and exact-origin sends only. The panel additionally
// checks `event.source === iframe.contentWindow` and `event.origin === threebotOrigin`
// before this parser ever runs (see App.tsx).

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

export interface ThreebotContext {
  bot: { slug: string; name: string; color: string | null } | null;
  threadId: string | null;
  mcp: EmbedMcpState;
}

export type ThreebotMessage =
  | { v: 1; type: "threebot:ready"; appVersion?: string; protocol?: number }
  | { v: 1; type: "threebot:context"; bot: ThreebotContext["bot"]; threadId: string | null; mcp: EmbedMcpState }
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
      const parsedBot = bot === null ? null
        : isPlainRecord(bot) && typeof bot.slug === "string" && typeof bot.name === "string"
          ? { slug: bot.slug, name: bot.name, color: typeof bot.color === "string" ? bot.color : null }
          : undefined;
      if (parsedBot === undefined) return null;
      if (!(data.threadId === null || typeof data.threadId === "string")) return null;
      if (typeof data.mcp !== "string" || !MCP_STATES.has(data.mcp)) return null;
      return { v: 1, type: data.type, bot: parsedBot, threadId: data.threadId, mcp: data.mcp as EmbedMcpState };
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
