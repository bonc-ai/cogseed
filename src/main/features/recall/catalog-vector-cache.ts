/** Local, rebuildable embeddings for catalog retrieval. No asset text is stored here. */
import { createHash } from 'node:crypto';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';

import { createLogger } from '../../logger';
import { userLocalCacheDir } from '../../paths';
import { safeId, writeJson } from '../../storage';
import { fileEditLock } from '../../util/locks';
import { isOntologyMdRefId } from '../cognition/ontology-md/ref-id';
import { embedForDedup } from './similarity';

const log = createLogger('recall.catalog-vectors');
const EMBED_CONCURRENCY = 4;
const WARM_BATCH = 32;

export interface CatalogVectorOptions {
  waitForMissing?: boolean;
  signal?: AbortSignal;
}

const CACHE_VERSION = 1;
// The KB embedding model is fixed by the app. Bump this when its model or the
// catalog profile recipe changes, so vectors from different spaces never mix.
const MODEL_TAG = 'kb-embedding:catalog-profile-v3-full-content';
const MAX_MEMORY_USERS = 4;

interface CachedVector { hash: string; vector: number[] }
interface VectorFile {
  version: number;
  modelTag: string;
  entries: Record<string, CachedVector>;
  // Separate tables prevent a valid legacy ID from shadowing a projected key.
  ontology: Record<string, CachedVector>;
}

const memory = new Map<string, VectorFile>();

function cacheFile(userId: string): string {
  if (!safeId(userId)) throw new Error('invalid catalog vector owner');
  return path.join(userLocalCacheDir(userId), 'recall', 'catalog-vectors.json');
}

function contentHash(text: string): string {
  return createHash('sha256').update(text).digest('hex');
}

function cacheKey(id: string) {
  if (isOntologyMdRefId(id)) return { table: 'ontology' as const, key: 'ontology_v1_' + contentHash(id) };
  if (safeId(id)) return { table: 'entries' as const, key: id };
}

interface WarmItem {
  table: 'entries' | 'ontology';
  key: string;
  hash: string;
  text: string;
}

function validVector(value: unknown): value is number[] {
  return Array.isArray(value) && value.length > 0
    && value.some(item => item !== 0) && value.every((item) => typeof item === 'number' && Number.isFinite(item));
}

async function load(userId: string): Promise<VectorFile> {
  const cached = memory.get(userId);
  if (cached) return cached;
  let parsed: unknown;
  try {
    parsed = JSON.parse(await fs.readFile(cacheFile(userId), 'utf8')) as unknown;
  } catch {
    parsed = null;
  }
  const source = parsed && typeof parsed === 'object' ? parsed as Partial<VectorFile> : null;
  // A concurrent reader may already have published the shared writable cache.
  const current = memory.get(userId);
  if (current) return current;
  const entries: Record<string, CachedVector> = Object.create(null);
  const ontology: Record<string, CachedVector> = Object.create(null);
  if (source?.version === CACHE_VERSION && source.modelTag === MODEL_TAG && source.entries) {
    for (const [id, row] of Object.entries(source.entries)) {
      if (safeId(id) && typeof row?.hash === 'string' && validVector(row.vector)) entries[id] = row;
    }
    for (const [key, row] of Object.entries(source.ontology ?? {})) {
      if (/^ontology_v1_[a-f0-9]{64}$/.test(key) && typeof row?.hash === 'string' && validVector(row.vector)) ontology[key] = row;
    }
  }
  const result: VectorFile = { version: CACHE_VERSION, modelTag: MODEL_TAG, entries, ontology };
  memory.set(userId, result);
  if (memory.size > MAX_MEMORY_USERS) memory.delete(memory.keys().next().value!);
  return result;
}

/** Return query and asset vectors. A missing embedder degrades to lexical retrieval.
 * Asset vectors are warmed in the background with bounded concurrency so prompt
 * assembly never waits for a full-library embedding pass; an unwarmed asset
 * simply has no semantic channel until a later turn. */
export async function catalogVectors(
  userId: string,
  queryText: string,
  assets: readonly { id: string; text: string }[],
  options: CatalogVectorOptions = {},
): Promise<{ query: number[] | null; byId: Map<string, number[]> }> {
  const { signal } = options;
  const empty = { query: null, byId: new Map<string, number[]>() };
  if (!assets.length || signal?.aborted) return empty;
  const query = await embedForDedup(userId, queryText, signal);
  if (!validVector(query) || signal?.aborted) return empty;
  const cache = await load(userId);
  const byId = new Map<string, number[]>();
  const missing: Array<WarmItem & { id: string }> = [];
  for (const asset of assets) {
    const projected = cacheKey(asset.id);
    if (!projected) continue;
    const hash = contentHash(asset.text);
    const existing = cache[projected.table][projected.key];
    if (existing?.hash === hash && existing.vector.length === query.length) byId.set(asset.id, existing.vector);
    else missing.push({ ...projected, id: asset.id, text: asset.text, hash });
  }
  if (missing.length && !signal?.aborted) {
    // Explicit lookups advance a large corpus one bounded batch per query.
    // Default catalog builds retain their original background-only behavior.
    const items = options.waitForMissing ? missing.slice(0, WARM_BATCH) : missing;
    const work = scheduleEmbeddings(userId, query.length, items, signal);
    if (options.waitForMissing && missing.length <= WARM_BATCH) {
      await work;
      if (signal?.aborted) return empty;
      const ready = await load(userId);
      for (const item of items) {
        const entry = ready[item.table][item.key];
        if (entry?.hash === item.hash && entry.vector.length === query.length) byId.set(item.id, entry.vector);
      }
    }
  }
  return { query, byId };
}

const background = new Map<string, Promise<void>>();

async function mapWithConcurrency<T>(items: readonly T[], worker: (item: T) => Promise<void>): Promise<void> {
  let next = 0;
  const lanes = Array.from({ length: Math.min(EMBED_CONCURRENCY, items.length) }, async () => {
    while (next < items.length) await worker(items[next++]);
  });
  await Promise.all(lanes);
}

async function embedMissing(userId: string, dimensions: number, items: readonly WarmItem[], signal?: AbortSignal): Promise<void> {
  const cache = await load(userId);
  const pending = new Map<string, Promise<number[] | null>>();
  let changed = false;
  await mapWithConcurrency(items, async (item) => {
    if (signal?.aborted) return;
    const existing = cache[item.table][item.key];
    if (existing?.hash === item.hash && existing.vector.length === dimensions) return;
    let embedding = pending.get(item.hash);
    if (!embedding) {
      embedding = embedForDedup(userId, item.text, signal);
      pending.set(item.hash, embedding);
    }
    const vector = await embedding;
    if (signal?.aborted || !validVector(vector) || vector.length !== dimensions) return;
    cache[item.table][item.key] = { hash: item.hash, vector };
    changed = true;
  });
  if (!changed) return;
  const file = cacheFile(userId);
  await fileEditLock(file).runExclusive(() => writeJson(file, cache));
}

function scheduleEmbeddings(userId: string, dimensions: number, items: readonly WarmItem[], signal?: AbortSignal): Promise<void> {
  const previous = background.get(userId) || Promise.resolve();
  const work = previous
    .then(() => embedMissing(userId, dimensions, items, signal))
    .catch(() => log.warn('catalog vector prewarm degraded', { count: items.length }))
    .finally(() => { if (background.get(userId) === work) background.delete(userId); });
  background.set(userId, work);
  return work;
}

/** Await queued prewarm work; the only caller is a test that asserts the
 * background contract instead of the prompt-latency contract. */
export async function drainCatalogEmbeddingsForTest(userId?: string): Promise<void> {
  for (;;) {
    const pending = [...background.entries()].filter(([owner]) => !userId || owner === userId).map(([, work]) => work);
    if (!pending.length) return;
    await Promise.allSettled(pending);
  }
}

/** Run only from the full catalog build, never from a filtered search page. */
export async function pruneCatalogVectors(userId: string, activeIds: ReadonlySet<string>,
  table: 'entries' | 'ontology' = 'entries'): Promise<void> {
  const cache = await load(userId);
  let changed = false;
  const active = new Set([...activeIds].map(cacheKey).filter(item => item?.table === table).map(item => item.key));
  for (const key of Object.keys(cache[table])) {
    if (!active.has(key)) { delete cache[table][key]; changed = true; }
  }
  if (changed) {
    const file = cacheFile(userId);
    await fileEditLock(file).runExclusive(() => writeJson(file, cache));
  }
}

export function resetCatalogVectorCacheForTest(): void { memory.clear(); }
