// Pure panel logic extracted for unit tests (Threebot Browser v0.9.0, Ada §4.2/§4.3, T-17/T-18).
import { normalizeBotSlugInput } from "../../../shared/bot-slug.mts";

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

export function mcpDiagnosis(context: ContextLike | null, mcpSeenAt: Record<string, number>): McpDiagnosis {
  if (context === null) {
    return { ok: false, tone: "neutral", headline: "Comprobando…", detail: "Comprobando disponibilidad…", shortReason: "" };
  }
  if (context.bot === null) {
    return {
      ok: false,
      tone: "neutral",
      headline: "Navegador conectado · Elige un asistente",
      detail: "Abre un asistente para comprobarlo.",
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
        headline: `${name} puede usar el navegador`,
        detail: seenAt
          ? `mybrowser registrado para ${name} (último uso ${new Date(seenAt).toLocaleTimeString()}).`
          : `mybrowser registrado para ${name}. Si no ves las herramientas, empieza un chat nuevo.`,
        shortReason: "",
      };
    case "disabled":
      return {
        ok: false,
        tone: "warning",
        headline: `El navegador está desactivado para ${name}`,
        detail: `mybrowser está desactivado para ${name}. Actívalo en Ajustes → Apps de ${name}.`,
        shortReason: "herramienta desactivada",
      };
    case "missing":
      return {
        ok: false,
        tone: "warning",
        headline: `${name} aún no tiene el navegador activado`,
        detail: `mybrowser aún no está configurado para ${name}.`,
        shortReason: "falta registrar herramienta",
      };
    default:
      return {
        ok: false,
        tone: "neutral",
        headline: `No pudimos comprobar el navegador para ${name}`,
        detail: `No pudimos comprobar si ${name} tiene mybrowser en esta sesión.`,
        shortReason: "sin confirmar en esta sesión",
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
