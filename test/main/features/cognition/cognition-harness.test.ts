import * as fs from 'node:fs';
import * as path from 'node:path';
import { randomBytes } from 'node:crypto';
import { afterEach, describe, expect, it } from 'vitest';
import {
  userCognitionDir,
  userOntologyDir,
  userOntologyMdMigrationMarkerFile,
  userRoot,
  userPersonalBotRulesFile,
  userSkillsDir,
} from '../../../../src/main/paths';
import { createOntologyMd, mutateOntologyMd } from '../../../../src/main/features/cognition/ontology-md/store';
import {
  finalizeCognitionAfterTurn,
  prepareCognitionBeforeTurn,
  resolveCognitionHarnessDeepLink,
  resolveOntologyMdDeepLink,
} from '../../../../src/main/features/cognition/harness/cognition-harness';
import { collectLinkedSkillPointers } from '../../../../src/main/features/cognition/harness/skill-bridge';
import { wrapCognitionTools, type CognitionToolObservation } from '../../../../src/main/features/cognition/harness/tool-wrapper';
import { createOntologyTools } from '../../../../src/main/model/core-agent/ontology-tools';

const createdUids: string[] = [];

function makeUid(): string {
  const uid = `u-harness-${randomBytes(4).toString('hex')}`;
  createdUids.push(uid);
  return uid;
}

function writeTestSkill(userId: string, skillId: string, name: string, description: string, version = '2', ownerAgent?: string): void {
  const dir = path.join(userSkillsDir(userId), skillId);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(
    path.join(dir, 'SKILL.md'),
    `---\nname: ${name}\ndescription: ${description}\nversion: ${version}\n${ownerAgent ? `ownerAgent: ${ownerAgent}\n` : ''}---\n\n# ${name}\n\n步骤正文。\n`,
    'utf8',
  );
}

afterEach(() => {
  while (createdUids.length) {
    const uid = createdUids.pop()!;
    fs.rmSync(userOntologyDir(uid), { recursive: true, force: true });
    fs.rmSync(userCognitionDir(uid), { recursive: true, force: true });
    fs.rmSync(userOntologyMdMigrationMarkerFile(uid), { force: true });
    fs.rmSync(userRoot(uid), { recursive: true, force: true });
  }
});

describe('Unified CognitionHarness end-to-end turn lifecycle', () => {
  it('preserves L1 conditional catalog and surfaces cross-home [[skill:]] pointers in beforeTurn', async () => {
    const uid = makeUid();
    const turnId = 'turn-harness-e2e-1';
    writeTestSkill(uid, 'weekly-report-format', '周报格式化技能', '按团队模板汇总本周进展与阻塞项');
    writeTestSkill(uid, 'disabled-secret-skill', '禁用技能', '不应被注入');
    writeTestSkill(uid, 'assistant-private-skill', '助手私有技能', '仅所属助手可读取', '2', 'agent-private');

    await createOntologyMd(uid, { id: 'personal', title: '个人本体', scope: 'personal', access: 'task' });
    await mutateOntologyMd(uid, 'personal', {
      kind: 'upsertRule',
      title: '中文白话回复',
      body: '默认使用白话中文解释技术细节。',
    });
    await mutateOntologyMd(uid, 'personal', {
      kind: 'upsertRule',
      title: '周报风险置顶',
      condition: '整理本周周报时',
      body: '写周报时先把阻塞项放第一段，并按 [[skill:weekly-report-format]] 与 [[skill:missing-skill]] 与 [[skill:disabled-secret-skill]] 与 [[skill:assistant-private-skill]] 执行。',
    });

    // 1. Before-Turn hook: preserves L1 standing rules + conditional catalog + L1.5 pointers + linked skills.
    const before = await prepareCognitionBeforeTurn({
      userId: uid,
      cid: 'conv-harness-1',
      fromUser: true,
      markdownOnly: true,
      turnText: '帮我整理本周周报',
      disabledSkillIds: new Set(['disabled-secret-skill']),
    });
    expect(before.standingItems.map((s) => s.title)).toEqual(['中文白话回复']);
    expect(before.standingBlock).toContain('中文白话回复');
    expect(before.catalogCount).toBe(1);
    expect(before.standingBlock).toContain('Ontology conditional rules catalog (read on demand)');
    expect(before.standingBlock).toContain('周报风险置顶');
    expect(before.pointerCount).toBe(1);
    const weeklyRuleRecId = /md-rule:personal:[^\s;)]+/.exec(before.rulePointerBlock)?.[0] || '';
    expect(weeklyRuleRecId).toMatch(/^md-rule:personal:r_[0-9a-f]{8}$/);
    expect(before.linkedSkillPointers.map((s) => s.skillId)).toEqual(['weekly-report-format']);
    expect(before.linkedSkillBlock).toContain('weekly-report-format');
    expect(before.promptAppend).toContain('Ontology conditional rules catalog (read on demand)');
    expect(before.promptAppend).toContain('Linked cognition skills');
    expect(before.promptAppend).not.toContain('missing-skill');
    expect(before.promptAppend).not.toContain('disabled-secret-skill');
    expect(before.promptAppend).not.toContain('assistant-private-skill');
    expect(before.budget.totalChars).toBe(before.promptAppend.length);

    // 2. Entity wikilink / allowlist check in collectLinkedSkillPointers.
    const filteredOut = collectLinkedSkillPointers(uid, {
      turnText: '帮我整理本周周报',
      matchedRuleIds: [weeklyRuleRecId],
      allowedSkillIds: new Set(['other-skill']),
    });
    expect(filteredOut).toEqual([]);
    expect(collectLinkedSkillPointers(uid, {
      turnText: '帮我整理本周周报',
      matchedRuleIds: [weeklyRuleRecId],
      scope: { agentId: 'agent-private' },
      allowedSkillIds: new Set(['assistant-private-skill']),
    }).map(item => item.skillId)).toEqual(['assistant-private-skill']);

    // 3. In-Loop tool call: agent queries ONTOLOGY.md and Harness records honest L2 read receipt.
    const [queryTool] = createOntologyTools({ userId: uid, turnId, receiptRunId: turnId });
    const queryRes = JSON.parse((await queryTool.execute({ query: '周报' })).content as string);
    expect(queryRes.source).toBe('ontology-md');
    expect(queryRes.readReceipt?.status).toBe('recorded');
    expect(queryRes.readReceipt?.id).toMatch(/^ontread-/);

    // 4. After-Turn hook: reconciles L1 ontology, L2 ONTOLOGY.md read citations, AND invoked skills only.
    const after = await finalizeCognitionAfterTurn({
      userId: uid,
      cid: 'conv-harness-1',
      turnId,
      turnSuccess: true,
      isCommander: true,
      markdownOnly: true,
      standingItems: before.standingItems,
      existingCitationIds: [],
      invokedSkillIds: ['weekly-report-format'],
    });
    expect(after.l2ReadRecordIds).toContain(weeklyRuleRecId);
    expect(after.invokedSkillCitationIds).toEqual(['weekly-report-format']);
    const titles = after.addedCitations.map((c) => c.title);
    expect(titles).toContain('中文白话回复');
    expect(titles).toContain('周报风险置顶');
    expect(titles).toContain('周报格式化技能');
    const skillCit = after.addedCitations.find((c) => c.home === 'skill');
    expect(skillCit?.home_id).toBe('weekly-report-format');
    expect(skillCit?.scope).toBe('skill_invoked');

    // Deduplication check when skill-id already exists.
    const dedupAfter = await finalizeCognitionAfterTurn({
      userId: uid,
      cid: 'conv-harness-1',
      turnId,
      turnSuccess: true,
      isCommander: false,
      includeSubagentCitations: true,
      standingItems: [],
      existingCitationIds: ['skill-weekly-report-format'],
      invokedSkillIds: ['weekly-report-format'],
    });
    expect(dedupAfter.invokedSkillCitationIds).toEqual([]);

    // 5. Deep-link resolution maps BOTH ontology md-* and skill-* back to their homes.
    expect(resolveOntologyMdDeepLink(uid, weeklyRuleRecId)).toEqual({
      home: 'ontology',
      id: weeklyRuleRecId,
      moduleId: 'personal',
      recordId: weeklyRuleRecId,
    });
    expect(resolveCognitionHarnessDeepLink(uid, 'skill-weekly-report-format')).toEqual({
      home: 'skill',
      id: 'skill-weekly-report-format',
      skillId: 'weekly-report-format',
      recordId: 'skill-weekly-report-format',
    });
  });

  it('excludes a revoked historical title from the anchored catalog, rule pointers and linked skills', async () => {
    const uid = makeUid();
    writeTestSkill(uid, 'daily-format', '日报格式', '汇总工时');
    await createOntologyMd(uid, { id: 'manual', title: '工作规范' });
    await mutateOntologyMd(uid, 'manual', {
      kind: 'upsertRule', title: '日报格式', condition: '整理日报时', body: '按 [[skill:daily-format]] 执行。',
    });
    const input = { userId: uid, cid: 'daily', agentId: 'assistant', fromUser: true, turnText: '整理日报时' };
    const initial = await prepareCognitionBeforeTurn(input);
    expect(initial.rulePointers[0].recordId).toMatch(/^md-rule:manual:r_/);
    expect(initial.linkedSkillBlock).toContain('daily-format');
    const file = userPersonalBotRulesFile(uid, input.agentId);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify({ version: 1, agentId: input.agentId, rules: [{
      ruleId: 'legacy', assetId: 'md-rule:manual:日报格式', assetVersion: '2', purpose: '日报',
      confirmedAt: '2026-01-01', revokedAt: '2026-01-02',
    }] }));
    const revoked = await prepareCognitionBeforeTurn({ ...input, cid: 'fresh' });
    expect(revoked.catalogCount).toBe(0);
    expect(revoked.rulePointers).toEqual([]);
    expect(revoked.linkedSkillPointers).toEqual([]);
    expect(revoked.promptAppend).not.toContain(initial.rulePointers[0].recordId);
  });

  it('wraps cognition tools transparently with home/action observations and leaves unrelated tools untouched', async () => {
    const observations: CognitionToolObservation[] = [];
    const plainTool = {
      name: 'read_file',
      description: 'read file',
      async execute() { return { content: 'plain' }; },
    };
    const ontTool = {
      name: 'cognition_ontology_query',
      description: 'query ontology',
      async execute(input: Record<string, unknown>) {
        return { content: JSON.stringify({ query: input.query }) };
      },
    };
    const skillTool = {
      name: 'run_skill',
      description: 'run skill',
      async execute() {
        return { content: 'blocked', isError: true };
      },
    };

    const wrapped = wrapCognitionTools([plainTool, ontTool, skillTool], {
      userId: 'u-wrap-test',
      isCommander: true,
      onObservation: (obs) => {
        observations.push(obs);
        throw new Error('telemetry sink offline');
      },
    });

    expect(wrapped[0]).toBe(plainTool);
    const plainRes = await wrapped[0].execute({});
    expect(plainRes).toEqual({ content: 'plain' });

    const ontRes = await wrapped[1].execute({ recordId: 'md-rule:personal:示例' });
    expect(ontRes).toEqual({ content: JSON.stringify({ query: undefined }) });

    const skillRes = await wrapped[2].execute({ skill_id: 'ppt-review' });
    expect(skillRes).toEqual({ content: 'blocked', isError: true });

    expect(observations.length).toBe(2);
    expect(observations[0]).toMatchObject({
      toolName: 'cognition_ontology_query',
      home: 'ontology',
      action: 'read',
      targetId: 'md-rule:personal:示例',
      ok: true,
    });
    expect(observations[1]).toMatchObject({
      toolName: 'run_skill',
      home: 'skill',
      action: 'execute',
      targetId: 'ppt-review',
      ok: false,
    });
  });

  it('auto-migrates legacy cognition-store.json on first turn before reading standing ONTOLOGY.md rules', async () => {
    const uid = makeUid();
    const now = '2026-12-01T00:00:00.000Z';
    const { editCognitionDocument } = await import('../../../../src/main/features/cognition_kernel/store');
    const { readOntologyMd } = await import('../../../../src/main/features/cognition/ontology-md/store');
    const { resetOntologyMdMigrationCache } = await import('../../../../src/main/features/cognition/ontology-md/migrate');

    await editCognitionDocument(uid, (doc) => {
      doc.ontology = {
        schemaVersion: 1,
        ownerId: uid,
        revision: 1,
        records: {
          'mod-personal': {
            kind: 'module',
            id: 'mod-personal',
            version: 1,
            status: 'active',
            createdAt: now,
            updatedAt: now,
            source: { kind: 'user', label: '旧库初始创建' },
            name: '个人本体',
            description: '旧库升级样本',
            scope: { kind: 'personal' },
            access: 'task',
          },
          'rule-1': {
            kind: 'rule',
            id: 'rule-1',
            moduleId: 'mod-personal',
            version: 1,
            status: 'active',
            access: 'task',
            standing: true,
            createdAt: now,
            updatedAt: now,
            source: { kind: 'user', label: '审批确认' },
            name: '旧库迁移规则：先结论后细节',
            requirement: '汇报进展时先给结论再展开细节。',
            strength: 'required',
            condition: null,
            effect: { kind: 'note' },
            exception: '',
          },
        },
        history: [],
        receipts: {},
      };
    });
    resetOntologyMdMigrationCache(uid);
    expect(readOntologyMd(uid, 'personal')).toBeNull();

    // User chats directly after upgrade without ever opening the Ontology UI page.
    const before = await prepareCognitionBeforeTurn({
      userId: uid,
      cid: 'conv-upgrade-turn-1',
      fromUser: true,
      markdownOnly: true,
      turnText: '请汇报今天的进展',
    });

    expect(readOntologyMd(uid, 'personal')).not.toBeNull();
    expect(before.standingItems.map((s) => s.title)).toContain('旧库迁移规则：先结论后细节');
    expect(before.standingBlock).toContain('旧库迁移规则：先结论后细节');
  });
});
