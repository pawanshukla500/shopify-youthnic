/**
 * Read-through cache for the heavy reports. Requests that arrive together share one
 * build, and any database write (see prisma.ts) drops every entry, so a request made
 * after a write never gets a result built before it. Requests already waiting on a
 * build get that build. ttlMs bounds values that move with the clock, such as overdue hours.
 *
 * shortcut: per process. With more than one app instance, move invalidation to the database.
 */
const entries = new Map<string, { expiresAt: number; value: Promise<unknown> }>();
const MAX_ENTRIES = 50; // search text is part of some keys

export function clearDataCache(): void {
  entries.clear();
}

export function cached<T>(key: string, ttlMs: number, build: () => Promise<T>, fresh = false): Promise<T> {
  const hit = entries.get(key);
  if (hit && !fresh && Date.now() < hit.expiresAt) return hit.value as Promise<T>;
  entries.delete(key);
  if (entries.size >= MAX_ENTRIES) entries.delete(entries.keys().next().value!);
  // Never expires while it is still being built.
  const entry = { expiresAt: Infinity, value: build() };
  entries.set(key, entry);
  entry.value.then(
    () => { entry.expiresAt = Date.now() + ttlMs; },
    () => { if (entries.get(key) === entry) entries.delete(key); },
  );
  return entry.value;
}
