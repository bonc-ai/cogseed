import * as fs from 'node:fs';
import { randomBytes } from 'node:crypto';
import { afterEach, describe, expect, it } from 'vitest';
import * as path from 'node:path';
import {
  userCognitionDir,
  userOntologyDir,
  userOntologyMdMigrationMarkerFile,
  userRoot,
  userSkillsDir,
} from '../../../../src/main/paths';
import { createOntologyMd, mutateOntologyMd, readOntologyMd, setOntologyMdStatus } from '../../../../src/main/features/cognition/ontology-md/store';
import { localCalendarDay } from '../../../../src/main/features/cognition/ontology-shared/calendar-day';
import { runOntologyTaskQuery } from '../../../../src/main/features/cognition/ontology-md/task-query';
import { readTaskRuleDigest } from '../../../../src/main/features/cognition/ontology-md/task-rule-digest';
import { listOntologyQueryReadReceipts } from '../../../../src/main/features/cognition/ontology-shared/query-receipt';
import { buildRuntimeOntologyContext } from '../../../../src/main/features/cogseed_backend/runtime-asset-context';
import { createTranscriptMemoryTools } from '../../../../src/main/model/core-agent/transcript-memory-tools';
import { resolveAppliedOntologyRecordPins } from '../../../../src/main/features/kstar/evolution-ontology-observation';
import { resolveOntologyRecordRefForUser } from '../../../../src/main/features/cognition/ontology-md/record-ref';
import { shouldPreferOntologyMdForStanding } from '../../../../src/main/features/cognition/ontology-md/standing';
import { queryOntologyMdInventory } from '../../../../src/main/features/cognition/ontology-md/query';
import { selectStandingOntologyMd } from '../../../../src/main/features/cognition/ontology-md/standing';
import { selectApplicableRulePointersWithSemantic } from '../../../../src/main/features/cognition/ontology-md/rule-pointers';
import { editOntologyMdInLoop } from '../../../../src/main/features/cognition/ontology-md/edit-service';
import { prepareCognitionBeforeTurn } from '../../../../src/main/features/cognition/harness/cognition-harness';
import { finalizeOntologyUsageCitations } from '../../../../src/main/features/cognition/ontology-shared/usage-receipt';
import { queryOntologyMdByTopic } from '../../../../src/main/features/cognition/ontology-md/query';
import { mdRecordFingerprintIn } from '../../../../src/main/features/cognition/ontology-md/ref-id';
import { cognitionStorePath } from '../../../../src/main/features/cognition_kernel/store';
import { upsertSkillReference } from '../../../../src/main/features/cognition/skill-home';
import { createOntologyTools } from '../../../../src/main/model/core-agent/ontology-tools';

const createdUids: string[] = [];

function makeUid(): string {
  const uid = `u-ontmd-qsync-${randomBytes(4).toString('hex')}`;
  createdUids.push(uid);
  return uid;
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

describe('Markdown-first Ontology AI query, writeback sync, and scan patches', () => {
  it('routes cognition_ontology_query directly to ONTOLOGY.md with scope & privacy enforcement', async () => {
    const uid = makeUid();
    await createOntologyMd(uid, {
      id: 'personal',
      title: '个人本体',
      description: '个人协作原则与核心实体',
      scope: 'personal',
      access: 'task',
    });
    await mutateOntologyMd(uid, 'personal', {
      kind: 'upsertRule',
      title: '回复采用白话中文',
      body: '解释技术细节时优先用白话中文。',
    });
    await mutateOntologyMd(uid, 'personal', {
      kind: 'upsertRule',
      title: '周报附带风险项',
      condition: '整理周报时',
      body: '整理周报时单列未解决风险与阻塞。',
    });
    await mutateOntologyMd(uid, 'personal', {
      kind: 'upsertEntity',
      name: '核心研发',
      entityType: '人物',
      relations: [{ predicate: '负责', target: '本体架构', targetKind: 'entity', status: '当前', sources: [] }],
      facts: [{ key: '语言偏好', value: '中文', status: '当前', sources: [] }],
    });
    // Re-upserting an existing typed entity must update in place without duplicating the heading.
    await mutateOntologyMd(uid, 'personal', {
      kind: 'upsertEntity',
      name: '核心研发',
      entityType: '人物',
      summary: '负责本体与运行环改造',
      relations: [{ predicate: '负责', target: '本体架构', targetKind: 'entity', status: '当前', sources: [] }],
      facts: [{ key: '语言偏好', value: '白话中文', status: '当前', sources: [] }],
    });
    await mutateOntologyMd(uid, 'personal', {
      kind: 'upsertConcept',
      name: '人物',
      description: '参与协作的真实个体',
      boundary: '仅记录已确认身份',
    });
    expect(readOntologyMd(uid, 'personal')!.parsed.entities.filter((e) => e.name === '核心研发')).toHaveLength(1);
    expect(readOntologyMd(uid, 'personal')!.parsed.entities[0].summary).toContain('负责本体与运行环改造');
    await createOntologyMd(uid, {
      id: 'private-notes',
      title: '私有备忘本体',
      scope: 'personal',
      access: 'owner_only',
    });
    await mutateOntologyMd(uid, 'private-notes', {
      kind: 'upsertRule',
      title: '机密备忘',
      condition: '私人备忘时',
      body: '仅本人可见的私人备忘。',
    });

    const [taskTool] = createOntologyTools({ userId: uid });

    // 1. Inventory respects owner_only boundary.
    const invTask = JSON.parse((await taskTool.execute({})).content as string);
    expect(invTask.source).toBe('ontology-md');
    expect(invTask.ontologies.map((o: { id: string }) => o.id)).toEqual(['md:personal']);
    expect(invTask.scopeExcluded.ownerOnly).toBe(1);

    const invOwner = queryOntologyMdInventory(uid, { scope: { allowOwnerOnly: true } });
    expect((invOwner.ontologies as { id: string }[]).map(o => o.id).sort()).toEqual(['md:personal', 'md:private-notes']);

    // 2. Topic query hits on-demand rule & entity while excluding owner_only.
    const topicHit = JSON.parse((await taskTool.execute({ query: '周报' })).content as string);
    expect(topicHit.source).toBe('ontology-md');
    expect(topicHit.emptyResult).toBe(false);
    expect(topicHit.rules.some((r: { title: string }) => r.title === '周报附带风险项')).toBe(true);
    expect(topicHit.scopeExcluded.ownerOnly).toBe(1);

    const secretMiss = JSON.parse((await taskTool.execute({ query: '机密备忘' })).content as string);
    expect(secretMiss.emptyResult).toBe(true);
    expect(secretMiss.scopeExcluded.ownerOnly).toBe(1);

    // 3. Record read returns full ONTOLOGY.md or specific rule / entity / concept.
    const fullRead = JSON.parse((await taskTool.execute({ recordId: 'md:personal' })).content as string);
    expect(fullRead.source).toBe('ontology-md');
    expect(fullRead.markdown).toContain('## 规则');
    expect(fullRead.markdown).toContain('- **适用**：整理周报时');
    expect(fullRead.markdown).toContain('回复采用白话中文');

    const entityRead = JSON.parse((await taskTool.execute({ recordId: 'md-entity:personal:核心研发' })).content as string);
    expect(entityRead.source).toBe('ontology-md');
    expect(entityRead.kind).toBe('entity');
    expect(entityRead.name).toBe('核心研发');
    expect(entityRead.entityType).toBe('人物');
    expect(entityRead.summary).toContain('负责本体与运行环改造');

    const conceptRead = JSON.parse((await taskTool.execute({ recordId: 'md-concept:personal:人物' })).content as string);
    expect(conceptRead.source).toBe('ontology-md');
    expect(conceptRead.kind).toBe('concept');
    expect(conceptRead.name).toBe('人物');
    expect(conceptRead.boundary).toBe('仅记录已确认身份');
    await setOntologyMdStatus(uid, 'personal', 'archived');
    const archived = JSON.parse((await taskTool.execute({ recordId: 'md:personal' })).content as string);
    expect(archived).toMatchObject({ status: 'blocked', code: 'not_found' });
    expect(archived).not.toHaveProperty('markdown');
  });

  it('serves runOntologyTaskQuery natively from ONTOLOGY.md with 1-hop links, scope exclusion, and md-* readRefs', async () => {
    const uid = makeUid();
    await createOntologyMd(uid, { id: 'personal', title: '个人本体', scope: 'personal', access: 'task' });
    await mutateOntologyMd(uid, 'personal', {
      kind: 'upsertRule',
      title: '周报汇总规则',
      condition: '周报归档时',
      body: '周报提交前必须先过 [[核心研发]] 检查。',
    });
    await mutateOntologyMd(uid, 'personal', {
      kind: 'upsertEntity',
      name: '星云计划',
      entityType: '项目',
      relations: [{ predicate: '负责人', target: '林工', targetKind: 'entity', status: '当前', sources: [] }],
      facts: [],
    });
    await mutateOntologyMd(uid, 'personal', {
      kind: 'upsertEntity',
      name: '林工',
      entityType: '人物',
      relations: [],
      facts: [{ key: '邮箱', value: 'lin@example.test', status: '当前', sources: [] }],
    });
    await createOntologyMd(uid, { id: 'secret-vault', title: '私密空间', scope: 'personal', access: 'owner_only' });
    await mutateOntologyMd(uid, 'secret-vault', {
      kind: 'upsertRule',
      title: '私有密钥口令',
      body: '绝不对外暴露的私人规则。',
    });

    const res = await runOntologyTaskQuery({
      userId: uid,
      query: '星云计划',
      queries: ['周报'],
      at: localCalendarDay(),
      purpose: '周报归档',
    });

    expect(res.modules.map((m) => m.id)).toEqual(['personal']);
    expect(res.facts.some((f) => f.statement.includes('星云计划 · 负责人 · 林工'))).toBe(true);
    expect(res.facts.some((f) => f.statement.includes('林工 · 邮箱 · lin@example.test'))).toBe(true);
    expect(res.rules.some((r) => r.name === '周报汇总规则' && r.match === 'matched')).toBe(true);
    const secretDoc = readOntologyMd(uid, 'secret-vault')!.parsed;
    expect(res.scopeExcluded.ownerOnly.modules).toBe(1);
    expect(res.scopeExcluded.ownerOnly.records).toBe(
      secretDoc.rules.length + secretDoc.entities.length + secretDoc.concepts.length,
    );
    expect(res.readRefs.some((r) => r.moduleId === 'personal' && r.recordId.startsWith('md-entity:personal:'))).toBe(true);
    const ruleHit = res.rules.find((r) => r.name === '周报汇总规则')!;
    expect(res.readRefs.some((r) => r.moduleId === 'personal' && r.recordId === ruleHit.source.recordId)).toBe(true);
    expect(JSON.stringify(res)).not.toContain('私有密钥口令');

    const scoped = await runOntologyTaskQuery({
      userId: uid, query: '负责人', moduleId: 'md:personal',
      entityId: 'md-entity:personal:星云计划', at: localCalendarDay(),
    });
    expect(scoped.facts.map((row) => row.statement)).toEqual(['星云计划 · 负责人 · 林工']);

    const historical = await runOntologyTaskQuery({
      userId: uid, query: '星云计划', at: '2020-01-01',
    });
    expect(historical.sourceCoverage.complete).toBe(false);
    expect(historical.uncertainFacts).not.toHaveLength(0);
    expect(historical.facts).toHaveLength(0);

    const miss = await runOntologyTaskQuery({ userId: uid, query: '无关冷门词xyz', at: localCalendarDay() });
    expect(miss.modules).toHaveLength(0);
    expect(miss.availableModules?.map((m) => m.id)).toEqual(['personal']);

    await expect(runOntologyTaskQuery({
      userId: uid,
      query: '私有密钥口令',
      moduleId: 'secret-vault',
      at: localCalendarDay(),
    })).rejects.toMatchObject({ code: 'not_authorized' });
  });

  it('serves readTaskRuleDigest natively from ONTOLOGY.md and records md-rule receipts', async () => {
    const uid = makeUid();
    const runId = 'kstar-digest-md-1';
    await createOntologyMd(uid, { id: 'personal', title: '个人本体', scope: 'personal', access: 'task' });
    await mutateOntologyMd(uid, 'personal', {
      kind: 'upsertRule',
      title: '发布前检查规范',
      condition: '版本发布或代码合入时',
      body: '发布前必须核对变更清单与回滚预案。',
    });

    const digest = await readTaskRuleDigest(uid, {
      goal: '准备本周版本发布检查',
      at: localCalendarDay(),
      receiptRunId: runId,
    });
    expect(digest.complete).toBe(true);
    expect(digest.rules).toHaveLength(1);
    expect(digest.rules[0]).toMatchObject({
      name: '发布前检查规范',
      module: { id: 'personal', name: '个人本体' },
    });

    const receipts = await listOntologyQueryReadReceipts(uid, runId);
    expect(receipts).toHaveLength(1);
    expect(receipts[0].recordRefs[0]).toMatchObject({
      moduleId: 'personal',
      kind: 'rule',
    });
    expect(receipts[0].recordRefs[0].recordId).toMatch(/^md-rule:personal:r_[0-9a-f]{8}$/);
  });

  it('routes buildRuntimeOntologyContext through CognitionHarness when ONTOLOGY.md is active', async () => {
    const uid = makeUid();
    const taskId = 'rt-task-harness-1';
    const skillDir = path.join(userSkillsDir(uid), 'release-checklist');
    fs.mkdirSync(skillDir, { recursive: true });
    fs.writeFileSync(
      path.join(skillDir, 'SKILL.md'),
      '---\nname: 发布检查清单\ndescription: 核对上线前必查项目\nversion: 1\n---\n\n# 发布检查清单\n',
      'utf8',
    );

    await createOntologyMd(uid, { id: 'personal', title: '个人本体', scope: 'personal', access: 'task' });
    await mutateOntologyMd(uid, 'personal', {
      kind: 'upsertRule',
      title: '简洁输出底线',
      body: '始终直接给出关键结论。',
    });
    await mutateOntologyMd(uid, 'personal', {
      kind: 'upsertRule',
      title: '版本上线守则',
      condition: '执行版本上线时',
      body: '上线前按 [[skill:release-checklist]] 完成检查。',
    });

    const items = await buildRuntimeOntologyContext(uid, taskId, {
      taskText: '执行版本上线并检查回滚方案',
      purpose: '版本上线',
      allowedSkillIds: ['release-checklist'],
    });
    expect(items).toHaveLength(1);
    expect(items[0].label).toBe('Task ontology');
    expect(items[0].content).toContain('始终直接给出关键结论');
    expect(items[0].content).toContain('版本上线守则');
    expect(items[0].content).toContain('release-checklist');

    const receipts = await listOntologyQueryReadReceipts(uid, taskId);
    expect(receipts.length).toBeGreaterThanOrEqual(1);
    const conciseRule = readOntologyMd(uid, 'personal')!.parsed.rules.find((r) => r.title === '简洁输出底线')!;
    expect(receipts[0].recordRefs.some((r) => r.recordId === `md-rule:personal:${conciseRule.anchorId}`)).toBe(true);
  });

  it('serves transcript_corrections_query from ONTOLOGY.md and pins KSTAR observation versions for md-* records', async () => {
    const uid = makeUid();
    await createOntologyMd(uid, { id: 'personal', title: '个人本体', scope: 'personal', access: 'task' });
    await mutateOntologyMd(uid, 'personal', {
      kind: 'upsertEntity',
      name: '规范项目名',
      entityType: '项目',
      summary: '标准拼写',
    });
    await mutateOntologyMd(uid, 'personal', {
      kind: 'upsertRule',
      title: '转写术语规范',
      body: '统一使用标准拼写。',
    });
    await createOntologyMd(uid, { id: 'private-md', title: '私密', scope: 'personal', access: 'owner_only' });

    const [tool] = createTranscriptMemoryTools({ userId: uid, cid: 'chat-transcript-md' });
    const res = JSON.parse((await tool.execute({ moduleId: 'personal' })).content as string);
    const personalParsed = readOntologyMd(uid, 'personal')!.parsed;
    const projectEnt = personalParsed.entities.find((e) => e.name === '规范项目名')!;
    const transRule = personalParsed.rules.find((r) => r.title === '转写术语规范')!;
    expect(res.canonicalNames.some((n: { id: string; name: string }) => (
      n.id === `md-entity:personal:${projectEnt.anchorId}` && n.name === '规范项目名'
    ))).toBe(true);

    const blocked = JSON.parse((await tool.execute({ moduleId: 'private-md' })).content as string);
    expect(blocked.code).toBe('not_authorized');

    const transRecId = `md-rule:personal:${transRule.anchorId}`;
    const { recordVersions } = await resolveAppliedOntologyRecordPins(uid, [transRecId]);
    expect(recordVersions).toEqual({ [transRecId]: 3 });
  });

  it('sanitizes slash titles in query receipts and resolves scoped md-* refs', async () => {
    const uid = makeUid();
    await createOntologyMd(uid, { id: 'personal', title: '个人本体', scope: 'personal', access: 'task' });
    await mutateOntologyMd(uid, 'personal', {
      kind: 'upsertRule',
      title: 'CI/CD 发布门禁',
      body: '合并前必须检查安全扫描。',
    });

    const [queryTool] = createOntologyTools({ userId: uid, turnId: 'turn-slash-receipt-1' });
    const qRes = JSON.parse((await queryTool.execute({ query: '发布门禁' })).content as string);
    expect(qRes.readReceipt?.status).toBe('recorded');
    const receipts = await listOntologyQueryReadReceipts(uid, 'turn-slash-receipt-1');
    const cicdRule = readOntologyMd(uid, 'personal')!.parsed.rules.find((r) => r.title === 'CI/CD 发布门禁')!;
    expect(receipts[0]?.recordRefs[0]?.recordId).toBe(`md-rule:personal:${cicdRule.anchorId}`);

    const resolvedDirect = await resolveOntologyRecordRefForUser(uid, 'md-rule:personal:周报规范');
    expect(resolvedDirect).toMatchObject({ moduleId: 'personal', recordId: 'md-rule:personal:周报规范', via: 'exact' });
    const resolvedScoped = await resolveOntologyRecordRefForUser(uid, 'personal/md-rule:personal:周报规范');
    expect(resolvedScoped).toMatchObject({ moduleId: 'personal', recordId: 'md-rule:personal:周报规范', via: 'scoped' });
  });

  it('keeps ONTOLOGY.md authoritative after unrelated legacy store writes (one-way switch)', async () => {
    const uid = makeUid();
    await createOntologyMd(uid, { id: 'personal', title: '个人本体', scope: 'personal', access: 'task' });
    await upsertSkillReference(uid, { skillId: 'weekly-report-skill', description: '周报技能' });
    expect(fs.existsSync(cognitionStorePath(uid))).toBe(false);
    fs.mkdirSync(path.dirname(cognitionStorePath(uid)), { recursive: true });
    fs.writeFileSync(cognitionStorePath(uid), '{}\n', 'utf8');
    const future = new Date(Date.now() + 60_000);
    fs.utimesSync(cognitionStorePath(uid), future, future);
    expect(shouldPreferOntologyMdForStanding(uid)).toBe(true);
  });

  it('cites md query results and L1 standing rules so final-answer markers become usage receipts', async () => {
    const uid = makeUid();
    const turnId = 'turn-l1-cite-1';
    await createOntologyMd(uid, { id: 'personal', title: '个人本体', scope: 'personal', access: 'task' });
    await mutateOntologyMd(uid, 'personal', { kind: 'upsertRule', title: '结论先行', body: '回答先给结论。' });
    await mutateOntologyMd(uid, 'personal', { kind: 'upsertRule', title: '周报风险', condition: '整理周报时', body: '单列风险。' });
    const version = readOntologyMd(uid, 'personal')!.parsed.meta.version;

    const topic = queryOntologyMdByTopic(uid, { query: '周报' });
    const weekly = topic.rules.find((r) => r.title === '周报风险')!;
    const weeklyId = `md-rule:personal:${weekly.anchorId}`;
    expect(weekly.recordId).toBe(weeklyId);
    expect(weekly.citation).toBe(`[[ontology:personal/${weeklyId}@${version}]]`);
    expect(topic.citationPolicy).toContain('citation');

    const parsedDoc = readOntologyMd(uid, 'personal')!.parsed;
    const generalRule = parsedDoc.rules.find((r) => r.title === '结论先行')!;
    const generalId = `md-rule:personal:${generalRule.anchorId}`;
    const standing = selectStandingOntologyMd(uid);
    const generalMarker = `[[ontology:personal/${generalId}@${version}]]`;
    expect(standing.promptBlock).toContain(generalMarker);

    await prepareCognitionBeforeTurn({ userId: uid, cid: 'chat-l1-cite', fromUser: true, turnText: '你好', receiptRunId: turnId });
    const exposure = await listOntologyQueryReadReceipts(uid, turnId);
    expect(exposure.flatMap((r) => r.recordRefs.map((ref) => ref.recordId))).toContain(generalId);

    const used = await finalizeOntologyUsageCitations(uid, {
      taskRunId: turnId,
      messageId: 'msg-l1-cite-1',
      finalText: `结论：可以上线。${generalMarker}`,
    });
    expect(used).toHaveLength(1);
    expect(used[0]).toMatchObject({ recordId: generalId, recordVersion: version });
  });

  it('fingerprints a record so unrelated document edits do not break observation matching', async () => {
    const uid = makeUid();
    await createOntologyMd(uid, { id: 'personal', title: '个人本体', scope: 'personal', access: 'task' });
    await mutateOntologyMd(uid, 'personal', { kind: 'upsertRule', title: '审核门禁', body: '合并前双人审核。' });
    const id = 'md-rule:personal:审核门禁';
    const { recordFingerprints: pinned } = await resolveAppliedOntologyRecordPins(uid, [id]);
    expect(pinned[id]).toBeTruthy();

    await mutateOntologyMd(uid, 'personal', { kind: 'upsertRule', title: '无关规则', body: '与审核无关。' });
    expect(mdRecordFingerprintIn(readOntologyMd(uid, 'personal')!.parsed, id)).toBe(pinned[id]);

    await mutateOntologyMd(uid, 'personal', { kind: 'upsertRule', title: '审核门禁', body: '合并前三人审核。' });
    expect(mdRecordFingerprintIn(readOntologyMd(uid, 'personal')!.parsed, id)).not.toBe(pinned[id]);
  });

  it('strictly isolates owner_only and personal/project/workspace scopes across standing, rule-pointers, task-query, digest, topic-query, and edit-in-loop with zero title/body leakage', async () => {
    const uid = makeUid();
    const OWNER_TITLE = '仅本人可见绝密规则-OWNER-SECRET-99';
    const OWNER_BODY = '绝对不可泄露的本人私密正文 OWNER_BODY_TOK_99。';
    const OTHER_PROJECT_TITLE = '其他项目私有规则-PROJ-B-SECRET';
    const OTHER_PROJECT_BODY = '仅项目B可见正文 OTHER_PROJECT_BODY_B。';
    const OTHER_WS_TITLE = '其他工作区私有规则-WS-B-SECRET';
    const OTHER_WS_BODY = '仅工作区B可见正文 OTHER_WS_BODY_B。';

    await createOntologyMd(uid, {
      id: 'personal',
      title: '个人通用本体',
      scope: 'personal',
      access: 'task',
      markdown: [
        '---',
        'id: personal',
        'title: 个人通用本体',
        'scope: personal',
        'access: task',
        'status: active',
        'version: 1',
        '---',
        '',
        '## 规则',
        '',
        '### 个人跨项目通用规范',
        '> 适用：周报整理与发布前检查',
        '个人规则必须在所有项目和工作区可读。',
      ].join('\n'),
    });

    await createOntologyMd(uid, {
      id: 'owner-vault',
      title: '本人隐私本体',
      scope: 'personal',
      access: 'owner_only',
      markdown: [
        '---',
        'id: owner-vault',
        'title: 本人隐私本体',
        'scope: personal',
        'access: owner_only',
        'status: active',
        'version: 1',
        '---',
        '',
        '## 规则',
        '',
        `### ${OWNER_TITLE}`,
        OWNER_BODY,
        '',
        '### 隐私周报触发条文',
        '> 适用：周报整理与发布前检查',
        '禁止在任务流泄露此周报条件规则。',
      ].join('\n'),
    });

    await createOntologyMd(uid, {
      id: 'proj-alpha',
      title: '项目Alpha本体',
      scope: 'project',
      scopeId: 'proj-alpha',
      access: 'task',
      markdown: [
        '---',
        'id: proj-alpha',
        'title: 项目Alpha本体',
        'scope: project',
        'scope_id: proj-alpha',
        'access: task',
        'status: active',
        'version: 1',
        '---',
        '',
        '## 规则',
        '',
        '### Alpha发布规范',
        '> 适用：周报整理与发布前检查',
        'Alpha项目必须附带回归清单。',
      ].join('\n'),
    });

    await createOntologyMd(uid, {
      id: 'proj-beta',
      title: '项目Beta本体',
      scope: 'project',
      scopeId: 'proj-beta',
      access: 'task',
      markdown: [
        '---',
        'id: proj-beta',
        'title: 项目Beta本体',
        'scope: project',
        'scope_id: proj-beta',
        'access: task',
        'status: active',
        'version: 1',
        '---',
        '',
        '## 规则',
        '',
        `### ${OTHER_PROJECT_TITLE}`,
        '> 适用：周报整理与发布前检查',
        OTHER_PROJECT_BODY,
      ].join('\n'),
    });

    await createOntologyMd(uid, {
      id: 'ws-one',
      title: '工作区One本体',
      scope: 'workspace',
      scopeId: 'ws-one',
      access: 'task',
      markdown: [
        '---',
        'id: ws-one',
        'title: 工作区One本体',
        'scope: workspace',
        'scope_id: ws-one',
        'access: task',
        'status: active',
        'version: 1',
        '---',
        '',
        '## 规则',
        '',
        '### WorkspaceOne归档规范',
        '> 适用：周报整理与发布前检查',
        '工作区One提交须附变更单号。',
      ].join('\n'),
    });

    await createOntologyMd(uid, {
      id: 'ws-two',
      title: '工作区Two本体',
      scope: 'workspace',
      scopeId: 'ws-two',
      access: 'task',
      markdown: [
        '---',
        'id: ws-two',
        'title: 工作区Two本体',
        'scope: workspace',
        'scope_id: ws-two',
        'access: task',
        'status: active',
        'version: 1',
        '---',
        '',
        '## 规则',
        '',
        `### ${OTHER_WS_TITLE}`,
        '> 适用：周报整理与发布前检查',
        OTHER_WS_BODY,
      ].join('\n'),
    });

    const ctx = { projectId: 'proj-alpha', workspaceId: 'ws-one' };
    const assertZeroLeakage = (payload: unknown) => {
      const text = JSON.stringify(payload);
      expect(text).not.toContain(OWNER_TITLE);
      expect(text).not.toContain(OWNER_BODY);
      expect(text).not.toContain('owner-vault');
      expect(text).not.toContain('本人隐私本体');
      expect(text).not.toContain(OTHER_PROJECT_TITLE);
      expect(text).not.toContain(OTHER_PROJECT_BODY);
      expect(text).not.toContain('proj-beta');
      expect(text).not.toContain(OTHER_WS_TITLE);
      expect(text).not.toContain(OTHER_WS_BODY);
      expect(text).not.toContain('ws-two');
    };

    // 1. standing
    const standing = selectStandingOntologyMd(uid, ctx);
    assertZeroLeakage(standing);
    const standingMods = new Set([
      ...standing.items.map((i) => i.moduleId),
      ...(standing.catalog ?? []).map((c) => c.moduleId),
    ]);
    expect(standingMods).toEqual(new Set(['personal', 'proj-alpha', 'ws-one']));

    // 2. rule-pointers (incl. semantic wrapper)
    const pointers = await selectApplicableRulePointersWithSemantic(uid, '周报整理与发布前检查', ctx);
    assertZeroLeakage(pointers);
    expect(pointers.pointers.map((p) => p.moduleId).sort()).toEqual(['personal', 'proj-alpha', 'ws-one']);

    // 3. task-query
    const tq = await runOntologyTaskQuery({
      userId: uid,
      query: '周报 规范 归档',
      at: '2026-12-14',
      context: ctx,
    });
    assertZeroLeakage(tq);
    expect(tq.modules.map((m) => m.id).sort()).toEqual(['personal', 'proj-alpha', 'ws-one']);
    expect(tq.scopeExcluded.ownerOnly.modules).toBe(1);
    expect(tq.scopeExcluded.otherScope.modules).toBe(2);

    // 4. task-rule-digest
    const digest = await readTaskRuleDigest(uid, {
      goal: '周报整理与发布前检查',
      at: '2026-12-14',
      context: ctx,
    });
    assertZeroLeakage(digest);
    expect(digest.rules.map((r) => r.module.id).sort()).toEqual(['personal', 'proj-alpha', 'ws-one']);

    // 5. queryOntologyMdByTopic
    const topicRes = queryOntologyMdByTopic(uid, { query: '周报 规范', context: ctx });
    assertZeroLeakage(topicRes);
    expect(topicRes.modules.map((m) => m.id).sort()).toEqual(['personal', 'proj-alpha', 'ws-one']);
    expect(topicRes.scopeExcluded).toEqual({ ownerOnly: 1, otherScope: 2 });

    // 6. editOntologyMdInLoop (owned project turn with allowOwnerOnly: false cannot modify owner_only or cross-scope)
    const { activateUser } = await import('../../../../src/main/features/users');
    const { createConversation } = await import('../../../../src/main/features/chats');
    const { appendJsonlAtomic, writeJson } = await import('../../../../src/main/storage');
    const { projectMetaFile } = await import('../../../../src/main/paths');
    const { conversationMessageFile } = await import('../../../../src/main/util/project-layout');
    const { respondInteraction, setInteractionBroadcast } = await import('../../../../src/main/features/chat_events/interaction-hub');
    activateUser(uid);
    const cid = 'conv-scope-iso';
    const mid = 'msg-scope-iso';
    const taskText = '请帮我更新项目Alpha本体规则 Alpha新规则';
    await writeJson(projectMetaFile(uid, 'proj-alpha'), { project_id: 'proj-alpha', name: '项目Alpha' });
    await createConversation(uid, { conversationId: cid, title: 'Scope isolation', kind: 'normal', projectId: 'proj-alpha' });
    await appendJsonlAtomic(conversationMessageFile(uid, cid, 'proj-alpha'), {
      id: mid, from: 'user', to: ['commander'], text: taskText, ts: new Date().toISOString(),
    });
    setInteractionBroadcast((owner, event) => {
      const request = event as { type: string; interactionId: string };
      if (owner === uid && request.type === 'chat.interaction.requested') {
        void respondInteraction(request.interactionId, { decision: 'allow' });
      }
    });
    try {
      const loopHost = {
        userId: uid,
        cid,
        turnId: 'turn-scope-iso',
        sourceMessageId: mid,
        sourceMessageFromUser: true,
        taskText,
        allowOwnerOnly: false,
        context: ctx,
      };
      const editOwner = await editOntologyMdInLoop(uid, loopHost, {
        operation: 'upsert_rule',
        ontologyId: 'owner-vault',
        expectedVersion: 1,
        title: '越权修改',
        body: '不应成功',
        reason: 'scope isolation check',
      });
      expect(editOwner.status).toBe('blocked');
      assertZeroLeakage(editOwner.reason);

      const editOtherProj = await editOntologyMdInLoop(uid, loopHost, {
        operation: 'upsert_rule',
        ontologyId: 'proj-beta',
        expectedVersion: 1,
        title: '跨项目修改',
        body: '不应成功',
        reason: 'scope isolation check',
      });
      expect(editOtherProj.status).toBe('blocked');

      const editOtherWs = await editOntologyMdInLoop(uid, loopHost, {
        operation: 'upsert_rule',
        ontologyId: 'ws-two',
        expectedVersion: 1,
        title: '跨工作区修改',
        body: '不应成功',
        reason: 'scope isolation check',
      });
      expect(editOtherWs.status).toBe('blocked');

      const editOwnProj = await editOntologyMdInLoop(uid, loopHost, {
        operation: 'upsert_rule',
        ontologyId: 'proj-alpha',
        expectedVersion: 1,
        title: 'Alpha新规则',
        body: '匹配作用域允许编辑。',
        reason: 'same project scope',
      });
      expect(editOwnProj.status).toBe('applied');
    } finally {
      setInteractionBroadcast(null);
    }
  });
});
