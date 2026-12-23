// Pure panel logic extracted for unit tests (Threebot Browser v0.9.0, Ada §4.2/§4.3, T-17/T-18).
import { normalizeBotSlugInput } from "../../../shared/bot-slug.mts";
import { DEFAULT_LOCALE, t } from "../../../shared/i18n/index.mts";

export const MCP_SECRET_TTL_MS = 600_000;
export const MCP_REVEAL_MAX_MS = 30_000;

export type PanelTone = "neutral" | "ready" | "working" | "human" | "warning" | "stopping";

export interface ContextLike {
  bot: { slug: string; name: string } | null;
  mcp: "registered" | "disabled" | "missing" | "unknown";
}

export interface McpDiagnosis {
  ok: boolean;
  tone: "neutral" | "ready" | "warning";
  headline: string;
  detail: string;
  shortReason: string;
}

export function mcpDiagnosis(context: ContextLike | null, mcpSeenAt: Record<string, number>, locale: string = DEFAULT_LOCALE): McpDiagnosis {
  if (context === null) {
    return { ok: false, tone: "neutral", headline: t(locale, "diag.mcp.checkingHeadline"), detail: t(locale, "diag.mcp.checkingDetail"), shortReason: "" };
  }
  if (context.bot === null) {
    return {
      ok: false,
      tone: "neutral",
      headline: t(locale, "diag.mcp.chooseHeadline"),
      detail: t(locale, "diag.mcp.chooseDetail"),
      shortReason: "",
    };
  }
  const slug = context.bot.slug;
  const name = context.bot.name;
  const seenAt = mcpSeenAt[slug];
  switch (context.mcp) {
    case "registered":
      return {
        ok: true,
        tone: "ready",
        headline: t(locale, "diag.mcp.canUse", { name }),
        detail: seenAt
          ? t(locale, "diag.mcp.registeredSeen", {
              name,
              time: new Date(seenAt).toLocaleTimeString(locale),
            })
          : t(locale, "diag.mcp.registeredUnseen", { name }),
        shortReason: "",
      };
    case "disabled":
      return {
        ok: false,
        tone: "warning",
        headline: t(locale, "diag.mcp.disabledHeadline", { name }),
        detail: t(locale, "diag.mcp.disabledDetail", { name }),
        shortReason: t(locale, "diag.mcp.disabledReason"),
      };
    case "missing":
      return {
        ok: false,
        tone: "warning",
        headline: t(locale, "diag.mcp.missingHeadline", { name }),
        detail: t(locale, "diag.mcp.missingDetail", { name }),
        shortReason: t(locale, "diag.mcp.missingReason"),
      };
    default:
      return {
        ok: false,
        tone: "neutral",
        headline: t(locale, "diag.mcp.unknownHeadline", { name }),
        detail: t(locale, "diag.mcp.unknownDetail", { name }),
        shortReason: t(locale, "diag.mcp.unknownReason"),
      };
  }
}

export function deriveSetupComplete(paired: boolean, threebotPaired: boolean, embedMode: string): boolean {
  return Boolean(paired && (threebotPaired || embedMode === "absent"));
}

export function isBotAllowed(
  allowAllBots: boolean,
  blockedBots: readonly string[],
  enabledBots: readonly string[],
  slug: string,
): boolean {
  if (!slug) return false;
  if (blockedBots.includes(slug)) return false;
  return allowAllBots ? true : enabledBots.includes(slug);
}

export function normalizeManualSlug(raw: string): { slug: string | null; changed: boolean } {
  const slug = normalizeBotSlugInput(raw);
  return { slug, changed: slug !== null && raw !== slug };
}

export interface McpCardDataLike {
  headerValue: string | null;
}

export interface McpCardLike {
  slug: string;
  mode: "embed" | "manual";
  data: McpCardDataLike | null;
  revealed: boolean;
  fetchedAt: number | null;
  secretState: "live" | "expired";
  success: boolean;
  checkState: string;
  checkMessage: string;
}

/** visibilitychange: hidden masks only; the guide and its other fields stay mounted. */
export function maskMcpCardOnHidden<T extends McpCardLike | null>(card: T): T {
  if (!card || !card.revealed) return card;
  return { ...card, revealed: false };
}

/** 10-minute TTL clears only the secret value; the other fields stay visible/copyable. */
export function expireMcpSecretIfDue<T extends McpCardLike | null>(card: T, now: number): T {
  if (!card || !card.data || card.data.headerValue === null) return card;
  if (card.fetchedAt === null || now - card.fetchedAt < MCP_SECRET_TTL_MS) return card;
  return {
    ...card,
    data: { ...card.data, headerValue: null },
    secretState: "expired",
    revealed: false,
  };
}

/** Live context confirmation for the same bot while the card is open -> success state, secret cleared. */
export function markMcpCardRegistered<T extends McpCardLike | null>(card: T, botSlug: string, mcp: string): T {
  if (!card || !botSlug || card.slug !== botSlug || mcp !== "registered") return card;
  if (card.success && card.data?.headerValue === null) return card;
  return {
    ...card,
    data: card.data ? { ...card.data, headerValue: null } : card.data,
    secretState: "expired",
    revealed: false,
    success: true,
    checkState: "registered",
    checkMessage: "",
  };
}
