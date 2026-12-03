import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

let tmpDir: string;
let previous: string | undefined;
const uid = 'knowledge-service-user';
const now = '2026-11-10T00:00:00Z';

beforeEach(() => {
  vi.resetModules();
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cogseed-knowledge-service-'));
  previous = process.env.COGSEED_WORKSPACE_ROOT;
  process.env.COGSEED_WORKSPACE_ROOT = tmpDir;
});

afterEach(() => {
  if (previous === undefined) delete process.env.COGSEED_WORKSPACE_ROOT;
  else process.env.COGSEED_WORKSPACE_ROOT = previous;
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

function seedStore() {
  const store = {
    schemaVersion: 1,
    objects: {},
    homes: [],
    appliedDeltas: {},
    appliedOrder: [],
    updatedAt: now,
    compatibility: {
      mode: 'unified', revision: 1, migratedAt: now, pendingProjection: false,
      records: { 'ability-assets': {}, candidates: {} },
      po: { groups: [], trash: [] },
      assetAliases: {
        'aa-rule-1': {
          schemaVersion: 2, ownerId: uid, id: 'aa-rule-1', type: 'rule', title: '旧标题', scope: 'general',
          status: 'active', version: '11', activeVersion: '11', createdAt: now, updatedAt: now,
          recordId: 'rule-1', candidateId: 'candidate-1', reviewDecisionId: 'rd_candidate-1', evidenceRefs: [],
          ontologyRefs: [{ groupId: 'mod-personal', moduleId: 'mod-personal', recordId: 'rule-1', versionPolicy: 'current' }],
        },
        'aa-rule-corrected': {
          schemaVersion: 2, ownerId: uid, id: 'aa-rule-corrected', type: 'rule', title: '旧纠正标题', scope: 'general',
          status: 'active', version: '4', activeVersion: '4', createdAt: now, updatedAt: now,
          recordId: 'rule-corrected', candidateId: 'candidate-2', reviewDecisionId: 'rd_candidate-2', evidenceRefs: [],
          ontologyRefs: [{ groupId: 'mod-personal', moduleId: 'mod-personal', recordId: 'rule-corrected', versionPolicy: 'current' }],
        },
      },
    },
    ontology: {
      schemaVersion: 1, ownerId: uid, revision: 3,
      records: {
        'mod-personal': {
          id: 'mod-personal', kind: 'module', version: 1, status: 'active', access: 'task',
          createdAt: now, updatedAt: now, source: { kind: 'legacy', label: 'seed' },
          name: '个人', description: 'd', scope: { kind: 'personal' },
        },
        'rule-1': {
          id: 'rule-1', kind: 'rule', moduleId: 'mod-personal', version: 2, status: 'active', access: 'task',
          createdAt: now, updatedAt: now, source: { kind: 'legacy', label: 'seed' },
          name: '新规则', requirement: '本体正文', strength: 'required', condition: null,
          effect: { kind: 'note' }, exception: '',
        },
        'rule-corrected': {
          id: 'rule-corrected', kind: 'rule', moduleId: 'mod-personal', version: 1, status: 'corrected', access: 'task',
          createdAt: now, updatedAt: now, source: { kind: 'legacy', label: 'seed' },
          name: '已纠正规则', requirement: '旧正文', strength: 'required', condition: null,
          effect: { kind: 'note' }, exception: '',
        },
      },
      history: [], receipts: {},
    },
  };
  const dir = path.join(tmpDir, uid, 'cloud', 'cognition');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'cognition-store.json'), JSON.stringify(store, null, 2));
}

function patchStore(edit: (store: any) => void) {
  const file = path.join(tmpDir, uid, 'cloud', 'cognition', 'cognition-store.json');
  const store = JSON.parse(fs.readFileSync(file, 'utf8'));
  edit(store);
  fs.writeFileSync(file, JSON.stringify(store, null, 2));
}

function seedOwnerOnlyStore() {
  const now2 = new Date().toISOString();
  const alias = {
    schemaVersion: 2, ownerId: uid, id: 'aa-private', type: 'rule', title: '旧私密', scope: 'general',
    status: 'active', version: '2', activeVersion: '2', createdAt: now2, updatedAt: now2,
    recordId: 'rule-private', candidateId: 'cand-private', reviewDecisionId: 'rd-private', evidenceRefs: [],
    ontologyRefs: [{ groupId: 'mod-private', moduleId: 'mod-private', recordId: 'rule-private', versionPolicy: 'current' }],
  };
  const store = {
    schemaVersion: 1, objects: {}, homes: [], appliedDeltas: {}, appliedOrder: [], updatedAt: now2,
    compatibility: {
      mode: 'unified', revision: 1, migratedAt: now2, pendingProjection: false,
      records: { 'ability-assets': {}, candidates: {} }, po: { groups: [], trash: [] },
      assetAliases: { 'aa-private': alias },
    },
    ontology: {
      schemaVersion: 1, ownerId: uid, revision: 1,
      records: {
        'mod-private': { id: 'mod-private', kind: 'module', version: 1, status: 'active', access: 'owner_only', createdAt: now2, updatedAt: now2, source: { kind: 'legacy', label: 'seed' }, name: '私密', description: '', scope: { kind: 'personal' } },
        'rule-private': { id: 'rule-private', kind: 'rule', moduleId: 'mod-private', version: 1, status: 'active', access: 'task', createdAt: now2, updatedAt: now2, source: { kind: 'legacy', label: 'seed' }, name: '私密规则', requirement: 'PRIVATE_MARKER', strength: 'required', condition: null, effect: { kind: 'note' }, exception: '' },
      },
      history: [], receipts: {},
    },
  };
  const dir = path.join(tmpDir, uid, 'cloud', 'cognition');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'cognition-store.json'), JSON.stringify(store, null, 2));
}

describe('knowledge service legacy identities', () => {
  it('does not list an alias when its ontology record is already listed', async () => {
    seedStore();
    const { listKnowledgeRecords } = await import('../../../../src/main/features/cognition/knowledge-service');
    const rows = await listKnowledgeRecords(uid, { includeSkills: false });
    expect(rows.map(row => row.id)).toEqual(['rule-1']);
  });

  it('keeps the alias version while reading its body from the ontology record', async () => {
    seedStore();
    const { readKnowledgeRecord } = await import('../../../../src/main/features/cognition/knowledge-service');
    const alias = await readKnowledgeRecord(uid, 'aa-rule-1');
    expect(alias).toMatchObject({
      id: 'aa-rule-1', version: '11', activeVersion: '11',
      recordId: 'rule-1', statement: '本体正文', status: 'active',
    });
    const canonical = await readKnowledgeRecord(uid, 'rule-1');
    expect(canonical).toMatchObject({ id: 'rule-1', version: '2', statement: '本体正文' });
  });

  it('keeps corrected records readable as history but out of the current list', async () => {
    seedStore();
    const { listKnowledgeRecords, readKnowledgeRecord } = await import('../../../../src/main/features/cognition/knowledge-service');
    const rows = await listKnowledgeRecords(uid, { includeSkills: false });
    expect(rows.map(row => row.id)).not.toContain('rule-corrected');
    expect(rows.map(row => row.id)).not.toContain('aa-rule-corrected');
    await expect(readKnowledgeRecord(uid, 'rule-corrected')).resolves.toMatchObject({
      id: 'rule-corrected', status: 'archived', statement: '旧正文',
    });
  });

  it('adds the alias version snapshot to the knowledge version chain', async () => {
    seedStore();
    const { listKnowledgeVersions, readKnowledgeVersion } = await import('../../../../src/main/features/cognition/knowledge-service');
    const versions = await listKnowledgeVersions(uid, 'aa-rule-1');
    expect(versions.map(row => row.version)).toEqual(expect.arrayContaining(['2', '11']));
    await expect(readKnowledgeVersion(uid, 'aa-rule-1', '11')).resolves.toMatchObject({
      version: '11',
      snapshot: expect.objectContaining({ id: 'aa-rule-1', statement: '本体正文' }),
    });
  });

  it('uses conversation guidance and assertion labels for canonical and alias reads', async () => {
    seedStore();
    patchStore(store => {
      store.ontology.records['rule-1'].conversationGuidance = '对话正文';
    });
    const { readKnowledgeRecord } = await import('../../../../src/main/features/cognition/knowledge-service');
    await expect(readKnowledgeRecord(uid, 'rule-1')).resolves.toMatchObject({ statement: '对话正文' });
    await expect(readKnowledgeRecord(uid, 'aa-rule-1')).resolves.toMatchObject({ statement: '对话正文' });
  });

  it('inherits legacy maturity and evidence without borrowing the legacy body', async () => {
    seedStore();
    patchStore(store => {
      Object.assign(store.compatibility.assetAliases['aa-rule-1'], {
        maturity: 'transfer_validated',
        evidenceRefs: [{ kind: 'conversation', id: 'conv-legacy' }],
      });
    });
    const { readKnowledgeRecord } = await import('../../../../src/main/features/cognition/knowledge-service');
    await expect(readKnowledgeRecord(uid, 'rule-1')).resolves.toMatchObject({
      statement: '本体正文', maturity: 'transfer_validated',
      evidenceRefs: [expect.objectContaining({ id: 'conv-legacy' })],
    });
  });

  it('hides owner_only records by default but keeps them readable for the owner', async () => {
    seedOwnerOnlyStore();
    const { listKnowledgeRecords, readKnowledgeRecord } = await import('../../../../src/main/features/cognition/knowledge-service');
    const rows = await listKnowledgeRecords(uid, { includeSkills: false });
    expect(rows.map(row => row.id)).not.toContain('rule-private');
    expect(rows.map(row => row.id)).not.toContain('aa-private');
    const all = await listKnowledgeRecords(uid, { includeSkills: false, includeOwnerOnly: true });
    expect(all.find(row => row.id === 'rule-private')).toMatchObject({ access: 'owner_only' });
    await expect(readKnowledgeRecord(uid, 'rule-private')).resolves.toMatchObject({ access: 'owner_only' });
    await expect(readKnowledgeRecord(uid, 'aa-private')).resolves.toMatchObject({ access: 'owner_only' });
  });
});