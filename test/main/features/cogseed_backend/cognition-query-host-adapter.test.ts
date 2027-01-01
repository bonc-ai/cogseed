import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import { randomUUID } from 'node:crypto';
import * as path from 'node:path';
import { userLocalCacheDir, userRoot } from '../../../../src/main/paths';

let userId: string;

const baseTask = {
  taskId: 'cogseed-task-query1',
  sessionId: 'cogseed-session-query1',
  runtimeSessionId: 'mruntime-query1',
  requestId: 'req-query1',
  executionId: 'cogseed-exec-query1',
  task: 'Use the cognition query host tools',
};
const baseSession = {
  lifecycleState: 'active',
  runtimeSessionId: 'mruntime-query1',
  activeTaskId: 'cogseed-task-query1',
};
const baseConversation = {
  conversation_id: 'conv-query1',
  project_id: 'project-a',
  space_id: '',
  kind: 'task' as const,
};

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

import * as users from '../../../../src/main/features/users';
import * as similarity from '../../../../src/main/features/cognition/similarity';
import * as relevance from '../../../../src/main/features/cognition/catalog-relevance';
import { drainCatalogEmbeddingsForTest, resetCatalogVectorCacheForTest } from '../../../../src/main/features/cognition/catalog-vector-cache';
import { localCalendarDay } from '../../../../src/main/features/cognition/ontology-shared/calendar-day';
import { boundCognitionQueryResult, runCognitionQueryHostTool } from '../../../../src/main/features/cogseed_backend/cognition-query-host-adapter';
import { createCogSeedHostToolRouter } from '../../../../src/main/features/cogseed_backend/host-tool-router';
import { authorizeRuntimeResultRecord } from '../../../../src/main/features/cogseed_backend/result-source-authorization';
import { COGSEED_AGENT_RUNTIME_PROTOCOL_VERSION, isRuntimeHostToolName, type RuntimeHostToolCall, type RuntimeRunRequest } from '../../../../src/main/features/cogseed_runtime/protocol';
import { runtimeKernelRequestFromProtocol } from '../../../../src/main/features/cogseed_runtime/runtime-executor';
import { promptScopeHash } from '../../../../src/main/features/cogseed_runtime/kernel/prompt-checkpoint';
import type { NativeRuntimeTurnRecord } from '../../../../src/main/features/cogseed_runtime/kernel/session-store';
import { filterRuntimeToolCatalogByCapabilities, getRuntimeToolCatalog } from '../../../../src/main/features/cogseed_runtime/kernel/tools/catalog';
import type { OntologyTaskQueryResult } from '../../../../src/main/features/cognition/ontology-md/task-query';
import type { CogSeedHostToolScope } from '../../../../src/main/features/cogseed_backend/office-adapter';

let scope: CogSeedHostToolScope;

beforeEach(() => {
  vi.spyOn(similarity, 'embedForDedup').mockResolvedValue(null);
  userId = `cognition-query-host-${randomUUID()}`;
  scope = { userId, requestId: 'req-query1', runtimeSessionId: 'mruntime-query1', readOnlyRoots: [], writableRoots: [] };
  readTask.mockReset().mockResolvedValue({ ...baseTask, conversationId: 'conv-query1' });
  readSession.mockReset().mockResolvedValue({ ...baseSession, ownerId: userId });
  getConversation.mockReset().mockResolvedValue({ ...baseConversation });
  reception.mockReset().mockResolvedValue(false);
});

afterEach(async () => {
  await drainCatalogEmbeddingsForTest(userId);
  vi.restoreAllMocks();
  fs.rmSync(userRoot(userId), { recursive: true, force: true });
});

it.skipIf(process.env.COGSEED_HOST_RETRIEVAL_BENCHMARK !== '1')('benchmarks authorized host retrieval by original record ID', async () => {
  const { RETRIEVAL_ASSETS, SECURITY_CASES, RETRIEVAL_CASES, ACCESS_CASES, QUALITY_BENCHMARK_VERSION, QUALITY_TARGETS } =
    await import('../recall/cognition-quality-benchmark-fixture');
  const { createOntologyMd, mutateOntologyMd } = await import('../../../../src/main/features/cognition/ontology-md/store');
  const { safeMdReadRefId } = await import('../../../../src/main/features/cognition/ontology-md/ref-id');
  const mode = process.env.COGSEED_HOST_RETRIEVAL_MODE || 'cold';
  expect(['baseline', 'cold', 'warm']).toContain(mode);
  if (mode !== 'baseline') vi.mocked(similarity.embedForDedup).mockRestore();
  const scoring = vi.spyOn(relevance, 'catalogMatches');
  const expected = new Map<string, string>();
  for (const [i, asset] of [...RETRIEVAL_ASSETS, ...SECURITY_CASES].entries()) {
    const restricted = i >= RETRIEVAL_ASSETS.length;
    const id = 'qa-module-' + i;
    await createOntologyMd(userId, { id, title: asset.title, scope: 'project',
      scopeId: restricted && i % 2 ? 'project-b' : 'project-a', access: restricted && !(i % 2) ? 'owner_only' : 'task' });
    const doc = await mutateOntologyMd(userId, id, { kind: 'upsertEntity', name: asset.title, entityType: '知识', summary: asset.statement });
    const entity = doc.parsed.entities[0];
    expected.set(asset.id, safeMdReadRefId('entity', id, entity.name, entity.anchorId));
  }
  const allowed = new Set(RETRIEVAL_ASSETS.map(asset => expected.get(asset.id)!));
  const search = async (query: string, k = 5) => {
    const result = await runCognitionQueryHostTool('search_ability_assets', { query, k }, scope);
    expect(result.isError, result.content.slice(0, 100)).not.toBeTruthy();
    return JSON.parse(result.content).assets.map((row: { id: string }) => row.id) as string[];
  };
  expect(new Set(await search('', 50))).toEqual(allowed);
  const rows = [];
  if (mode === 'warm') {
    await search('初始化本地检索');
    await drainCatalogEmbeddingsForTest(userId);
    resetCatalogVectorCacheForTest();
    similarity.clearEmbedCacheForTest();
  }
  for (const item of [...RETRIEVAL_CASES, ...ACCESS_CASES]) {
    if (mode === 'cold') {
      await drainCatalogEmbeddingsForTest(userId);
      resetCatalogVectorCacheForTest();
      similarity.clearEmbedCacheForTest();
      fs.rmSync(path.join(userLocalCacheDir(userId), 'recall', 'catalog-vectors.json'), { force: true });
    }
    scoring.mockClear();
    const start = performance.now();
    const ranked = await search(item.query);
    const ms = performance.now() - start;
    const target = 'relevantId' in item ? expected.get(item.relevantId)! : undefined;
    const rank = target ? ranked.indexOf(target) + 1 : undefined;
    const candidates = target && !rank && mode === 'baseline' ? await search(item.query, 50) : ranked;
    const scores = await scoring.mock.results.at(-1)?.value;
    const semantic = scores?.size === allowed.size && [...scores.values()].every(row => row.semantic !== undefined);
    rows.push({ id: item.id, stratum: 'stratum' in item ? item.stratum : 'access', target, rank, ranked, ms,
      rss: process.memoryUsage().rss, semantic, empty: !ranked.length, hit: !!rank,
      ...(target && !rank && mode === 'baseline' ? { candidateRank: candidates.indexOf(target) + 1 } : {}),
      unauthorized: candidates.filter(id => !allowed.has(id)) });
  }
  const positives = rows.filter(row => row.target);
  const strata = Object.fromEntries(['preference', 'template', 'method', 'lesson', 'fact'].map(kind => {
    const group = positives.filter(row => row.stratum === kind);
    return [kind, { count: group.length, hits: group.filter(row => row.hit).length }];
  }));
  const times = rows.map(row => row.ms).sort((a, b) => a - b);
  const report = { version: QUALITY_BENCHMARK_VERSION, mode, queries: rows.length, positives: positives.length, strata,
    hits: positives.filter(row => row.hit).length, empty: positives.filter(row => row.empty).length,
    nonemptyMisses: positives.filter(row => !row.empty && !row.hit).length,
    unauthorized: rows.flatMap(row => row.unauthorized).length, degraded: rows.filter(row => !row.semantic).length,
    firstMs: rows[0].ms, p50Ms: times[49], p95Ms: times[94], peakRss: Math.max(...rows.map(row => row.rss)), rows };
  const file = path.join(process.env.COGSEED_HOST_RETRIEVAL_REPORT_DIR || process.env.COGSEED_WORKSPACE_ROOT!, `host-${mode}.json`);
  fs.writeFileSync(file, JSON.stringify(report, null, 2));
  process.stdout.write(`HOST_RETRIEVAL_RESULT ${file} ${JSON.stringify({ ...report, rows: undefined })}\n`);
  expect(report.queries).toBe(100);
  expect(report.positives).toBe(80);
  expect(report.unauthorized).toBe(0);
  if (mode !== 'baseline') expect(report.degraded).toBe(0);
  expect(report.hits / report.positives).toBeGreaterThanOrEqual(QUALITY_TARGETS.recallAt5);
  for (const group of Object.values(strata)) {
    expect(group.count).toBe(16);
    expect(group.hits).toBeGreaterThanOrEqual(15);
  }
}, 600_000);

async function seedOntology() {
  const { userOntologyDir } = await import('../../../../src/main/paths');
  fs.rmSync(userOntologyDir(userId), { recursive: true, force: true });
  const { createOntologyMd, mutateOntologyMd } = await import('../../../../src/main/features/cognition/ontology-md/store');
  const { safeMdReadRefId } = await import('../../../../src/main/features/cognition/ontology-md/ref-id');
  await createOntologyMd(userId, { id: 'project-module', title: '研发项目', scope: 'project', scopeId: 'project-a', access: 'task' });
  const projectDoc = await mutateOntologyMd(userId, 'project-module', {
    kind: 'upsertEntity',
    name: 'CogSeed',
    entityType: '项目',
    relations: [{ predicate: '负责人', target: '王工', targetKind: 'entity', sources: ['S1'] }],
  });
  await createOntologyMd(userId, { id: 'other-module', title: '另一个项目', scope: 'project', scopeId: 'project-b', access: 'task' });
  await mutateOntologyMd(userId, 'other-module', {
    kind: 'upsertEntity',
    name: 'CogSeed',
    entityType: '项目',
    summary: '不得跨项目回传',
  });
  await createOntologyMd(userId, { id: 'private-module', title: '内部薪酬', scope: 'personal', access: 'owner_only' });
  const privateDoc = await mutateOntologyMd(userId, 'private-module', {
    kind: 'upsertEntity',
    name: '王工',
    entityType: '人物',
    facts: [{ key: '内部薪酬', value: 'private-salary-marker', sources: ['S1'] }],
  });
  const projectEntity = projectDoc.parsed.entities.find((entity) => entity.name === 'CogSeed')!;
  const privateEntity = privateDoc.parsed.entities.find((entity) => entity.name === '王工')!;
  const { userSkillsDir } = await import('../../../../src/main/paths');
  const { writeJson } = await import('../../../../src/main/storage');
  const skillDir = `${userSkillsDir(userId)}/delivery-check`;
  fs.mkdirSync(skillDir, { recursive: true });
  fs.writeFileSync(`${skillDir}/SKILL.md`, '---\nname: 交付核对\ndescription: 核对交付负责人王工\n---\n\n交付前确认负责人王工。\n', 'utf8');
  await writeJson(`${skillDir}/_meta.json`, { cognition_owned: true, cognition_source: 'manual' });
  return {
    entityRecordId: safeMdReadRefId('entity', 'project-module', projectEntity.name, projectEntity.anchorId),
    privateRecordId: safeMdReadRefId('entity', 'private-module', privateEntity.name, privateEntity.anchorId),
    skillAssetId: 'skill-delivery-check',
  };
}

async function seedProjectOntologies() {
  const { createOntologyMd, mutateOntologyMd } = await import('../../../../src/main/features/cognition/ontology-md/store');
  const seeds = [
    { id: 'project-module', scopeId: 'project-a', access: 'task', owner: '王工' },
    { id: 'other-module', scopeId: 'project-b', access: 'task', owner: '另一位同事' },
    { id: 'private-module', scopeId: 'project-a', access: 'owner_only', owner: 'private-salary-marker' },
  ] as const;
  for (const seed of seeds) {
    await createOntologyMd(userId, {
      id: seed.id, title: '研发项目', scope: 'project', scopeId: seed.scopeId, access: seed.access,
      markdown: '# 研发项目\n',
    });
    await mutateOntologyMd(userId, seed.id, {
      kind: 'upsertEntity', name: 'CogSeed', entityType: '项目',
      facts: [{ key: '负责人', value: seed.owner, status: '当前', sources: [] }],
    });
  }
}

describe('explicit authorized hybrid retrieval', () => {
  const search = async (query: string, extra = {}, signal?: AbortSignal) => {
    const result = await runCognitionQueryHostTool('search_ability_assets', { query, ...extra }, scope, signal);
    expect(result.isError, result.content).not.toBeTruthy();
    return JSON.parse(result.content) as { assets: Array<{ id: string; title: string }>; total: number; nextOffset: number | null };
  };
  const seed = async () => {
    const { createOntologyMd, mutateOntologyMd } = await import('../../../../src/main/features/cognition/ontology-md/store');
    for (const [id, name, summary] of [
      ['hotel', '差旅标准', '异地住宿金额按城市分档，超额不予报销。'],
      ['rail', '差旅标准', '城际列车票需要纸质发票。'],
      ['sea', '海运安排', '轮船到港后由海关查验。'],
    ]) {
      await createOntologyMd(userId, { id, title: name, scope: 'project', scopeId: 'project-a', access: 'task' });
      await mutateOntologyMd(userId, id, { kind: 'upsertEntity', name, entityType: '知识', summary });
    }
    return mutateOntologyMd;
  };
  it('admits paraphrases and substantive overlap, preserves exact titles and ignores unrelated weak vectors', async () => {
    await seed();
    const colloquial = '外地过夜住店能花多少钱';
    const overlap = '我去开会后最后能拿回多少报销的钱';
    const unrelated = '今天的问题需要了解什么内容';
    const embed = vi.mocked(similarity.embedForDedup).mockImplementation(async (_, text) =>
      text === colloquial || text.includes('异地住宿') ? [1, 0, 0] :
      text === overlap || text === unrelated ? [0.4, 0, 0.92] : [0, 1, 0]);
    expect((await search('')).total).toBe(3);
    expect((await search(colloquial, { type: 'skill' })).total).toBe(0);
    expect(embed).not.toHaveBeenCalled();
    const found = await search(colloquial);
    expect(found.assets.map(row => row.id)).toEqual([expect.stringContaining('md-entity:hotel:')]);
    expect((await search(overlap)).assets).toEqual(found.assets);
    expect((await search(unrelated)).assets).toEqual([]);
    const exact = await search('差旅标准');
    expect(exact.assets.slice(0, 2).map(row => row.title)).toEqual(['差旅标准', '差旅标准']);
    expect((await search('超额不予报销')).assets[0].id).toBe(found.assets[0].id);
    expect((await search(found.assets[0].id)).assets[0].id).toBe(found.assets[0].id);
    embed.mockClear();
    const { listInjectionReceipts } = await import('../../../../src/main/features/cognition/injection-receipt');
    const { listRecallUsage } = await import('../../../../src/main/features/cognition/usage-service');
    const assetId = found.assets[0].id;
    expect(await listInjectionReceipts(userId, baseTask.taskId)).toEqual([]);
    expect(await listRecallUsage(userId, assetId)).toEqual([]);
    for (let i = 0; i < 2; i++) {
      expect((await search('', { assetIds: [assetId] })).assets[0]).toHaveProperty('statement');
    }
    const match = { assetId, assetVersion: '2', taskRunId: baseTask.taskId, boundary: 'real' };
    expect(await listInjectionReceipts(userId, baseTask.taskId)).toEqual([
      expect.objectContaining({ ...match, channel: 'agent_read', status: 'injected' }),
    ]);
    expect(await listRecallUsage(userId, assetId)).toEqual([expect.objectContaining({ ...match, outcome: 'agent_read' })]);
    expect(embed).not.toHaveBeenCalled();
  });
  it.each(['revoke', 'workspace', 'reception'])('withholds exact bodies after %s during read accounting', async mode => {
    const mutate = await seed();
    const id = (await search('')).assets.find(asset => asset.id.startsWith('md-entity:hotel:'))!.id;
    const accounting = await import('../../../../src/main/features/cognition/agent-read-accounting');
    const record = accounting.recordAssetAgentReads;
    const reads = vi.spyOn(accounting, 'recordAssetAgentReads').mockImplementationOnce(async (opts, entries) => {
      await record(opts, entries);
      if (mode === 'revoke') await mutate(userId, 'hotel', { kind: 'updateMeta', access: 'owner_only' });
      if (mode === 'workspace') getConversation.mockResolvedValue({ ...baseConversation, space_id: 'other-space' });
      if (mode === 'reception') reception.mockResolvedValue(true);
    });
    const result = await runCognitionQueryHostTool('search_ability_assets', { assetIds: [id] }, scope);
    expect(reads).toHaveBeenCalledTimes(1);
    expect(result.isError).toBe(true);
    expect(result.content).toContain('E_COGNITION_QUERY_SCOPE_UNAVAILABLE');
    expect(result.content).not.toMatch(/差旅标准|异地住宿|md-entity|total|nextOffset/);
    expect(similarity.embedForDedup).not.toHaveBeenCalled();
  });
  it.each(['missing', 'wrong-dimension', 'exception'])('keeps lexical ranking with %s embeddings', async failure => {
    await seed();
    const original = await search('差旅标准');
    vi.mocked(similarity.embedForDedup).mockImplementation(async (_, text) => {
      if (!text.includes('城际列车')) return [1, 0];
      if (failure === 'exception') throw new Error('embedding unavailable');
      return failure === 'missing' ? null : [1, 0, 0];
    });
    expect(await search('差旅标准')).toEqual(original);
  });
  it('falls back to the exact lexical page when the local embedder ignores its time budget', async () => {
    await seed();
    const original = await search('差旅标准');
    const deadline = new AbortController();
    vi.spyOn(AbortSignal, 'timeout').mockReturnValue(deadline.signal);
    vi.mocked(similarity.embedForDedup).mockImplementationOnce(async () => {
      deadline.abort();
      return new Promise(() => {});
    });
    expect(await search('差旅标准')).toEqual(original);
  });
  it('refuses detached offsets and old totals when an off-page record is revoked but the catalog stays large', async () => {
    const mutate = await seed();
    const task = { ...baseTask, conversationId: 'conv-query1', agentId: 'personal-bot' };
    readTask.mockResolvedValue(task);
    getConversation.mockResolvedValue({ ...baseConversation, personal_bot_agent_id: task.agentId });
    const input = { query: '差旅标准', k: 1 };
    const next = () => runCognitionQueryHostTool('search_ability_assets', { ...input, offset: 1 }, scope);
    expect((await next()).content).toContain('E_COGNITION_QUERY_PAGE_CHANGED');
    const result = await runCognitionQueryHostTool('search_ability_assets', input, scope);
    const page = JSON.parse(result.content);
    expect(page).toMatchObject({ total: 2, nextOffset: 1, sourceDigest: expect.stringMatching(/^[a-f0-9]{64}$/) });
    const request = runtimeKernelRequestFromProtocol({
      type: 'run', protocol_version: COGSEED_AGENT_RUNTIME_PROTOCOL_VERSION, execution_kind: 'cogseed-native',
      user_id: userId, request_id: scope.requestId, runtime_session_id: scope.runtimeSessionId, capabilities: [],
      agent_id: task.agentId, task: task.task, attachments: [], context: [],
    });
    const row: NativeRuntimeTurnRecord = { type: 'turn', role: 'tool', request_id: request.requestId,
      created_at: '2026-11-02T00:00:00Z', content: result.content, prompt_scope_hash: promptScopeHash(request),
      tool: { name: 'search_ability_assets', input, result } };
    const authorize = () => authorizeRuntimeResultRecord(userId, request, row, [row], undefined, true);
    expect(await authorize()).not.toBeNull();
    const offPage = page.assets[0].id.startsWith('md-entity:hotel:') ? 'rail' : 'hotel';
    await mutate(userId, offPage, { kind: 'updateMeta', access: 'owner_only' });
    expect((await search('')).total).toBe(2);
    expect(await authorize()).toBeNull();
    expect((await next()).content).toContain('E_COGNITION_QUERY_PAGE_CHANGED');
    expect((await next()).content).toContain('E_COGNITION_QUERY_PAGE_CHANGED');
    expect((await search(input.query)).total).toBe(1);
  });

  it('pins lexical page order across prewarm, invalidates a changed corpus and never exposes a revoked record', async () => {
    const mutate = await seed();
    const original = await search('差旅标准');
    const first = await search('差旅标准', { k: 1 });
    const embed = vi.mocked(similarity.embedForDedup).mockClear().mockResolvedValue([1, 0]);
    const second = await search('差旅标准', { k: 1, offset: first.nextOffset });
    expect([...first.assets, ...second.assets]).toEqual(original.assets);
    expect(embed).not.toHaveBeenCalled();
    const hybrid = await search('差旅标准', { k: 1 });
    expect(hybrid.total).toBe(3);
    await mutate(userId, 'rail', { kind: 'updateMeta', access: 'owner_only' });
    const changed = await runCognitionQueryHostTool('search_ability_assets', { query: '差旅标准', offset: 1 }, scope);
    expect(changed.isError).toBe(true);
    expect(changed.content).not.toContain('md-entity');
    const current = await search('差旅标准');
    expect(current.total).toBe(2);
    expect(current.assets.every(row => !row.id.startsWith('md-entity:rail:'))).toBe(true);
  });
  it.each(['revoke', 'update', 'account', 'project', 'reception', 'cancel'])('drops late results after %s while waiting for local vectors', async mode => {
    const mutate = await seed();
    const controller = new AbortController();
    const epoch = vi.spyOn(users, 'getActiveUserGeneration').mockReturnValue(1);
    vi.mocked(similarity.embedForDedup).mockImplementationOnce(async () => {
      if (mode === 'revoke') await mutate(userId, 'hotel', { kind: 'updateMeta', access: 'owner_only' });
      if (mode === 'update') await mutate(userId, 'hotel', { kind: 'upsertEntity', name: '差旅标准', entityType: '知识', summary: '已更新' });
      if (mode === 'account') epoch.mockReturnValue(2);
      if (mode === 'project') getConversation.mockResolvedValue({ ...baseConversation, project_id: 'project-b' });
      if (mode === 'reception') reception.mockResolvedValue(true);
      if (mode === 'cancel') {
        controller.abort();
        return new Promise(() => {}); // exercise the outer cancellation even if a provider ignores it
      }
      return [0, 1];
    });
    const result = await runCognitionQueryHostTool('search_ability_assets', { query: '差旅标准' }, scope, controller.signal);
    expect(result.isError).toBe(true);
    expect(result.content).not.toMatch(/差旅标准|md-entity|total|nextOffset/);
  });
  it('isolates warm records when the task moves between workspaces', async () => {
    const { createOntologyMd, mutateOntologyMd } = await import('../../../../src/main/features/cognition/ontology-md/store');
    for (const id of ['east', 'west']) {
      await createOntologyMd(userId, { id, title: '出勤', scope: 'workspace', scopeId: id, access: 'task' });
      await mutateOntologyMd(userId, id, { kind: 'upsertEntity', name: '出勤', entityType: '知识', summary: '排班' + id });
    }
    const embed = vi.mocked(similarity.embedForDedup).mockResolvedValue([1, 0]);
    for (const id of ['east', 'west', 'east']) {
      getConversation.mockResolvedValue({ ...baseConversation, space_id: id });
      embed.mockClear();
      const page = await search('签到');
      expect(page.assets.map(row => row.id)).toEqual([expect.stringContaining('md-entity:' + id + ':')]);
      expect(embed.mock.calls.some(([, text]) => text.includes(id === 'east' ? 'west' : 'east'))).toBe(false);
    }
  });
});

describe('native ability search host dispatch', () => {
  it('dispatches the advertised Personal Bot tool without Commander grants and keeps the task read gates', async () => {
    const task = { ...baseTask, conversationId: 'conv-query1', agentId: 'personal-bot', allowedSkillIds: ['delivery-check'] };
    readTask.mockResolvedValue(task);
    getConversation.mockResolvedValue({ ...baseConversation, personal_bot_agent_id: task.agentId });
    const seeded = await seedOntology();
    const router = createCogSeedHostToolRouter();
    const call: RuntimeHostToolCall = {
      type: 'host_tool_call', request_id: scope.requestId, runtime_session_id: scope.runtimeSessionId,
      call_id: 'ability-search', name: 'search_ability_assets', input: { query: '负责人' },
    };
    const request: RuntimeRunRequest = {
      type: 'run', protocol_version: COGSEED_AGENT_RUNTIME_PROTOCOL_VERSION, execution_kind: 'cogseed-native',
      user_id: scope.userId, request_id: scope.requestId, runtime_session_id: scope.runtimeSessionId, capabilities: [],
      agent_id: task.agentId, task: task.task, attachments: [], context: [],
    };
    const context = { request, signal: new AbortController().signal };
    expect(isRuntimeHostToolName(call.name)).toBe(true);
    expect(filterRuntimeToolCatalogByCapabilities(getRuntimeToolCatalog(), [])).toContainEqual(
      expect.objectContaining({ name: call.name, kind: 'host' }),
    );
    const result = await router.handle(call, context);
    expect(result).toMatchObject({ content: expect.stringContaining(seeded.entityRecordId) });
    expect(result.isError).toBeFalsy();
    const kernelRequest = runtimeKernelRequestFromProtocol(request);
    const row: NativeRuntimeTurnRecord = {
      type: 'turn', role: 'tool', request_id: request.request_id, created_at: '2026-11-02T00:00:00Z',
      content: result.content, prompt_scope_hash: promptScopeHash(kernelRequest),
      tool: { name: call.name, input: call.input, result },
    };
    const authorizeHistory = () => authorizeRuntimeResultRecord(userId, kernelRequest, row, [row], undefined, true);
    expect(await authorizeHistory()).not.toBeNull();
    const read = await router.handle({ ...call, input: { assetIds: [seeded.skillAssetId, seeded.privateRecordId] } }, context);
    expect(JSON.parse(read.content).assets).toEqual([expect.objectContaining({ id: seeded.skillAssetId, statement: expect.stringContaining('王工') })]);
    const { listInjectionReceipts } = await import('../../../../src/main/features/cognition/injection-receipt');
    expect(await listInjectionReceipts(userId, task.taskId)).toEqual([
      expect.objectContaining({ channel: 'agent_read', assetId: seeded.skillAssetId, assetVersion: '1' }),
    ]);

    getConversation.mockResolvedValue({ ...baseConversation, project_id: 'project-b', personal_bot_agent_id: task.agentId });
    const crossProject = await router.handle({ ...call, input: { assetIds: [seeded.entityRecordId] } }, context);
    expect(JSON.parse(crossProject.content).assets).toEqual([]);
    expect(await authorizeHistory()).toBeNull();

    readTask.mockResolvedValue({ ...task, parentTaskId: 'cogseed-task-parent' });
    const forbidden = { content: expect.stringContaining('E_COGNITION_QUERY_FORBIDDEN'), isError: true };
    await expect(router.handle(call, context)).resolves.toMatchObject(forbidden);
    readTask.mockResolvedValue(task);
    reception.mockResolvedValue(true);
    await expect(router.handle(call, context)).resolves.toMatchObject(forbidden);
    expect(await authorizeHistory()).toBeNull();
  });
});

describe('cognition query host adapter — input whitelist', () => {
  it('rejects scope-bearing and unknown fields for ontology_task_query', async () => {
    for (const extra of [
      { user_id: 'attacker' }, { userId: 'attacker' }, { project_id: 'project-b' }, { projectId: 'project-b' },
      { workspace_id: 'ws' }, { agent_id: 'agent-x' }, { agentId: 'agent-x' }, { mode: 'owner' },
      { ownerId: 'attacker' }, { scope: 'owner' }, { sessionId: 's' }, { conversationId: 'c' },
      { taskId: 't' }, { runtimeSessionId: 'r' }, { task_text: 'x' }, { file_kinds: ['pdf'] },
      { injected_asset_ids: ['a'] }, { unknown_field: 1 },
    ]) {
      const result = await runCognitionQueryHostTool('ontology_task_query',
        { query: 'CogSeed', ...extra }, scope);
      expect(result.isError, `field ${JSON.stringify(extra)} must be rejected`).toBe(true);
      expect(result.content).toContain('[E_COGNITION_QUERY_INPUT_REJECTED]');
    }
  });

  it('rejects unknown fields for search_ability_assets', async () => {
    for (const extra of [
      { mode: 'owner' }, { userId: 'attacker' }, { project_id: 'project-b' }, { agentId: 'agent-x' },
      { taskText: 'x' }, { unknown: true },
    ]) {
      const result = await runCognitionQueryHostTool('search_ability_assets',
        { query: '周报', ...extra }, scope);
      expect(result.isError, `field ${JSON.stringify(extra)} must be rejected`).toBe(true);
      expect(result.content).toContain('[E_COGNITION_QUERY_INPUT_REJECTED]');
    }
  });

  it('rejects an empty ontology query', async () => {
    const result = await runCognitionQueryHostTool('ontology_task_query', { query: '   ' }, scope);
    expect(result.isError).toBe(true);
    expect(result.content).toContain('[E_COGNITION_QUERY_INVALID_INPUT]');
  });
});

describe('cognition query host adapter — host-side scope re-derivation', () => {
  it('records the actual Markdown version and drops old results after visibility changes', async () => {
    const spaceId = 'cognition-review-space';
    const task = { ...baseTask, taskId: 'cogseed-task-markdown-review', conversationId: 'conv-query1', spaceId, agentId: 'personal-bot' };
    readTask.mockResolvedValue(task);
    readSession.mockResolvedValue({ ...baseSession, ownerId: userId, activeTaskId: task.taskId });
    getConversation.mockResolvedValue({ ...baseConversation, space_id: spaceId });
    const { createOntologyMd, mutateOntologyMd } = await import('../../../../src/main/features/cognition/ontology-md/store');
    const { listOntologyQueryReadReceipts } = await import('../../../../src/main/features/cognition/ontology-shared/query-receipt');
    await createOntologyMd(userId, {
      id: 'runtime-read', title: 'Runtime ownership', scope: 'workspace', scopeId: spaceId,
      markdown: '# Runtime ownership\n',
    });
    await mutateOntologyMd(userId, 'runtime-read', { kind: 'upsertRule', title: 'Runtime ownership', body: 'Check original owner scope.' });
    const input = { query: 'Runtime ownership', module_id: 'md:runtime-read' };
    const result = await runCognitionQueryHostTool('ontology_task_query', input, scope);
    expect(JSON.parse(result.content)).toMatchObject({
      source: 'ontology-md',
      rules: [expect.objectContaining({ body: 'Check original owner scope.', version: 2 })],
      readReceipt: 'recorded',
    });
    expect(await listOntologyQueryReadReceipts(userId, task.taskId)).toEqual([
      expect.objectContaining({
        executionId: task.executionId,
        recordRefs: [expect.objectContaining({ recordId: expect.stringMatching(/^md-rule:runtime-read:/), recordVersion: 2 })],
      }),
    ]);
    const request = runtimeKernelRequestFromProtocol({
      type: 'run', protocol_version: COGSEED_AGENT_RUNTIME_PROTOCOL_VERSION, execution_kind: 'cogseed-native',
      user_id: userId, request_id: scope.requestId, runtime_session_id: scope.runtimeSessionId, capabilities: [],
      agent_id: task.agentId, task: task.task, attachments: [], context: [],
    });
    const row: NativeRuntimeTurnRecord = {
      type: 'turn', role: 'tool', request_id: request.requestId, created_at: '2026-11-02T00:00:00Z',
      content: result.content, prompt_scope_hash: promptScopeHash(request), tool: { name: 'ontology_task_query', input, result },
    };
    const authorizeHistory = () => authorizeRuntimeResultRecord(userId, request, row, [row], undefined, true);
    expect(await authorizeHistory()).not.toBeNull();

    getConversation.mockResolvedValue({ ...baseConversation, space_id: 'other-review-space' });
    expect(await authorizeHistory()).toBeNull();
    const denied = await runCognitionQueryHostTool('ontology_task_query', input, scope);
    expect(denied).toMatchObject({ isError: true, content: expect.stringContaining('所选本体不存在或不属于当前任务范围') });

    getConversation.mockResolvedValue({ ...baseConversation, space_id: spaceId });
    await mutateOntologyMd(userId, 'runtime-read', { kind: 'updateMeta', access: 'owner_only' });
    expect(await authorizeHistory()).toBeNull();
  });

  it('queries Markdown for plain and filtered reads after cutover even when no task-visible document matches', async () => {
    await seedOntology();
    const { createOntologyMd } = await import('../../../../src/main/features/cognition/ontology-md/store');
    await createOntologyMd(userId, { id: 'private-md', title: 'Private ontology', access: 'owner_only' });
    getConversation.mockResolvedValue({ ...baseConversation, project_id: 'project-c' });

    const plain = await runCognitionQueryHostTool('ontology_task_query', { query: 'CogSeed' }, scope);
    expect(JSON.parse(plain.content)).toMatchObject({ source: 'ontology-md', emptyResult: true, readReceipt: 'no_refs' });
    const filtered = await runCognitionQueryHostTool('ontology_task_query',
      { query: 'CogSeed', at: '2026-11-02', queries: ['private-salary-marker'] }, scope);
    expect(JSON.parse(filtered.content)).toMatchObject({ source: 'ontology-md', facts: [], readReceipt: 'no_refs' });
    expect(plain.content + filtered.content).not.toContain('owner-fact');
  });

  it('rejects when the persisted task is missing', async () => {
    readTask.mockResolvedValue(undefined);
    const result = await runCognitionQueryHostTool('ontology_task_query', { query: 'CogSeed' }, scope);
    expect(result.isError).toBe(true);
    expect(result.content).toContain('[E_COGNITION_QUERY_SCOPE_UNAVAILABLE]');
  });

  it('rejects when task.runtimeSessionId does not match the runtime request', async () => {
    readTask.mockResolvedValue({ ...baseTask, runtimeSessionId: 'mruntime-other', conversationId: 'conv-query1' });
    const result = await runCognitionQueryHostTool('ontology_task_query', { query: 'CogSeed' }, scope);
    expect(result.isError).toBe(true);
    expect(result.content).toContain('[E_COGNITION_QUERY_SCOPE_UNAVAILABLE]');
  });

  it('rejects when the session is missing, not owned, inactive, or not on this task', async () => {
    const variants = [
      undefined,
      { ...baseSession, ownerId: 'someone-else' },
      { ...baseSession, ownerId: userId, lifecycleState: 'ended' },
      { ...baseSession, ownerId: userId, activeTaskId: 'cogseed-task-other' },
    ];
    for (const session of variants) {
      readSession.mockResolvedValue(session);
      const result = await runCognitionQueryHostTool('ontology_task_query', { query: 'CogSeed' }, scope);
      expect(result.isError, `session ${JSON.stringify(session?.ownerId ?? session)} must be rejected`).toBe(true);
      expect(result.content).toContain('[E_COGNITION_QUERY_SCOPE_UNAVAILABLE]');
    }
  });

  it('rejects when the bound conversation is unavailable', async () => {
    getConversation.mockResolvedValue(null);
    const result = await runCognitionQueryHostTool('ontology_task_query', { query: 'CogSeed' }, scope);
    expect(result.isError).toBe(true);
    expect(result.content).toContain('[E_COGNITION_QUERY_SCOPE_UNAVAILABLE]');
  });

  it('rejects delegated child tasks and A2A reception tasks', async () => {
    readTask.mockResolvedValue({ ...baseTask, conversationId: 'conv-query1', parentTaskId: 'cogseed-task-parent' });
    const child = await runCognitionQueryHostTool('ontology_task_query', { query: 'CogSeed' }, scope);
    expect(child).toEqual({ content: expect.stringMatching(/^\[E_COGNITION_QUERY_FORBIDDEN\]/), isError: true });

    readTask.mockResolvedValue({ ...baseTask, conversationId: 'conv-query1' });
    reception.mockResolvedValue(true);
    const receptionResult = await runCognitionQueryHostTool('search_ability_assets', {}, scope);
    expect(receptionResult).toEqual({ content: expect.stringMatching(/^\[E_COGNITION_QUERY_FORBIDDEN\]/), isError: true });
  });

  it('scopes the Markdown ontology query to the current conversation project', async () => {
    await seedProjectOntologies();
    const input = { query: 'CogSeed', at: localCalendarDay() };
    const result = await runCognitionQueryHostTool('ontology_task_query', input, scope);
    expect(result.isError).toBeFalsy();
    expect(JSON.parse(result.content)).toMatchObject({
      source: 'ontology-md',
      facts: [{
        statement: 'CogSeed · 负责人 · 王工',
        citation: expect.stringMatching(/^\[\[ontology:project-module\/md-entity:project-module:.*@2\]\]$/),
      }],
    });
    expect(result.content).not.toContain('other-module');
    expect(result.content).not.toContain('private-salary-marker');

    getConversation.mockResolvedValue({ ...baseConversation, project_id: 'project-b' });
    const other = await runCognitionQueryHostTool('ontology_task_query', input, scope);
    expect(JSON.parse(other.content)).toMatchObject({ facts: [{ statement: 'CogSeed · 负责人 · 另一位同事' }] });
    expect(other.content).not.toContain('project-module');
    expect(other.content).not.toContain('private-salary-marker');
  });

  it('records a Markdown ontology query read receipt bound to the persisted task and execution', async () => {
    await seedProjectOntologies();
    const result = await runCognitionQueryHostTool('ontology_task_query',
      { query: 'CogSeed', at: localCalendarDay() }, scope);
    expect(JSON.parse(result.content)).toMatchObject({ readReceipt: 'recorded' });
    const { listOntologyQueryReadReceipts } = await import('../../../../src/main/features/cognition/ontology-shared/query-receipt');
    const receipts = await listOntologyQueryReadReceipts(userId, baseTask.taskId);
    expect(receipts).toEqual([expect.objectContaining({
      executionId: baseTask.executionId,
      recordRefs: [expect.objectContaining({
        moduleId: 'project-module', recordId: expect.stringMatching(/^md-entity:project-module:/), recordVersion: 2, kind: 'entity',
      })],
    })]);
  });
});

describe('cognition query host adapter — transport bounding', () => {
  const factRow = (index = 0) => ({
    match: 'matched' as const,
    statement: `事实 ${index}`,
    validity: { from: '2026-01-01', until: null, precision: 'day' as const, timezone: 'Asia/Shanghai' },
    module: { id: 'project-module', name: '研发项目' },
    citation: `[[ontology:project-module/fact-${index}@1]]`,
    source: { recordId: `fact-${index}`, version: 1, label: '用户确认', kind: 'user' as const },
  });
  const readRef = (index = 0) => ({
    moduleId: 'project-module', recordId: `fact-${index}`, recordVersion: 1,
    kind: 'assertion' as const, sourceKind: 'user' as const,
  });
  const queryResult = (overrides: Partial<OntologyTaskQueryResult> = {}): OntologyTaskQueryResult => ({
    query: 'CogSeed',
    at: '2026-10-05',
    modules: [],
    revision: 1,
    records: [],
    facts: [],
    uncertainFacts: [],
    rules: [],
    conflicts: [],
    conflictsComplete: true,
    searchTruncated: false,
    truncated: { facts: 0, uncertainFacts: 0, rules: 0, modules: 0, records: 0 },
    queryScope: 'task_topic_search_not_inventory',
    sourceCoverage: { complete: true },
    scopeExcluded: { ownerOnly: { modules: 0, records: 0 }, otherScope: { modules: 0, records: 0 } },
    useBoundary: '',
    readRefs: [],
    ...overrides,
  });

  it('drops oversized records before they cross the host transport', () => {
    const result = queryResult({
      records: Array.from({ length: 10 }, (_, index) => ({
        id: `record-${index}`, description: 'x'.repeat(2_000),
      })) as any,
      facts: [factRow()],
      readRefs: [readRef()],
    });
    const bounded = boundCognitionQueryResult(result, 4_000);
    expect(JSON.stringify(bounded).length).toBeLessThanOrEqual(4_000);
    expect(bounded.records).toEqual([]);
    expect(bounded.truncated.records).toBe(10);
    expect(bounded.readRefs).toEqual([readRef()]);
  });

  it('keeps read refs aligned with the facts that survive trimming', () => {
    const facts = Array.from({ length: 20 }, (_, index) => ({
      ...factRow(index), statement: `事实 ${'x'.repeat(500)}`,
    }));
    const result = queryResult({
      facts,
      readRefs: facts.map((_, index) => readRef(index)),
    });
    const bounded = boundCognitionQueryResult(result, 2_000);
    expect(bounded.facts.length).toBeLessThan(20);
    expect(bounded.truncated.facts).toBeGreaterThan(0);
    expect(bounded.readRefs.every(ref => bounded.facts.some(row => row.source.recordId === ref.recordId))).toBe(true);
  });

  it('rejects an invalid at with a stable code', async () => {
    const result = await runCognitionQueryHostTool('ontology_task_query',
      { query: 'CogSeed', at: 'not-a-date' }, scope);
    expect(result.isError).toBe(true);
    expect(result.content).toContain('[E_COGNITION_QUERY_INVALID_TIME]');
  });

  it('rejects oversized purpose and task_kind fields', async () => {
    const purpose = await runCognitionQueryHostTool('ontology_task_query',
      { query: 'CogSeed', purpose: 'x'.repeat(201) }, scope);
    expect(purpose.isError).toBe(true);
    expect(purpose.content).toContain('[E_COGNITION_QUERY_INVALID_INPUT]');
    const taskKind = await runCognitionQueryHostTool('ontology_task_query',
      { query: 'CogSeed', task_kind: 'x'.repeat(81) }, scope);
    expect(taskKind.isError).toBe(true);
    expect(taskKind.content).toContain('[E_COGNITION_QUERY_INVALID_INPUT]');
  });
});
