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
  it('does not list retired 6-table ontology records or aliases from cognition-store.json', async () => {
    seedStore();
    const { listKnowledgeRecords } = await import('../../../../src/main/features/cognition/knowledge-service');
    const rows = await listKnowledgeRecords(uid, { includeSkills: false });
    expect(rows).toEqual([]);
  });

  it('keeps the alias version while reading its body from the opaque ontology record', async () => {
    seedStore();
    const { readKnowledgeRecord } = await import('../../../../src/main/features/cognition/knowledge-service');
    const alias = await readKnowledgeRecord(uid, 'aa-rule-1');
    expect(alias).toMatchObject({
      id: 'aa-rule-1', version: '11', activeVersion: '11',
      recordId: 'rule-1', statement: '本体正文', status: 'active',
    });
    await expect(readKnowledgeRecord(uid, 'rule-1')).rejects.toThrow('knowledge record not found');
  });

  it('projects corrected status on alias reads and omits raw 6-table records', async () => {
    seedStore();
    const { listKnowledgeRecords, readKnowledgeRecord } = await import('../../../../src/main/features/cognition/knowledge-service');
    const rows = await listKnowledgeRecords(uid, { includeSkills: false });
    expect(rows.map(row => row.id)).not.toContain('rule-corrected');
    expect(rows.map(row => row.id)).not.toContain('aa-rule-corrected');
    await expect(readKnowledgeRecord(uid, 'aa-rule-corrected')).resolves.toMatchObject({
      id: 'aa-rule-corrected', status: 'archived', statement: '旧正文',
    });
    await expect(readKnowledgeRecord(uid, 'rule-corrected')).rejects.toThrow('knowledge record not found');
  });

  it('adds the alias version snapshot to the knowledge version chain', async () => {
    seedStore();
    const { listKnowledgeVersions, readKnowledgeVersion } = await import('../../../../src/main/features/cognition/knowledge-service');
    const versions = await listKnowledgeVersions(uid, 'aa-rule-1');
    expect(versions.map(row => row.version)).toEqual(expect.arrayContaining(['11']));
    await expect(readKnowledgeVersion(uid, 'aa-rule-1', '11')).resolves.toMatchObject({
      version: '11',
      snapshot: expect.objectContaining({ id: 'aa-rule-1', statement: '本体正文' }),
    });
  });

  it('uses conversation guidance for alias reads', async () => {
    seedStore();
    patchStore(store => {
      store.ontology.records['rule-1'].conversationGuidance = '对话正文';
    });
    const { readKnowledgeRecord } = await import('../../../../src/main/features/cognition/knowledge-service');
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
    await expect(readKnowledgeRecord(uid, 'aa-rule-1')).resolves.toMatchObject({
      statement: '本体正文', maturity: 'transfer_validated',
      evidenceRefs: [expect.objectContaining({ id: 'conv-legacy' })],
    });
  });

  it('hides owner_only ONTOLOGY.md records by default and preserves owner_only on alias reads', async () => {
    seedOwnerOnlyStore();
    const { createOntologyMd, mutateOntologyMd } = await import('../../../../src/main/features/cognition/ontology-md/store');
    await createOntologyMd(uid, { id: 'private-md', title: '私密本体', scope: 'personal', access: 'owner_only' });
    await mutateOntologyMd(uid, 'private-md', { kind: 'upsertRule', title: '私密规则', body: 'PRIVATE_MARKER' });
    const { listKnowledgeRecords, readKnowledgeRecord } = await import('../../../../src/main/features/cognition/knowledge-service');
    const rows = await listKnowledgeRecords(uid, { includeSkills: false });
    expect(rows.some(row => row.title === '私密规则')).toBe(false);
    const all = await listKnowledgeRecords(uid, { includeSkills: false, includeOwnerOnly: true });
    expect(all.find(row => row.title === '私密规则')).toMatchObject({ access: 'owner_only' });
    await expect(readKnowledgeRecord(uid, 'aa-private')).resolves.toMatchObject({ access: 'owner_only' });
  });

  it('lists and reads ONTOLOGY.md records and version chains natively when active', async () => {
    const { createOntologyMd, mutateOntologyMd } = await import('../../../../src/main/features/cognition/ontology-md/store');
    await createOntologyMd(uid, { id: 'personal', title: '个人本体', scope: 'personal', access: 'task' });
    await mutateOntologyMd(uid, 'personal', {
      kind: 'upsertRule',
      title: '简洁输出',
      condition: '回答问题时',
      body: '优先直接给结论。',
    });
    await mutateOntologyMd(uid, 'personal', {
      kind: 'upsertRule',
      title: '简洁输出',
      condition: '回答问题时',
      body: '优先直接给结论并附关键依据。',
    });

    const { listKnowledgeRecords, readKnowledgeRecord, listKnowledgeVersions } = await import('../../../../src/main/features/cognition/knowledge-service');
    const rows = await listKnowledgeRecords(uid, { includeSkills: false });
    const ruleRow = rows.find((r) => r.home === 'ontology' && r.type === 'rule' && r.title === '简洁输出')!;
    expect(ruleRow).toMatchObject({
      home: 'ontology',
      type: 'rule',
      title: '简洁输出',
      statement: '优先直接给结论并附关键依据。',
    });
    expect(ruleRow.id).toMatch(/^md-rule:personal:r_[0-9a-f]{8}$/);

    const single = await readKnowledgeRecord(uid, ruleRow.id);
    expect(single).toMatchObject({
      id: ruleRow.id,
      title: '简洁输出',
      applicableWhen: ['回答问题时'],
    });
    const byLegacyTitle = await readKnowledgeRecord(uid, 'md-rule:personal:简洁输出');
    expect(byLegacyTitle).toMatchObject({
      title: '简洁输出',
      ontologyRefs: [{ groupId: 'personal', moduleId: 'personal', recordId: ruleRow.id, versionPolicy: 'current' }],
    });

    const versions = await listKnowledgeVersions(uid, ruleRow.id);
    expect(versions.length).toBeGreaterThanOrEqual(2);
    expect(versions.some((v) => v.snapshot.statement.includes('优先直接给结论。'))).toBe(true);
    expect(versions.some((v) => v.snapshot.statement.includes('优先直接给结论并附关键依据。'))).toBe(true);
  });
});