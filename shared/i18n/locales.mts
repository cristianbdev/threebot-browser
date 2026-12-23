export const SUPPORTED_LOCALES = ["en", "es", "de", "fr", "ja", "ko", "pt-BR", "zh-CN"] as const;
export type SupportedLocale = (typeof SUPPORTED_LOCALES)[number];
export const DEFAULT_LOCALE: SupportedLocale = "en";

export const LOCALE_LABELS: Record<SupportedLocale, string> = {
  en: "English",
  es: "Español",
  de: "Deutsch",
  fr: "Français",
  ja: "日本語",
  ko: "한국어",
  "pt-BR": "Português (Brasil)",
  "zh-CN": "简体中文",
};

export function isSupportedLocale(raw: unknown): raw is SupportedLocale {
  return typeof raw === "string" && (SUPPORTED_LOCALES as readonly string[]).includes(raw);
}

export function matchLocale(raw: unknown): SupportedLocale {
  if (typeof raw !== "string") return DEFAULT_LOCALE;
  const norm = raw.trim().replace(/_/g, "-").toLowerCase();
  if (!norm) return DEFAULT_LOCALE;
  if (norm === "es" || norm.startsWith("es-")) return "es";
  if (norm === "de" || norm.startsWith("de-")) return "de";
  if (norm === "fr" || norm.startsWith("fr-")) return "fr";
  if (norm === "ja" || norm.startsWith("ja-")) return "ja";
  if (norm === "ko" || norm.startsWith("ko-")) return "ko";
  if (norm === "pt" || norm.startsWith("pt-")) return "pt-BR";
  if (norm === "zh" || norm.startsWith("zh-")) return "zh-CN";
  if (norm === "en" || norm.startsWith("en-")) return "en";
  return DEFAULT_LOCALE;
}
