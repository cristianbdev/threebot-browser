// Supported locales, metadata, and RFC 9110 / BCP 47 locale normalization.
// Shared between web/ (React) and server/ (Node gateway) with zero runtime dependencies.

export const SUPPORTED_LOCALES = [
  "en",
  "es",
  "pt-BR",
  "fr",
  "de",
  "ja",
  "zh-CN",
  "ko",
] as const;

export type LocaleCode = (typeof SUPPORTED_LOCALES)[number];
export type NonEnglishLocaleCode = Exclude<LocaleCode, "en">;
export type TextDirection = "ltr" | "rtl";

export const DEFAULT_LOCALE: LocaleCode = "en";
export const LOCALE_STORAGE_KEY = "threebot.locale";

export type LocaleMeta = {
  readonly code: LocaleCode;
  /** Autonym shown in the language picker (e.g. "Español", "日本語"). */
  readonly nativeName: string;
  /** English display name (e.g. "Spanish", "Japanese"). */
  readonly englishName: string;
  /** Canonical BCP 47 tag passed to Intl APIs and `<html lang>`. */
  readonly bcp47: string;
  readonly dir: TextDirection;
};

export const LOCALE_LIST: readonly LocaleMeta[] = [
  { code: "en", nativeName: "English", englishName: "English", bcp47: "en", dir: "ltr" },
  { code: "es", nativeName: "Español", englishName: "Spanish", bcp47: "es", dir: "ltr" },
  { code: "pt-BR", nativeName: "Português (Brasil)", englishName: "Portuguese (Brazil)", bcp47: "pt-BR", dir: "ltr" },
  { code: "fr", nativeName: "Français", englishName: "French", bcp47: "fr", dir: "ltr" },
  { code: "de", nativeName: "Deutsch", englishName: "German", bcp47: "de", dir: "ltr" },
  { code: "ja", nativeName: "日本語", englishName: "Japanese", bcp47: "ja", dir: "ltr" },
  { code: "zh-CN", nativeName: "简体中文", englishName: "Chinese (Simplified)", bcp47: "zh-CN", dir: "ltr" },
  { code: "ko", nativeName: "한국어", englishName: "Korean", bcp47: "ko", dir: "ltr" },
] as const;

export const LOCALE_META: Readonly<Record<LocaleCode, LocaleMeta>> = {
  en: LOCALE_LIST[0]!,
  es: LOCALE_LIST[1]!,
  "pt-BR": LOCALE_LIST[2]!,
  fr: LOCALE_LIST[3]!,
  de: LOCALE_LIST[4]!,
  ja: LOCALE_LIST[5]!,
  "zh-CN": LOCALE_LIST[6]!,
  ko: LOCALE_LIST[7]!,
};

/** Exact lowercase BCP 47 tag -> supported locale. */
const EXACT_MAP: Readonly<Record<string, LocaleCode>> = {
  en: "en",
  es: "es",
  "pt-br": "pt-BR",
  fr: "fr",
  de: "de",
  ja: "ja",
  "zh-cn": "zh-CN",
  "zh-hans": "zh-CN",
  "zh-hans-cn": "zh-CN",
  "zh-sg": "zh-CN",
  ko: "ko",
};

/** Primary language subtag -> canonical regional fallback. */
const LANGUAGE_FALLBACK: Readonly<Record<string, LocaleCode>> = {
  en: "en",
  es: "es",
  pt: "pt-BR",
  fr: "fr",
  de: "de",
  ja: "ja",
  zh: "zh-CN",
  ko: "ko",
};

const SUPPORTED_SET: ReadonlySet<string> = new Set<string>(SUPPORTED_LOCALES);

/** Type guard for canonical supported locale codes. */
export function isSupportedLocale(value: unknown): value is LocaleCode {
  return typeof value === "string" && SUPPORTED_SET.has(value);
}

/**
 * Parse an HTTP `Accept-Language` header (RFC 9110) into language tags ordered from highest
 * preference (`q=1`) to lowest. Entries with `q=0`, wildcards (`*`), or malformed quality values
 * are skipped; ties preserve their original order.
 */
export function parseAcceptLanguage(header: string): string[] {
  if (!header || typeof header !== "string") return [];
  const entries: { tag: string; q: number; index: number }[] = [];
  const parts = header.split(",");
  for (let index = 0; index < parts.length; index++) {
    const raw = parts[index]?.trim();
    if (!raw) continue;
    const segments = raw.split(";");
    const tag = segments[0]?.trim() ?? "";
    if (!tag || tag === "*") continue;
    let q = 1;
    let valid = true;
    for (let i = 1; i < segments.length; i++) {
      const param = segments[i]?.trim();
      if (!param) continue;
      const match = /^q\s*=\s*(.+)$/i.exec(param);
      if (!match) continue;
      const parsed = Number(match[1]!.trim());
      if (!Number.isFinite(parsed) || parsed < 0 || parsed > 1) {
        valid = false;
        break;
      }
      q = parsed;
    }
    if (!valid || q <= 0) continue;
    entries.push({ tag, q, index });
  }
  entries.sort((a, b) => (b.q !== a.q ? b.q - a.q : a.index - b.index));
  return entries.map((entry) => entry.tag);
}

/** Match a single BCP 47 / POSIX language tag (e.g. "pt_BR", "es-MX", "zh-Hans-CN") to a supported locale. */
function matchSingleTag(rawTag: string): LocaleCode | null {
  const cleaned = rawTag.trim().replaceAll("_", "-");
  if (!cleaned || cleaned === "*" || cleaned.toLowerCase() === "auto") return null;
  // Drop any trailing encoding or modifier (e.g. "de_DE.UTF-8@euro").
  const bare = cleaned.split(/[.@]/u)[0]?.toLowerCase() ?? "";
  if (!bare) return null;

  const exact = EXACT_MAP[bare];
  if (exact) return exact;

  const subtags = bare.split("-").filter(Boolean);
  if (subtags.length === 0) return null;

  // Try language + script or language + region before falling back to primary language.
  if (subtags.length >= 2) {
    const pair = `${subtags[0]}-${subtags[1]}`;
    if (EXACT_MAP[pair]) return EXACT_MAP[pair]!;
  }

  return LANGUAGE_FALLBACK[subtags[0]!] ?? null;
}

/**
 * Match a raw locale string, `Accept-Language` header, or `navigator.languages` list to a supported
 * locale, or return `null` if none match.
 */
export function matchLocale(raw: string | readonly string[] | null | undefined): LocaleCode | null {
  if (raw == null) return null;
  if (Array.isArray(raw)) {
    for (const item of raw) {
      if (typeof item !== "string") continue;
      const matched = matchLocale(item);
      if (matched) return matched;
    }
    return null;
  }
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;

  // Accept-Language headers contain commas or quality weights.
  if (trimmed.includes(",") || trimmed.includes(";")) {
    for (const tag of parseAcceptLanguage(trimmed)) {
      const matched = matchSingleTag(tag);
      if (matched) return matched;
    }
    return null;
  }

  return matchSingleTag(trimmed);
}

/**
 * Normalize a single locale tag, `Accept-Language` header, or `navigator.languages` array into a
 * supported `LocaleCode`, falling back to `fallback` (default `"en"`).
 *
 * Examples:
 * - `"pt"` / `"pt-PT"` / `"pt_BR"` -> `"pt-BR"`
 * - `"zh"` / `"zh-Hans"` / `"zh-CN"` -> `"zh-CN"`
 * - `"es-MX"` / `"es-419"` -> `"es"`
 * - `"fr-CA, en;q=0.8"` -> `"fr"`
 */
export function normalizeLocale(
  raw: string | readonly string[] | null | undefined,
  fallback: LocaleCode = DEFAULT_LOCALE,
): LocaleCode {
  return matchLocale(raw) ?? fallback;
}
