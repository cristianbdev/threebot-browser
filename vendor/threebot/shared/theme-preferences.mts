// Shared theme, typography, and custom CSS preferences schema.
// Used by both the gateway (server/) and the browser app (web/), and strict TS 7.1 (tsrs) compatible.

export const THEME_SOURCES = ["builtin", "vscode", "openvsx", "t3-sync", "custom"] as const;
export type ThemeSource = (typeof THEME_SOURCES)[number];

export const THEME_APPEARANCES = ["light", "dark", "system"] as const;
export type ThemeAppearance = (typeof THEME_APPEARANCES)[number];

export const THEME_DENSITIES = ["compact", "comfortable"] as const;
export type ThemeDensity = (typeof THEME_DENSITIES)[number];

export const IMPORTED_THEME_UI_STYLES = ["default", "grokbot"] as const;
export type ImportedThemeUiStyle = (typeof IMPORTED_THEME_UI_STYLES)[number];

export const THEME_UI_STYLES = ["auto", "default", "grokbot"] as const;
export type ThemeUiStyle = (typeof THEME_UI_STYLES)[number];

export const BUILTIN_PALETTE_IDS = [
  "amoled",
  "graphite",
  "grokbot",
  "midnight",
  "t3",
  "t3-chat",
  "grove",
  "ocean",
  "ember",
  "iris",
] as const;
export type BuiltinPaletteId = (typeof BUILTIN_PALETTE_IDS)[number];

export type ThemePolarity = "light" | "dark";

/** Shiki / TextMate compatible token color rule extracted from a VS Code theme. */
export type ShikiTokenColorSetting = {
  foreground?: string;
  background?: string;
  fontStyle?: string;
};

export type ShikiTokenColor = {
  name?: string;
  scope?: string | string[];
  settings: ShikiTokenColorSetting;
};

/** CSS custom properties mapped to Threebot's token surface. Keys must start with `--`. */
export type ThreebotCssVariables = Record<string, string>;

/** Per-appearance CSS variable maps for adaptive custom themes supporting both light and dark modes. */
export type ThemeModeVariables = {
  light?: ThreebotCssVariables;
  dark?: ThreebotCssVariables;
};

export type ImportedTheme = {
  id: string;
  name: string;
  type: ThemePolarity;
  source?: "vscode" | "openvsx" | "custom";
  extensionId?: string;
  version?: string;
  description?: string;
  author?: string;
  /** Optional structural chrome/surface style preset applied with this theme. */
  uiStyle?: ImportedThemeUiStyle;
  cssVariables: ThreebotCssVariables;
  /** Optional light & dark variable maps; when both are supplied, the theme adapts to System / Light / Dark. */
  modes?: ThemeModeVariables;
  /** Optional theme-bundled CSS overrides (sanitized identically to user Custom CSS, <= 100 KB). */
  customCss?: string;
  tokenColors: ShikiTokenColor[];
  lightTokenColors?: ShikiTokenColor[];
  darkTokenColors?: ShikiTokenColor[];
  editorBackground?: string;
  editorForeground?: string;
  importedAt?: string;
};

/** True when an imported/custom theme provides both light and dark variable sets. */
export function isAdaptiveImportedTheme(theme: Pick<ImportedTheme, "modes"> | null | undefined): boolean {
  if (!theme?.modes) return false;
  const hasLight = Boolean(theme.modes.light && Object.keys(theme.modes.light).length > 0);
  const hasDark = Boolean(theme.modes.dark && Object.keys(theme.modes.dark).length > 0);
  return hasLight && hasDark;
}

export type ThemeTypography = {
  /** 12-20 px base UI text size. */
  uiFontSize: number;
  /** 12-22 px chat message text size. */
  chatFontSize: number;
  /** 11-20 px monospace code block text size. */
  codeFontSize: number;
  sansFamily: string;
  codeFamily: string;
  composerFamily: string;
};

export type ThemePreferences = {
  themeSource: ThemeSource;
  activeThemeId: string;
  appearance: ThemeAppearance;
  importedThemes: ImportedTheme[];
  customCss: string;
  typography: ThemeTypography;
  density: ThemeDensity;
  uiStyle: ThemeUiStyle;
  perBotAccentTint: boolean;
  matchT3Theme: boolean;
};

/** Limits enforced on both client and server. */
export const CUSTOM_CSS_MAX_BYTES = 100 * 1024;
export const MAX_IMPORTED_THEMES = 50;
export const MAX_TOKEN_COLORS = 1_500;
export const MAX_FONT_FAMILY_LENGTH = 240;

export const TYPOGRAPHY_BOUNDS = Object.freeze({
  uiFontSize: Object.freeze({ min: 12, max: 20, default: 14 }),
  chatFontSize: Object.freeze({ min: 12, max: 22, default: 15 }),
  codeFontSize: Object.freeze({ min: 11, max: 20, default: 13 }),
});

export const DEFAULT_SANS_FAMILY =
  '-apple-system, BlinkMacSystemFont, "Segoe UI", system-ui, sans-serif';
export const DEFAULT_CODE_FAMILY =
  'ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace';
export const DEFAULT_COMPOSER_FAMILY = DEFAULT_SANS_FAMILY;

export const SANS_FONT_PRESETS: readonly { id: string; label: string; value: string }[] = [
  { id: "system", label: "System UI", value: DEFAULT_SANS_FAMILY },
  { id: "inter", label: "Inter", value: '"Inter", -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif' },
  { id: "geist", label: "Geist Sans", value: '"Geist", -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif' },
  { id: "plex", label: "IBM Plex Sans", value: '"IBM Plex Sans", -apple-system, BlinkMacSystemFont, sans-serif' },
  { id: "sf", label: "SF Pro / Rounded", value: '"SF Pro Text", "SF Pro Display", -apple-system, system-ui, sans-serif' },
  { id: "serif", label: "Editorial Serif", value: 'Georgia, "Iowan Old Style", "Times New Roman", serif' },
];

export const CODE_FONT_PRESETS: readonly { id: string; label: string; value: string }[] = [
  { id: "system-mono", label: "System Monospace", value: DEFAULT_CODE_FAMILY },
  { id: "jetbrains", label: "JetBrains Mono", value: '"JetBrains Mono", ui-monospace, SFMono-Regular, Menlo, monospace' },
  { id: "fira", label: "Fira Code", value: '"Fira Code", ui-monospace, SFMono-Regular, Menlo, monospace' },
  { id: "geist-mono", label: "Geist Mono", value: '"Geist Mono", ui-monospace, SFMono-Regular, Menlo, monospace' },
  { id: "cascadia", label: "Cascadia Code", value: '"Cascadia Code", "Cascadia Mono", Consolas, monospace' },
  { id: "ibm-mono", label: "IBM Plex Mono", value: '"IBM Plex Mono", ui-monospace, SFMono-Regular, monospace' },
];

export const DEFAULT_THEME_TYPOGRAPHY: Readonly<ThemeTypography> = Object.freeze({
  uiFontSize: TYPOGRAPHY_BOUNDS.uiFontSize.default,
  chatFontSize: TYPOGRAPHY_BOUNDS.chatFontSize.default,
  codeFontSize: TYPOGRAPHY_BOUNDS.codeFontSize.default,
  sansFamily: DEFAULT_SANS_FAMILY,
  codeFamily: DEFAULT_CODE_FAMILY,
  composerFamily: DEFAULT_COMPOSER_FAMILY,
});

export const DEFAULT_THEME_PREFERENCES: Readonly<ThemePreferences> = Object.freeze({
  themeSource: "builtin",
  activeThemeId: "amoled",
  appearance: "dark",
  importedThemes: [],
  customCss: "",
  typography: DEFAULT_THEME_TYPOGRAPHY,
  density: "comfortable",
  uiStyle: "auto",
  perBotAccentTint: false,
  matchT3Theme: false,
});

const textEncoder = new TextEncoder();

export function utf8ByteLength(text: string): number {
  return textEncoder.encode(text).byteLength;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function clampNumber(value: unknown, min: number, max: number, fallback: number): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return fallback;
  return Math.min(max, Math.max(min, value));
}

function isOneOf<const T extends readonly string[]>(value: unknown, list: T): value is T[number] {
  return typeof value === "string" && (list as readonly string[]).includes(value);
}

/** Reject characters that could break out of a CSS declaration or font-family value. */
export function sanitizeFontFamily(value: unknown, fallback: string): string {
  if (typeof value !== "string") return fallback;
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > MAX_FONT_FAMILY_LENGTH) return fallback;
  if (/[{};<>\\\r\n\0]/.test(trimmed) || /url\s*\(/i.test(trimmed)) return fallback;
  return trimmed;
}

const SAFE_CSS_VAR_NAME = /^--[a-z0-9-]+$/i;
const SAFE_CSS_VAR_VALUE = /^[^;{}\r\n\0<>]{1,320}$/;

export function isSafeCssVariable(key: string, value: string): boolean {
  if (!SAFE_CSS_VAR_NAME.test(key)) return false;
  if (!SAFE_CSS_VAR_VALUE.test(value)) return false;
  if (/(?:url\s*\(|expression\s*\(|javascript\s*:|@import)/i.test(value)) return false;
  return true;
}

const SAFE_COLOR_HEX = /^#[0-9a-f]{3,8}$/i;

export function normalizeShikiTokenColors(value: unknown): ShikiTokenColor[] {
  if (!Array.isArray(value)) return [];
  const out: ShikiTokenColor[] = [];
  for (const item of value) {
    if (out.length >= MAX_TOKEN_COLORS) break;
    if (!isRecord(item) || !isRecord(item.settings)) continue;
    const rawSettings = item.settings;
    const settings: ShikiTokenColorSetting = {};
    if (typeof rawSettings.foreground === "string" && SAFE_COLOR_HEX.test(rawSettings.foreground.trim())) {
      settings.foreground = rawSettings.foreground.trim();
    }
    if (typeof rawSettings.background === "string" && SAFE_COLOR_HEX.test(rawSettings.background.trim())) {
      settings.background = rawSettings.background.trim();
    }
    if (typeof rawSettings.fontStyle === "string" && rawSettings.fontStyle.length <= 64 && /^[a-z\s-]*$/i.test(rawSettings.fontStyle)) {
      settings.fontStyle = rawSettings.fontStyle.trim();
    }
    if (!settings.foreground && !settings.background && settings.fontStyle === undefined) continue;

    let scope: string | string[] | undefined;
    if (typeof item.scope === "string" && item.scope.trim().length > 0 && item.scope.length <= 512) {
      scope = item.scope.trim();
    } else if (Array.isArray(item.scope)) {
      const scopes = item.scope
        .filter((s): s is string => typeof s === "string" && s.trim().length > 0 && s.length <= 256)
        .map((s) => s.trim())
        .slice(0, 128);
      if (scopes.length > 0) scope = scopes;
    }

    const token: ShikiTokenColor = { settings };
    if (typeof item.name === "string" && item.name.trim().length > 0 && item.name.length <= 160) {
      token.name = item.name.trim();
    }
    if (scope !== undefined) token.scope = scope;
    out.push(token);
  }
  return out;
}

const SAFE_THEME_ID = /^[a-z0-9][a-z0-9._:/-]{0,127}$/i;

function normalizeCssVariableMap(value: unknown): ThreebotCssVariables {
  const out: ThreebotCssVariables = {};
  if (!isRecord(value)) return out;
  for (const [k, v] of Object.entries(value)) {
    if (typeof v === "string" && isSafeCssVariable(k, v.trim())) {
      out[k] = v.trim();
    }
  }
  return out;
}

export function normalizeImportedTheme(value: unknown): ImportedTheme | null {
  if (!isRecord(value)) return null;
  const id = typeof value.id === "string" ? value.id.trim() : "";
  const name = typeof value.name === "string" ? value.name.trim() : "";
  const type = value.type === "light" || value.type === "dark" ? value.type : null;
  if (!id || !SAFE_THEME_ID.test(id) || !name || name.length > 160 || !type) return null;

  const cssVariables = normalizeCssVariableMap(value.cssVariables);

  const theme: ImportedTheme = {
    id,
    name,
    type,
    cssVariables,
    tokenColors: normalizeShikiTokenColors(value.tokenColors),
  };

  if (value.source === "vscode" || value.source === "openvsx" || value.source === "custom") {
    theme.source = value.source;
  }
  if (isOneOf(value.uiStyle, IMPORTED_THEME_UI_STYLES)) {
    theme.uiStyle = value.uiStyle;
  }
  if (isRecord(value.modes)) {
    const light = normalizeCssVariableMap(value.modes.light);
    const dark = normalizeCssVariableMap(value.modes.dark);
    if (Object.keys(light).length > 0 || Object.keys(dark).length > 0) {
      theme.modes = {
        ...(Object.keys(light).length > 0 ? { light } : {}),
        ...(Object.keys(dark).length > 0 ? { dark } : {}),
      };
    }
  }
  if (typeof value.customCss === "string" && value.customCss.trim().length > 0 && utf8ByteLength(value.customCss) <= CUSTOM_CSS_MAX_BYTES) {
    theme.customCss = value.customCss;
  }
  if (Array.isArray(value.lightTokenColors)) {
    const lightTokens = normalizeShikiTokenColors(value.lightTokenColors);
    if (lightTokens.length > 0) theme.lightTokenColors = lightTokens;
  }
  if (Array.isArray(value.darkTokenColors)) {
    const darkTokens = normalizeShikiTokenColors(value.darkTokenColors);
    if (darkTokens.length > 0) theme.darkTokenColors = darkTokens;
  }
  if (typeof value.description === "string" && value.description.trim().length > 0 && value.description.length <= 280) {
    theme.description = value.description.trim();
  }
  if (typeof value.author === "string" && value.author.trim().length > 0 && value.author.length <= 120) {
    theme.author = value.author.trim();
  }
  if (typeof value.extensionId === "string" && value.extensionId.trim().length > 0 && value.extensionId.length <= 160) {
    theme.extensionId = value.extensionId.trim();
  }
  if (typeof value.version === "string" && value.version.trim().length > 0 && value.version.length <= 48) {
    theme.version = value.version.trim();
  }
  if (typeof value.editorBackground === "string" && SAFE_COLOR_HEX.test(value.editorBackground.trim())) {
    theme.editorBackground = value.editorBackground.trim();
  }
  if (typeof value.editorForeground === "string" && SAFE_COLOR_HEX.test(value.editorForeground.trim())) {
    theme.editorForeground = value.editorForeground.trim();
  }
  if (typeof value.importedAt === "string" && value.importedAt.length <= 64) {
    theme.importedAt = value.importedAt;
  }
  return theme;
}

export function normalizeTypography(value: unknown): ThemeTypography {
  if (!isRecord(value)) return { ...DEFAULT_THEME_TYPOGRAPHY };
  return {
    uiFontSize: Math.round(
      clampNumber(
        value.uiFontSize,
        TYPOGRAPHY_BOUNDS.uiFontSize.min,
        TYPOGRAPHY_BOUNDS.uiFontSize.max,
        TYPOGRAPHY_BOUNDS.uiFontSize.default,
      ),
    ),
    chatFontSize: Math.round(
      clampNumber(
        value.chatFontSize,
        TYPOGRAPHY_BOUNDS.chatFontSize.min,
        TYPOGRAPHY_BOUNDS.chatFontSize.max,
        TYPOGRAPHY_BOUNDS.chatFontSize.default,
      ),
    ),
    codeFontSize: Math.round(
      clampNumber(
        value.codeFontSize,
        TYPOGRAPHY_BOUNDS.codeFontSize.min,
        TYPOGRAPHY_BOUNDS.codeFontSize.max,
        TYPOGRAPHY_BOUNDS.codeFontSize.default,
      ),
    ),
    sansFamily: sanitizeFontFamily(value.sansFamily, DEFAULT_SANS_FAMILY),
    codeFamily: sanitizeFontFamily(value.codeFamily, DEFAULT_CODE_FAMILY),
    composerFamily: sanitizeFontFamily(value.composerFamily, DEFAULT_COMPOSER_FAMILY),
  };
}

/**
 * Safely normalize persisted or untrusted theme preferences, filling defaults for missing or invalid fields.
 */
export function normalizeThemePreferences(input: unknown): ThemePreferences {
  if (!isRecord(input)) {
    return {
      ...DEFAULT_THEME_PREFERENCES,
      importedThemes: [],
      typography: { ...DEFAULT_THEME_TYPOGRAPHY },
    };
  }

  const themeSource: ThemeSource = isOneOf(input.themeSource, THEME_SOURCES)
    ? input.themeSource
    : DEFAULT_THEME_PREFERENCES.themeSource;
  const appearance: ThemeAppearance = isOneOf(input.appearance, THEME_APPEARANCES)
    ? input.appearance
    : DEFAULT_THEME_PREFERENCES.appearance;
  const density: ThemeDensity = isOneOf(input.density, THEME_DENSITIES)
    ? input.density
    : DEFAULT_THEME_PREFERENCES.density;
  const uiStyle: ThemeUiStyle = isOneOf(input.uiStyle, THEME_UI_STYLES)
    ? input.uiStyle
    : DEFAULT_THEME_PREFERENCES.uiStyle;

  const seenIds = new Set<string>();
  const importedThemes: ImportedTheme[] = [];
  if (Array.isArray(input.importedThemes)) {
    for (const entry of input.importedThemes) {
      if (importedThemes.length >= MAX_IMPORTED_THEMES) break;
      const normalized = normalizeImportedTheme(entry);
      if (normalized && !seenIds.has(normalized.id)) {
        seenIds.add(normalized.id);
        importedThemes.push(normalized);
      }
    }
  }

  const rawActiveId = typeof input.activeThemeId === "string" ? input.activeThemeId.trim() : "";
  const activeThemeId = rawActiveId && SAFE_THEME_ID.test(rawActiveId)
    ? rawActiveId
    : DEFAULT_THEME_PREFERENCES.activeThemeId;

  let customCss = typeof input.customCss === "string" ? input.customCss : "";
  if (utf8ByteLength(customCss) > CUSTOM_CSS_MAX_BYTES) {
    customCss = "";
  }

  return {
    themeSource,
    activeThemeId,
    appearance,
    importedThemes,
    customCss,
    typography: normalizeTypography(input.typography),
    density,
    uiStyle,
    perBotAccentTint: typeof input.perBotAccentTint === "boolean"
      ? input.perBotAccentTint
      : DEFAULT_THEME_PREFERENCES.perBotAccentTint,
    matchT3Theme: typeof input.matchT3Theme === "boolean"
      ? input.matchT3Theme
      : DEFAULT_THEME_PREFERENCES.matchT3Theme,
  };
}

/** Fields older Threebot versions saved; still accepted on input and dropped on normalize/patch. */
const RETIRED_THEME_PREFERENCE_KEYS: ReadonlySet<string> = new Set(["wallpaper"]);

function badRequest(message: string): Error & { status: number } {
  return Object.assign(new Error(message), { status: 400 });
}

/**
 * Strict server/client patch validator for `themePreferences` updates.
 * Rejects invalid types, out-of-range sizes, or >100 KB custom CSS with HTTP 400.
 * The retired `wallpaper` field is accepted and ignored so older clients keep saving cleanly.
 */
export function patchThemePreferences(current: unknown, patch: unknown): ThemePreferences {
  if (!isRecord(patch)) throw badRequest("themePreferences must be an object");
  const base = normalizeThemePreferences(current);
  const next: ThemePreferences = {
    ...base,
    importedThemes: [...base.importedThemes],
    typography: { ...base.typography },
  };

  const allowedKeys = new Set<string>(Object.keys(DEFAULT_THEME_PREFERENCES));
  for (const key of Object.keys(patch)) {
    if (!allowedKeys.has(key) && !RETIRED_THEME_PREFERENCE_KEYS.has(key)) {
      throw badRequest(`Unknown themePreferences field: ${key}`);
    }
  }

  if ("themeSource" in patch) {
    if (!isOneOf(patch.themeSource, THEME_SOURCES)) {
      throw badRequest(`themeSource must be one of ${THEME_SOURCES.join(", ")}`);
    }
    next.themeSource = patch.themeSource;
  }

  if ("activeThemeId" in patch) {
    if (typeof patch.activeThemeId !== "string" || !SAFE_THEME_ID.test(patch.activeThemeId.trim())) {
      throw badRequest("activeThemeId must be a valid theme identifier");
    }
    next.activeThemeId = patch.activeThemeId.trim();
  }

  if ("appearance" in patch) {
    if (!isOneOf(patch.appearance, THEME_APPEARANCES)) {
      throw badRequest(`appearance must be one of ${THEME_APPEARANCES.join(", ")}`);
    }
    next.appearance = patch.appearance;
  }

  if ("density" in patch) {
    if (!isOneOf(patch.density, THEME_DENSITIES)) {
      throw badRequest(`density must be one of ${THEME_DENSITIES.join(", ")}`);
    }
    next.density = patch.density;
  }

  if ("uiStyle" in patch) {
    if (!isOneOf(patch.uiStyle, THEME_UI_STYLES)) {
      throw badRequest(`uiStyle must be one of ${THEME_UI_STYLES.join(", ")}`);
    }
    next.uiStyle = patch.uiStyle;
  }

  if ("perBotAccentTint" in patch) {
    if (typeof patch.perBotAccentTint !== "boolean") throw badRequest("perBotAccentTint must be true or false");
    next.perBotAccentTint = patch.perBotAccentTint;
  }

  if ("matchT3Theme" in patch) {
    if (typeof patch.matchT3Theme !== "boolean") throw badRequest("matchT3Theme must be true or false");
    next.matchT3Theme = patch.matchT3Theme;
  }

  if ("customCss" in patch) {
    if (typeof patch.customCss !== "string") throw badRequest("customCss must be a string");
    if (utf8ByteLength(patch.customCss) > CUSTOM_CSS_MAX_BYTES) {
      throw badRequest(`customCss exceeds the ${CUSTOM_CSS_MAX_BYTES} byte (100 KB) limit`);
    }
    next.customCss = patch.customCss;
  }

  if ("typography" in patch) {
    if (!isRecord(patch.typography)) throw badRequest("typography must be an object");
    const t = patch.typography;
    const checkSize = (field: keyof typeof TYPOGRAPHY_BOUNDS, raw: unknown): number => {
      if (raw === undefined) return next.typography[field];
      const bounds = TYPOGRAPHY_BOUNDS[field];
      if (typeof raw !== "number" || !Number.isFinite(raw) || raw < bounds.min || raw > bounds.max) {
        throw badRequest(`typography.${field} must be between ${bounds.min} and ${bounds.max}`);
      }
      return Math.round(raw);
    };
    const checkFont = (field: "sansFamily" | "codeFamily" | "composerFamily", raw: unknown): string => {
      if (raw === undefined) return next.typography[field];
      if (typeof raw !== "string") throw badRequest(`typography.${field} must be a string`);
      const cleaned = sanitizeFontFamily(raw, "");
      if (!cleaned) throw badRequest(`typography.${field} contains unsupported CSS characters`);
      return cleaned;
    };
    next.typography = {
      uiFontSize: checkSize("uiFontSize", t.uiFontSize),
      chatFontSize: checkSize("chatFontSize", t.chatFontSize),
      codeFontSize: checkSize("codeFontSize", t.codeFontSize),
      sansFamily: checkFont("sansFamily", t.sansFamily),
      codeFamily: checkFont("codeFamily", t.codeFamily),
      composerFamily: checkFont("composerFamily", t.composerFamily),
    };
  }

  if ("importedThemes" in patch) {
    if (!Array.isArray(patch.importedThemes)) throw badRequest("importedThemes must be an array");
    if (patch.importedThemes.length > MAX_IMPORTED_THEMES) {
      throw badRequest(`importedThemes cannot exceed ${MAX_IMPORTED_THEMES} entries`);
    }
    const seen = new Set<string>();
    const normalizedThemes: ImportedTheme[] = [];
    for (const item of patch.importedThemes) {
      if (isRecord(item) && typeof item.customCss === "string" && utf8ByteLength(item.customCss) > CUSTOM_CSS_MAX_BYTES) {
        throw badRequest(`imported theme customCss exceeds the ${CUSTOM_CSS_MAX_BYTES} byte (100 KB) limit`);
      }
      const normalized = normalizeImportedTheme(item);
      if (!normalized) throw badRequest("Invalid imported theme entry");
      if (seen.has(normalized.id)) throw badRequest(`Duplicate imported theme id: ${normalized.id}`);
      seen.add(normalized.id);
      normalizedThemes.push(normalized);
    }
    next.importedThemes = normalizedThemes;
  }

  return next;
}
