// A stored time as epoch milliseconds (#349, 2026-12-01): one helper
// for the app and the functions, in place of a copy in each file that
// read one. Firestore hands back a Timestamp, and the only stored
// value with a `toMillis` method is a Timestamp, so this needs no
// Firebase import.

/**
 * `v.toMillis()` when `v` has a `toMillis` method (a Firestore
 * Timestamp, the web SDK's or the Admin SDK's), else undefined: a
 * missing field, a pending server time read as null, or anything else.
 */
export function millisOf(v: unknown): number | undefined {
  const at = v as { toMillis?: unknown } | null | undefined;
  return typeof at?.toMillis === 'function' ? (at as { toMillis(): number }).toMillis() : undefined;
}
