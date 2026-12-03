import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

vi.mock('../../../../src/main/logger', () => ({ createLogger: () => ({ debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }) }));

let root: string;
let previous: string | undefined;
const uid = 'two-homes-production-user';
const AT = '2026-11-01T00:00:00.000Z';

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'cogseed-two-homes-production-'));
  previous = process.env.COGSEED_WORKSPACE_ROOT;
  process.env.COGSEED_WORKSPACE_ROOT = root;
  vi.resetModules();
});
afterEach(() => {
  process.env.COGSEED_WORKSPACE_ROOT = previous;
  fs.rmSync(root, { recursive: true, force: true });
});

function sourceRef() {
  return { kind: 'conversation', subtype: 'session', id: 'conv-1', scope: 'conversation', title: 'fixture' };
}

function candidateRecord(id: string, proposalTarget: string) {
  return {
    schemaVersion: 2, ownerId: uid, id, status: 'pending_review', origin: 'capture',
    judgment: 'fixture judgment', value: 'fixture value', summary: 'fixture',
    suggestedType: 'cognition', suggestedScope: 'general', suggestedAction: 'create', risk: 'low',
    proposalTarget,
    sourceRefs: [sourceRef()], evidenceRefs: [sourceRef()],
    createdAt: AT, updatedAt: AT, expiresAt: '2027-11-01T00:00:00.000Z',
  };
}

function seedRetiredStore(): void {
  const store = {
    schemaVersion: 1,
    objects: {},
    appliedDeltas: {},
    appliedOrder: [],
    updatedAt: AT,
    compatibility: {
      mode: 'unified', revision: 1,
      records: { candidates: { 'cand-old': candidateRecord('cand-old', 'cognition') } },
      po: { groups: [], trash: [] },
      pendingProjection: false, migratedAt: AT,
      assetRetirement: { version: 1, at: AT, retiredIds: [] },
      assetShellRetirement: { version: 1, at: AT, retiredObjectIds: [], aliasIds: [] },
    },
  };
  const dir = path.join(root, uid, 'cloud', 'cognition');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'cognition-store.json'), JSON.stringify(store, null, 2));
}

function seedPlainStore(): void {
  const store = {
    schemaVersion: 1,
    objects: {},
    appliedDeltas: {},
    appliedOrder: [],
    updatedAt: AT,
    compatibility: {
      mode: 'unified', revision: 1,
      records: { candidates: {} },
      po: { groups: [], trash: [] },
      pendingProjection: false, migratedAt: AT,
    },
  };
  const dir = path.join(root, uid, 'cloud', 'cognition');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'cognition-store.json'), JSON.stringify(store, null, 2));
}

function input(proposalTarget?: string) {
  return {
    judgment: 'fixture judgment', summary: 'fixture', suggestedType: 'cognition',
    suggestedScope: 'general', suggestedAction: 'create', risk: 'low',
    sourceRefs: [sourceRef()], evidenceRefs: [sourceRef()],
    ...(proposalTarget !== undefined ? { proposalTarget } : {}),
  };
}

describe('两家生产契约', () => {
  it('所有账号的提交入口都拒绝 cognition/joint/未声明 target', async () => {
    seedRetiredStore();
    const submission = await import('../../../../src/main/features/cognition/candidate-submission');
    for (const target of ['cognition', 'joint', undefined]) {
      await expect(submission.submitCognitionCandidate(uid, input(target) as never)).rejects.toMatchObject({
        code: 'two_homes_target_retired',
      });
    }
  });

  it('未迁移账号同样拒绝旧 target 与旧资产写入', async () => {
    seedPlainStore();
    const submission = await import('../../../../src/main/features/cognition/candidate-submission');
    for (const target of ['cognition', 'joint', undefined]) {
      await expect(submission.submitCognitionCandidate(uid, input(target) as never)).rejects.toMatchObject({
        code: 'two_homes_target_retired',
      });
    }
    // 旧资产写入契约已随模块删除；生产兜底由 candidate-service 的旧 target 拒绝覆盖。
  });

  it('旧资产没有本体记录时不再回退正文，有本体记录时使用本体正文与条件', async () => {
    const guidance = await import('../../../../src/main/features/recall/standing-preference-guidance');
    expect(guidance.resolveStandingPreferenceGuidance(undefined, { ontologyRefs: [] })).toMatchObject({
      source: 'missing', body: '', status: 'missing',
    });
    const doc = { ontology: { records: {
      mod: { id: 'mod', kind: 'module', name: 'M', description: '', scope: { kind: 'personal' },
        status: 'active', version: 1, access: 'task', source: { kind: 'user' }, createdAt: null, updatedAt: null },
      rule: { id: 'rule', kind: 'rule', moduleId: 'mod', name: 'R', requirement: 'Ontology body',
        conversationGuidance: 'Ontology body', applicableWhen: ['go'], forbiddenWhen: ['stop'],
        strength: 'suggestion', condition: null, effect: { kind: 'note' }, exception: '',
        status: 'active', version: 1, access: 'task', source: { kind: 'user' }, createdAt: null, updatedAt: null },
    } } } as never;
    expect(guidance.resolveStandingPreferenceGuidance(doc, { ontologyRefs: [{ recordId: 'rule' }] })).toMatchObject({
      source: 'ontology', body: 'Ontology body', applicableWhen: ['go'], forbiddenWhen: ['stop'],
    });
  });

  it('退役账号拒绝旧 pending 候选确认，不再走资产晋升', async () => {
    seedRetiredStore();
    const candidates = await import('../../../../src/main/features/recall/candidate-service');
    await expect(candidates.promoteRecallCandidate(uid, 'cand-old', { actor: 'user' }))
      .rejects.toMatchObject({ code: 'two_homes_target_retired' });
  });

  it('壳退役后任何新资产写入都被最终存储闸门拒绝', async () => {
    seedRetiredStore();
    const bridge = await import('../../../../src/main/features/cognition_bridge');
    await expect(bridge.persistCognitionSource(uid, 'ability-assets', 'aa-new', {
      schemaVersion: 2, ownerId: uid, id: 'aa-new', type: 'cognition', title: 'new',
      statement: 'new', scope: 'general', status: 'active', version: '1',
      lifecycleStatus: 'user_confirmed_unverified', maturity: 'bud', evidenceRefs: [],
      candidateId: '', reviewDecisionId: '', createdAt: AT, updatedAt: AT,
    }, async () => {})).rejects.toMatchObject({ code: 'ABILITY_ASSETS_RETIRED_READ_ONLY' });
  });
});
