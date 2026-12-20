/**
 * Plain-data structural equality for transcript entries so unchanged rows keep their
 * object identity across rebuilds and memoized chat rows skip re-rendering while the
 * latest assistant message streams.
 */

export function sameValue(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true;
  if (typeof a !== "object" || typeof b !== "object" || a === null || b === null) return false;
  if (Array.isArray(a)) {
    return Array.isArray(b) && a.length === b.length && a.every((value, index) => sameValue(value, b[index]));
  }
  if (Array.isArray(b) || Object.getPrototypeOf(a) !== Object.prototype || Object.getPrototypeOf(b) !== Object.prototype) {
    return false;
  }
  const keys = Object.keys(a);
  if (keys.length !== Object.keys(b).length) return false;
  return keys.every((key) => Object.hasOwn(b, key) && sameValue((a as Record<string, unknown>)[key], (b as Record<string, unknown>)[key]));
}

export function sameEntry<T extends { id: string; kind: string }>(a: T, b: T): boolean {
  return a === b || (a.id === b.id && a.kind === b.kind && sameValue(a, b));
}

/**
 * Rebuilt entries that equal the previous build's entry of the same id keep the previous object,
 * so rows memoized on their entry skip re-rendering when only another message changed. Returns
 * the previous array itself when nothing changed at all.
 */
export function stableEntries<T extends { id: string; kind: string }>(previous: readonly T[], next: T[]): T[] {
  if (!previous.length) return next;
  const byId = new Map(previous.map((entry) => [entry.id, entry]));
  let same = previous.length === next.length;
  const out = next.map((entry, index) => {
    const old = byId.get(entry.id);
    const kept = old && sameEntry(old, entry) ? old : entry;
    if (kept !== previous[index]) same = false;
    return kept;
  });
  return same ? (previous as T[]) : out;
}
