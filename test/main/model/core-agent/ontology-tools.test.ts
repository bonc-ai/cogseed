import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

let root: string, previousRoot: string | undefined;
const userId = 'ontology-tool-user';

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'cogseed-ontology-tool-'));
  previousRoot = process.env.COGSEED_WORKSPACE_ROOT;
  process.env.COGSEED_WORKSPACE_ROOT = root;
  vi.resetModules();
});

afterEach(() => {
  vi.restoreAllMocks();
  if (previousRoot === undefined) delete process.env.COGSEED_WORKSPACE_ROOT;
  else process.env.COGSEED_WORKSPACE_ROOT = previousRoot;
  fs.rmSync(root, { recursive: true, force: true });
});

async function seedProjectMd() {
  const { createOntologyMd, mutateOntologyMd } = await import('../../../../src/main/features/cognition/ontology-md/store');
  await createOntologyMd(userId, { id: 'project-module', title: '研发项目', scope: 'project', scopeId: 'project-a', access: 'task' });
  await mutateOntologyMd(userId, 'project-module', {
    kind: 'upsertEntity',
    name: 'CogSeed',
    entityType: '项目',
    summary: 'CogSeed 核心研发项目。',
    relations: [{ predicate: '负责人', target: '示例同名成员', targetKind: 'entity', sources: ['S1'] }],
  });
  await mutateOntologyMd(userId, 'project-module', {
    kind: 'upsertRule',
    title: '周报规则',
    condition: '发送周报时',
    body: 'CogSeed 周报发给负责人',
    exception: '本次另有指定时遵循本次安排。',
    sources: ['S1'],
  });
  await createOntologyMd(userId, { id: 'other-module', title: '另一个项目', scope: 'project', scopeId: 'project-b', access: 'task' });
  await mutateOntologyMd(userId, 'other-module', {
    kind: 'upsertEntity',
    name: 'CogSeed',
    entityType: '项目',
    summary: '不得跨项目回传',
  });
  await createOntologyMd(userId, { id: 'private-module', title: '内部薪酬', scope: 'personal', access: 'owner_only' });
  await mutateOntologyMd(userId, 'private-module', {
    kind: 'upsertEntity',
    name: '示例同名成员',
    entityType: '人物',
    facts: [{ key: '内部薪酬', value: 'private-salary-marker', sources: ['S1'] }],
  });
}

describe('cognition_ontology_query', () => {
  it('returns scoped facts, rules and md citations while excluding private and other-project records', async () => {
    await seedProjectMd();
    const { localCalendarDay } = await import('../../../../src/main/features/cognition/ontology-shared/calendar-day');
    const today = localCalendarDay();
    const { createOntologyTools } = await import('../../../../src/main/model/core-agent/ontology-tools');
    const [tool] = createOntologyTools({ userId, turnId: 'turn-ontology-query-1', context: { projectId: 'project-a', taskText: '准备 CogSeed 周报' } });
    const raw = await tool.execute({ query: 'CogSeed', purpose: 'weekly_report', at: today });
    expect(raw.isError).toBeUndefined();
    const payload = JSON.parse(raw.content) as {
      modules: Array<{ id: string }>;
      facts: Array<{ source: { recordId: string; version: number }; citation: string }>;
      rules: Array<{ name: string; source: { recordId: string; version: number }; strength: string; citation: string }>;
      scopeExcluded: { ownerOnly: { modules: number; records: number }; otherScope: { modules: number; records: number } };
      readReceipt: { status: string; id?: string };
      usageReceiptPolicy: string;
      useBoundary: string;
    };
    expect(payload.modules.map((m) => m.id)).toEqual(['project-module']);
    const fact = payload.facts.find((f) => f.source.recordId.startsWith('md-entity:project-module:'));
    expect(fact).toBeDefined();
    expect(fact?.citation).toBe(`[[ontology:project-module/${fact!.source.recordId}@${fact!.source.version}]]`);
    const rule = payload.rules.find((r) => r.name === '周报规则');
    expect(rule).toBeDefined();
    expect(rule?.citation).toBe(`[[ontology:project-module/${rule!.source.recordId}@${rule!.source.version}]]`);
    expect(payload.scopeExcluded.ownerOnly.modules).toBe(1);
    expect(payload.scopeExcluded.otherScope.modules).toBe(1);
    expect(payload.readReceipt.status).toBe('recorded');
    expect(payload.usageReceiptPolicy).toContain('does not prove external action execution or effectiveness');
    expect(payload.useBoundary).toContain('A rule match does not mean rule execution');
    expect(raw.content).not.toContain('private-salary-marker');
    expect(raw.content).not.toContain('other-module');

    const { listRecallJsonlRecords } = await import('../../../../src/main/features/recall/store');
    const receipts = await listRecallJsonlRecords(userId, 'ontology-query-receipts', 'events', 0);
    expect(receipts).toHaveLength(1);
    const refs = receipts[0].recordRefs as Array<{ moduleId: string; recordId: string; recordVersion: number; kind: string }>;
    expect(refs).toContainEqual(expect.objectContaining({
      moduleId: 'project-module',
      recordId: fact!.source.recordId,
      recordVersion: fact!.source.version,
      kind: 'entity',
    }));
    expect(refs).toContainEqual(expect.objectContaining({
      moduleId: 'project-module',
      recordId: rule!.source.recordId,
      recordVersion: rule!.source.version,
      kind: 'rule',
    }));
    expect(refs.some((ref) => ref.moduleId === 'other-module' || ref.moduleId === 'private-module')).toBe(false);
    expect(JSON.stringify(receipts[0])).not.toContain('准备 CogSeed 周报');

    const { finalizeOntologyUsageCitations } = await import('../../../../src/main/features/cognition/ontology-shared/usage-receipt');
    const finalText = `本周安排：${fact!.citation}`;
    const finalized = await finalizeOntologyUsageCitations(userId, {
      taskRunId: 'turn-ontology-query-1',
      messageId: 'persisted-answer-1',
      finalText,
    });
    expect(finalized).toHaveLength(1);
    expect(finalized[0]).toMatchObject({
      recordId: fact!.source.recordId,
      recordVersion: fact!.source.version,
      messageId: 'persisted-answer-1',
      effectVerified: false,
    });

    const [emptyTool] = createOntologyTools({ userId, turnId: 'turn-ontology-empty', context: { projectId: 'project-a' } });
    const emptyResult = await emptyTool.execute({ query: '不存在的主题', at: today });
    const emptyPayload = JSON.parse(emptyResult.content);
    expect(emptyPayload.readReceipt.status).toBe('no_result_refs');
    expect(emptyPayload.emptyResult).toBe(true);
    expect(emptyPayload.emptyResultHint).toContain('not proof');
    expect(emptyPayload.availableModules).toEqual([
      expect.objectContaining({ id: 'project-module', name: '研发项目' }),
    ]);
    expect(JSON.stringify(emptyPayload.availableModules)).not.toContain('other-module');
    expect(typeof emptyPayload.queryAttemptId).toBe('string');
    expect(await listRecallJsonlRecords(userId, 'ontology-query-attempts', 'events', 0)).toHaveLength(1);

    const [noTurnTool] = createOntologyTools({ userId, context: { projectId: 'project-a' } });
    const noTurnResult = await noTurnTool.execute({ query: 'CogSeed', at: today });
    expect(JSON.parse(noTurnResult.content).readReceipt.status).toBe('no_turn_id');
    expect(await listRecallJsonlRecords(userId, 'ontology-query-receipts', 'events', 0)).toHaveLength(1);
  });

  it('rejects a query receipt over the returned-record cap instead of silently omitting citations', async () => {
    const { recordOntologyQueryReadReceipt } = await import('../../../../src/main/features/cognition/ontology-shared/query-receipt');
    const refs = Array.from({ length: 151 }, (_, index) => ({
      moduleId: 'module-1',
      recordId: `record-${index}`,
      recordVersion: 1,
      kind: 'assertion' as const,
      sourceKind: 'user' as const,
    }));
    await expect(recordOntologyQueryReadReceipt(userId, 'turn-ontology-cap', refs)).rejects.toThrow(/exceeds result limit/);
  });

  it('records an empty query under the KSTAR task id so the closing audit verifies checked_empty', async () => {
    const [{ createOntologyTools }, { listRecallJsonlRecords }, { auditKstarKnowledge }] = await Promise.all([
      import('../../../../src/main/model/core-agent/ontology-tools'),
      import('../../../../src/main/features/recall/store'),
      import('../../../../src/main/features/kstar/knowledge-audit'),
    ]);
    const [tool] = createOntologyTools({ userId, turnId: 'turn-receipt-key', receiptRunId: 'kst-receipt-task', context: { projectId: 'project-a' } });
    const result = JSON.parse((await tool.execute({ query: '不存在的主题', at: '2026-10-05' })).content);
    expect(result.emptyResult).toBe(true);
    const attempts = await listRecallJsonlRecords(userId, 'ontology-query-attempts', 'events', 0);
    expect(attempts).toHaveLength(1);
    expect(attempts[0].taskRunId).toBe('kst-receipt-task');
    await expect(auditKstarKnowledge(userId, ['kst-receipt-task'], {
      basis: 'checked_empty',
      refs: [],
      query: '不存在的主题',
      returned: 0,
    })).resolves.toMatchObject({ status: 'complete', checkedEmptyVerified: true });
  });

  it('records inventory reads so module declarations audit as complete', async () => {
    const [{ createOntologyTools }, { createOntologyMd, mutateOntologyMd }, { auditKstarKnowledge }, { listRecallJsonlRecords }] = await Promise.all([
      import('../../../../src/main/model/core-agent/ontology-tools'),
      import('../../../../src/main/features/cognition/ontology-md/store'),
      import('../../../../src/main/features/kstar/knowledge-audit'),
      import('../../../../src/main/features/recall/store'),
    ]);
    await createOntologyMd(userId, { id: 'module-a', title: '整理模块', scope: 'personal', access: 'task' });
    await mutateOntologyMd(userId, 'module-a', { kind: 'upsertRule', title: '整理规则', body: '规则正文' });
    const [tool] = createOntologyTools({ userId, turnId: 'turn-inventory-read', receiptRunId: 'kst-inventory-read' });
    const page = JSON.parse((await tool.execute({ moduleId: 'module-a' })).content);
    expect(page.ontologies).toHaveLength(1);
    await expect(auditKstarKnowledge(userId, ['kst-inventory-read'], {
      basis: 'read',
      refs: [{ kind: 'ontology', id: 'md:module-a', version: '2' }],
    })).resolves.toMatchObject({ status: 'complete', ontologyRead: ['md:module-a'], ontologyMissing: [] });
    const receipts = await listRecallJsonlRecords(userId, 'ontology-query-receipts', 'events', 0);
    expect(receipts.at(-1)?.recordRefs).toEqual(expect.arrayContaining([
      expect.objectContaining({ recordId: 'md:module-a', kind: 'module', recordVersion: 2 }),
    ]));
  });

  it('records a recordId read so a rule declaration audits as complete', async () => {
    const [{ createOntologyTools }, { createOntologyMd, mutateOntologyMd }, { auditKstarKnowledge }] = await Promise.all([
      import('../../../../src/main/model/core-agent/ontology-tools'),
      import('../../../../src/main/features/cognition/ontology-md/store'),
      import('../../../../src/main/features/kstar/knowledge-audit'),
    ]);
    await createOntologyMd(userId, { id: 'module-a', title: '读取模块', scope: 'personal', access: 'task' });
    const updated = await mutateOntologyMd(userId, 'module-a', { kind: 'upsertRule', title: '读取规则', body: '规则正文' });
    const rule = updated.parsed.rules[0]!;
    const expectedId = `md-rule:module-a:${rule.anchorId}`;
    const [tool] = createOntologyTools({ userId, turnId: 'turn-record-read', receiptRunId: 'kst-record-read' });
    const record = JSON.parse((await tool.execute({ recordId: expectedId })).content);
    expect(record).toMatchObject({ recordId: expectedId, kind: 'rule', version: 2 });
    await expect(auditKstarKnowledge(userId, ['kst-record-read'], {
      basis: 'read',
      refs: [{ kind: 'ontology', id: expectedId, version: '2' }],
    })).resolves.toMatchObject({ status: 'complete', ontologyRead: [expectedId], ontologyMissing: [] });
  });
});
