// Zero-dependency ICU-style message & Intl formatting engine.
// Supports named interpolation, Intl.PluralRules pluralization (zero/one/two/few/many/other + =N),
// ICU select blocks, apostrophe escaping, and cached Intl date/time/relative/number/currency formatters.
import { en } from "./en.mts";
import { DEFAULT_LOCALE, isSupportedLocale, LOCALE_META, type LocaleCode } from "./locales.mts";
import type { Formatters, MessageKey, MessageParams, PartialMessageCatalog, RelativeTimeOptions, TranslateFn } from "./types.mts";

export type PluralCategory = "zero" | "one" | "two" | "few" | "many" | "other";

const VALID_PLURAL_CATEGORIES: ReadonlySet<string> = new Set<PluralCategory>([
  "zero",
  "one",
  "two",
  "few",
  "many",
  "other",
]);

const EXACT_PLURAL_SELECTOR = /^=(\d+)$/;
const IDENTIFIER = /^[A-Za-z_][A-Za-z0-9_]*$/;

export type MessageSyntaxErrorCode =
  | "invalid-syntax"
  | "missing-plural-other"
  | "invalid-plural-category";

/** Structured syntax error thrown by `parseMessage` and surfaced by `validateCatalog`. */
export class MessageSyntaxError extends Error {
  readonly code: MessageSyntaxErrorCode;
  readonly position: number;

  constructor(code: MessageSyntaxErrorCode, message: string, position: number) {
    super(message);
    this.name = "MessageSyntaxError";
    this.code = code;
    this.position = position;
  }
}

export type MessageAstNode =
  | { readonly type: "text"; readonly value: string }
  | { readonly type: "var"; readonly name: string; readonly format?: "number"; readonly style?: "integer" | "percent" }
  | { readonly type: "pound" }
  | {
      readonly type: "plural";
      readonly name: string;
      readonly offset: number;
      readonly branches: ReadonlyMap<string, readonly MessageAstNode[]>;
    }
  | {
      readonly type: "select";
      readonly name: string;
      readonly branches: ReadonlyMap<string, readonly MessageAstNode[]>;
    };

type ParseState = { index: number };

const AST_CACHE_LIMIT = 512;
const astCache = new Map<string, readonly MessageAstNode[]>();

const INTL_CACHE_LIMIT = 128;
const pluralRulesCache = new Map<string, Intl.PluralRules>();
const numberFormatCache = new Map<string, Intl.NumberFormat>();
const dateTimeFormatCache = new Map<string, Intl.DateTimeFormat>();
const relativeTimeFormatCache = new Map<string, Intl.RelativeTimeFormat>();

function cached<T>(cache: Map<string, T>, key: string, create: () => T, limit = INTL_CACHE_LIMIT): T {
  const existing = cache.get(key);
  if (existing !== undefined) return existing;
  if (cache.size >= limit) {
    const oldest = cache.keys().next().value;
    if (oldest !== undefined) cache.delete(oldest);
  }
  const value = create();
  cache.set(key, value);
  return value;
}

function stableOptionsKey(locale: string, options: Record<string, unknown> | undefined): string {
  if (!options) return locale;
  const entries = Object.entries(options)
    .filter(([, value]) => value !== undefined)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return `${locale}|${JSON.stringify(entries)}`;
}

function resolveBcp47(locale: LocaleCode | (string & {})): string {
  return isSupportedLocale(locale) ? LOCALE_META[locale].bcp47 : locale || DEFAULT_LOCALE;
}

function getPluralRules(locale: string): Intl.PluralRules {
  const tag = resolveBcp47(locale);
  return cached(pluralRulesCache, tag, () => new Intl.PluralRules(tag));
}

function getNumberFormat(locale: string, options?: Intl.NumberFormatOptions): Intl.NumberFormat {
  const tag = resolveBcp47(locale);
  const key = stableOptionsKey(tag, options as Record<string, unknown> | undefined);
  return cached(numberFormatCache, key, () => new Intl.NumberFormat(tag, options));
}

function getDateTimeFormat(locale: string, options?: Intl.DateTimeFormatOptions): Intl.DateTimeFormat {
  const tag = resolveBcp47(locale);
  const key = stableOptionsKey(tag, options as Record<string, unknown> | undefined);
  return cached(dateTimeFormatCache, key, () => new Intl.DateTimeFormat(tag, options));
}

function getRelativeTimeFormat(locale: string, options?: Intl.RelativeTimeFormatOptions): Intl.RelativeTimeFormat {
  const tag = resolveBcp47(locale);
  const key = stableOptionsKey(tag, options as Record<string, unknown> | undefined);
  return cached(relativeTimeFormatCache, key, () => new Intl.RelativeTimeFormat(tag, options));
}

// ── ICU Parser ───────────────────────────────────────────────────────────────

function skipWhitespace(source: string, state: ParseState): void {
  while (state.index < source.length) {
    const ch = source.charCodeAt(state.index);
    if (ch === 32 || ch === 9 || ch === 10 || ch === 13) state.index += 1;
    else break;
  }
}

function readToken(source: string, state: ParseState, stops: string): string {
  const start = state.index;
  while (state.index < source.length) {
    const ch = source[state.index]!;
    if (ch === " " || ch === "\t" || ch === "\n" || ch === "\r" || stops.includes(ch)) break;
    state.index += 1;
  }
  return source.slice(start, state.index);
}

function parsePlaceholder(source: string, state: ParseState, inPlural: boolean): MessageAstNode {
  const openPos = state.index;
  state.index += 1; // consume '{'
  skipWhitespace(source, state);

  const name = readToken(source, state, ",}");
  if (!name || !IDENTIFIER.test(name)) {
    throw new MessageSyntaxError(
      "invalid-syntax",
      `Expected a valid placeholder name after '{' at position ${openPos}.`,
      openPos,
    );
  }

  skipWhitespace(source, state);
  const next = source[state.index];

  if (next === "}") {
    state.index += 1;
    return { type: "var", name };
  }

  if (next !== ",") {
    throw new MessageSyntaxError(
      "invalid-syntax",
      `Unclosed placeholder '{${name}' at position ${openPos}.`,
      state.index,
    );
  }

  state.index += 1; // consume ','
  skipWhitespace(source, state);
  const kind = readToken(source, state, ",}");
  skipWhitespace(source, state);

  if (kind === "number") {
    let style: "integer" | "percent" | undefined;
    if (source[state.index] === ",") {
      state.index += 1;
      skipWhitespace(source, state);
      const rawStyle = readToken(source, state, "}");
      if (rawStyle !== "integer" && rawStyle !== "percent") {
        throw new MessageSyntaxError(
          "invalid-syntax",
          `Unsupported number style '${rawStyle}' in '{${name}, number, ...}' at position ${state.index}.`,
          state.index,
        );
      }
      style = rawStyle;
      skipWhitespace(source, state);
    }
    if (source[state.index] !== "}") {
      throw new MessageSyntaxError(
        "invalid-syntax",
        `Expected '}' closing '{${name}, number}' at position ${state.index}.`,
        state.index,
      );
    }
    state.index += 1;
    return style ? { type: "var", name, format: "number", style } : { type: "var", name, format: "number" };
  }

  if (kind === "plural" || kind === "select") {
    if (source[state.index] !== ",") {
      throw new MessageSyntaxError(
        "invalid-syntax",
        `Expected ',' after '${kind}' in '{${name}, ${kind}}' at position ${state.index}.`,
        state.index,
      );
    }
    state.index += 1; // consume ','
    skipWhitespace(source, state);

    let offset = 0;
    if (kind === "plural" && source.startsWith("offset:", state.index)) {
      const offsetPos = state.index;
      state.index += "offset:".length;
      const rawOffset = readToken(source, state, "{}");
      if (!/^\d+$/.test(rawOffset)) {
        throw new MessageSyntaxError(
          "invalid-syntax",
          `Invalid plural offset '${rawOffset}' at position ${offsetPos}.`,
          offsetPos,
        );
      }
      offset = Number(rawOffset);
      skipWhitespace(source, state);
    }

    const branches = new Map<string, readonly MessageAstNode[]>();
    while (state.index < source.length && source[state.index] !== "}") {
      const selectorPos = state.index;
      const selector = readToken(source, state, "{}");
      if (!selector) {
        throw new MessageSyntaxError(
          "invalid-syntax",
          `Expected branch selector inside '{${name}, ${kind}, ...}' at position ${selectorPos}.`,
          selectorPos,
        );
      }
      if (kind === "plural" && !VALID_PLURAL_CATEGORIES.has(selector) && !EXACT_PLURAL_SELECTOR.test(selector)) {
        throw new MessageSyntaxError(
          "invalid-plural-category",
          `Invalid plural category '${selector}' in '{${name}, plural, ...}' at position ${selectorPos}.`,
          selectorPos,
        );
      }
      if (branches.has(selector)) {
        throw new MessageSyntaxError(
          "invalid-syntax",
          `Duplicate ${kind} branch '${selector}' in '{${name}, ${kind}, ...}' at position ${selectorPos}.`,
          selectorPos,
        );
      }
      skipWhitespace(source, state);
      if (source[state.index] !== "{") {
        throw new MessageSyntaxError(
          "invalid-syntax",
          `Expected '{' after selector '${selector}' in '{${name}, ${kind}, ...}' at position ${state.index}.`,
          state.index,
        );
      }
      state.index += 1; // consume branch '{'
      const body = parseNodes(source, state, kind === "plural" ? true : inPlural, true);
      branches.set(selector, body);
      skipWhitespace(source, state);
    }

    if (source[state.index] !== "}") {
      throw new MessageSyntaxError(
        "invalid-syntax",
        `Unclosed ${kind} block '{${name}, ${kind}, ...}' starting at position ${openPos}.`,
        openPos,
      );
    }
    state.index += 1; // consume closing '}'

    if (!branches.has("other")) {
      throw new MessageSyntaxError(
        "missing-plural-other",
        `Missing required 'other' branch in '{${name}, ${kind}, ...}' at position ${openPos}.`,
        openPos,
      );
    }

    return kind === "plural"
      ? { type: "plural", name, offset, branches }
      : { type: "select", name, branches };
  }

  throw new MessageSyntaxError(
    "invalid-syntax",
    `Unsupported ICU format '${kind}' in '{${name}, ${kind}}' at position ${openPos}.`,
    openPos,
  );
}

function parseNodes(source: string, state: ParseState, inPlural: boolean, stopAtBrace: boolean): readonly MessageAstNode[] {
  const nodes: MessageAstNode[] = [];
  let text = "";

  const flush = () => {
    if (text.length > 0) {
      nodes.push({ type: "text", value: text });
      text = "";
    }
  };

  while (state.index < source.length) {
    const ch = source[state.index]!;

    // ICU 4.8+ apostrophe quoting: only starts a quoted literal before '{', '}', '#' (in plural), or "'".
    if (ch === "'") {
      const next = source[state.index + 1];
      if (next === "'") {
        text += "'";
        state.index += 2;
        continue;
      }
      if (next === "{" || next === "}" || (inPlural && next === "#")) {
        state.index += 1; // enter quoted literal
        while (state.index < source.length) {
          const inner = source[state.index]!;
          if (inner === "'") {
            if (source[state.index + 1] === "'") {
              text += "'";
              state.index += 2;
            } else {
              state.index += 1; // exit quoted literal
              break;
            }
          } else {
            text += inner;
            state.index += 1;
          }
        }
        continue;
      }
      text += "'";
      state.index += 1;
      continue;
    }

    if (ch === "{") {
      flush();
      nodes.push(parsePlaceholder(source, state, inPlural));
      continue;
    }

    if (ch === "}") {
      if (stopAtBrace) {
        flush();
        state.index += 1; // consume matching '}'
        return nodes;
      }
      throw new MessageSyntaxError("invalid-syntax", `Unexpected closing brace '}' at position ${state.index}.`, state.index);
    }

    if (inPlural && ch === "#") {
      flush();
      nodes.push({ type: "pound" });
      state.index += 1;
      continue;
    }

    text += ch;
    state.index += 1;
  }

  if (stopAtBrace) {
    throw new MessageSyntaxError("invalid-syntax", "Unclosed '{' in message template.", state.index);
  }

  flush();
  return nodes;
}

/** Parse an ICU message template into an AST, throwing `MessageSyntaxError` on malformed syntax. */
export function parseMessage(template: string): readonly MessageAstNode[] {
  const existing = astCache.get(template);
  if (existing !== undefined) return existing;
  const state: ParseState = { index: 0 };
  const ast = parseNodes(template, state, false, false);
  return cached(astCache, template, () => ast, AST_CACHE_LIMIT);
}

// ── Evaluation ───────────────────────────────────────────────────────────────

function renderNodes(
  nodes: readonly MessageAstNode[],
  params: MessageParams | undefined,
  locale: string,
  pluralValue: number | null,
): string {
  let out = "";
  for (const node of nodes) {
    switch (node.type) {
      case "text": {
        out += node.value;
        break;
      }
      case "pound": {
        out += pluralValue !== null ? getNumberFormat(locale).format(pluralValue) : "#";
        break;
      }
      case "var": {
        const raw = params?.[node.name];
        if (raw === undefined) {
          out += `{${node.name}}`;
          break;
        }
        if (typeof raw === "number") {
          if (node.format === "number" && node.style === "percent") {
            out += getNumberFormat(locale, { style: "percent" }).format(raw);
          } else if (node.format === "number" && node.style === "integer") {
            out += getNumberFormat(locale, { maximumFractionDigits: 0 }).format(raw);
          } else {
            out += getNumberFormat(locale).format(raw);
          }
        } else {
          out += raw;
        }
        break;
      }
      case "plural": {
        const raw = params?.[node.name];
        const numeric = typeof raw === "number" ? raw : typeof raw === "string" && raw.trim() !== "" ? Number(raw) : Number.NaN;
        if (!Number.isFinite(numeric)) {
          const fallbackBranch = node.branches.get("other") ?? [];
          out += renderNodes(fallbackBranch, params, locale, null);
          break;
        }
        const exactKey = `=${numeric}`;
        const adjusted = numeric - node.offset;
        let branch = node.branches.get(exactKey);
        if (!branch && adjusted === 0 && node.branches.has("zero")) {
          // Explicit `zero {…}` handles 0 cleanly even in locales whose CLDR rules map 0 to `other` or `one`.
          branch = node.branches.get("zero");
        }
        if (!branch) {
          const category = getPluralRules(locale).select(adjusted);
          branch = node.branches.get(category) ?? node.branches.get("other") ?? [];
        }
        out += renderNodes(branch, params, locale, adjusted);
        break;
      }
      case "select": {
        const raw = params?.[node.name];
        const selected = raw !== undefined ? node.branches.get(String(raw)) : undefined;
        const branch = selected ?? node.branches.get("other") ?? [];
        out += renderNodes(branch, params, locale, pluralValue);
        break;
      }
    }
  }
  return out;
}

/**
 * Format an ICU message template with named parameters and `Intl.PluralRules` pluralization.
 * Never throws at runtime: malformed templates gracefully return the raw template string.
 */
export function formatMessage(
  template: string,
  params?: MessageParams,
  locale: LocaleCode | (string & {}) = DEFAULT_LOCALE,
): string {
  // Fast path: plain literal strings with no braces or quotes.
  if (!template.includes("{") && !template.includes("}") && !template.includes("'")) {
    return template;
  }
  try {
    const ast = parseMessage(template);
    return renderNodes(ast, params, locale, null);
  } catch {
    return template;
  }
}

// ── Intl Formatters ──────────────────────────────────────────────────────────

function toDate(value: Date | number | string): Date | null {
  const date = value instanceof Date ? value : new Date(value);
  return Number.isNaN(date.getTime()) ? null : date;
}

/** Format a date using `Intl.DateTimeFormat`. Defaults to `{ dateStyle: "medium" }` when no options are given. */
export function formatDate(
  value: Date | number | string,
  locale: LocaleCode | (string & {}) = DEFAULT_LOCALE,
  options?: Intl.DateTimeFormatOptions,
): string {
  const date = toDate(value);
  if (!date) return "";
  const effective = options && Object.keys(options).length > 0 ? options : { dateStyle: "medium" as const };
  return getDateTimeFormat(locale, effective).format(date);
}

/** Format a clock time using `Intl.DateTimeFormat`. Defaults to `{ timeStyle: "short" }` when no options are given. */
export function formatTime(
  value: Date | number | string,
  locale: LocaleCode | (string & {}) = DEFAULT_LOCALE,
  options?: Intl.DateTimeFormatOptions,
): string {
  const date = toDate(value);
  if (!date) return "";
  const effective = options && Object.keys(options).length > 0 ? options : { timeStyle: "short" as const };
  return getDateTimeFormat(locale, effective).format(date);
}

/**
 * Format a relative time using `Intl.RelativeTimeFormat`.
 *
 * Accepts either:
 * - a `Date`, ISO string, or epoch millisecond timestamp (automatically picks the best unit relative to `options.now ?? Date.now()`), or
 * - a signed numeric offset when `options.unit` is provided (e.g. `formatRelativeTime(-2, "es", { unit: "hour" })`).
 */
export function formatRelativeTime(
  value: Date | number | string,
  locale: LocaleCode | (string & {}) = DEFAULT_LOCALE,
  options: RelativeTimeOptions = {},
): string {
  const numeric = options.numeric ?? "auto";
  const style = options.style ?? "long";
  const rtf = getRelativeTimeFormat(locale, { numeric, style });

  if (options.unit !== undefined && typeof value === "number") {
    if (!Number.isFinite(value)) return "";
    return rtf.format(value === 0 ? 0 : value, options.unit);
  }

  const date = toDate(value);
  if (!date) return "";
  const nowMs = options.now instanceof Date ? options.now.getTime() : typeof options.now === "number" ? options.now : Date.now();
  const diffSec = (date.getTime() - nowMs) / 1000;
  if (!Number.isFinite(diffSec)) return "";

  const absSec = Math.abs(diffSec);
  let amount: number;
  let unit: Intl.RelativeTimeFormatUnit;

  if (absSec < 45) {
    amount = absSec < 5 && numeric === "auto" ? 0 : Math.round(diffSec);
    unit = "second";
  } else if (absSec < 45 * 60) {
    amount = Math.round(diffSec / 60);
    unit = "minute";
  } else if (absSec < 22 * 3600) {
    amount = Math.round(diffSec / 3600);
    unit = "hour";
  } else if (absSec < 7 * 86_400) {
    amount = Math.round(diffSec / 86_400);
    unit = "day";
  } else if (absSec < 28 * 86_400) {
    amount = Math.round(diffSec / (7 * 86_400));
    unit = "week";
  } else if (absSec < 330 * 86_400) {
    amount = Math.round(diffSec / (30 * 86_400));
    unit = "month";
  } else {
    amount = Math.round(diffSec / (365 * 86_400));
    unit = "year";
  }

  return rtf.format(amount === 0 ? 0 : amount, unit);
}

/** Format a number using `Intl.NumberFormat`. */
export function formatNumber(
  value: number,
  locale: LocaleCode | (string & {}) = DEFAULT_LOCALE,
  options?: Intl.NumberFormatOptions,
): string {
  if (!Number.isFinite(value)) return "";
  return getNumberFormat(locale, options).format(value);
}

/** Format a currency amount using `Intl.NumberFormat`. */
export function formatCurrency(
  value: number,
  currency: string,
  locale: LocaleCode | (string & {}) = DEFAULT_LOCALE,
  options?: Omit<Intl.NumberFormatOptions, "style" | "currency">,
): string {
  if (!Number.isFinite(value)) return "";
  return getNumberFormat(locale, { ...options, style: "currency", currency }).format(value);
}

/** Create a locale-bound bundle of `Intl` formatters (used by React `useFormat()` and server helpers). */
export function createFormatters(locale: LocaleCode): Formatters {
  return {
    locale,
    formatDate: (value, options) => formatDate(value, locale, options),
    formatTime: (value, options) => formatTime(value, locale, options),
    formatRelativeTime: (value, options) => formatRelativeTime(value, locale, options),
    formatNumber: (value, options) => formatNumber(value, locale, options),
    formatCurrency: (value, currency, options) => formatCurrency(value, currency, locale, options),
  };
}

/** Create a translator `t(key, params)` bound to a locale and optional partial catalog (falling back to `en`, never throwing on unknown keys). */
export function createTranslator(locale: LocaleCode, catalog?: PartialMessageCatalog): TranslateFn {
  return (key: MessageKey, params?: MessageParams): string => {
    const candidate = catalog?.[key];
    const template = typeof candidate === "string" && candidate.length > 0 ? candidate : en[key];
    if (typeof template !== "string") return String(key ?? "");
    return formatMessage(template, params, locale);
  };
}
