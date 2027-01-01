import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

const embeds = vi.hoisted(() => ({ texts: [] as string[], gates: new Map<string, Promise<void>>() }));
vi.mock('../../../../src/main/features/cognition/similarity', () => ({
  embedForDedup: async (_userId: string, text: string) => {
    embeds.texts.push(text);
    const gate = embeds.gates.get(text);
    if (gate) await gate;
    return [text.length, text.charCodeAt(0) || 0];
  },
}));

let root: string;
let previous: string | undefined;

beforeEach(() => {
  vi.resetModules();
  embeds.texts = [];
  embeds.gates.clear();
  previous = process.env.COGSEED_WORKSPACE_ROOT;
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'cogseed-catalog-vectors-'));
  process.env.COGSEED_WORKSPACE_ROOT = root;
});

afterEach(() => {
  if (previous === undefined) delete process.env.COGSEED_WORKSPACE_ROOT;
  else process.env.COGSEED_WORKSPACE_ROOT = previous;
  fs.rmSync(root, { recursive: true, force: true });
});

describe('catalog vector cache', () => {
  it('keeps canonical IDs across restart, same-title documents, owner boundaries and namespaced pruning', async () => {
    const cache = await import('../../../../src/main/features/cognition/catalog-vector-cache');
    const rows = [{ id: 'md-entity:alpha:周报:联系人', text: '共同内容' },
      { id: 'md-entity:beta:周报:联系人', text: '共同内容' },
      { id: 'md-rule:alpha:例外', text: '审批规则' },
      { id: 'unknown:alpha:周报', text: 'unsupported' }, { id: 'md-entity:alpha:../unsafe', text: 'unsupported' }];
    const lookup = (user = 'owner') => cache.catalogVectors(user, 'query', rows, { waitForMissing: true });
    const [one, two] = await Promise.all([lookup(), lookup()]);
    expect([...one.byId.keys()]).toEqual(rows.slice(0, 3).map(row => row.id));
    expect(one.byId).toEqual(two.byId);
    expect(embeds.texts.filter(text => text === '共同内容')).toHaveLength(1);
    expect(embeds.texts).not.toContain('unsupported');
    const file = path.join(root, 'owner', 'local', 'cache', 'recall', 'catalog-vectors.json');
    const raw = fs.readFileSync(file, 'utf8');
    expect(raw).not.toMatch(/共同内容|联系人|md-entity/);
    const keys = Object.keys(JSON.parse(raw).ontology);
    expect(keys).toHaveLength(3);
    expect(keys.every(key => /^ontology_v1_[a-f0-9]{64}$/.test(key))).toBe(true);
    await cache.catalogVectors('owner', 'other', [{ id: keys[0], text: 'legacy' }], { waitForMissing: true });
    await cache.pruneCatalogVectors('owner', new Set());
    cache.resetCatalogVectorCacheForTest();
    expect((await lookup()).byId).toEqual(one.byId);
    expect(embeds.texts.filter(text => text === '共同内容')).toHaveLength(1);
    await lookup('other');
    expect(embeds.texts.filter(text => text === '共同内容')).toHaveLength(2);
    rows[0].text = 'revised';
    const updated = (await lookup()).byId;
    expect(updated.get(rows[0].id)).not.toEqual(one.byId.get(rows[0].id));
    expect(updated.get(rows[1].id)).toEqual(one.byId.get(rows[1].id));
    await cache.pruneCatalogVectors('owner', new Set([rows[0].id]), 'ontology');
    expect(Object.keys(JSON.parse(fs.readFileSync(file, 'utf8')).ontology)).toHaveLength(1);
  });

  it('limits explicit large corpus work to one bounded batch per request', async () => {
    const cache = await import('../../../../src/main/features/cognition/catalog-vector-cache');
    const assets = Array.from({ length: 70 }, (_, i) => ({ id: `md-rule:project:item-${i}`, text: 'profile-' + i }));
    const query = () => cache.catalogVectors('owner', 'current', assets, { waitForMissing: true });
    expect((await query()).byId.size).toBe(0);
    await cache.drainCatalogEmbeddingsForTest();
    expect(embeds.texts.filter(text => text.startsWith('profile-'))).toHaveLength(32);
    expect((await query()).byId.size).toBe(32);
    await cache.drainCatalogEmbeddingsForTest();
    expect((await query()).byId.size).toBe(70);
    expect(embeds.texts.filter(text => text.startsWith('profile-'))).toHaveLength(70);
  });

  it('six-node closure: invalidates a changed tail and keeps full task and boundary profiles in catalog lookup', async () => {
    const { catalogAssetProfile, catalogMatches } = await import('../../../../src/main/features/cognition/catalog-relevance');
    const cache = await import('../../../../src/main/features/cognition/catalog-vector-cache');
    const prefix = 'shared introduction '.repeat(160);
    const profile = catalogAssetProfile({ id: 'aa-long', title: 'Project guidance', statement: prefix + 'retain the last exception',
      applicableWhen: ['a', 'b', 'c', 'last applicable condition'], forbiddenWhen: ['x', 'y', 'last forbidden condition'] });
    expect(profile).toContain('last applicable condition'); expect(profile).toContain('last forbidden condition');
    await cache.catalogVectors('vectoruser', 'query', [{ id: 'aa-long', text: profile }]);
    await cache.drainCatalogEmbeddingsForTest();
    const changed = profile.replace('last exception', 'corrected final exception');
    await cache.catalogVectors('vectoruser', 'query', [{ id: 'aa-long', text: changed }]);
    await cache.drainCatalogEmbeddingsForTest();
    expect(embeds.texts).toContain(changed);
    const query = prefix + 'corrected final exception';
    await catalogMatches('vectoruser', query, [{ id: 'aa-long', title: 'Project guidance', statement: changed }]);
    expect(embeds.texts).toContain(query);
    await cache.drainCatalogEmbeddingsForTest();
  });
  it('reuses unchanged asset vectors, invalidates changed profiles, and prunes deleted assets', async () => {
    const cache = await import('../../../../src/main/features/cognition/catalog-vector-cache');
    const first = await cache.catalogVectors('vectoruser', 'query', [{ id: 'aa-one', text: 'first private profile' }]);
    expect(first.byId.size).toBe(0);
    await cache.drainCatalogEmbeddingsForTest();
    const second = await cache.catalogVectors('vectoruser', 'query', [{ id: 'aa-one', text: 'first private profile' }]);
    expect(second.byId.get('aa-one')).toEqual([21, 102]);
    expect(embeds.texts.filter((text) => text === 'first private profile')).toHaveLength(1);
    await cache.catalogVectors('vectoruser', 'query', [{ id: 'aa-one', text: 'changed private profile' }]);
    await cache.drainCatalogEmbeddingsForTest();
    expect(embeds.texts.filter((text) => text === 'changed private profile')).toHaveLength(1);
    const file = path.join(root, 'vectoruser', 'local', 'cache', 'recall', 'catalog-vectors.json');
    const persisted = fs.readFileSync(file, 'utf8');
    expect(persisted).not.toContain('private profile');
    expect(JSON.parse(persisted).entries['aa-one']).toBeTruthy();
    await cache.pruneCatalogVectors('vectoruser', new Set());
    expect(JSON.parse(fs.readFileSync(file, 'utf8')).entries['aa-one']).toBeUndefined();
  });
  it('returns cached hits without waiting for missing asset embeddings and persists them after the background drain', async () => {
    const cache = await import('../../../../src/main/features/cognition/catalog-vector-cache');
    let release!: () => void;
    embeds.gates.set('slow private profile', new Promise<void>((resolve) => { release = resolve; }));
    const outcome = await Promise.race([
      cache.catalogVectors('vectoruser', 'query', [{ id: 'aa-slow', text: 'slow private profile' }]).then(() => 'resolved'),
      new Promise<string>((resolve) => setTimeout(() => resolve('blocked'), 100)),
    ]);
    expect(outcome).toBe('resolved');
    release();
    await cache.drainCatalogEmbeddingsForTest();
    const warmed = await cache.catalogVectors('vectoruser', 'query', [{ id: 'aa-slow', text: 'slow private profile' }]);
    expect(warmed.byId.get('aa-slow')).toEqual([20, 115]);
    expect(embeds.texts.filter((text) => text === 'slow private profile')).toHaveLength(1);
  });
});
