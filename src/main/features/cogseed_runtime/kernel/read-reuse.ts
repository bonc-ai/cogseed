/**
 * Run-scoped read formatting reuse (D08/WP7). File tools always read for real
 * first and use that readRange's text sourceHash. No version, no lookup/store.
 * Values are neutral numbered text, never freshness or metadata wrappers.
 */
export interface ReadReuseKey {
  userId: string;
  scopeHash: string;
  tool: string;
  path: string;
  /** Content version observed with the body (readRange sourceHash for files). */
  version: string;
  range?: string;
}
export interface ReadReuseEntry { key: string; bytes: number; value: string }
export interface ReadReuseStats { hits: number; misses: number; entries: number; bytes: number }

const MAX_ENTRIES = 64;
const MAX_BYTES = 2 * 1024 * 1024;

function keyOf(input: ReadReuseKey): string | null {
  if (!input.userId || !input.scopeHash || !input.tool || !input.path || !input.version) return null;
  return [input.userId, input.scopeHash, input.tool, input.path, input.version, input.range ?? ''].join('\u0000');
}

export function createReadReuseCache() {
  const entries = new Map<string, ReadReuseEntry>();
  let bytes = 0;
  let hits = 0;
  let misses = 0;
  const evict = (): void => {
    while (entries.size > MAX_ENTRIES || bytes > MAX_BYTES) {
      const oldest = entries.keys().next().value as string | undefined;
      if (oldest === undefined) break;
      bytes -= entries.get(oldest)?.bytes ?? 0;
      entries.delete(oldest);
    }
  };
  return {
    lookup(input: ReadReuseKey): string | undefined {
      const key = keyOf(input);
      if (!key) { misses += 1; return undefined; }
      const entry = entries.get(key);
      if (!entry) { misses += 1; return undefined; }
      hits += 1;
      // LRU: refresh insertion order.
      entries.delete(key);
      entries.set(key, entry);
      return entry.value;
    },
    store(input: ReadReuseKey, value: string): void {
      const key = keyOf(input);
      if (!key || !value) return;
      const size = Buffer.byteLength(value, 'utf8');
      if (size > MAX_BYTES) return;
      if (entries.has(key)) bytes -= entries.get(key)!.bytes;
      entries.set(key, { key, bytes: size, value });
      bytes += size;
      evict();
    },
    /** Invalidate one path regardless of version (write/shell/skill barrier). */
    invalidatePath(input: { userId: string; scopeHash: string; path: string }): void {
      for (const [key, entry] of entries) {
        const parts = key.split('\u0000');
        if (parts[0] === input.userId && parts[1] === input.scopeHash && parts[3] === input.path) {
          bytes -= entry.bytes;
          entries.delete(key);
        }
      }
    },
    /** Unknown side effects invalidate the whole run scope. */
    invalidateScope(input: { userId: string; scopeHash: string }): void {
      for (const [key, entry] of entries) {
        const parts = key.split('\u0000');
        if (parts[0] === input.userId && parts[1] === input.scopeHash) {
          bytes -= entry.bytes;
          entries.delete(key);
        }
      }
    },
    stats(): ReadReuseStats { return { hits, misses, entries: entries.size, bytes }; },
    reset(): void { entries.clear(); bytes = 0; hits = 0; misses = 0; },
  };
}
