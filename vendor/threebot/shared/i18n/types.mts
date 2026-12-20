// Strict TypeScript definitions for Threebot's shared zero-dep i18n engine.
import type { en } from "./en.mts";
import type { LocaleCode, LocaleMeta, NonEnglishLocaleCode, TextDirection } from "./locales.mts";

export type { LocaleCode, LocaleMeta, NonEnglishLocaleCode, TextDirection };

/** Every valid translation key, inferred directly from the master English catalog. */
export type MessageKey = keyof typeof en;

/** A complete translated catalog covering 100% of MessageKey entries. */
export type MessageCatalog = Record<MessageKey, string>;

/** A partial catalog (used by stubs or progressive overlays; missing keys fall back to `en`). */
export type PartialMessageCatalog = Partial<MessageCatalog>;

/** Values accepted in named placeholders and ICU plural arguments. */
export type MessageParamValue = string | number;

/** Named parameter map passed to `t()` / `tr()` / `<T />`. */
export type MessageParams = Readonly<Record<string, MessageParamValue>>;

/** Translation lookup + formatting function bound to a locale. */
export type TranslateFn = (key: MessageKey, params?: MessageParams) => string;

/** Options for `formatRelativeTime`. */
export type RelativeTimeOptions = Intl.RelativeTimeFormatOptions & {
  /** Reference instant (ms or Date) when formatting a Date/timestamp. Defaults to `Date.now()`. */
  readonly now?: Date | number;
  /** Explicit unit when formatting a signed numeric offset (e.g. `-3` with `unit: "hour"`). */
  readonly unit?: Intl.RelativeTimeFormatUnit;
};

/** Locale-bound `Intl` formatting helpers returned by `useFormat()` and `createFormatters()`. */
export type Formatters = {
  readonly locale: LocaleCode;
  readonly formatDate: (value: Date | number | string, options?: Intl.DateTimeFormatOptions) => string;
  readonly formatTime: (value: Date | number | string, options?: Intl.DateTimeFormatOptions) => string;
  readonly formatRelativeTime: (value: Date | number | string, options?: RelativeTimeOptions) => string;
  readonly formatNumber: (value: number, options?: Intl.NumberFormatOptions) => string;
  readonly formatCurrency: (
    value: number,
    currency: string,
    options?: Omit<Intl.NumberFormatOptions, "style" | "currency">,
  ) => string;
};

/** Async chunk loader for a non-English locale catalog. */
export type LocaleLoader = () => Promise<PartialMessageCatalog | { readonly default: PartialMessageCatalog }>;
