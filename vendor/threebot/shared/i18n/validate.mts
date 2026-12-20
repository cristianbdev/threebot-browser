// Reusable strict i18n catalog parity & ICU syntax validator.
// Verifies 100% key coverage, exact {placeholder} variable parity with `en`, and valid ICU plural syntax.
import { en } from "./en.mts";
import { MessageSyntaxError, parseMessage, type MessageAstNode } from "./format.mts";
import type { LocaleCode, MessageCatalog } from "./types.mts";

export type CatalogIssueCode =
  | "missing-key"
  | "extra-key"
  | "empty-value"
  | "invalid-syntax"
  | "missing-plural-other"
  | "invalid-plural-category"
  | "missing-placeholder"
  | "extra-placeholder";

export type CatalogValidationIssue = {
  readonly code: CatalogIssueCode;
  readonly key: string;
  readonly message: string;
};

export type CatalogValidationResult = {
  readonly locale: LocaleCode;
  readonly ok: boolean;
  readonly keyCount: number;
  readonly missingKeys: readonly string[];
  readonly extraKeys: readonly string[];
  readonly issues: readonly CatalogValidationIssue[];
};

function collectPlaceholders(nodes: readonly MessageAstNode[], out: Set<string>): void {
  for (const node of nodes) {
    if (node.type === "var") {
      out.add(node.name);
    } else if (node.type === "plural" || node.type === "select") {
      out.add(node.name);
      for (const branch of node.branches.values()) {
        collectPlaceholders(branch, out);
      }
    }
  }
}

/** Extract the sorted list of unique placeholder variable names referenced anywhere in an ICU template. */
export function extractPlaceholders(template: string): string[] {
  const ast = parseMessage(template);
  const vars = new Set<string>();
  collectPlaceholders(ast, vars);
  return [...vars].sort();
}

/**
 * Validate a single message template's ICU syntax (braces, placeholders, plural categories, `other` branch).
 * Returns `null` when valid, or the structured error when malformed.
 */
export function validateMessageSyntax(template: string): { readonly code: "invalid-syntax" | "missing-plural-other" | "invalid-plural-category"; readonly message: string } | null {
  try {
    parseMessage(template);
    return null;
  } catch (error) {
    if (error instanceof MessageSyntaxError) {
      return { code: error.code, message: error.message };
    }
    return { code: "invalid-syntax", message: error instanceof Error ? error.message : String(error) };
  }
}

/**
 * Strictly validate a translated catalog against the master English reference catalog (`en`).
 *
 * Checks:
 * 1. 100% key coverage: zero missing keys, zero extra unknown keys, zero non-string or empty entries.
 * 2. Valid ICU syntax: zero broken braces, valid plural categories, required `other` branches.
 * 3. Exact `{placeholder}` variable parity with `en` (including variables nested inside plural/select branches).
 */
export function validateCatalog(
  locale: LocaleCode,
  catalog: Readonly<Record<string, unknown>>,
  reference: Readonly<Record<string, string>> = en as MessageCatalog,
): CatalogValidationResult {
  const refKeys = Object.keys(reference);
  const refKeySet = new Set(refKeys);
  const missingKeys: string[] = [];
  const extraKeys: string[] = [];
  const issues: CatalogValidationIssue[] = [];

  // 1. Extra unknown keys not present in the master catalog.
  for (const key of Object.keys(catalog)) {
    if (!refKeySet.has(key)) {
      extraKeys.push(key);
      issues.push({
        code: "extra-key",
        key,
        message: `[${locale}] Unknown key "${key}" is not present in master catalog.`,
      });
    }
  }

  // 2. Missing keys, empty values, ICU syntax, and placeholder parity.
  for (const key of refKeys) {
    const expectedTemplate = reference[key]!;
    if (!Object.prototype.hasOwnProperty.call(catalog, key) || typeof catalog[key] !== "string") {
      missingKeys.push(key);
      issues.push({
        code: "missing-key",
        key,
        message: `[${locale}] Missing required key "${key}".`,
      });
      continue;
    }

    const actualTemplate = catalog[key];
    if (expectedTemplate.trim().length > 0 && actualTemplate.trim().length === 0) {
      issues.push({
        code: "empty-value",
        key,
        message: `[${locale}] Key "${key}" must not be empty.`,
      });
      continue;
    }

    let expectedVars: string[];
    try {
      expectedVars = extractPlaceholders(expectedTemplate);
    } catch (error) {
      issues.push({
        code: "invalid-syntax",
        key,
        message: `[en] Master template for "${key}" has invalid syntax: ${error instanceof Error ? error.message : String(error)}`,
      });
      continue;
    }

    let actualVars: string[];
    try {
      actualVars = extractPlaceholders(actualTemplate);
    } catch (error) {
      const code = error instanceof MessageSyntaxError ? error.code : "invalid-syntax";
      issues.push({
        code,
        key,
        message: `[${locale}] Invalid ICU syntax in "${key}": ${error instanceof Error ? error.message : String(error)}`,
      });
      continue;
    }

    const expectedSet = new Set(expectedVars);
    const actualSet = new Set(actualVars);

    for (const variable of expectedVars) {
      if (!actualSet.has(variable)) {
        issues.push({
          code: "missing-placeholder",
          key,
          message: `[${locale}] Key "${key}" is missing required placeholder {${variable}}.`,
        });
      }
    }

    for (const variable of actualVars) {
      if (!expectedSet.has(variable)) {
        issues.push({
          code: "extra-placeholder",
          key,
          message: `[${locale}] Key "${key}" contains unknown placeholder {${variable}}.`,
        });
      }
    }
  }

  return {
    locale,
    ok: issues.length === 0,
    keyCount: refKeys.length,
    missingKeys,
    extraKeys,
    issues,
  };
}
