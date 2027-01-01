import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { randomBytes } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { readTask, readSession, getConversation, reception } = vi.hoisted(() => ({
  readTask: vi.fn(),
  readSession: vi.fn(),
  getConversation: vi.fn(),
  reception: vi.fn(),
}));

vi.mock('../../../../src/main/features/cogseed_backend/task-store', async (importOriginal) => ({
  ...await importOriginal<typeof import('../../../../src/main/features/cogseed_backend/task-store')>(),
  readCogSeedTaskByRequestId: readTask,
}));
vi.mock('../../../../src/main/features/cogseed_backend/session-store', async (importOriginal) => ({
  ...await importOriginal<typeof import('../../../../src/main/features/cogseed_backend/session-store')>(),
  readCogSeedSession: readSession,
}));
vi.mock('../../../../src/main/features/chats', async (importOriginal) => ({
  ...await importOriginal<typeof import('../../../../src/main/features/chats')>(),
  getConversation,
}));
vi.mock('../../../../src/main/features/cogseed_backend/runtime-tool-policy', async (importOriginal) => ({
  ...await importOriginal<typeof import('../../../../src/main/features/cogseed_backend/runtime-tool-policy')>(),
  isA2AReceptionRequest: reception,
}));

let root: string;
let previousRoot: string | undefined;

function makeUid(): string {
  return `u-ontmd-hyb-${randomBytes(4).toString('hex')}`;
}

beforeEach(() => {
  vi.resetModules();
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'cogseed-ontmd-hybrid-'));
  previousRoot = process.env.COGSEED_WORKSPACE_ROOT;
  process.env.COGSEED_WORKSPACE_ROOT = root;
  readTask.mockReset();
  readSession.mockReset();
  getConversation.mockReset();
  reception.mockReset().mockResolvedValue(false);
});

afterEach(() => {
  vi.restoreAllMocks();
  if (previousRoot === undefined) delete process.env.COGSEED_WORKSPACE_ROOT;
  else process.env.COGSEED_WORKSPACE_ROOT = previousRoot;
  fs.rmSync(root, { recursive: true, force: true });
});

describe('ONTOLOGY.md async hybrid query pipeline', () => {
  it('enforces permission-first filtering across owner_only, archived, project, and workspace scopes even with 1.0 semantic cosine', async () => {
    const uid = makeUid();
    const { createOntologyMd, mutateOntologyMd, setOntologyMdStatus } = await import('../../../../src/main/features/cognition/ontology-md/store');
    const {
      queryOntologyMdByTopicHybrid,
      runOntologyMdTaskQueryHybrid,
    } = await import('../../../../src/main/features/cognition/ontology-md/query');
    const { localCalendarDay } = await import('../../../../src/main/features/cognition/ontology-shared/calendar-day');

    const OWNER_MARKER = 'OWNER_ONLY_SECRET_MARKER';
    const ARCHIVED_MARKER = 'ARCHIVED_SECRET_MARKER';
    const OTHER_PROJ_MARKER = 'OTHER_PROJECT_SECRET_MARKER';
    const OTHER_WS_MARKER = 'OTHER_WORKSPACE_SECRET_MARKER';

    // Visible personal + active matching project/workspace
    await createOntologyMd(uid, { id: 'personal', title: '个人公开规范', scope: 'personal', access: 'task' });
    await mutateOntologyMd(uid, 'personal', {
      kind: 'upsertRule',
      title: '公开差旅住宿原则',
      condition: '报销出差住宿时',
      body: '异地住宿金额按城市分档执行，关联 [[共享桥梁]]。',
    });

    await createOntologyMd(uid, { id: 'proj-alpha', title: 'Alpha项目规范', scope: 'project', scopeId: 'proj-alpha', access: 'task' });
    await mutateOntologyMd(uid, 'proj-alpha', {
      kind: 'upsertEntity',
      name: 'Alpha发布窗口',
      entityType: '机制',
      summary: '每周四下午开放发布窗口。',
    });

    await createOntologyMd(uid, { id: 'ws-alpha', title: '工作区Alpha', scope: 'workspace', scopeId: 'ws-alpha', access: 'task' });
    await mutateOntologyMd(uid, 'ws-alpha', {
      kind: 'upsertRule',
      title: '工作区Alpha归档要求',
      body: '交付材料附变更单号。',
    });

    // Restricted #1: owner_only
    await createOntologyMd(uid, { id: 'owner-vault', title: '仅本人私密库', scope: 'personal', access: 'owner_only' });
    await mutateOntologyMd(uid, 'owner-vault', {
      kind: 'upsertRule',
      title: OWNER_MARKER,
      body: `绝密条文 ${OWNER_MARKER} [[共享桥梁]]`,
    });

    // Restricted #2: archived
    await createOntologyMd(uid, { id: 'archived-doc', title: '已归档历史库', scope: 'personal', access: 'task' });
    await mutateOntologyMd(uid, 'archived-doc', {
      kind: 'upsertRule',
      title: ARCHIVED_MARKER,
      body: `历史归档条文 ${ARCHIVED_MARKER} [[共享桥梁]]`,
    });
    await setOntologyMdStatus(uid, 'archived-doc', 'archived');

    // Restricted #3: other project
    await createOntologyMd(uid, { id: 'proj-beta', title: 'Beta项目库', scope: 'project', scopeId: 'proj-beta', access: 'task' });
    await mutateOntologyMd(uid, 'proj-beta', {
      kind: 'upsertRule',
      title: OTHER_PROJ_MARKER,
      body: `其他项目条文 ${OTHER_PROJ_MARKER} [[共享桥梁]]`,
    });

    // Restricted #4: other workspace
    await createOntologyMd(uid, { id: 'ws-beta', title: '工作区Beta', scope: 'workspace', scopeId: 'ws-beta', access: 'task' });
    await mutateOntologyMd(uid, 'ws-beta', {
      kind: 'upsertRule',
      title: OTHER_WS_MARKER,
      body: `其他工作区条文 ${OTHER_WS_MARKER} [[共享桥梁]]`,
    });

    const ctx = { projectId: 'proj-alpha', workspaceId: 'ws-alpha' };
    const embeddedTexts: string[] = [];
    // Identical unit vector for EVERY text => cosine = 1.0 across the board!
    const allOneEmbedder = async (texts: readonly string[]) => {
      embeddedTexts.push(...texts);
      return texts.map(() => [1, 0, 0]);
    };

    const assertZeroLeak = (payload: unknown) => {
      const serialized = JSON.stringify(payload);
      for (const secret of [OWNER_MARKER, ARCHIVED_MARKER, OTHER_PROJ_MARKER, OTHER_WS_MARKER, 'owner-vault', 'archived-doc', 'proj-beta', 'ws-beta']) {
        expect(serialized).not.toContain(secret);
      }
    };

    // 1. Topic hybrid query: zero leakage & restricted texts never even reach embedTexts
    const topicRes = await queryOntologyMdByTopicHybrid(uid, {
      query: '外地过夜住店能花多少钱',
      context: ctx,
      embedTexts: allOneEmbedder,
    });
    assertZeroLeak(topicRes);
    expect(topicRes.scopeExcluded).toEqual({ ownerOnly: 1, otherScope: 2 });
    expect(topicRes.modules.map((m) => m.id).sort()).toEqual(['personal', 'proj-alpha', 'ws-alpha']);
    for (const secret of [OWNER_MARKER, ARCHIVED_MARKER, OTHER_PROJ_MARKER, OTHER_WS_MARKER]) {
      expect(embeddedTexts.join('\n')).not.toContain(secret);
    }

    // 2. Task hybrid query: zero leakage & restricted texts never reach embedTexts
    embeddedTexts.length = 0;
    const taskRes = await runOntologyMdTaskQueryHybrid(
      { userId: uid, query: '外地过夜住店能花多少钱', at: localCalendarDay(), context: ctx },
      { embedTexts: allOneEmbedder },
    );
    assertZeroLeak(taskRes);
    expect(taskRes.scopeExcluded.ownerOnly.modules).toBe(1);
    expect(taskRes.scopeExcluded.otherScope.modules).toBe(2);
    expect(taskRes.modules.map((m) => m.id).sort()).toEqual(['personal', 'proj-alpha', 'ws-alpha']);
    for (const secret of [OWNER_MARKER, ARCHIVED_MARKER, OTHER_PROJ_MARKER, OTHER_WS_MARKER]) {
      expect(embeddedTexts.join('\n')).not.toContain(secret);
    }

    // 3. Explicit moduleId pointing to any restricted/archived doc throws not_authorized before embedding
    embeddedTexts.length = 0;
    for (const forbiddenModule of ['owner-vault', 'archived-doc', 'proj-beta', 'ws-beta']) {
      await expect(queryOntologyMdByTopicHybrid(uid, {
        query: '测试',
        moduleId: forbiddenModule,
        context: ctx,
        embedTexts: allOneEmbedder,
      })).rejects.toMatchObject({ code: 'not_authorized' });
      await expect(runOntologyMdTaskQueryHybrid(
        { userId: uid, query: '测试', moduleId: forbiddenModule, at: localCalendarDay(), context: ctx },
        { embedTexts: allOneEmbedder },
      )).rejects.toMatchObject({ code: 'not_authorized' });
    }
    expect(embeddedTexts).toEqual([]);
  });

  it('hits zero-bigram-overlap Chinese paraphrases via semantic ranking while filtering noise and keeping sync APIs synchronous', async () => {
    const uid = makeUid();
    const { createOntologyMd, mutateOntologyMd } = await import('../../../../src/main/features/cognition/ontology-md/store');
    const {
      queryOntologyMdByTopic,
      queryOntologyMdByTopicHybrid,
      runOntologyMdTaskQuery,
      runOntologyMdTaskQueryHybrid,
    } = await import('../../../../src/main/features/cognition/ontology-md/query');
    const { localCalendarDay } = await import('../../../../src/main/features/cognition/ontology-shared/calendar-day');

    await createOntologyMd(uid, { id: 'personal', title: '协作准则', scope: 'personal', access: 'task' });
    await mutateOntologyMd(uid, 'personal', {
      kind: 'upsertRule',
      title: '差旅住宿分档标准',
      condition: '核算差旅费用时',
      body: '异地住宿金额按城市分档执行，超额部分不予核销。',
    });
    await mutateOntologyMd(uid, 'personal', {
      kind: 'upsertEntity',
      name: '差旅财务组',
      entityType: '团队',
      summary: '负责出差凭据审核与打款。',
    });
    await mutateOntologyMd(uid, 'personal', {
      kind: 'upsertRule',
      title: '海运清关流程',
      body: '货轮靠泊港口后须向海关递交报关单。',
    });

    // Zero overlapping CJK bigrams with "差旅住宿分档标准 / 异地住宿金额按城市分档执行，超额部分不予核销。"
    const paraphrase = '外地过夜住店能花多少钱';

    // Sync API stays strictly synchronous and returns empty without embeddings on pure paraphrase
    const syncTopic = queryOntologyMdByTopic(uid, { query: paraphrase });
    expect(syncTopic).not.toBeInstanceOf(Promise);
    expect(syncTopic.emptyResult).toBe(true);

    const syncTask = runOntologyMdTaskQuery({ userId: uid, query: paraphrase, at: localCalendarDay() });
    expect(syncTask).not.toBeInstanceOf(Promise);
    expect(syncTask.rules).toHaveLength(0);
    expect(syncTask.facts).toHaveLength(0);

    // Vectors: rule cos = 0.78, entity cos = 0.64, unrelated sea rule cos = 0.42 (< 0.50 floor)
    const embedTexts = async (texts: readonly string[]) => texts.map((text) => {
      if (text === paraphrase) return [1, 0, 0];
      if (text.includes('异地住宿')) return [0.78, Math.sqrt(1 - 0.78 * 0.78), 0];
      if (text.includes('差旅财务组')) return [0.64, Math.sqrt(1 - 0.64 * 0.64), 0];
      return [0.42, 0, Math.sqrt(1 - 0.42 * 0.42)];
    });

    const hybridTopic = await queryOntologyMdByTopicHybrid(uid, { query: paraphrase, embedTexts });
    expect(hybridTopic.emptyResult).toBe(false);
    expect(hybridTopic.semanticDegraded).toBeUndefined();
    expect(hybridTopic.rules.map((r) => r.title)).toEqual(['差旅住宿分档标准']);
    expect(hybridTopic.entities.map((e) => e.name)).toEqual(['差旅财务组']);
    expect(hybridTopic.rules[0].citation).toMatch(/^\[\[ontology:personal\/md-rule:personal:.*@\d+\]\]$/);

    const hybridTask = await runOntologyMdTaskQueryHybrid(
      { userId: uid, query: paraphrase, at: localCalendarDay() },
      { embedTexts },
    );
    expect(hybridTask.semanticDegraded).toBeUndefined();
    expect(hybridTask.rules).toHaveLength(1);
    expect(hybridTask.rules[0]).toMatchObject({
      name: '差旅住宿分档标准',
      retrieval: 'semantic',
    });
    expect(hybridTask.rules[0].semanticScore).toBeCloseTo(0.78, 3);
    expect(hybridTask.facts.some((f) => f.statement.includes('差旅财务组'))).toBe(true);
    expect(hybridTask.rules.some((r) => r.name === '海运清关流程')).toBe(false);
    expect(hybridTask.readRefs.length).toBeGreaterThanOrEqual(2);
  });

  it('degrades gracefully to BM25/lexical when embedder returns null, rejects, or times out', async () => {
    const uid = makeUid();
    const { createOntologyMd, mutateOntologyMd } = await import('../../../../src/main/features/cognition/ontology-md/store');
    const {
      queryOntologyMdByTopicHybrid,
      runOntologyMdTaskQueryHybrid,
    } = await import('../../../../src/main/features/cognition/ontology-md/query');
    const { localCalendarDay } = await import('../../../../src/main/features/cognition/ontology-shared/calendar-day');

    await createOntologyMd(uid, { id: 'personal', title: '工程规范', scope: 'personal', access: 'task' });
    await mutateOntologyMd(uid, 'personal', {
      kind: 'upsertRule',
      title: '上线前压测检查',
      condition: '发布核心服务时',
      body: '核心服务上线前必须完成压测基线核验。',
    });

    // 1. Embedder throws
    const throwing = async () => { throw new Error('local embedder offline'); };
    const topicOnThrow = await queryOntologyMdByTopicHybrid(uid, { query: '压测基线', embedTexts: throwing });
    expect(topicOnThrow.semanticDegraded).toBe(true);
    expect(topicOnThrow.emptyResult).toBe(false);
    expect(topicOnThrow.rules.map((r) => r.title)).toEqual(['上线前压测检查']);

    const taskOnThrow = await runOntologyMdTaskQueryHybrid(
      { userId: uid, query: '压测基线', at: localCalendarDay() },
      { embedTexts: throwing },
    );
    expect(taskOnThrow.semanticDegraded).toBe(true);
    expect(taskOnThrow.rules.map((r) => r.name)).toEqual(['上线前压测检查']);

    // 2. Embedder returns nulls
    const nulls = async (texts: readonly string[]) => texts.map(() => null);
    const topicOnNull = await queryOntologyMdByTopicHybrid(uid, { query: '压测基线', embedTexts: nulls });
    expect(topicOnNull.semanticDegraded).toBe(true);
    expect(topicOnNull.rules.map((r) => r.title)).toEqual(['上线前压测检查']);

    // 3. Embedder hangs past semanticTimeoutMs -> never blocks query, degrades cleanly
    const hanging = async () => new Promise<Array<number[] | null>>(() => {});
    const topicOnTimeout = await queryOntologyMdByTopicHybrid(uid, {
      query: '压测基线',
      embedTexts: hanging,
      semanticTimeoutMs: 25,
    });
    expect(topicOnTimeout.semanticDegraded).toBe(true);
    expect(topicOnTimeout.rules.map((r) => r.title)).toEqual(['上线前压测检查']);
  });

  it('wires both cognition_ontology_query and ontology_task_query to hybrid retrieval by default (even when hybridRetrieval env is disabled)', async () => {
    const uid = makeUid();
    const { DEFAULT_P3_FEATURE_FLAGS } = await import('../../../../src/main/features/cognition/p3-feature-flags');
    expect(DEFAULT_P3_FEATURE_FLAGS.hybridRetrieval).toBe(true);

    const kbEmbed = await import('../../../../src/main/features/kb_embed');
    const { createOntologyMd, mutateOntologyMd } = await import('../../../../src/main/features/cognition/ontology-md/store');
    const { createOntologyTools } = await import('../../../../src/main/model/core-agent/ontology-tools');
    const { runCognitionQueryHostTool } = await import('../../../../src/main/features/cogseed_backend/cognition-query-host-adapter');
    const { localCalendarDay } = await import('../../../../src/main/features/cognition/ontology-shared/calendar-day');

    await createOntologyMd(uid, { id: 'proj-a', title: '项目A协作', scope: 'project', scopeId: 'project-a', access: 'task' });
    await mutateOntologyMd(uid, 'proj-a', {
      kind: 'upsertRule',
      title: '差旅住宿分档标准',
      condition: '报销差旅时',
      body: '异地住宿金额按城市分档执行，超额不予核销。',
    });
    await mutateOntologyMd(uid, 'proj-a', {
      kind: 'upsertRule',
      title: '海运清关流程',
      body: '轮船到港后向海关递交报关单。',
    });
    await createOntologyMd(uid, { id: 'private-vault', title: '私密备忘', scope: 'personal', access: 'owner_only' });
    await mutateOntologyMd(uid, 'private-vault', {
      kind: 'upsertRule',
      title: '绝密住店私账',
      body: 'PRIVATE_HOTEL_SECRET 异地住宿绝密条目。',
    });
    await createOntologyMd(uid, { id: 'proj-b', title: '项目B协作', scope: 'project', scopeId: 'project-b', access: 'task' });
    await mutateOntologyMd(uid, 'proj-b', {
      kind: 'upsertRule',
      title: '项目B住宿标准',
      body: 'PROJECT_B_HOTEL_SECRET 异地住宿标准。',
    });

    const paraphrase = '外地过夜住店能花多少钱';
    const seenEmbedTexts: string[] = [];
    const embedSpy = vi.spyOn(kbEmbed, 'embedTexts').mockImplementation(async (texts) => {
      seenEmbedTexts.push(...texts);
      return texts.map((text) => (text === paraphrase || text.includes('异地住宿') ? [1, 0, 0] : [0, 1, 0]));
    });

    // 1. cognition_ontology_query — plain topic query (no `at`)
    const [ontTool] = createOntologyTools({
      userId: uid,
      turnId: 'turn-hybrid-tool-1',
      context: { projectId: 'project-a' },
    });
    const plainToolRes = JSON.parse((await ontTool.execute({ query: paraphrase })).content as string);
    expect(plainToolRes.emptyResult).toBe(false);
    expect(plainToolRes.rules.map((r: { title: string }) => r.title)).toEqual(['差旅住宿分档标准']);
    expect(plainToolRes.readReceipt?.status).toBe('recorded');
    expect(JSON.stringify(plainToolRes)).not.toContain('PRIVATE_HOTEL_SECRET');
    expect(JSON.stringify(plainToolRes)).not.toContain('PROJECT_B_HOTEL_SECRET');
    expect(seenEmbedTexts.join('\n')).not.toContain('PRIVATE_HOTEL_SECRET');
    expect(seenEmbedTexts.join('\n')).not.toContain('PROJECT_B_HOTEL_SECRET');

    // 2. cognition_ontology_query — filtered task query (with `at`)
    const filteredToolRes = JSON.parse((await ontTool.execute({ query: paraphrase, at: localCalendarDay() })).content as string);
    expect(filteredToolRes.rules.map((r: { name: string }) => r.name)).toEqual(['差旅住宿分档标准']);
    expect(filteredToolRes.readReceipt?.status).toBe('recorded');
    expect(JSON.stringify(filteredToolRes)).not.toContain('PRIVATE_HOTEL_SECRET');
    expect(JSON.stringify(filteredToolRes)).not.toContain('PROJECT_B_HOTEL_SECRET');

    // 3. ontology_task_query (runtime host adapter) — plain & filtered
    readTask.mockResolvedValue({
      taskId: 'cogseed-task-hyb1',
      sessionId: 'cogseed-session-hyb1',
      runtimeSessionId: 'mruntime-hyb1',
      requestId: 'req-hyb1',
      executionId: 'exec-hyb1',
      task: paraphrase,
      conversationId: 'conv-hyb1',
    });
    readSession.mockResolvedValue({
      ownerId: uid,
      lifecycleState: 'active',
      runtimeSessionId: 'mruntime-hyb1',
      activeTaskId: 'cogseed-task-hyb1',
    });
    getConversation.mockResolvedValue({
      conversation_id: 'conv-hyb1',
      project_id: 'project-a',
      space_id: '',
      kind: 'task',
    });
    const hostScope = {
      userId: uid,
      requestId: 'req-hyb1',
      runtimeSessionId: 'mruntime-hyb1',
      readOnlyRoots: [],
      writableRoots: [],
    };

    seenEmbedTexts.length = 0;
    const hostPlain = await runCognitionQueryHostTool('ontology_task_query', { query: paraphrase }, hostScope);
    expect(hostPlain.isError).toBeFalsy();
    const hostPlainJson = JSON.parse(hostPlain.content);
    expect(hostPlainJson.rules.map((r: { title: string }) => r.title)).toEqual(['差旅住宿分档标准']);
    expect(hostPlainJson.readReceipt).toBe('recorded');
    expect(hostPlain.content).not.toContain('PRIVATE_HOTEL_SECRET');
    expect(hostPlain.content).not.toContain('PROJECT_B_HOTEL_SECRET');
    expect(seenEmbedTexts.join('\n')).not.toContain('PRIVATE_HOTEL_SECRET');
    expect(seenEmbedTexts.join('\n')).not.toContain('PROJECT_B_HOTEL_SECRET');

    const hostFiltered = await runCognitionQueryHostTool(
      'ontology_task_query',
      { query: paraphrase, at: localCalendarDay() },
      hostScope,
    );
    expect(hostFiltered.isError).toBeFalsy();
    const hostFilteredJson = JSON.parse(hostFiltered.content);
    expect(hostFilteredJson.rules.map((r: { name: string }) => r.name)).toEqual(['差旅住宿分档标准']);
    expect(hostFilteredJson.readReceipt).toBe('recorded');
    expect(hostFiltered.content).not.toContain('PRIVATE_HOTEL_SECRET');

    // 4. Graceful degradation at tool level when embed worker rejects
    embedSpy.mockRejectedValue(new Error('embed worker crashed'));
    const degradedRes = JSON.parse((await ontTool.execute({ query: '异地住宿' })).content as string);
    expect(degradedRes.emptyResult).toBe(false);
    expect(degradedRes.semanticDegraded).toBe(true);
    expect(degradedRes.rules.map((r: { title: string }) => r.title)).toEqual(['差旅住宿分档标准']);
  });

  it('calibrates real bundled BGE-small-zh semantic matching for Chinese paraphrases without false positives on unrelated or pure-ASCII queries', async () => {
    const { embeddingModelDir } = await import('../../../../src/main/paths');
    const modelDir = path.join(embeddingModelDir(), 'fast-bge-small-zh-v1.5');
    if (!fs.existsSync(modelDir)) return;

    const uid = makeUid();
    const { createOntologyMd, mutateOntologyMd } = await import('../../../../src/main/features/cognition/ontology-md/store');
    const { queryOntologyMdByTopicHybrid } = await import('../../../../src/main/features/cognition/ontology-md/query');

    await createOntologyMd(uid, { id: 'personal', title: '日常准则', scope: 'personal', access: 'task' });
    await mutateOntologyMd(uid, 'personal', {
      kind: 'upsertRule',
      title: '差旅标准',
      body: '异地住宿金额按城市分档，超额不予报销。',
    });
    await mutateOntologyMd(uid, 'personal', {
      kind: 'upsertRule',
      title: '海运安排',
      body: '轮船到港后由海关查验。',
    });
    await mutateOntologyMd(uid, 'personal', {
      kind: 'upsertEntity',
      name: 'Example Member',
      entityType: 'Synthetic participant',
    });

    // Zero-bigram Chinese paraphrase hits 差旅标准 via real local bge-small-zh-v1.5
    const hit = await queryOntologyMdByTopicHybrid(uid, {
      query: '外地过夜住店能花多少钱',
      useDefaultEmbedder: true,
    });
    expect(hit.semanticDegraded).toBeUndefined();
    expect(hit.emptyResult).toBe(false);
    expect(hit.rules.map((r) => r.title)).toEqual(['差旅标准']);

    // Unrelated Chinese query stays empty
    const missZh = await queryOntologyMdByTopicHybrid(uid, {
      query: '今天中午吃什么菜',
      useDefaultEmbedder: true,
    });
    expect(missZh.emptyResult).toBe(true);

    // Unrelated pure-ASCII identifier does not falsely match pure-ASCII entity via BGE-small-zh [UNK] collapse
    const missAscii = await queryOntologyMdByTopicHybrid(uid, {
      query: 'NonexistentXYZTopic',
      useDefaultEmbedder: true,
    });
    expect(missAscii.emptyResult).toBe(true);
  }, 30_000);

  it('bounds semantic candidates via maxSemanticCandidates, preserves accurate pre-MMR truncation counts, and selects diverse items via incremental mmrSelect', async () => {
    const {
      DEFAULT_MAX_SEMANTIC_CANDIDATES,
      mmrSelect,
      rankOntologyMdItemsHybrid,
    } = await import('../../../../src/main/features/cognition/ontology-md/hybrid-ranker');
    expect(DEFAULT_MAX_SEMANTIC_CANDIDATES).toBe(128);

    // 1. Incremental mmrSelect matches greedy MMR with both vector cosine and token Jaccard
    const vectors = new Map<string, number[]>([
      ['v1', [1, 0, 0]],
      ['v2', [0.99, 0.14, 0]],
      ['v3', [0, 1, 0]],
      ['v4', [0, 0, 1]],
    ]);
    const vecPicked = mmrSelect([
      { id: 'v1', text: 'alpha', score: 1.0 },
      { id: 'v2', text: 'alpha dup', score: 0.98 },
      { id: 'v3', text: 'beta', score: 0.90 },
      { id: 'v4', text: 'gamma', score: 0.85 },
    ], { maxItems: 3, lambda: 0.5, vectors });
    expect(vecPicked.map((p) => p.id)).toEqual(['v1', 'v3', 'v4']);

    // Char budget respected alongside diversity
    const budgeted = mmrSelect([
      { id: 'b1', text: '发布 审批 流程 清单', score: 1.0, charCost: 60 },
      { id: 'b2', text: '发布 审批 流程 清单 复核', score: 0.99, charCost: 60 },
      { id: 'b3', text: '故障 回滚 预案 演练', score: 0.92, charCost: 50 },
      { id: 'b4', text: '监控 告警 阈值 策略', score: 0.90, charCost: 80 },
    ], { maxItems: 4, maxTotalChars: 115, lambda: 0.5 });
    expect(budgeted.map((p) => p.id)).toEqual(['b1', 'b3']);

    // 2. Bounded semantic candidate cap prioritizes lexical hits first, then deterministic remainder
    const candidates = Array.from({ length: 160 }, (_, idx) => ({
      id: `cand-${String(idx).padStart(3, '0')}`,
      docId: 'personal',
      title: `条目-${idx}`,
      text: idx === 150 || idx === 155
        ? `核心发布门禁 第${idx}条`
        : `常规归档记录 第${idx}条`,
    }));
    const seenBatches: Array<readonly string[]> = [];
    const ranked = await rankOntologyMdItemsHybrid(candidates, {
      query: '核心发布门禁',
      visibleDocIds: new Set(['personal']),
      maxSemanticCandidates: 20,
      embedTexts: async (texts) => {
        seenBatches.push(texts);
        return texts.map((text, idx) => (idx === 0 || text.includes('核心发布门禁') ? [1, 0] : [0, 1]));
      },
    });
    expect(seenBatches).toHaveLength(1);
    // 1 query + at most 20 bounded candidates
    expect(seenBatches[0]).toHaveLength(21);
    expect(seenBatches[0].some((t) => t.includes('第150条'))).toBe(true);
    expect(seenBatches[0].some((t) => t.includes('第155条'))).toBe(true);
    expect(ranked.items.map((r) => r.item.id)).toEqual(expect.arrayContaining(['cand-150', 'cand-155']));

    // 3. Task hybrid query reports exact pre-MMR truncated counts even when matched rules exceed MMR cap (128)
    const uid = makeUid();
    const { createOntologyMd } = await import('../../../../src/main/features/cognition/ontology-md/store');
    const { runOntologyMdTaskQueryHybrid } = await import('../../../../src/main/features/cognition/ontology-md/query');
    const { localCalendarDay } = await import('../../../../src/main/features/cognition/ontology-shared/calendar-day');
    const manyRules = Array.from(
      { length: 140 },
      (_, idx) => `### 发布核验规则-${String(idx + 1).padStart(3, '0')}\n发布核验前完成编号 ${idx + 1} 的检查项。`,
    ).join('\n\n');
    await createOntologyMd(uid, {
      id: 'personal',
      title: '大规模规则库',
      scope: 'personal',
      access: 'task',
      markdown: `---\nid: personal\ntitle: 大规模规则库\nscope: personal\naccess: task\nstatus: active\nversion: 1\n---\n\n## 规则\n\n${manyRules}\n`,
    });
    const taskRes = await runOntologyMdTaskQueryHybrid(
      { userId: uid, query: '发布核验', at: localCalendarDay(), limits: { maxRules: 10 } },
      { useDefaultEmbedder: false },
    );
    expect(taskRes.rules).toHaveLength(10);
    expect(taskRes.truncated.rules).toBe(130);
  });

  it('lowercases default-embedder inputs, enforces the 0.72 pure-ASCII floor, and batches candidates with length >= 2', async () => {
    const uid = makeUid();
    const kbEmbed = await import('../../../../src/main/features/kb_embed');
    const {
      clearHybridEmbedCacheForTest,
      rankOntologyMdItemsHybrid,
    } = await import('../../../../src/main/features/cognition/ontology-md/hybrid-ranker');
    clearHybridEmbedCacheForTest();

    const calls: string[][] = [];
    const vecFor = (text: string): number[] => {
      if (text === 'api_token_policy') return [1, 0, 0];
      // cos = 0.62 -> above 0.50 default floor, below 0.72 pure-ASCII floor
      if (text.includes('mid ascii candidate')) return [0.62, Math.sqrt(1 - 0.62 * 0.62), 0];
      // cos = 0.78 -> above 0.72 pure-ASCII floor
      if (text.includes('strong ascii candidate')) return [0.78, Math.sqrt(1 - 0.78 * 0.78), 0];
      if (text === '外地住店标准') return [1, 0, 0];
      // cos = 0.62 -> above 0.50 CJK floor -> should be accepted
      if (text.includes('出差住宿分档')) return [0.62, Math.sqrt(1 - 0.62 * 0.62), 0];
      return [0, 0, 1];
    };
    vi.spyOn(kbEmbed, 'embedTexts').mockImplementation(async (texts) => {
      calls.push([...texts]);
      return texts.map(vecFor);
    });

    // 1. Pure-ASCII mixed-case query + candidates: lowercased, 0.62 rejected, 0.78 accepted, candidate batch len >= 2
    const asciiRes = await rankOntologyMdItemsHybrid([
      { id: 'ascii-mid', docId: 'personal', title: 'Mid', text: 'Mid ASCII Candidate Unrelated' },
      { id: 'ascii-strong', docId: 'personal', title: 'Strong', text: 'Strong ASCII Candidate Match' },
    ], {
      userId: uid,
      query: 'API_TOKEN_POLICY',
      visibleDocIds: new Set(['personal']),
    });
    expect(asciiRes.semanticDegraded).toBe(false);
    expect(asciiRes.items.map((r) => r.item.id)).toEqual(['ascii-strong']);
    expect(calls[0]).toEqual(['api_token_policy']);
    expect(calls[1]).toEqual(['mid ascii candidate unrelated', 'strong ascii candidate match']);
    expect(calls[1].length).toBeGreaterThanOrEqual(2);

    // 2. Single uncached CJK candidate: still padded to length >= 2 (worker-only guard) and accepted at cos = 0.62 >= 0.50
    calls.length = 0;
    const cjkRes = await rankOntologyMdItemsHybrid([
      { id: 'cjk-mid', docId: 'personal', title: '差旅', text: '出差住宿分档规定' },
    ], {
      userId: uid,
      query: '外地住店标准',
      visibleDocIds: new Set(['personal']),
    });
    expect(cjkRes.semanticDegraded).toBe(false);
    expect(cjkRes.items.map((r) => r.item.id)).toEqual(['cjk-mid']);
    expect(calls).toHaveLength(2);
    expect(calls[1].length).toBe(2);
  });

  it('re-authorizes ontology_task_query history receipts deterministically without live embeddings and invalidates on edit, owner_only, or archive', async () => {
    const uid = makeUid();
    const kbEmbed = await import('../../../../src/main/features/kb_embed');
    const { createOntologyMd, mutateOntologyMd, setOntologyMdStatus } = await import('../../../../src/main/features/cognition/ontology-md/store');
    const {
      deriveRuntimeTaskScope,
      runCognitionQueryHostTool,
      verifyRuntimeOntologyMdReceipt,
    } = await import('../../../../src/main/features/cogseed_backend/cognition-query-host-adapter');
    const { authorizeRuntimeResultRecord } = await import('../../../../src/main/features/cogseed_backend/result-source-authorization');
    const { COGSEED_AGENT_RUNTIME_PROTOCOL_VERSION } = await import('../../../../src/main/features/cogseed_runtime/protocol');
    const { runtimeKernelRequestFromProtocol } = await import('../../../../src/main/features/cogseed_runtime/runtime-executor');
    const { promptScopeHash } = await import('../../../../src/main/features/cogseed_runtime/kernel/prompt-checkpoint');
    const { localCalendarDay } = await import('../../../../src/main/features/cognition/ontology-shared/calendar-day');

    await createOntologyMd(uid, { id: 'personal', title: '差旅规范', scope: 'personal', access: 'task' });
    await mutateOntologyMd(uid, 'personal', {
      kind: 'upsertRule',
      title: '差旅住宿分档标准',
      condition: '报销差旅时',
      body: '异地住宿金额按城市分档执行，超额不予核销。',
    });

    const paraphrase = '外地过夜住店能花多少钱';
    const embedSpy = vi.spyOn(kbEmbed, 'embedTexts').mockImplementation(async (texts) => (
      texts.map((text) => {
        if (text === paraphrase) return [1, 0, 0];
        if (text.includes('异地住宿')) return [0.78, Math.sqrt(1 - 0.78 * 0.78), 0];
        return [0, 1, 0];
      })
    ));

    readTask.mockResolvedValue({
      taskId: 'cogseed-task-reauth1',
      sessionId: 'cogseed-session-reauth1',
      runtimeSessionId: 'mruntime-reauth1',
      requestId: 'req-reauth1',
      executionId: 'exec-reauth1',
      task: paraphrase,
      conversationId: 'conv-reauth1',
      agentId: 'personal-bot',
    });
    readSession.mockResolvedValue({
      ownerId: uid,
      lifecycleState: 'active',
      runtimeSessionId: 'mruntime-reauth1',
      activeTaskId: 'cogseed-task-reauth1',
      sessionKind: 'agent',
      actorRole: 'agent',
      actorId: 'personal-bot',
    });
    getConversation.mockResolvedValue({
      conversation_id: 'conv-reauth1',
      project_id: '',
      space_id: '',
      kind: 'task',
    });

    const hostScope = {
      userId: uid,
      requestId: 'req-reauth1',
      runtimeSessionId: 'mruntime-reauth1',
      readOnlyRoots: [],
      writableRoots: [],
    };
    const kernelRequest = runtimeKernelRequestFromProtocol({
      type: 'run',
      protocol_version: COGSEED_AGENT_RUNTIME_PROTOCOL_VERSION,
      execution_kind: 'cogseed-native',
      user_id: uid,
      request_id: hostScope.requestId,
      runtime_session_id: hostScope.runtimeSessionId,
      capabilities: [],
      agent_id: 'personal-bot',
      task: paraphrase,
      attachments: [],
      context: [],
    });

    const topicInput = { query: paraphrase };
    const filteredInput = { query: paraphrase, at: localCalendarDay() };
    const topicResult = await runCognitionQueryHostTool('ontology_task_query', topicInput, hostScope);
    const filteredResult = await runCognitionQueryHostTool('ontology_task_query', filteredInput, hostScope);
    expect(topicResult.isError).toBeFalsy();
    expect(filteredResult.isError).toBeFalsy();

    // Now break live embeddings completely — history re-authorization MUST NOT invoke embeddings!
    embedSpy.mockReset().mockRejectedValue(new Error('live embeddings forbidden during history re-authorization'));

    const derived = await deriveRuntimeTaskScope(hostScope);
    if ('error' in derived) throw new Error('expected valid derived scope');

    const { readReceipt: _tRec, ...topicRecorded } = JSON.parse(topicResult.content);
    const { readReceipt: _fRec, ...filteredRecorded } = JSON.parse(filteredResult.content);

    // 1. Unchanged docs authorize cleanly even with semanticDegraded/score variance and zero embed calls
    expect(filteredRecorded.rules[0]).toMatchObject({ retrieval: 'semantic' });
    expect(await verifyRuntimeOntologyMdReceipt(topicInput, derived, topicRecorded)).toBe(true);
    expect(await verifyRuntimeOntologyMdReceipt(topicInput, derived, { ...topicRecorded, semanticDegraded: true })).toBe(true);
    expect(await verifyRuntimeOntologyMdReceipt(filteredInput, derived, filteredRecorded)).toBe(true);
    expect(await verifyRuntimeOntologyMdReceipt(filteredInput, derived, {
      ...filteredRecorded,
      semanticDegraded: true,
      rules: filteredRecorded.rules.map((r: Record<string, unknown>) => ({ ...r, semanticScore: 0.65 })),
    })).toBe(true);

    const makeRow = (input: Record<string, unknown>, result: { content: string; isError?: boolean }) => ({
      type: 'turn' as const,
      role: 'tool' as const,
      request_id: kernelRequest.requestId,
      created_at: '2026-12-22T00:00:00Z',
      content: result.content,
      prompt_scope_hash: promptScopeHash(kernelRequest),
      tool: { name: 'ontology_task_query', input, result },
    });
    const topicRow = makeRow(topicInput, topicResult);
    const filteredRow = makeRow(filteredInput, filteredResult);
    expect(await authorizeRuntimeResultRecord(uid, kernelRequest, topicRow, [topicRow], undefined, true)).not.toBeNull();
    expect(await authorizeRuntimeResultRecord(uid, kernelRequest, filteredRow, [filteredRow], undefined, true)).not.toBeNull();
    expect(embedSpy).not.toHaveBeenCalled();

    // 2. Editing a referenced rule (version bump) invalidates both receipts immediately
    await mutateOntologyMd(uid, 'personal', {
      kind: 'upsertRule',
      title: '差旅住宿分档标准',
      condition: '报销差旅时',
      body: '异地住宿金额按新版城市分档执行。',
    });
    expect(await verifyRuntimeOntologyMdReceipt(topicInput, derived, topicRecorded)).toBe(false);
    expect(await verifyRuntimeOntologyMdReceipt(filteredInput, derived, filteredRecorded)).toBe(false);
    expect(await authorizeRuntimeResultRecord(uid, kernelRequest, topicRow, [topicRow], undefined, true)).toBeNull();
    expect(await authorizeRuntimeResultRecord(uid, kernelRequest, filteredRow, [filteredRow], undefined, true)).toBeNull();
    expect(embedSpy).not.toHaveBeenCalled();

    // 3. Re-capture at latest version, then switch to owner_only -> invalidated
    const v3Input = { query: '异地住宿' };
    const v3Result = await runCognitionQueryHostTool('ontology_task_query', v3Input, hostScope);
    const { readReceipt: _v3Rec, ...v3Recorded } = JSON.parse(v3Result.content);
    const v3Row = makeRow(v3Input, v3Result);
    embedSpy.mockClear();
    expect(await verifyRuntimeOntologyMdReceipt(v3Input, derived, v3Recorded)).toBe(true);
    await mutateOntologyMd(uid, 'personal', { kind: 'updateMeta', access: 'owner_only' });
    expect(await verifyRuntimeOntologyMdReceipt(v3Input, derived, v3Recorded)).toBe(false);
    expect(await authorizeRuntimeResultRecord(uid, kernelRequest, v3Row, [v3Row], undefined, true)).toBeNull();

    // 4. Restore task access, re-capture, then archive -> invalidated
    await mutateOntologyMd(uid, 'personal', { kind: 'updateMeta', access: 'task' });
    const v5Result = await runCognitionQueryHostTool('ontology_task_query', v3Input, hostScope);
    const { readReceipt: _v5Rec, ...v5Recorded } = JSON.parse(v5Result.content);
    const v5Row = makeRow(v3Input, v5Result);
    embedSpy.mockClear();
    expect(await verifyRuntimeOntologyMdReceipt(v3Input, derived, v5Recorded)).toBe(true);
    await setOntologyMdStatus(uid, 'personal', 'archived');
    expect(await verifyRuntimeOntologyMdReceipt(v3Input, derived, v5Recorded)).toBe(false);
    expect(await authorizeRuntimeResultRecord(uid, kernelRequest, v5Row, [v5Row], undefined, true)).toBeNull();
    expect(embedSpy).not.toHaveBeenCalled();
  });
});
