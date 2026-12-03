import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

let root: string;
let previous: string | undefined;
const uid = 'knowledge-access-user';
const now = '2026-11-10T00:00:00Z';

beforeEach(() => {
  vi.resetModules();
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'cogseed-knowledge-access-'));
  previous = process.env.COGSEED_WORKSPACE_ROOT;
  process.env.COGSEED_WORKSPACE_ROOT = root;
});

afterEach(() => {
  if (previous === undefined) delete process.env.COGSEED_WORKSPACE_ROOT;
  else process.env.COGSEED_WORKSPACE_ROOT = previous;
  fs.rmSync(root, { recursive: true, force: true });
});

function seedOwnerOnlyStore() {
  const store = {
    schemaVersion: 1, objects: {}, homes: [], appliedDeltas: {}, appliedOrder: [], updatedAt: now,
    compatibility: {
      mode: 'unified', revision: 1, migratedAt: now, pendingProjection: false,
      records: { 'ability-assets': {}, candidates: {} }, po: { groups: [], trash: [] }, assetAliases: {},
    },
    ontology: {
      schemaVersion: 1, ownerId: uid, revision: 1,
      records: {
        mod: { id: 'mod', kind: 'module', version: 1, status: 'active', access: 'owner_only', createdAt: now, updatedAt: now, source: { kind: 'legacy', label: 'seed' }, name: '私密', description: '', scope: { kind: 'personal' } },
        rule: { id: 'rule', kind: 'rule', moduleId: 'mod', version: 1, status: 'active', access: 'task', createdAt: now, updatedAt: now, source: { kind: 'legacy', label: 'seed' }, name: '私密规则', requirement: 'PRIVATE_MARKER', strength: 'required', condition: null, effect: { kind: 'note' }, exception: '' },
      },
      history: [], receipts: {},
    },
  };
  const dir = path.join(root, uid, 'cloud', 'cognition');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'cognition-store.json'), JSON.stringify(store));
}

describe('owner_only knowledge runtime boundary', () => {
  it('blocks owner_only records from explicit and automatic task reads', async () => {
    seedOwnerOnlyStore();
    const { readKnowledgeRecord } = await import('../../../../src/main/features/cognition/knowledge-service');
    const { evaluateAssetRuntimeEligibility } = await import('../../../../src/main/features/cognition/runtime-eligibility');
    const { filterRecallAssetsForAgentRead } = await import('../../../../src/main/features/recall/prompt-injection');
    const row = await readKnowledgeRecord(uid, 'rule');
    expect(row.access).toBe('owner_only');
    const explicit = evaluateAssetRuntimeEligibility(row, { operation: 'explicit_use' });
    expect(explicit.accessAllowed).toBe(false);
    expect(explicit.reasons).toContain('owner_only');
    expect(await filterRecallAssetsForAgentRead(uid, [row], {})).toEqual([]);
  });
});