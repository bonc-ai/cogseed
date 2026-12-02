import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

const interaction = vi.hoisted(() => ({ requestInteraction: vi.fn() }));
vi.mock('../../../../src/main/features/chat_events/interaction-hub', async (importOriginal) => ({
  ...await importOriginal<typeof import('../../../../src/main/features/chat_events/interaction-hub')>(),
  requestInteraction: interaction.requestInteraction,
}));
vi.mock('../../../../src/main/logger', () => ({ createLogger: () => ({ debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }) }));

const uid = 'organize-owner';
let root: string;
let previousRoot: string | undefined;

beforeEach(() => {
  vi.resetModules();
  interaction.requestInteraction.mockReset();
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'cogseed-organize-'));
  previousRoot = process.env.COGSEED_WORKSPACE_ROOT;
  process.env.COGSEED_WORKSPACE_ROOT = root;
});
afterEach(() => {
  if (previousRoot === undefined) delete process.env.COGSEED_WORKSPACE_ROOT;
  else process.env.COGSEED_WORKSPACE_ROOT = previousRoot;
  fs.rmSync(root, { recursive: true, force: true });
});

const at = '2026-11-12T00:00:00Z';
const create = (recordId: string, record: Record<string, unknown>) => ({ intent: 'create' as const, recordId, record, sourceLabel: 'organize fixture' });
const moduleRecord = (name: string) => ({ kind: 'module', name, description: '', scope: { kind: 'personal' }, access: 'task' });
const rule = (moduleId: string, name: string, requirement: string, exception = '') => ({
  kind: 'rule', moduleId, name, requirement, strength: 'required', condition: null, effect: { kind: 'note' }, exception, access: 'task',
});

async function setup() {
  const bridge = await import('../../../../src/main/features/cognition_bridge');
  await bridge.replaceCognitionSources(uid, {
    mode: 'unified', revision: 1, records: { 'ability-assets': {}, candidates: {} },
    po: { groups: [], trash: [] }, pendingProjection: false, migratedAt: at,
  });
  const ontology = await import('../../../../src/main/features/cognition/ontology/service');
  await ontology.commitOntologyCommand(uid, { commandId: 'organize-fixture', expectedRevision: 0, actions: [
    create('module-a', moduleRecord('甲模块')),
    create('module-b', moduleRecord('乙模块')),
    create('rule-a', rule('module-a', '甲规则', '甲规则正文')),
    create('rule-b', rule('module-a', '乙规则', '乙规则正文')),
    create('rule-other', rule('module-b', '外模块规则', '外模块正文')),
    create('type-a', { kind: 'definition', moduleId: 'module-a', name: '人物', description: '', definitionKind: 'type',
      subjectTypes: [], objectTypes: [], valueType: 'entity', cardinality: 'many', cardinalityAnchor: 'subject', access: 'task' }),
    create('name-a', { kind: 'definition', moduleId: 'module-a', name: '姓名', description: '', definitionKind: 'attribute',
      subjectTypes: ['type-a'], objectTypes: [], valueType: 'text', cardinality: 'one', cardinalityAnchor: 'subject', access: 'task' }),
    create('zhang-a', { kind: 'entity', moduleId: 'module-a', typeId: 'type-a', name: '张三', description: '',
      aliases: [], identityStatus: 'confirmed', access: 'task' }),
    create('zhang-b', { kind: 'entity', moduleId: 'module-a', typeId: 'type-a', name: '张三（重复）', description: '',
      aliases: ['老张'], identityStatus: 'confirmed', access: 'task' }),
  ] });
  return { bridge, ontology };
}

function host(text: string, messageId = 'msg-organize') {
  return { userId: uid, cid: 'cid-organize', turnId: 'turn-organize', sourceMessageId: messageId, sourceMessageFromUser: true, taskText: text };
}

function documentRevision(ontology: Awaited<ReturnType<typeof setup>>['ontology']): number {
  return ontology.readOntologyDocument(uid).revision;
}

describe('ontology organize contract', () => {
  it('dry-runs a module-scoped batch diff without writing', async () => {
    const { ontology } = await setup();
    const { editCognition } = await import('../../../../src/main/features/cognition/edit-service');
    const revision = documentRevision(ontology);
    const result = await editCognition(uid, host('帮我整理一下甲模块里重复的规则'), {
      operation: 'organize', moduleId: 'module-a', expectedOntologyRevision: revision, mode: 'propose', reason: '整理甲模块重复规则',
      actions: [
        { intent: 'update', recordId: 'rule-a', expectedVersion: 1, patch: { exception: '只在正式周报使用' } },
        { intent: 'archive', recordId: 'rule-b', expectedVersion: 1 },
      ],
    });
    expect(result.status).toBe('pending_confirmation');
    expect(result.diff).toHaveLength(2);
    expect(result.diff).toEqual(expect.arrayContaining([
      expect.objectContaining({ recordId: 'rule-a', intent: 'update',
        changedFields: [expect.objectContaining({ field: 'exception', before: '', after: '只在正式周报使用' })] }),
      expect.objectContaining({ recordId: 'rule-b', intent: 'archive', status: { before: 'active', after: 'archived' } }),
    ]));
    expect(documentRevision(ontology)).toBe(revision);
    expect(ontology.readOntologyDocument(uid).records['rule-a'].version).toBe(1);
    expect(ontology.readOntologyDocument(uid).records['rule-b'].status).toBe('active');
    expect(interaction.requestInteraction).not.toHaveBeenCalled();
  });

  it('treats “只预览，不要保存” as a dry-run request rather than a veto', async () => {
    const { ontology } = await setup();
    const { editCognition } = await import('../../../../src/main/features/cognition/edit-service');
    const revision = documentRevision(ontology);
    const result = await editCognition(uid, host('先预览甲模块的整理，不要保存任何修改'), {
      operation: 'organize', moduleId: 'module-a', expectedOntologyRevision: revision, mode: 'propose', reason: '整理预览',
      actions: [{ intent: 'update', recordId: 'rule-a', expectedVersion: 1, patch: { exception: '预览用的例外' } }],
    });
    expect(result.status).toBe('pending_confirmation');
    expect(result.diff).toHaveLength(1);
    expect(documentRevision(ontology)).toBe(revision);
  });

  it('applies the whole batch after one confirmation and returns a revision receipt', async () => {
    const { ontology } = await setup();
    const { editCognition } = await import('../../../../src/main/features/cognition/edit-service');
    interaction.requestInteraction.mockResolvedValue({ reason: 'answered', decision: 'allow', interactionId: 'interaction-organize' });
    const result = await editCognition(uid, host('帮我整理一下甲模块里重复的规则'), {
      operation: 'organize', moduleId: 'module-a', expectedOntologyRevision: documentRevision(ontology), reason: '整理甲模块重复规则',
      actions: [
        { intent: 'update', recordId: 'rule-a', expectedVersion: 1, patch: { exception: '只在正式周报使用' } },
        { intent: 'archive', recordId: 'rule-b', expectedVersion: 1 },
      ],
    });
    expect(result).toMatchObject({ status: 'applied', commandId: expect.any(String) });
    expect(result.undo).toEqual({ commandId: result.commandId, expectedOntologyRevision: documentRevision(ontology) });
    expect(interaction.requestInteraction).toHaveBeenCalledTimes(1);
    const doc = ontology.readOntologyDocument(uid);
    expect(doc.records['rule-a']).toMatchObject({ version: 2, exception: '只在正式周报使用' });
    expect(doc.records['rule-b']).toMatchObject({ version: 2, status: 'archived' });
    expect([...doc.receipts[result.commandId!].changedIds].sort()).toEqual(['rule-a', 'rule-b']);
  });

  it('leaves everything unchanged when the single confirmation is denied', async () => {
    const { ontology } = await setup();
    const { editCognition } = await import('../../../../src/main/features/cognition/edit-service');
    interaction.requestInteraction.mockResolvedValue({ reason: 'answered', decision: 'deny' });
    const revision = documentRevision(ontology);
    const result = await editCognition(uid, host('帮我整理一下甲模块里重复的规则'), {
      operation: 'organize', moduleId: 'module-a', expectedOntologyRevision: revision, reason: '整理甲模块重复规则',
      actions: [{ intent: 'archive', recordId: 'rule-b', expectedVersion: 1 }],
    });
    expect(result.status).toBe('blocked');
    expect(documentRevision(ontology)).toBe(revision);
    expect(ontology.readOntologyDocument(uid).records['rule-b'].status).toBe('active');
  });

  it('rejects actions outside the authorized module', async () => {
    const { ontology } = await setup();
    const { editCognition } = await import('../../../../src/main/features/cognition/edit-service');
    await expect(editCognition(uid, host('帮我整理一下甲模块里重复的规则'), {
      operation: 'organize', moduleId: 'module-a', expectedOntologyRevision: documentRevision(ontology), mode: 'propose', reason: '越界',
      actions: [{ intent: 'archive', recordId: 'rule-other', expectedVersion: 1 }],
    })).rejects.toThrow(/超出|not_authorized|模块/);
  });

  it('authorizes a module batch through the in-run confirmation card, not the user phrasing', async () => {
    const { ontology } = await setup();
    const { editCognition } = await import('../../../../src/main/features/cognition/edit-service');
    interaction.requestInteraction.mockResolvedValue({ reason: 'answered', decision: 'allow', interactionId: 'interaction-generic-approval' });
    const result = await editCognition(uid, host('可以，按建议的执行'), {
      operation: 'organize', moduleId: 'module-a', expectedOntologyRevision: documentRevision(ontology), reason: '按此前建议整理重复规则',
      actions: [{ intent: 'archive', recordId: 'rule-b', expectedVersion: 1 }],
    });
    expect(result.status).toBe('applied');
    expect(interaction.requestInteraction).toHaveBeenCalledTimes(1);
    expect(ontology.readOntologyDocument(uid).records['rule-b'].status).toBe('archived');
  });

  it('authorizes a global batch through the confirmation card as well', async () => {
    const { ontology } = await setup();
    const { editCognition } = await import('../../../../src/main/features/cognition/edit-service');
    interaction.requestInteraction.mockResolvedValue({ reason: 'answered', decision: 'allow', interactionId: 'interaction-global-approval' });
    const result = await editCognition(uid, host('可以，按建议的执行'), {
      operation: 'organize', expectedOntologyRevision: documentRevision(ontology), reason: '按此前建议全局整理',
      actions: [{ intent: 'archive', recordId: 'rule-other', expectedVersion: 1 }],
    });
    expect(result.status).toBe('applied');
    expect(ontology.readOntologyDocument(uid).records['rule-other'].status).toBe('archived');
  });

  it('merges a duplicate identity as one standalone action and undoes it from the receipt', async () => {
    const { ontology } = await setup();
    const { editCognition } = await import('../../../../src/main/features/cognition/edit-service');
    interaction.requestInteraction.mockResolvedValue({ reason: 'answered', decision: 'allow', interactionId: 'interaction-merge' });
    const merged = await editCognition(uid, host('把甲模块里重复的「张三」合并掉'), {
      operation: 'organize', moduleId: 'module-a', expectedOntologyRevision: documentRevision(ontology), reason: '两条记录姓名与类型一致，合并重复身份',
      actions: [{ intent: 'merge', recordId: 'zhang-a', expectedVersion: 1, targetId: 'zhang-b', expectedTargetVersion: 1,
        evidence: '两条记录姓名、模块、类型一致，确为同一人' }],
    });
    expect(merged.status).toBe('applied');
    expect(merged.diff?.some((row) => row.intent === 'merge_source')).toBe(true);
    let doc = ontology.readOntologyDocument(uid);
    expect(doc.records['zhang-a'].status).toBe('archived');
    expect(doc.records['zhang-b']).toMatchObject({ version: 2 });
    expect((doc.records['zhang-b'] as any).aliases).toEqual(expect.arrayContaining(['张三']));

    interaction.requestInteraction.mockResolvedValue({ reason: 'answered', decision: 'allow', interactionId: 'interaction-undo' });
    const undone = await editCognition(uid, host('撤销刚才的合并'), {
      operation: 'undo', commandId: merged.commandId!, expectedOntologyRevision: documentRevision(ontology), reason: '撤销刚才的身份合并',
    });
    expect(undone.status).toBe('applied');
    doc = ontology.readOntologyDocument(uid);
    expect(doc.records['zhang-a'].status).toBe('active');
    expect(doc.records['zhang-b'].version).toBe(3);
  });

  it('undoes a multi-record archive batch and restores every record', async () => {
    const { ontology } = await setup();
    const { editCognition } = await import('../../../../src/main/features/cognition/edit-service');
    interaction.requestInteraction.mockResolvedValue({ reason: 'answered', decision: 'allow', interactionId: 'interaction-batch' });
    const archived = await editCognition(uid, host('把甲模块里重复的规则归档'), {
      operation: 'organize', moduleId: 'module-a', expectedOntologyRevision: documentRevision(ontology), reason: '归档重复规则',
      actions: [
        { intent: 'archive', recordId: 'rule-a', expectedVersion: 1 },
        { intent: 'archive', recordId: 'rule-b', expectedVersion: 1 },
      ],
    });
    expect(archived.status).toBe('applied');
    expect(ontology.readOntologyDocument(uid).records['rule-a'].status).toBe('archived');
    expect(ontology.readOntologyDocument(uid).records['rule-b'].status).toBe('archived');
    const undone = await editCognition(uid, host('撤销刚才的归档'), {
      operation: 'undo', commandId: archived.commandId!, expectedOntologyRevision: documentRevision(ontology), reason: '恢复刚才归档的规则',
    });
    expect(undone.status).toBe('applied');
    const doc = ontology.readOntologyDocument(uid);
    expect(doc.records['rule-a']).toMatchObject({ status: 'active', version: 3 });
    expect(doc.records['rule-b']).toMatchObject({ status: 'active', version: 3 });
  });

  it('rejects a stale ontology revision before preview and before commit', async () => {
    const { ontology } = await setup();
    const { editCognition } = await import('../../../../src/main/features/cognition/edit-service');
    await expect(editCognition(uid, host('整理甲模块'), {
      operation: 'organize', moduleId: 'module-a', expectedOntologyRevision: 0, mode: 'propose', reason: '旧基线',
      actions: [{ intent: 'archive', recordId: 'rule-b', expectedVersion: 1 }],
    })).rejects.toThrow(/变化|baseline/);
    interaction.requestInteraction.mockResolvedValue({ reason: 'answered', decision: 'allow', interactionId: 'interaction-stale' });
    await expect(editCognition(uid, host('整理甲模块'), {
      operation: 'organize', moduleId: 'module-a', expectedOntologyRevision: documentRevision(ontology), mode: 'propose', reason: 'ok',
      actions: [{ intent: 'update', recordId: 'rule-a', expectedVersion: 9, patch: { exception: 'x' } }],
    })).rejects.toThrow(/version|版本|baseline|变化/);
  });
});
