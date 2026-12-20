// Public entry point for Threebot's shared zero-dependency i18n core.
export { en } from "./en.mts";
export {
  DEFAULT_LOCALE,
  LOCALE_LIST,
  LOCALE_META,
  LOCALE_STORAGE_KEY,
  SUPPORTED_LOCALES,
  isSupportedLocale,
  matchLocale,
  normalizeLocale,
  parseAcceptLanguage,
} from "./locales.mts";
export {
  MessageSyntaxError,
  createFormatters,
  createTranslator,
  formatCurrency,
  formatDate,
  formatMessage,
  formatNumber,
  formatRelativeTime,
  formatTime,
  parseMessage,
  type MessageAstNode,
  type MessageSyntaxErrorCode,
  type PluralCategory,
} from "./format.mts";
export {
  extractPlaceholders,
  validateCatalog,
  validateMessageSyntax,
  type CatalogIssueCode,
  type CatalogValidationIssue,
  type CatalogValidationResult,
} from "./validate.mts";
export type {
  Formatters,
  LocaleCode,
  LocaleLoader,
  LocaleMeta,
  MessageCatalog,
  MessageKey,
  MessageParamValue,
  MessageParams,
  NonEnglishLocaleCode,
  PartialMessageCatalog,
  RelativeTimeOptions,
  TextDirection,
  TranslateFn,
} from "./types.mts";
