// Adapted from T3 Code (MIT, github.com/pingdotgg/t3code v0.1.5):
// apps/web/src/components/chat/modelPickerSearch.ts, apps/web/src/modelOrdering.ts and
// packages/shared/src/searchRanking.ts. T3's model ordering, search ranking, and Threebot's
// account-aware availability & quota presentation helpers.
import {
  describeQuotaWindow,
  lowestRemainingWindow,
  type ParsedProviderLimit,
  type ProviderLimitWindow,
  type ProviderWindowKind,
  type QuotaLevel,
} from "./usageApi";
import { getDisplayModelName } from "./modelTraits";
import type { Provider, ProviderModel, ProviderModelPreferences } from "./types";

// ---------- ordering ----------

function rank<T>(values: ReadonlyArray<T>): Map<T, number> {
  return new Map(values.map((value, index) => [value, index] as const));
}

/** Drops the models hidden in T3's settings and applies its custom order, like T3's picker. */
export function applyModelPreferences(models: ReadonlyArray<ProviderModel>, preferences: { hiddenModels: string[]; modelOrder: string[] } | undefined): ProviderModel[] {
  const hidden = new Set(preferences?.hiddenModels ?? []);
  const order = rank(preferences?.modelOrder ?? []);
  const original = rank(models.map((model) => model.slug));
  return models
    .filter((model) => model.isCustom || !hidden.has(model.slug))
    .toSorted(
      (a, b) =>
        (order.get(a.slug) ?? Infinity) - (order.get(b.slug) ?? Infinity) || (original.get(a.slug) ?? Infinity) - (original.get(b.slug) ?? Infinity),
    );
}

// ---------- search ----------

function normalizeSearchQuery(input: string): string {
  return input.trim().toLowerCase();
}

function scoreSubsequenceMatch(value: string, query: string): number | null {
  if (!query) return 0;
  let queryIndex = 0;
  let firstMatchIndex = -1;
  let previousMatchIndex = -1;
  let gapPenalty = 0;
  for (let valueIndex = 0; valueIndex < value.length; valueIndex += 1) {
    if (value[valueIndex] !== query[queryIndex]) continue;
    if (firstMatchIndex === -1) firstMatchIndex = valueIndex;
    if (previousMatchIndex !== -1) gapPenalty += valueIndex - previousMatchIndex - 1;
    previousMatchIndex = valueIndex;
    queryIndex += 1;
    if (queryIndex === query.length) return gapPenalty * 3 + (valueIndex - firstMatchIndex + 1 - query.length);
  }
  return null;
}

/** T3's scoreQueryMatch with `ignorePosition`; lower is better. */
function scoreQueryMatch(value: string, query: string, base: number, allowFuzzy = true): number | null {
  if (!value || !query) return null;
  if (value === query) return base;
  if (value.startsWith(query)) return base + 2;
  if ([" ", "-", "_", "/", "@", "."].some((marker) => value.includes(`${marker}${query}`))) return base + 4;
  if (value.includes(query)) return base + 6;
  if (allowFuzzy && query.length >= 3) {
    const fuzzy = scoreSubsequenceMatch(value, query);
    if (fuzzy !== null) return base + 100 + fuzzy;
  }
  return null;
}

export type ModelPickerSearchableModel = {
  driver: string;
  providerDisplayName: string;
  name: string;
  shortName?: string;
  subProvider?: string;
  accountLabel?: string;
  accountEmail?: string;
  instanceId?: string;
  isFavorite?: boolean;
};

const FAVORITE_SCORE_BOOST = 24;
const EXACT_NAME_SCORE = -1000;

export function scoreModelPickerSearch(model: ModelPickerSearchableModel, query: string): number | null {
  const tokens = normalizeSearchQuery(query)
    .split(/\s+/u)
    .filter((token) => token.length > 0);
  if (tokens.length === 0) return 0;
  const normalizedQuery = tokens.join(" ");
  const normalizeName = (name: string) => normalizeSearchQuery(name).replace(/\s+/gu, " ");
  if (normalizedQuery === normalizeName(model.name) || normalizedQuery === normalizeName(model.shortName ?? "")) return EXACT_NAME_SCORE;

  const fields = [
    normalizeSearchQuery(model.name),
    ...(model.shortName ? [normalizeSearchQuery(model.shortName)] : []),
    ...(model.subProvider ? [normalizeSearchQuery(model.subProvider)] : []),
    normalizeSearchQuery(model.driver),
    normalizeSearchQuery(model.providerDisplayName),
    ...(model.accountLabel ? [normalizeSearchQuery(model.accountLabel)] : []),
    ...(model.accountEmail ? [normalizeSearchQuery(model.accountEmail)] : []),
    ...(model.instanceId ? [normalizeSearchQuery(model.instanceId)] : []),
  ];
  let score = 0;
  for (const token of tokens) {
    const tokenScores = fields.flatMap((field, index) => {
      const fieldScore = scoreQueryMatch(field, token, index * 10);
      return fieldScore === null ? [] : [fieldScore];
    });
    if (tokenScores.length === 0) return null;
    score += Math.min(...tokenScores);
  }
  return model.isFavorite ? score - FAVORITE_SCORE_BOOST : score;
}

export function rankModelPickerSearch<T>(items: ReadonlyArray<T>, query: string, toSearchable: (item: T) => ModelPickerSearchableModel): T[] {
  const ranked: { item: T; score: number; isFavorite: boolean; order: number }[] = [];
  items.forEach((item, order) => {
    const searchable = toSearchable(item);
    const score = scoreModelPickerSearch(searchable, query);
    if (score !== null) ranked.push({ item, score, isFavorite: searchable.isFavorite === true, order });
  });
  return ranked.toSorted((a, b) => a.score - b.score || Number(b.isFavorite) - Number(a.isFavorite) || a.order - b.order).map((entry) => entry.item);
}

// ---------- provider availability & account disambiguation ----------

export type ProviderAvailability = "ready" | "sign-in" | "unavailable" | "disabled";

const SIGN_IN_AUTH_STATUSES = new Set(["unauthenticated", "expired", "signed_out", "signed-out", "missing"]);

export function providerAvailability(provider: Pick<Provider, "enabled" | "status" | "auth">): ProviderAvailability {
  const status = provider.status?.trim().toLowerCase() ?? "";
  if (provider.enabled === false || status === "disabled") return "disabled";
  const authStatus = provider.auth?.status?.trim().toLowerCase() ?? "";
  if (SIGN_IN_AUTH_STATUSES.has(authStatus) || status === "unauthenticated") return "sign-in";
  if (status === "ready") return "ready";
  return "unavailable";
}

export function isProviderReady(provider: Pick<Provider, "enabled" | "status" | "auth">): boolean {
  return providerAvailability(provider) === "ready";
}

const AVAILABILITY_ORDER: Record<ProviderAvailability, number> = {
  ready: 0,
  "sign-in": 1,
  unavailable: 2,
  disabled: 3,
};

/**
 * Reconcile `allProviders` (full server list) with `providers` (ready subset) cleanly,
 * while staying safe when tests populate only `providers`.
 */
export function resolveAuthoritativeProviders(
  allProviders: readonly Provider[],
  readyProviders: readonly Provider[],
): Provider[] {
  if (allProviders.length === 0) return [...readyProviders];
  if (readyProviders.length === 0) return [...allProviders];
  const allIds = new Set(allProviders.map((provider) => provider.instanceId));
  if (!readyProviders.every((provider) => allIds.has(provider.instanceId))) {
    return [...readyProviders];
  }
  const readyById = new Map(readyProviders.map((provider) => [provider.instanceId, provider]));
  return allProviders.map((provider) => readyById.get(provider.instanceId) ?? provider);
}

/**
 * Providers visible in the model picker: all enabled accounts (ready + sign-in/unavailable) plus
 * a disabled account if it is the current selection so selection IDs are never silently dropped.
 * Ready accounts appear first while keeping T3's order within each availability tier.
 */
export function resolvePickerProviders(
  allProviders: readonly Provider[],
  readyProviders: readonly Provider[],
  selectedInstanceId?: string | null,
): Provider[] {
  const authoritative = resolveAuthoritativeProviders(allProviders, readyProviders);
  const hasEnabled = authoritative.some((provider) => providerAvailability(provider) !== "disabled");
  const visible = hasEnabled
    ? authoritative.filter(
        (provider) => providerAvailability(provider) !== "disabled" || provider.instanceId === selectedInstanceId,
      )
    : authoritative;
  return visible
    .map((provider, index) => ({ provider, index, rank: AVAILABILITY_ORDER[providerAvailability(provider)] }))
    .toSorted((a, b) => a.rank - b.rank || a.index - b.index)
    .map((entry) => entry.provider);
}

export type ProviderAccountMeta = {
  instanceId: string;
  driver: string;
  displayName: string;
  /** Distinct label for tabs and headers (disambiguates duplicate display names). */
  tabLabel: string;
  /** Compact disambiguator badge for triggers and same-model rows. */
  badgeLabel: string;
  /** Secondary account identity line (email / plan label, deduplicated against tabLabel). */
  identityDetail: string | null;
  /** 1-2 character monogram for narrow icon-only rails when sibling accounts share a driver. */
  shortMark: string;
  /** True when more than one provider shares this driver. */
  hasSiblingAccounts: boolean;
  availability: ProviderAvailability;
};

function formatAuthType(raw: string | undefined): string | null {
  const value = raw?.trim();
  if (!value) return null;
  const normalized = value.toLowerCase();
  if (normalized === "apikey" || normalized === "api_key" || normalized === "api-key") return "API key";
  if (normalized === "oauth") return "OAuth";
  return value;
}

function extractDisplayQualifier(displayName: string, siblings: readonly Provider[]): string | null {
  const trimmed = displayName.trim();
  const paren = /\(([^()]+)\)\s*$/.exec(trimmed);
  if (paren?.[1]?.trim()) return paren[1].trim();
  const sep = /\s*[-–—:·]\s*([^-–—:·]+)$/.exec(trimmed);
  if (sep?.[1]?.trim()) return sep[1].trim();
  if (siblings.length > 1) {
    const words = trimmed.split(/\s+/u);
    if (words.length >= 2) {
      const prefix = `${words[0].toLowerCase()} `;
      if (siblings.every((sibling) => sibling.displayName.trim().toLowerCase().startsWith(prefix))) {
        const rest = words.slice(1).join(" ").trim();
        if (rest) return rest;
      }
    }
  }
  return null;
}

function monogramFrom(label: string, preferTwoChars: boolean): string {
  const cleaned = label.trim();
  if (!cleaned) return "?";
  const words = cleaned
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim()
    .split(/\s+/u)
    .filter(Boolean);
  if (words.length === 0) return Array.from(cleaned)[0]?.toUpperCase() ?? "?";
  if (!preferTwoChars) return Array.from(words[0])[0]?.toUpperCase() ?? "?";
  if (words.length >= 2) {
    return `${Array.from(words[0])[0] ?? ""}${Array.from(words[1])[0] ?? ""}`.toUpperCase();
  }
  return Array.from(words[0]).slice(0, 2).join("").toUpperCase();
}

function emailMarkSeed(email: string, siblingEmails: readonly string[]): string {
  const at = email.indexOf("@");
  if (at <= 0) return email;
  const local = email.slice(0, at);
  const domain = email.slice(at + 1);
  const localMatchesOther = siblingEmails.some(
    (other) => other !== email && other.toLowerCase().startsWith(`${local.toLowerCase()}@`),
  );
  return localMatchesOther && domain ? domain : local;
}

function groupBy<T>(values: readonly T[], key: (value: T) => string): Map<string, T[]> {
  const groups = new Map<string, T[]>();
  for (const value of values) groups.set(key(value), [...(groups.get(key(value)) ?? []), value]);
  return groups;
}

/**
 * Compute distinct, concise account labels for every provider so same-driver and same-model
 * accounts remain unmistakable on phones and desktop without adding noise to single-account setups.
 */
export function buildProviderAccountMeta(providers: readonly Provider[]): Map<string, ProviderAccountMeta> {
  const nameOf = (provider: Provider) => provider.displayName.trim() || provider.instanceId;
  const byDriver = groupBy(providers, (provider) => provider.driver);
  const byDisplayName = groupBy(providers, (provider) => nameOf(provider).toLowerCase());

  const entries = providers.map((provider) => {
    const baseName = nameOf(provider);
    const email = provider.auth?.email?.trim() || null;
    const authLabel = provider.auth?.label?.trim() || null;
    const driverSiblings = byDriver.get(provider.driver) ?? [provider];
    const hasSiblingAccounts = driverSiblings.length > 1;
    const nameSiblings = byDisplayName.get(baseName.toLowerCase()) ?? [provider];

    let tabLabel = baseName;
    let badgeLabel = baseName;

    if (nameSiblings.length > 1) {
      // The first identity detail no same-named sibling shares tells them apart.
      const others = nameSiblings.filter((other) => other.instanceId !== provider.instanceId);
      const unique = (value: string | null, of: (other: Provider) => string) =>
        value && !others.some((other) => of(other).toLowerCase() === value.toLowerCase()) ? value : null;
      const emailOf = (other: Provider) => other.auth?.email?.trim() ?? "";
      const labelOf = (other: Provider) => other.auth?.label?.trim() ?? "";
      const discriminator = unique(email, emailOf)
        ?? unique(email && authLabel ? `${email} · ${authLabel}` : null, (other) => `${emailOf(other)} · ${labelOf(other)}`)
        ?? unique(authLabel, labelOf)
        ?? unique(formatAuthType(provider.auth?.type), (other) => formatAuthType(other.auth?.type) ?? "")
        ?? provider.instanceId;
      tabLabel = `${baseName} · ${discriminator}`;
      badgeLabel = discriminator;
    } else if (hasSiblingAccounts) {
      const extracted = extractDisplayQualifier(baseName, driverSiblings);
      const collision = extracted && driverSiblings.some(
        (other) => other.instanceId !== provider.instanceId
          && extractDisplayQualifier(nameOf(other), driverSiblings)?.toLowerCase() === extracted.toLowerCase(),
      );
      if (extracted && !collision) badgeLabel = extracted;
    }

    const tabLower = tabLabel.toLowerCase();
    const detailParts: string[] = [];
    if (email && !tabLower.includes(email.toLowerCase())) detailParts.push(email);
    if (authLabel && !tabLower.includes(authLabel.toLowerCase()) && !detailParts.some((part) => part.toLowerCase() === authLabel.toLowerCase())) {
      detailParts.push(authLabel);
    }

    const siblingEmails = driverSiblings.map((other) => other.auth?.email?.trim()).filter((value): value is string => Boolean(value));
    const markSeed = badgeLabel.includes("@") ? emailMarkSeed(badgeLabel, siblingEmails) : badgeLabel;
    const meta: ProviderAccountMeta = {
      instanceId: provider.instanceId,
      driver: provider.driver,
      displayName: baseName,
      tabLabel,
      badgeLabel,
      identityDetail: detailParts.length > 0 ? detailParts.join(" · ") : null,
      shortMark: monogramFrom(markSeed, false),
      hasSiblingAccounts,
      availability: providerAvailability(provider),
    };
    return { meta, markSeed };
  });

  // Sibling accounts whose 1-char monograms collide on the narrow rail get 2 characters.
  const markCounts = new Map<string, number>();
  for (const { meta } of entries) markCounts.set(`${meta.driver}\n${meta.shortMark}`, (markCounts.get(`${meta.driver}\n${meta.shortMark}`) ?? 0) + 1);
  for (const { meta, markSeed } of entries) {
    if ((markCounts.get(`${meta.driver}\n${meta.shortMark}`) ?? 0) > 1) meta.shortMark = monogramFrom(markSeed, true);
  }
  return new Map(entries.map(({ meta }) => [meta.instanceId, meta]));
}

/** `slug:` and `name:` keys of models more than one owner offers. */
export type AmbiguousModelIndex = ReadonlySet<string>;

function modelKeys(model: ProviderModel): string[] {
  const name = getDisplayModelName(model).trim().toLowerCase();
  return name ? [`slug:${model.slug}`, `name:${name}`] : [`slug:${model.slug}`];
}

/** The models (by slug or display name) that more than one owner in `entries` offers. */
export function ambiguousModelKeys(entries: Iterable<readonly [owner: string, model: ProviderModel]>): AmbiguousModelIndex {
  const owners = new Map<string, Set<string>>();
  for (const [owner, model] of entries) {
    for (const key of modelKeys(model)) owners.set(key, (owners.get(key) ?? new Set<string>()).add(owner));
  }
  return new Set([...owners].filter(([, ids]) => ids.size > 1).map(([key]) => key));
}

/** Identify model slugs or display names offered by more than one provider account. */
export function findAmbiguousModels(
  providers: readonly Provider[],
  preferences: ProviderModelPreferences = {},
): AmbiguousModelIndex {
  return ambiguousModelKeys(providers.flatMap((provider) =>
    applyModelPreferences(provider.models, preferences[provider.instanceId]).map((model) => [provider.instanceId, model] as const)));
}

export function isAmbiguousModel(model: ProviderModel, index: AmbiguousModelIndex): boolean {
  return modelKeys(model).some((key) => index.has(key));
}

export function needsAccountDisambiguation(
  meta: ProviderAccountMeta | undefined,
  model: ProviderModel | undefined,
  ambiguousModels: AmbiguousModelIndex,
): boolean {
  return Boolean(meta?.hasSiblingAccounts || (model && isAmbiguousModel(model, ambiguousModels)));
}

// ---------- quota remaining & reset summaries (truthful, never fabricated) ----------

export type AccountQuotaWindowSummary = {
  id: string;
  label: string;
  kind: ProviderWindowKind;
  usedPercent: number;
  remainingPercent: number;
  isSubOnePercent: boolean;
  fillPercent: number;
  level: QuotaLevel;
  stale: boolean;
  resetsAt: string | null;
  resetMs: number | null;
  warning: boolean;
  exhausted: boolean;
};

export type AccountQuotaSummary = {
  instanceId: string;
  primary: AccountQuotaWindowSummary;
  windows: AccountQuotaWindowSummary[];
  checkedAt: string | null;
};

const WINDOW_KIND_URGENCY: Record<ProviderWindowKind, number> = {
  session: 0,
  daily: 1,
  weekly: 2,
  monthly: 3,
  other: 4,
};

function summarizeWindow(win: ProviderLimitWindow, now: number): AccountQuotaWindowSummary | null {
  const description = describeQuotaWindow(win, now);
  if (!description) return null;
  const resetTimestamp = win.resetsAt ? Date.parse(win.resetsAt) : Number.NaN;
  return {
    id: win.id,
    label: win.label,
    kind: win.kind,
    usedPercent: win.usedPercent,
    remainingPercent: description.remainingPercent,
    isSubOnePercent: description.isSubOnePercent,
    fillPercent: description.fillPercent,
    level: description.level,
    stale: description.stale,
    resetsAt: Number.isFinite(resetTimestamp) ? win.resetsAt : null,
    resetMs: description.resetMs,
    warning: !description.stale && description.level === "low",
    exhausted: description.exhausted,
  };
}

/**
 * Summarize a provider account's real quota windows into remaining % and reset countdowns.
 * `primary` is the account's lowest-remaining window (live windows first), so the tab pill and
 * the compact strip always explain the same window. Returns `null` when limits are unavailable
 * or empty — never fabricates a quota.
 */
export function summarizeAccountQuota(
  limit: ParsedProviderLimit | null | undefined,
  now = Date.now(),
): AccountQuotaSummary | null {
  if (!limit || limit.unavailable || !Array.isArray(limit.windows) || limit.windows.length === 0) return null;
  const entries = limit.windows.flatMap((win) => {
    const summary = summarizeWindow(win, now);
    return summary ? [{ win, summary }] : [];
  });
  if (entries.length === 0) return null;

  const ordered = entries.map((entry) => entry.summary).toSorted(
    (a, b) => WINDOW_KIND_URGENCY[a.kind] - WINDOW_KIND_URGENCY[b.kind] || b.usedPercent - a.usedPercent,
  );
  const first = ordered[0];
  if (!first) return null;
  const lowest = lowestRemainingWindow(limit, now);
  const primary = (lowest && entries.find((entry) => entry.win === lowest.window)?.summary) || first;

  return {
    instanceId: limit.id,
    primary,
    windows: [primary, ...ordered.filter((win) => win !== primary)],
    checkedAt: limit.checkedAt ?? null,
  };
}

/**
 * Index quota summaries strictly by exact provider `instanceId` so accounts on the same
 * driver never inherit or cross-contaminate another account's quota.
 */
export function buildAccountQuotaMap(
  limits: readonly ParsedProviderLimit[] | null | undefined,
  now = Date.now(),
): Map<string, AccountQuotaSummary> {
  const map = new Map<string, AccountQuotaSummary>();
  if (!limits) return map;
  for (const limit of limits) {
    const summary = summarizeAccountQuota(limit, now);
    if (summary) map.set(limit.id, summary);
  }
  return map;
}
