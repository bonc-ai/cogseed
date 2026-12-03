import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

let tmpDir: string;
let previous: string | undefined;
const uid = 'citation-homes-user';

beforeEach(() => {
  vi.resetModules();
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cogseed-citation-homes-'));
  previous = process.env.COGSEED_WORKSPACE_ROOT;
  process.env.COGSEED_WORKSPACE_ROOT = tmpDir;
});

afterEach(() => {
  if (previous === undefined) delete process.env.COGSEED_WORKSPACE_ROOT;
  else process.env.COGSEED_WORKSPACE_ROOT = previous;
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

async function seedStore() {
  const now = '2026-11-10T00:00:00Z';
  const store = {
    schemaVersion: 1,
    objects: {
      'aa-rule-1': { id: 'aa-rule-1', kind: 'rule', home: 'ontology', title: '技术表达与解释规范', statement: 'x', origin: 'import', status: 'active', version: 1, createdAt: now, updatedAt: now, managedSource: 'recall:aa-rule-1' },
      'aa-note-1': { id: 'aa-note-1', kind: 'assertion', home: 'ontology', title: '解释问题须从底层概念讲起', statement: 'x', origin: 'import', status: 'active', version: 1, createdAt: now, updatedAt: now, managedSource: 'recall:aa-note-1',
        ontologyRefs: [{ groupId: 'mod-personal', moduleId: 'mod-personal', recordId: 'rule-note-1', versionPolicy: 'current', sharedBody: true }] },
      'aa-note-2': { id: 'aa-note-2', kind: 'assertion', home: 'ontology', title: '用户当前主攻记忆体系', statement: 'x', origin: 'import', status: 'active', version: 1, createdAt: now, updatedAt: now, managedSource: 'recall:aa-note-2' },
    },
    homes: [
      { home: 'ontology', label: '本体', definition: 'd', examples: [], pool: 'ontology', store: { kind: 'assertion' }, stores: [{ kind: 'assertion' }, { kind: 'rule' }], builtin: true },
      { home: 'skill', label: 'SKILL', definition: 'd', examples: [], pool: 'recall', builtin: true },
    ],
    appliedDeltas: {}, appliedOrder: [], updatedAt: now,
    ontology: {
      schemaVersion: 1, ownerId: uid, revision: 3,
      records: {
        'mod-skills': { id: 'mod-skills', kind: 'module', version: 1, status: 'active', access: 'task', createdAt: now, updatedAt: now, source: { kind: 'legacy', label: 'seed' }, name: '技能', description: 'd', scope: { kind: 'personal' } },
        'mod-personal': { id: 'mod-personal', kind: 'module', version: 1, status: 'active', access: 'task', createdAt: now, updatedAt: now, source: { kind: 'legacy', label: 'seed' }, name: '个人画像', description: 'd', scope: { kind: 'personal' } },
        'rule-note-1': {
          id: 'rule-note-1', kind: 'rule', moduleId: 'mod-personal', version: 1, status: 'active', access: 'task',
          createdAt: now, updatedAt: now,
          source: { kind: 'legacy', label: 'seed', refs: [{ kind: 'asset', id: 'aa-note-1' }] },
          name: '解释问题须从底层概念讲起', requirement: 'x', strength: 'required', condition: null,
          effect: { kind: 'note' }, exception: '',
        },
        'ref-skill-cognition-asset-template': {
          id: 'ref-skill-cognition-asset-template', kind: 'reference', moduleId: 'mod-skills', targetModuleId: 'mod-skills',
          targetRecordId: 'cognition-asset-template', version: 2, status: 'active', access: 'task',
          createdAt: now, updatedAt: now,
          source: { kind: 'legacy', label: 'seed', refs: [{ kind: 'asset', id: 'aa-template-1' }] },
          versionPolicy: 'current',
        },
      },
      history: [], receipts: {},
    },
  };
  const dir = path.join(tmpDir, uid, 'cloud', 'cognition');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'cognition-store.json'), JSON.stringify(store, null, 2));
}

describe('citation homes — 引用行归属到两家', () => {
  it('maps legacy citation ids to ontology records and SKILL pointers', async () => {
    await seedStore();
    const { resolveCitationHome } = await import('../../../../src/main/features/cognition/citation-homes');

    expect(resolveCitationHome(uid, 'aa-rule-1')).toMatchObject({ home: 'ontology', homeLabel: '本体·规则', title: '技术表达与解释规范' });
    // 对象旧 kind 是 assertion，但已经归位成规则记录：引用标签跟随实际落点。
    expect(resolveCitationHome(uid, 'aa-note-1')).toMatchObject({ home: 'ontology', homeLabel: '本体·规则', homeKind: 'rule' });
    expect(resolveCitationHome(uid, 'aa-note-2')).toMatchObject({ home: 'ontology', homeLabel: '本体·陈述', homeKind: 'assertion' });
    expect(resolveCitationHome(uid, 'aa-template-1')).toMatchObject({ home: 'skill', homeLabel: 'SKILL', title: 'cognition-asset-template' });
    expect(resolveCitationHome(uid, 'aa-missing')).toBeNull();
  });

  it('enriches history messages without touching unresolved rows', async () => {
    await seedStore();
    const { enrichHistoryCitationHomes } = await import('../../../../src/main/features/cognition/citation-homes');

    const history = enrichHistoryCitationHomes(uid, [
      { role: 'assistant', recall_citations: [
        { asset_id: 'aa-rule-1', title: '技术表达与解释规范', type: 'rule', scope: '跨任务通用' },
        { asset_id: 'aa-missing', title: '未知', type: 'cognition', scope: '跨任务通用' },
      ] },
      { role: 'user' },
    ]);

    expect(history[0].recall_citations[0]).toMatchObject({ home: 'ontology', home_label: '本体·规则', home_title: '技术表达与解释规范' });
    expect(history[0].recall_citations[1]).not.toHaveProperty('home');
    expect(history[1]).toEqual({ role: 'user' });
  });
});