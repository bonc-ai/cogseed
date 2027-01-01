import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const UID = 'user-p3-hybrid';
let root: string;
let previousRoot: string | undefined;

beforeEach(async () => {
  vi.resetModules();
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'cogseed-p3-hybrid-'));
  previousRoot = process.env.COGSEED_WORKSPACE_ROOT;
  process.env.COGSEED_WORKSPACE_ROOT = root;
  const users = await import('../../../../src/main/features/users');
  users.activateUser(UID);
});

afterEach(() => {
  if (previousRoot === undefined) delete process.env.COGSEED_WORKSPACE_ROOT;
  else process.env.COGSEED_WORKSPACE_ROOT = previousRoot;
  fs.rmSync(root, { recursive: true, force: true });
});

describe('P3 Feature Flags & P3-1 Hybrid Retrieval', () => {
  it('defaults active P3 flags to true and resolves user config < env < explicit overrides', async () => {
    const {
      DEFAULT_P3_FEATURE_FLAGS,
      P3_FEATURE_FLAG_ENV_KEYS,
      resolveP3FeatureFlags,
      isP3FeatureEnabled,
    } = await import('../../../../src/main/features/cognition/p3-feature-flags');
    const paths = await import('../../../../src/main/paths');

    expect(DEFAULT_P3_FEATURE_FLAGS).toEqual({
      hybridRetrieval: true,
      scanVectorClustering: true,
      bayesianObservation: true,
    });
    expect(resolveP3FeatureFlags(undefined, { env: {} })).toEqual(DEFAULT_P3_FEATURE_FLAGS);
    expect(isP3FeatureEnabled('hybridRetrieval', undefined, { env: {} })).toBe(true);

    // User config disables hybridRetrieval and scanVectorClustering; unknown legacy keys are ignored safely
    const localCfgDir = paths.userLocalConfigDir(UID);
    fs.mkdirSync(localCfgDir, { recursive: true });
    fs.writeFileSync(
      path.join(localCfgDir, 'p3-feature-flags.json'),
      JSON.stringify({ flags: { hybridRetrieval: false, scanVectorClustering: false, confidenceCalibration: true } }),
      'utf8',
    );
    expect(resolveP3FeatureFlags(undefined, { userId: UID, env: {} })).toEqual({
      hybridRetrieval: false,
      scanVectorClustering: false,
      bayesianObservation: true,
    });

    // Env overrides user config
    const envFlags = resolveP3FeatureFlags(undefined, {
      userId: UID,
      env: {
        [P3_FEATURE_FLAG_ENV_KEYS.hybridRetrieval]: 'true',
        [P3_FEATURE_FLAG_ENV_KEYS.bayesianObservation]: '0',
      },
    });
    expect(envFlags.hybridRetrieval).toBe(true);
    expect(envFlags.scanVectorClustering).toBe(false);
    expect(envFlags.bayesianObservation).toBe(false);

    // Explicit overrides win over both user config and env
    const explicit = resolveP3FeatureFlags(
      { hybridRetrieval: false, bayesianObservation: true },
      { userId: UID, env: { [P3_FEATURE_FLAG_ENV_KEYS.hybridRetrieval]: '1', [P3_FEATURE_FLAG_ENV_KEYS.bayesianObservation]: 'false' } },
    );
    expect(explicit.hybridRetrieval).toBe(false);
    expect(explicit.bayesianObservation).toBe(true);
  });

  it('combines BM25 + embeddings + RRF(k=60) + 1–2 hop wikilink graph diffusion + MMR, falling back cleanly when embeddings fail', async () => {
    const {
      computeBm25Scores,
      reciprocalRankFusion,
      mmrSelect,
      rankOntologyMdItemsSync,
      rankOntologyMdItemsHybrid,
    } = await import('../../../../src/main/features/cognition/ontology-md/hybrid-ranker');
    const { parseOntologyMd } = await import('../../../../src/main/features/cognition/ontology-md/model');

    const md = `---
id: personal
title: 个人工程规范
scope: personal
access: task
status: active
version: 1
---

## 实体与关系
### [[核心网关]] \`系统\`
负责鉴权与流量转发。
- **关联技能** → [[skill:gateway-check]]

## 规则
### 核心网关发布前检查
> 适用：上线或修改 [[核心网关]] 时
发布前必须验证 [[skill:gateway-check]] 压测基线并核对 [[灰度清单]]。

### 灰度清单核验规范
涉及 [[灰度清单]] 变更时，分 5% / 25% / 100% 三阶段推进并确认回滚开关。

### 无关闲聊礼仪
保持礼貌回复。
`;
    const doc = {
      id: 'personal',
      filePath: '/tmp/personal/ONTOLOGY.md',
      raw: md,
      parsed: parseOntologyMd(md, 'personal'),
      versions: [],
    };

    // BM25
    const bm25 = computeBm25Scores([
      { id: 'r1', text: '核心网关 发布 压测基线' },
      { id: 'r2', text: '灰度清单 阶段 回滚开关' },
      { id: 'r3', text: '闲聊 礼仪' },
    ], ['核心网关']);
    expect((bm25.get('r1') ?? 0)).toBeGreaterThan(bm25.get('r3') ?? 0);

    // RRF (k=60) lifts consensus item
    const fused = reciprocalRankFusion([
      { items: [{ id: 'a', score: 0.9 }, { id: 'b', score: 0.8 }, { id: 'c', score: 0.2 }], weight: 1 },
      { items: [{ id: 'b', score: 0.95 }, { id: 'c', score: 0.7 }, { id: 'a', score: 0.1 }], weight: 1 },
    ], 60);
    expect((fused.get('b') ?? 0)).toBeGreaterThan(fused.get('c') ?? 0);

    // Sync ranker performs 1-2 hop graph diffusion from 核心网关 -> [[skill:gateway-check]] / [[灰度清单]] without async calls
    const candidates = [
      { id: 'r-gw', docId: 'personal', title: '核心网关发布前检查', text: '核心网关 压测基线 gateway-check 灰度清单', links: ['核心网关', 'skill:gateway-check', '灰度清单'] },
      { id: 'r-canary', docId: 'personal', title: '灰度清单核验规范', text: '三阶段推进并确认回滚开关 灰度清单', links: ['灰度清单'] },
      { id: 'r-chitchat', docId: 'personal', title: '无关闲聊礼仪', text: '保持礼貌回复', links: [] },
    ];
    const syncRanked = rankOntologyMdItemsSync(candidates, {
      query: '核心网关',
      visibleDocs: [doc],
      visibleDocIds: new Set(['personal']),
    });
    expect(syncRanked[0].item.id).toBe('r-gw');
    // r-canary has zero literal overlap with "核心网关" but shares [[灰度清单]] 1-hop link -> graphScore > 0
    const canaryRow = syncRanked.find((r) => r.item.id === 'r-canary');
    expect(canaryRow?.graphScore).toBeGreaterThan(0);

    // Async hybrid ranker lifts semantic synonym when embeddings provided, and degrades deterministically when embedTexts throws
    const semanticCand = [
      { id: 'c-syn', docId: 'personal', title: '容灾回退演练', text: '容灾演练：系统故障时快速切回稳定版本', links: [] },
      { id: 'c-noise', docId: 'personal', title: '报销发票规范', text: '差旅票据报销要求', links: [] },
    ];
    const vecMap: Record<string, number[]> = {
      '应急降级切换': [1, 0, 0],
      '容灾演练：系统故障时快速切回稳定版本': [0.95, 0.05, 0],
      '差旅票据报销要求': [0, 1, 0],
    };
    const hybridOk = await rankOntologyMdItemsHybrid(semanticCand, {
      query: '应急降级切换',
      visibleDocIds: new Set(['personal']),
      embedTexts: async (texts) => texts.map((t) => vecMap[t] ?? [0, 0, 1]),
    });
    expect(hybridOk.semanticDegraded).toBe(false);
    expect(hybridOk.items[0].item.id).toBe('c-syn');
    expect(hybridOk.items[0].semanticScore).toBeGreaterThan(0.8);

    const hybridFallback = await rankOntologyMdItemsHybrid(semanticCand, {
      query: '容灾',
      visibleDocIds: new Set(['personal']),
      embedTexts: async () => { throw new Error('offline'); },
    });
    expect(hybridFallback.semanticDegraded).toBe(true);
    expect(hybridFallback.items.length).toBeGreaterThan(0);

    // MMR penalizes near-duplicate candidate in favor of distinct relevant item
    const picked = mmrSelect([
      { id: 'm1', text: '周报 模版 周五 发送 团队', score: 1.0 },
      { id: 'm2', text: '周报 模版 周五 发送 团队 抄送', score: 0.99 },
      { id: 'm3', text: '代码 评审 门禁 测试 报告', score: 0.92 },
    ], { maxItems: 2, lambda: 0.5 });
    expect(picked.map((p) => p.id)).toEqual(['m1', 'm3']);
  });

  it('enforces §3.1 Guardrail ② (owner_only & project/workspace isolation) even across 1–2 hop wikilink graph diffusion and keeps query/standing strictly synchronous', async () => {
    const { createOntologyMd } = await import('../../../../src/main/features/cognition/ontology-md/store');
    const { queryOntologyMdByTopic, runOntologyMdTaskQuery } = await import('../../../../src/main/features/cognition/ontology-md/query');
    const { selectStandingOntologyMd } = await import('../../../../src/main/features/cognition/ontology-md/standing');
    const { selectApplicableRulePointersWithSemantic } = await import('../../../../src/main/features/cognition/ontology-md/rule-pointers');
    const { rankOntologyMdItemsSync } = await import('../../../../src/main/features/cognition/ontology-md/hybrid-ranker');

    const SECRET_TITLE = '绝密规则-OWNER-DIFFUSION-99';
    const SECRET_BODY = '绝对不能通过双链扩散泄露 OWNER_SECRET_TOKEN。';
    const OTHER_PROJ_TITLE = '项目B秘密规则-DIFFUSION';

    await createOntologyMd(UID, {
      id: 'personal',
      title: '个人通用',
      scope: 'personal',
      access: 'task',
      markdown: `---
id: personal
title: 个人通用
scope: personal
access: task
status: active
version: 1
---

## 规则
### 公开入口规范
> 适用：触发 [[共享桥梁]] 时
公开规范链接到 [[ontology:owner-vault]] 与 [[ontology:proj-beta]] 以及 [[共享桥梁]]。
`,
    });

    await createOntologyMd(UID, {
      id: 'owner-vault',
      title: '私人库',
      scope: 'personal',
      access: 'owner_only',
      markdown: `---
id: owner-vault
title: 私人库
scope: personal
access: owner_only
status: active
version: 1
---

## 规则
### ${SECRET_TITLE}
> 适用：触发 [[共享桥梁]] 时
${SECRET_BODY} [[共享桥梁]]
`,
    });

    await createOntologyMd(UID, {
      id: 'proj-beta',
      title: 'Beta项目库',
      scope: 'project',
      scopeId: 'proj-beta',
      access: 'task',
      markdown: `---
id: proj-beta
title: Beta项目库
scope: project
scope_id: proj-beta
access: task
status: active
version: 1
---

## 规则
### ${OTHER_PROJ_TITLE}
> 适用：触发 [[共享桥梁]] 时
Beta 专属规则 [[共享桥梁]]。
`,
    });

    const p3On = { hybridRetrieval: true };
    const scopeCtx = { projectId: 'proj-alpha' };

    // 1. Direct ranker call with candidate list cannot leak docs outside visibleDocIds
    const directSync = rankOntologyMdItemsSync([
      { id: 'pub-1', docId: 'personal', title: '公开入口规范', text: '共享桥梁', links: ['共享桥梁'] },
      { id: 'priv-1', docId: 'owner-vault', title: SECRET_TITLE, text: `共享桥梁 ${SECRET_BODY}`, links: ['共享桥梁'] },
      { id: 'beta-1', docId: 'proj-beta', title: OTHER_PROJ_TITLE, text: '共享桥梁 Beta', links: ['共享桥梁'] },
    ], {
      query: '共享桥梁',
      visibleDocIds: new Set(['personal']),
    });
    expect(directSync.map((r) => r.item.id)).toEqual(['pub-1']);

    // 2. Synchronous APIs stay strictly synchronous (not Promise) and never leak owner_only / other project via graph diffusion
    const standing = selectStandingOntologyMd(UID, scopeCtx, { p3Flags: p3On });
    expect(standing).not.toBeInstanceOf(Promise);
    expect(JSON.stringify(standing)).not.toContain(SECRET_TITLE);
    expect(JSON.stringify(standing)).not.toContain(OTHER_PROJ_TITLE);

    const topicRes = queryOntologyMdByTopic(UID, { query: '共享桥梁', context: scopeCtx, p3Flags: p3On });
    expect(topicRes).not.toBeInstanceOf(Promise);
    expect(JSON.stringify(topicRes)).not.toContain(SECRET_TITLE);
    expect(JSON.stringify(topicRes)).not.toContain(SECRET_BODY);
    expect(JSON.stringify(topicRes)).not.toContain(OTHER_PROJ_TITLE);

    const taskRes = runOntologyMdTaskQuery({
      userId: UID,
      query: '共享桥梁',
      at: '2026-12-14',
      context: scopeCtx,
    }, { p3Flags: p3On });
    expect(taskRes).not.toBeInstanceOf(Promise);
    expect(JSON.stringify(taskRes)).not.toContain(SECRET_TITLE);
    expect(JSON.stringify(taskRes)).not.toContain(OTHER_PROJ_TITLE);

    // 3. Async rule-pointers hybrid path also blocks owner_only & mismatched project across embeddings + diffusion
    const rpRes = await selectApplicableRulePointersWithSemantic(UID, '触发 共享桥梁', scopeCtx, {
      p3Flags: p3On,
      embedTexts: async (texts) => texts.map(() => [1, 0, 0]),
    });
    expect(rpRes.pointers.map((p) => p.moduleId)).toEqual(['personal']);
    expect(JSON.stringify(rpRes)).not.toContain(SECRET_TITLE);
    expect(JSON.stringify(rpRes)).not.toContain(OTHER_PROJ_TITLE);

    // 4. beforeTurn semantic pointer path enforces strict short timeout and degrades cleanly to sync BM25+graph
    const { DEFAULT_BEFORE_TURN_SEMANTIC_TIMEOUT_MS } = await import('../../../../src/main/features/cognition/ontology-md/rule-pointers');
    expect(DEFAULT_BEFORE_TURN_SEMANTIC_TIMEOUT_MS).toBeLessThanOrEqual(500);
    const stalledEmbed = () => new Promise<Array<number[] | null>>(() => { /* intentionally stalls past timeout */ });
    const startedAt = Date.now();
    const timedOutRes = await selectApplicableRulePointersWithSemantic(UID, '触发 共享桥梁', scopeCtx, {
      embedTexts: stalledEmbed,
      semanticTimeoutMs: 40,
    });
    expect(Date.now() - startedAt).toBeLessThan(1_000);
    expect(timedOutRes.semanticDegraded).toBe(true);
    expect(timedOutRes.pointers.map((p) => p.moduleId)).toEqual(['personal']);

    // 5. Lightweight greeting/ack turns short-circuit without invoking embedTexts, and bot-scoped
    //    rules from another bot never leak into hybrid L1.5 pointers.
    const { mutateOntologyMd } = await import('../../../../src/main/features/cognition/ontology-md/store');
    await mutateOntologyMd(UID, 'personal', {
      kind: 'upsertRule',
      title: '其他Bot专属秘密规范',
      condition: 'bot=bot-other; 触发 共享桥梁 时',
      body: '只能给 bot-other 使用的 共享桥梁 规则。',
    }, { expectedVersion: 1, actor: 'user', summary: 'add bot-scoped rule' });

    let embedCalls = 0;
    const countingEmbed = async (texts: readonly string[]) => {
      embedCalls += 1;
      return texts.map(() => [1, 0, 0]);
    };

    const greetingRes = await selectApplicableRulePointersWithSemantic(UID, '你好', { agentId: 'bot-self' }, {
      p3Flags: p3On,
      embedTexts: countingEmbed,
    });
    expect(embedCalls).toBe(0);
    expect(greetingRes.semanticPointers).toEqual([]);

    const scopedRes = await selectApplicableRulePointersWithSemantic(UID, '触发 共享桥梁', {
      projectId: 'proj-alpha',
      agentId: 'bot-self',
    }, {
      p3Flags: p3On,
      embedTexts: countingEmbed,
    });
    expect(embedCalls).toBe(1);
    expect(JSON.stringify(scopedRes)).not.toContain('其他Bot专属秘密规范');
  });
});
