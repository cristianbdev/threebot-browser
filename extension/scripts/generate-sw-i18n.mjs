// Generates extension/src/sw/i18n.js from shared/i18n/*.json so the MV3 service
// worker (and harness tests that load src/sw/sw.js directly) have a dependency-free
// ES module with the same matchLocale/t/resolveLocale behavior as shared/i18n/index.mts.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const extRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const repoRoot = path.resolve(extRoot, "..");
const i18nDir = path.join(repoRoot, "shared", "i18n");
const outFile = path.join(extRoot, "src", "sw", "i18n.js");

const SUPPORTED_LOCALES = ["en", "es", "de", "fr", "ja", "ko", "pt-BR", "zh-CN"];
const DEFAULT_LOCALE = "en";
const LOCALE_LABELS = {
  en: "English",
  es: "Español",
  de: "Deutsch",
  fr: "Français",
  ja: "日本語",
  ko: "한국어",
  "pt-BR": "Português (Brasil)",
  "zh-CN": "简体中文",
};

function buildSource() {
  const catalogs = {};
  for (const locale of SUPPORTED_LOCALES) {
    catalogs[locale] = JSON.parse(fs.readFileSync(path.join(i18nDir, `${locale}.json`), "utf8"));
  }
  return `// Generated from shared/i18n/*.json by extension/scripts/generate-sw-i18n.mjs.
// Do not edit manually: run \`npm --prefix extension run build\` to regenerate.
export const SUPPORTED_LOCALES = ${JSON.stringify(SUPPORTED_LOCALES)};
export const DEFAULT_LOCALE = ${JSON.stringify(DEFAULT_LOCALE)};
export const LOCALE_LABELS = ${JSON.stringify(LOCALE_LABELS, null, 2)};
export const CATALOGS = ${JSON.stringify(catalogs, null, 2)};

export function isSupportedLocale(raw) {
  return typeof raw === "string" && SUPPORTED_LOCALES.includes(raw);
}

export function matchLocale(raw) {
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

const PLACEHOLDER_RE = /\\{([A-Za-z0-9_]+)\\}/g;

export function interpolate(template, params) {
  if (!params) return template;
  return template.replace(PLACEHOLDER_RE, (match, name) => {
    if (!Object.prototype.hasOwnProperty.call(params, name)) return match;
    const value = params[name];
    return value === undefined || value === null ? match : String(value);
  });
}

export function translate(catalogs, locale, key, params) {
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

export function t(locale, key, params) {
  return translate(CATALOGS, locale, key, params);
}

function usableLocale(raw) {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.toLowerCase() === "auto") return null;
  return trimmed;
}

export function resolveLocale(input = {}) {
  const preference = usableLocale(input.preference);
  if (preference) return matchLocale(preference);
  const embed = usableLocale(input.embedLocale);
  if (embed) return matchLocale(embed);
  const browser = usableLocale(input.browserLocale);
  if (browser) return matchLocale(browser);
  return DEFAULT_LOCALE;
}
`;
}

export function writeSwI18n() {
  const source = buildSource();
  let current = null;
  try { current = fs.readFileSync(outFile, "utf8"); } catch { /* missing */ }
  if (current !== source) {
    fs.mkdirSync(path.dirname(outFile), { recursive: true });
    fs.writeFileSync(outFile, source);
  }
  return outFile;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  console.log(`Generated ${writeSwI18n()}`);
}
