import de from "./de.json" with { type: "json" };
import en from "./en.json" with { type: "json" };
import es from "./es.json" with { type: "json" };
import fr from "./fr.json" with { type: "json" };
import ja from "./ja.json" with { type: "json" };
import ko from "./ko.json" with { type: "json" };
import ptBR from "./pt-BR.json" with { type: "json" };
import zhCN from "./zh-CN.json" with { type: "json" };
import {
  DEFAULT_LOCALE,
  LOCALE_LABELS,
  SUPPORTED_LOCALES,
  isSupportedLocale,
  matchLocale,
  type SupportedLocale,
} from "./locales.mts";

export { DEFAULT_LOCALE, LOCALE_LABELS, SUPPORTED_LOCALES, isSupportedLocale, matchLocale };
export type { SupportedLocale };

export type Catalog = Record<string, string>;
export type TranslationParams = Record<string, unknown>;

export const CATALOGS: Record<SupportedLocale, Catalog> = {
  en: en as Catalog,
  es: es as Catalog,
  de: de as Catalog,
  fr: fr as Catalog,
  ja: ja as Catalog,
  ko: ko as Catalog,
  "pt-BR": ptBR as Catalog,
  "zh-CN": zhCN as Catalog,
};

const PLACEHOLDER_RE = /\{([A-Za-z0-9_]+)\}/g;

export function interpolate(template: string, params?: TranslationParams): string {
  if (!params) return template;
  return template.replace(PLACEHOLDER_RE, (match, name: string) => {
    if (!Object.prototype.hasOwnProperty.call(params, name)) return match;
    const value = params[name];
    return value === undefined || value === null ? match : String(value);
  });
}

export function translate(
  catalogs: Record<string, Catalog>,
  locale: unknown,
  key: string,
  params?: TranslationParams,
): string {
  const loc = matchLocale(locale);
  const primary = catalogs[loc];
  const fallback = catalogs[DEFAULT_LOCALE];
  const raw = typeof primary?.[key] === "string"
    ? primary[key]
    : typeof fallback?.[key] === "string"
      ? fallback[key]
      : key;
  return interpolate(raw, params);
}

export function t(locale: unknown, key: string, params?: TranslationParams): string {
  return translate(CATALOGS, locale, key, params);
}

export interface ResolveLocaleInput {
  preference?: unknown;
  embedLocale?: unknown;
  browserLocale?: unknown;
}

function usableLocale(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.toLowerCase() === "auto") return null;
  return trimmed;
}

export function resolveLocale(input: ResolveLocaleInput = {}): SupportedLocale {
  const preference = usableLocale(input.preference);
  if (preference) return matchLocale(preference);
  const embed = usableLocale(input.embedLocale);
  if (embed) return matchLocale(embed);
  const browser = usableLocale(input.browserLocale);
  if (browser) return matchLocale(browser);
  return DEFAULT_LOCALE;
}
