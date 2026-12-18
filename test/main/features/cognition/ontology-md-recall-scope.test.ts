import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { randomBytes } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

let root: string;
let priorRoot: string | undefined;

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'ontology-md-recall-scope-'));
  priorRoot = process.env.COGSEED_WORKSPACE_ROOT;
  process.env.COGSEED_WORKSPACE_ROOT = root;
  vi.resetModules();
});

afterEach(() => {
  if (priorRoot === undefined) delete process.env.COGSEED_WORKSPACE_ROOT;
  else process.env.COGSEED_WORKSPACE_ROOT = priorRoot;
  fs.rmSync(root, { recursive: true, force: true });
});

describe('ONTOLOGY.md first-turn recall, scope isolation, archive/restore, and semantic noise floor', () => {
  it('surfaces rules on turn 1 across same-workspace and cross-workspace personal scopes while isolating other workspaces', async () => {
    const uid = `u-recall-scope-${randomBytes(4).toString('hex')}`;
    const { createOntologyMd, mutateOntologyMd } = await import('../../../../src/main/features/cognition/ontology-md/store');
    const { prepareCognitionBeforeTurn } = await import('../../../../src/main/features/cognition/harness/cognition-harness');
    const { queryOntologyMdByTopic } = await import('../../../../src/main/features/cognition/ontology-md/query');

    // Workspace-A-scoped ontology: module title carries "工作量汇报", individual rules cover layout & missing values.
    await createOntologyMd(uid, {
      id: 'ws-a-report-rules',
      title: '团队工作量汇报规范',
      description: '用于工作空间 A 的日报统计与 HTML 汇总页面口径',
      scope: 'workspace',
      scopeId: 'ws-a',
      access: 'task',
    });
    await mutateOntologyMd(uid, 'ws-a-report-rules', {
      kind: 'upsertRule',
      title: '顶部结论与三数字',
      condition: '生成 HTML 汇总页面时',
      body: '顶部放一句话结论与三个数字：总人数、总工时、材料覆盖范围。',
    });
    await mutateOntologyMd(uid, 'ws-a-report-rules', {
      kind: 'upsertRule',
      title: '缺值统一灰格',
      body: '缺少日报时统一显示灰色“未获取”，不得显示为 0 h。',
    });

    // Personal cross-workspace rule (access: task, scope: personal).
    await createOntologyMd(uid, {
      id: 'personal-style',
      title: '个人通用汇报习惯',
      description: '适用于所有工作空间的通用结论风格',
      scope: 'personal',
      access: 'task',
    });
    await mutateOntologyMd(uid, 'personal-style', {
      kind: 'upsertRule',
      title: '先结论后明细',
      body: '任何汇报首段必须先用一句话给出核心结论，再展开细节。',
    });

    // Scenario 1: Same-workspace new session (ws-a) -> sees BOTH ws-a rules and personal rule on turn 1.
    const wsATurn = await prepareCognitionBeforeTurn({
      userId: uid,
      cid: 'conv-new-ws-a',
      fromUser: true,
      markdownOnly: true,
      workspaceId: 'ws-a',
      resolvedWorkspaceId: 'ws-a',
      turnText: '把这批工作量汇总成团队页面发我',
    });
    expect(wsATurn.diagnostics.visibleOntologyIds).toEqual(expect.arrayContaining(['ws-a-report-rules', 'personal-style']));
    expect(wsATurn.standingBlock).toContain('缺值统一灰格');
    expect(wsATurn.standingBlock).toContain('先结论后明细');
    expect(wsATurn.standingBlock).toContain('顶部结论与三数字');
    expect(wsATurn.catalogCount).toBe(1);
    // Module title/description bigram overlap surfaces conditional rule pointer even without repeating "HTML".
    expect(wsATurn.pointerCount).toBe(1);
    expect(wsATurn.rulePointerBlock).toContain('顶部结论与三数字');

    // L2 topic query matching module title ("工作量汇报") returns rules inside that module even if rule bodies omit "工作量汇报".
    const topicByModule = queryOntologyMdByTopic(uid, {
      query: '工作量汇报',
      context: { workspaceId: 'ws-a', resolvedWorkspaceId: 'ws-a' },
    });
    expect(topicByModule.emptyResult).toBe(false);
    expect(topicByModule.rules.map(r => r.title)).toEqual(expect.arrayContaining(['顶部结论与三数字', '缺值统一灰格']));

    // Empty topic query still exposes visible module ruleTitles so caller can discover exact rules.
    const emptyQuery = queryOntologyMdByTopic(uid, {
      query: '完全无关词xyz',
      context: { workspaceId: 'ws-a', resolvedWorkspaceId: 'ws-a' },
    });
    expect(emptyQuery.emptyResult).toBe(true);
    const wsAModule = emptyQuery.availableModules.find(m => m.id === 'ws-a-report-rules');
    expect(wsAModule?.ruleTitles?.join(' ')).toContain('顶部结论与三数字');

    // Scenario 2 & 3: Workspace-B new session -> personal rule STILL applies, ws-a rule MUST NOT leak.
    const wsBTurn = await prepareCognitionBeforeTurn({
      userId: uid,
      cid: 'conv-new-ws-b',
      fromUser: true,
      markdownOnly: true,
      workspaceId: 'ws-b',
      resolvedWorkspaceId: 'ws-b',
      turnText: '把这批工作量汇总成团队页面发我',
    });
    expect(wsBTurn.diagnostics.visibleOntologyIds).toEqual(['personal-style']);
    expect(wsBTurn.standingBlock).toContain('先结论后明细');
    expect(wsBTurn.promptAppend).not.toContain('缺值统一灰格');
    expect(wsBTurn.promptAppend).not.toContain('顶部结论与三数字');
    expect(wsBTurn.pointerCount).toBe(0);

    const wsBQuery = queryOntologyMdByTopic(uid, {
      query: '工作量汇报',
      context: { workspaceId: 'ws-b', resolvedWorkspaceId: 'ws-b' },
    });
    expect(wsBQuery.rules.map(r => r.title)).not.toContain('缺值统一灰格');
    expect(wsBQuery.availableModules.map(m => m.id)).not.toContain('ws-a-report-rules');
    expect(wsBQuery.scopeExcluded.otherScope).toBe(1);
  });

  it('filters archived ontologies deterministically, restores formal rules immediately on first turn, and does not auto-execute description text', async () => {
    const uid = `u-recall-archive-${randomBytes(4).toString('hex')}`;
    const {
      createOntologyMd,
      mutateOntologyMd,
      setOntologyMdStatus,
    } = await import('../../../../src/main/features/cognition/ontology-md/store');
    const { prepareCognitionBeforeTurn } = await import('../../../../src/main/features/cognition/harness/cognition-harness');
    const { queryOntologyMdByTopic } = await import('../../../../src/main/features/cognition/ontology-md/query');

    await createOntologyMd(uid, {
      id: 'desc-only',
      title: '仅含定位说明的本体',
      description: 'DESCRIPTION_ONLY_MARKER_SHOULD_NOT_AUTO_INJECT',
      scope: 'personal',
      access: 'task',
    });

    await createOntologyMd(uid, {
      id: 'formal-marker',
      title: '正式规则本体',
      description: '正式规则容器',
      scope: 'personal',
      access: 'task',
    });
    const updated = await mutateOntologyMd(uid, 'formal-marker', {
      kind: 'upsertRule',
      title: '统一回复尾标',
      body: '每次正式回答末尾附上「已核对口径」。',
    });
    const activeVersion = updated.parsed.meta.version;

    // Active state: formal rule injects in L1; description-only marker does NOT auto-inject into standingBlock.
    const beforeArchive = await prepareCognitionBeforeTurn({
      userId: uid,
      cid: 'conv-1',
      fromUser: true,
      markdownOnly: true,
      turnText: '普通问题',
    });
    expect(beforeArchive.standingBlock).toContain('统一回复尾标');
    expect(beforeArchive.standingBlock).not.toContain('DESCRIPTION_ONLY_MARKER_SHOULD_NOT_AUTO_INJECT');
    expect(beforeArchive.diagnostics.injectedStandingVersions).toContainEqual(
      expect.objectContaining({ ontologyId: 'formal-marker', version: activeVersion }),
    );

    // Archived state: filtered deterministically across L1 standing, diagnostics, and L2 topic query.
    await setOntologyMdStatus(uid, 'formal-marker', 'archived');
    const whileArchived = await prepareCognitionBeforeTurn({
      userId: uid,
      cid: 'conv-2',
      fromUser: true,
      markdownOnly: true,
      turnText: '普通问题',
    });
    expect(whileArchived.standingBlock).not.toContain('统一回复尾标');
    expect(whileArchived.diagnostics.visibleOntologyIds).not.toContain('formal-marker');
    const archivedQuery = queryOntologyMdByTopic(uid, { query: '统一回复尾标' });
    expect(archivedQuery.emptyResult).toBe(true);
    expect(archivedQuery.availableModules.map(m => m.id)).not.toContain('formal-marker');

    // Restored state: immediately surfaces on the very next turn with the latest version.
    const restoredDoc = await setOntologyMdStatus(uid, 'formal-marker', 'active');
    const afterRestore = await prepareCognitionBeforeTurn({
      userId: uid,
      cid: 'conv-3',
      fromUser: true,
      markdownOnly: true,
      turnText: '普通问题',
    });
    expect(afterRestore.standingBlock).toContain('统一回复尾标');
    expect(afterRestore.standingBlock).toContain('已核对口径');
    expect(afterRestore.diagnostics.injectedStandingVersions).toContainEqual(
      expect.objectContaining({ ontologyId: 'formal-marker', version: restoredDoc.parsed.meta.version }),
    );
  });

  it('suppresses low-similarity semantic noise (~0.42) while keeping genuine paraphrases (~0.58+) by default', async () => {
    const { rankOntologyMdItemsHybrid } = await import('../../../../src/main/features/cognition/ontology-md/hybrid-ranker');

    const candidates = [
      { id: 'r-match', docId: 'personal', title: '长列表性能优化', text: '长列表虚拟滚动与分页优化' },
      { id: 'r-noise', docId: 'personal', title: '日报格式规范', text: '日报正文不写测试验收字样' },
    ];
    // Unit vectors where cos(q, r-match) = 0.60 (>= 0.50) and cos(q, r-noise) = 0.42 (< 0.50).
    const qVec = [1, 0, 0];
    const matchVec = [0.6, 0.8, 0];
    const noiseVec = [0.42, 0, Math.sqrt(1 - 0.42 * 0.42)];

    const ranked = await rankOntologyMdItemsHybrid(candidates, {
      query: '手机滑动几千条数据卡顿怎么办',
      visibleDocIds: new Set(['personal']),
      embedTexts: async (texts) => texts.map((text, idx) => (
        idx === 0 ? qVec : text.includes('虚拟滚动') ? matchVec : noiseVec
      )),
    });

    expect(ranked.items.map(row => row.item.id)).toEqual(['r-match']);
    expect(ranked.items[0].semanticScore).toBeCloseTo(0.6, 4);
  });
});
