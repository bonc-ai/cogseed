import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

let tmpDir: string;
let previousWorkspaceRoot: string | undefined;

beforeEach(async () => {
  vi.resetModules();
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cogseed-kstar-task-tool-'));
  previousWorkspaceRoot = process.env.COGSEED_WORKSPACE_ROOT;
  process.env.COGSEED_WORKSPACE_ROOT = tmpDir;
  const { conversationLayout } = await import('../../../../src/main/util/project-layout');
  const file = conversationLayout('user-a', 'cid-a').messageFile;
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const sourceMessageIds = [
    'msg-1', 'msg-2', 'msg-check-missing', 'msg-check-partial',
    'msg-check-met', 'msg-check-not-met', 'msg-check-unknown',
  ];
  fs.writeFileSync(file, sourceMessageIds.map(id => JSON.stringify({
    id, ts: '2026-11-13T00:00:00Z', from: 'user', to: ['commander'], text: `用户请求 ${id}`,
  })).join('\n') + '\n');
});

afterEach(() => {
  if (previousWorkspaceRoot === undefined) delete process.env.COGSEED_WORKSPACE_ROOT;
  else process.env.COGSEED_WORKSPACE_ROOT = previousWorkspaceRoot;
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

async function buildTool(sourceMessageId: string) {
  const { buildKstarTaskTool } = await import('../../../../src/main/features/group_chat/kstar-task-tool');
  return buildKstarTaskTool({ uid: 'user-a', cid: 'cid-a', actorId: 'commander', turnId: 'task-turn', sourceMessageId });
}

async function buildToolWithRun(sourceMessageId: string, runId: string) {
  const { buildKstarTaskTool } = await import('../../../../src/main/features/group_chat/kstar-task-tool');
  return buildKstarTaskTool({
    uid: 'user-a', cid: 'cid-a', actorId: 'commander', turnId: `task-turn-${runId}`,
    sourceMessageId, runId,
  });
}

async function freezeForecast(runId: string, acceptanceSignals: string[], requestId?: string) {
  const { appendActionSnapshots } = await import('../../../../src/main/features/kstar/action-snapshot');
  const { groupRunSessionId } = await import('../../../../src/main/features/kstar/episode-builder');
  await appendActionSnapshots('user-a', {
    runtimeSessionId: groupRunSessionId(runId), requestId: requestId || `cid-a:${runId}`, turnId: `task-turn-${runId}`,
  }, {
    schemaVersion: 1,
    actions: [{
      sequence: 0, action: '交付周报', expectedTools: ['write_file'], expectedActors: [],
      expectedResult: '周报文件已生成', acceptanceSignals,
    }],
    knowledge: { basis: 'not_applicable', refs: [] },
  });
}

describe('kstar_task finish acceptance evidence', () => {
  it('records a completed claim when finish carries acceptance evidence', async () => {
    const store = await import('../../../../src/main/features/kstar/requirement-store');
    const tool = await buildTool('msg-1');
    const openedResult = await tool.execute({ action: 'open', goal: '写一份周报' });
    const opened = JSON.parse(openedResult.content);
    expect(opened.ok).toBe(true);
    expect(openedResult.workPhase).toBe(true);

    const finished = await tool.execute({
      action: 'finish',
      reason: '周报已完成',
      evidence: ['cloud/artifacts/weekly.md 已生成', '用户确认：收到'],
    });
    const payload = JSON.parse(finished.content);
    expect(payload.ok).toBe(true);
    expect(payload.acceptance).toBe('evidence_recorded');
    expect(finished.finalizeWithPrompt).toContain('KSTAR loop closed');
    expect(finished.finalizeWithPrompt).toContain('self-contained');
    expect(finished.workPhase).toBe(false);

    const requirement = await store.readKstarRequirement('user-a', opened.requirement_id);
    expect(requirement?.status).toBe('waiting_review');
    expect(requirement?.completionEvidence).toMatchObject({
      finalStatus: 'completed',
      acceptanceEvidence: ['cloud/artifacts/weekly.md 已生成', '用户确认：收到'],
    });
  });

  it('marks a write goal waiting_confirmation when the evidence only proves investigation', async () => {
    const store = await import('../../../../src/main/features/kstar/requirement-store');
    const tool = await buildTool('msg-1');
    const opened = JSON.parse((await tool.execute({
      action: 'open',
      goal: '删除或改写「公开演示PPT须有高设计感」这条规则',
    })).content);

    const finished = await tool.execute({
      action: 'finish',
      reason: '已定位记录，未修改，等用户确认',
      evidence: [
        '已查到记录 rule-cognition-ppt-visual-design，revision 72',
        '未产生任何资产写入：本轮未调用 create_cognition/edit_cognition',
      ],
    });
    const payload = JSON.parse(finished.content);
    expect(payload).toMatchObject({ ok: true, acceptance: 'waiting_confirmation' });
    expect(payload.note).toContain('waits for the user');
    expect(finished.finalizeWithPrompt).toContain('waiting for the user');
    expect(finished.finalizeWithPrompt).toContain('do not claim the change was made');

    const requirement = await store.readKstarRequirement('user-a', opened.requirement_id);
    expect(requirement?.status).toBe('waiting_review');
    expect(requirement?.completionEvidence?.finalStatus).toBe('waiting_confirmation');
  });

  it('closes unverified without a completed claim when finish has no evidence', async () => {
    const store = await import('../../../../src/main/features/kstar/requirement-store');
    const tool = await buildTool('msg-1');
    const opened = JSON.parse((await tool.execute({ action: 'open', goal: '写一份周报' })).content);

    const finished = await tool.execute({ action: 'finish', reason: '应该做完了' });
    const payload = JSON.parse(finished.content);
    expect(payload.ok).toBe(true);
    expect(payload.acceptance).toBe('unverified_pending_review');

    const requirement = await store.readKstarRequirement('user-a', opened.requirement_id);
    expect(requirement?.status).toBe('waiting_review');
    expect(requirement?.completionEvidence?.finalStatus).toBeUndefined();
    expect(requirement?.completionEvidence?.acceptanceEvidence).toEqual([]);
  });

  it('superseding an open task cancels it instead of claiming completion', async () => {
    const store = await import('../../../../src/main/features/kstar/requirement-store');
    const first = await buildTool('msg-1');
    const openedFirst = JSON.parse((await first.execute({ action: 'open', goal: '整理上周数据' })).content);

    const second = await buildTool('msg-2');
    const openedSecond = JSON.parse((await second.execute({ action: 'open', goal: '写本周周报' })).content);
    expect(openedSecond.ok).toBe(true);
    expect(openedSecond.requirement_id).not.toBe(openedFirst.requirement_id);

    const superseded = await store.readKstarRequirement('user-a', openedFirst.requirement_id);
    expect(superseded?.completionEvidence?.finalStatus).toBe('cancelled');
  });

  it('abandons the open task without claiming completion', async () => {
    const store = await import('../../../../src/main/features/kstar/requirement-store');
    const tool = await buildTool('msg-1');
    const opened = JSON.parse((await tool.execute({ action: 'open', goal: '整理上周数据' })).content);

    const abandoned = await tool.execute({ action: 'abandon', reason: '用户改主意，不再需要这份整理' });
    const payload = JSON.parse(abandoned.content);
    expect(payload).toMatchObject({ ok: true, action: 'abandon' });
    expect(abandoned.workPhase).toBe(false);
    expect(abandoned.finalizeWithPrompt).toContain('abandoned');
    expect(abandoned.finalizeWithPrompt).toMatch(/do not claim it was completed/i);

    const requirement = await store.readKstarRequirement('user-a', opened.requirement_id);
    expect(requirement?.status).toBe('abandoned');
    expect(requirement?.completionEvidence?.closeReason).toContain('用户改主意');
  });

  it('requires a reason to abandon', async () => {
    const tool = await buildTool('msg-1');
    await tool.execute({ action: 'open', goal: '整理上周数据' });
    const rejected = await tool.execute({ action: 'abandon' });
    expect(rejected.isError).toBe(true);
    expect(rejected.content).toContain('requires a short reason');
  });

  it('reports an already-closed task without claiming this call closed it', async () => {
    const tool = await buildTool('msg-1');
    const finished = await tool.execute({ action: 'finish', reason: '没有任务' });
    expect(finished.isError).toBe(false);
    expect(finished.workPhase).toBe(false);
    expect(JSON.parse(finished.content)).toMatchObject({ ok: true, action: 'finish', already_closed: true });
    expect(finished.finalizeWithPrompt).toContain('already closed');
    expect(finished.finalizeWithPrompt).toContain('did not close it');
  });

  it('starts in the work phase when a task is already open', async () => {
    const { buildKstarTaskTool } = await import('../../../../src/main/features/group_chat/kstar-task-tool');
    const tool = buildKstarTaskTool({ uid: 'user-a', cid: 'cid-a', taskOpen: true });
    expect(tool.workPhase).toBe(true);
  });

  it('retries a failed finish and reports the task as still open', async () => {
    const control = await import('../../../../src/main/features/kstar/control-service');
    const openTool = await buildTool('msg-1');
    const opened = JSON.parse((await openTool.execute({ action: 'open', goal: '写一份周报' })).content);
    expect(opened.ok).toBe(true);

    let finishCalls = 0;
    const { buildKstarTaskTool } = await import('../../../../src/main/features/group_chat/kstar-task-tool');
    const tool = buildKstarTaskTool({
      uid: 'user-a', cid: 'cid-a', actorId: 'commander', turnId: 'task-turn', sourceMessageId: 'msg-2',
      executeControl: async (ctx, raw) => {
        if ((raw as { operation?: string }).operation === 'finish') {
          finishCalls += 1;
          return { ok: false, code: 'kstar_persistence_failed' as const, message: 'disk full' };
        }
        return control.executeKstarControl(ctx, raw);
      },
    });

    const finished = await tool.execute({ action: 'finish', reason: '完成' });
    expect(finishCalls).toBe(2);
    expect(finished.isError).toBe(false);
    expect(finished.workPhase).toBe(false);
    expect(JSON.parse(finished.content)).toMatchObject({ ok: false, code: 'finish_failed', task_state: 'open' });
    expect(finished.finalizeWithPrompt).toContain('still open');
    expect(finished.finalizeWithPrompt).toContain('Do not claim it is closed');
  });
});
describe('kstar_task closing calibration', () => {
  it('PR314 calibration: closes missing checks unverified and retains the real requirement receipt', async () => {
    const runId = 'run-check-missing';
    await freezeForecast(runId, ['周报文件存在', '用户确认收到']);
    const tool = await buildToolWithRun('msg-check-missing', runId);
    const opened = JSON.parse((await tool.execute({ action: 'open', goal: '写一份周报' })).content);
    const finished = await tool.execute({ action: 'finish', reason: '写完了', evidence: ['artifact: cloud/artifacts/weekly.md'] });
    expect(finished.isError).not.toBe(true);
    expect(JSON.parse(finished.content)).toMatchObject({ ok: true, acceptance: 'waiting_confirmation', calibration: 'missing',
      forecast_signals: ['周报文件存在', '用户确认收到'] });
    expect(finished.workPhase).toBe(false);
    expect(finished.finalizeWithPrompt).toMatch(/UNVERIFIED/);
    const store = await import('../../../../src/main/features/kstar/requirement-store');
    const requirement = await store.readKstarRequirement('user-a', opened.requirement_id);
    expect(requirement?.completionEvidence).toMatchObject({ finalStatus: 'waiting_confirmation',
      acceptanceEvidence: ['artifact: cloud/artifacts/weekly.md'] });
    expect(requirement?.completionEvidence?.forecastCheck).toBeUndefined();
  });

  it.each([
    ['missing signal', [{ signal: '周报文件存在', verdict: 'met' }]],
    ['invented signal', [{ signal: '周报文件存在', verdict: 'met' }, { signal: '用户确认收到', verdict: 'met' }, { signal: '不存在的信号', verdict: 'met' }]],
    ['duplicate signal', [{ signal: '周报文件存在', verdict: 'met' }, { signal: '周报文件存在', verdict: 'met' }]],
    ['mixed entries', [{ signal: '周报文件存在', verdict: 'met' }, { verdict: 'met' }]],
  ])('PR314 calibration: malformed %s closes unverified instead of inventing acceptance', async (_shape, forecastCheck) => {
    const runId = 'run-check-partial';
    await freezeForecast(runId, ['周报文件存在', '用户确认收到']);
    const tool = await buildToolWithRun('msg-check-partial', runId);
    const opened = JSON.parse((await tool.execute({ action: 'open', goal: '写一份周报' })).content);
    const finished = await tool.execute({ action: 'finish', reason: '写完了', evidence: ['artifact: weekly.md'], forecast_check: forecastCheck });
    expect(finished.isError).not.toBe(true);
    expect(JSON.parse(finished.content)).toMatchObject({ ok: true, calibration: 'invalid', acceptance: 'waiting_confirmation' });
    const store = await import('../../../../src/main/features/kstar/requirement-store');
    const requirement = await store.readKstarRequirement('user-a', opened.requirement_id);
    expect(requirement?.completionEvidence?.finalStatus).toBe('waiting_confirmation');
    expect(requirement?.completionEvidence?.forecastCheck).toBeUndefined();
  });

  it('PR314 calibration: schema and parser accept ordered verdicts for only the finishing actor', async () => {
    const runId = 'run-check-ordered-scope';
    await freezeForecast(runId, ['周报文件存在', '用户确认收到'], `cid-a:${runId}:commander`);
    await freezeForecast(runId, ['worker 独立验收'], `cid-a:${runId}:worker`);
    const tool = await buildToolWithRun('msg-check-met', runId);
    // This is the actual model-facing schema contract: verdict-only entries
    // must survive provider validation before execute can fill frozen signals.
    const schema = tool.inputSchema as { properties: { forecast_check: { items: { required: string[] } } } };
    expect(schema.properties.forecast_check.items.required).toEqual(['verdict']);
    const opened = JSON.parse((await tool.execute({ action: 'open', goal: '写一份周报' })).content);
    const finished = await tool.execute({ action: 'finish', reason: '写完了', evidence: ['artifact: weekly.md'],
      forecast_check: [{ verdict: 'met' }, { verdict: 'met' }] });
    expect(JSON.parse(finished.content)).toMatchObject({ ok: true, calibration: 'present', acceptance: 'evidence_recorded',
      forecast_signals: ['周报文件存在', '用户确认收到'] });
    const store = await import('../../../../src/main/features/kstar/requirement-store');
    expect((await store.readKstarRequirement('user-a', opened.requirement_id))?.completionEvidence?.forecastCheck?.items)
      .toEqual([{ signal: '周报文件存在', verdict: 'met' }, { signal: '用户确认收到', verdict: 'met' }]);
  });

  it('PR314 calibration: forecast receipt returns frozen signal order without borrowing sibling signals', async () => {
    const { buildKstarForecastTool } = await import('../../../../src/main/features/group_chat/kstar-forecast-tool');
    const tool = buildKstarForecastTool({ uid: 'user-a', cid: 'cid-a', runId: 'run-forecast-feedback', actorId: 'commander' });
    const result = await tool.execute({ schemaVersion: 1, actions: [{ sequence: 0, action: '生成周报', expectedTools: ['write_file'],
      expectedActors: [], expectedResult: '生成周报', acceptanceSignals: ['文件存在', '内容可读'] }],
      knowledge: { basis: 'not_applicable', refs: [] } });
    expect(result.isError).not.toBe(true);
    expect(result.content).toContain('1) 文件存在');
    expect(result.content).toContain('2) 内容可读');
    expect(result.content.indexOf('文件存在')).toBeLessThan(result.content.indexOf('内容可读'));
  });

  it('records met verdicts and artifact/reply_excerpt evidence kinds', async () => {
    const runId = 'run-check-met';
    await freezeForecast(runId, ['周报文件存在', '用户确认收到']);
    const tool = await buildToolWithRun('msg-check-met', runId);
    const opened = JSON.parse((await tool.execute({ action: 'open', goal: '写一份周报' })).content);
    const finished = await tool.execute({ action: 'finish', reason: '写完了',
      evidence: ['artifact: cloud/artifacts/weekly.md', 'reply_excerpt: 「本周进展」周报已按三段写']
        .concat(['用户确认收到']),
      forecast_check: [
        { signal: '周报文件存在', verdict: 'met', evidence: 'cloud/artifacts/weekly.md' },
        { signal: '用户确认收到', verdict: 'met', evidence: '用户回复：收到' },
      ] });
    const payload = JSON.parse(finished.content);
    expect(payload).toMatchObject({ ok: true, acceptance: 'evidence_recorded', forecast_check: { verdict: 'met' } });
    const store = await import('../../../../src/main/features/kstar/requirement-store');
    const requirement = await store.readKstarRequirement('user-a', opened.requirement_id);
    expect(requirement?.completionEvidence?.forecastCheck).toMatchObject({
      verdict: 'met',
      items: [
        { signal: '周报文件存在', verdict: 'met' },
        { signal: '用户确认收到', verdict: 'met' },
      ],
    });
    expect(requirement?.completionEvidence?.evidenceItems).toEqual(expect.arrayContaining([
      { kind: 'artifact', text: 'cloud/artifacts/weekly.md' },
      { kind: 'reply_excerpt', text: '「本周进展」周报已按三段写' },
    ]));
    expect(finished.finalizeWithPrompt).toMatch(/forecast/i);
  });

  it('does not claim completed when the model marks a forecast signal not met', async () => {
    const runId = 'run-check-not-met';
    await freezeForecast(runId, ['周报文件存在', '用户确认收到']);
    const tool = await buildToolWithRun('msg-check-not-met', runId);
    const opened = JSON.parse((await tool.execute({ action: 'open', goal: '写一份周报' })).content);
    const finished = await tool.execute({ action: 'finish', reason: '文件已写，用户尚未回复',
      evidence: ['artifact: cloud/artifacts/weekly.md'],
      forecast_check: [
        { signal: '周报文件存在', verdict: 'met', evidence: 'cloud/artifacts/weekly.md' },
        { signal: '用户确认收到', verdict: 'not_met', evidence: '用户还没有回复' },
      ] });
    const payload = JSON.parse(finished.content);
    expect(payload).toMatchObject({ ok: true, acceptance: 'waiting_confirmation', forecast_check: { verdict: 'not_met' } });
    expect(finished.finalizeWithPrompt).toMatch(/not met/i);
    const store = await import('../../../../src/main/features/kstar/requirement-store');
    const requirement = await store.readKstarRequirement('user-a', opened.requirement_id);
    expect(requirement?.completionEvidence).toMatchObject({ finalStatus: 'waiting_confirmation', forecastCheck: { verdict: 'not_met' } });
  });

  it('treats an all-unknown forecast check as unverified rather than complete', async () => {
    const runId = 'run-check-unknown';
    await freezeForecast(runId, ['周报文件存在']);
    const tool = await buildToolWithRun('msg-check-unknown', runId);
    const opened = JSON.parse((await tool.execute({ action: 'open', goal: '写一份周报' })).content);
    const finished = await tool.execute({ action: 'finish', reason: '写了但无法核对',
      evidence: ['artifact: cloud/artifacts/weekly.md'],
      forecast_check: [{ signal: '周报文件存在', verdict: 'unknown' }] });
    const payload = JSON.parse(finished.content);
    expect(payload).toMatchObject({ ok: true, acceptance: 'waiting_confirmation', forecast_check: { verdict: 'unknown' } });
    expect(finished.finalizeWithPrompt).toMatch(/unverified|unknown/i);
    const store = await import('../../../../src/main/features/kstar/requirement-store');
    const requirement = await store.readKstarRequirement('user-a', opened.requirement_id);
    expect(requirement?.completionEvidence?.finalStatus).toBe('waiting_confirmation');
  });
});


describe('PR314 review mustfix actor ownership', () => {
  it.each([false, true])('holds unowned legacy run forecasts unverified even when ordered met is supplied (met=%s)', async supplied => {
    const runId = 'run-unowned-legacy';
    // Persist a real legacy run-wide forecast with no actor/turn ownership.
    // A sibling's modern forecast does not prove the legacy row is ours.
    const { appendActionSnapshots } = await import('../../../../src/main/features/kstar/action-snapshot');
    const { groupRunSessionId } = await import('../../../../src/main/features/kstar/episode-builder');
    await appendActionSnapshots('user-a', { runtimeSessionId: groupRunSessionId(runId), requestId: `cid-a:${runId}` }, {
      schemaVersion: 1, actions: [{ sequence: 0, action: 'Other actor delivery', expectedTools: ['write_file'], expectedActors: [],
        expectedResult: 'Other actor result', acceptanceSignals: ['Other actor result exists'] }],
      knowledge: { basis: 'not_applicable', refs: [] } });
    await freezeForecast(runId, ['worker-only signal'], `cid-a:${runId}:worker`);
    const tool = await buildToolWithRun('msg-check-met', runId);
    const opened = JSON.parse((await tool.execute({ action: 'open', goal: '写一份周报' })).content);
    const finished = await tool.execute({ action: 'finish', reason: '已生成周报', evidence: ['artifact: weekly.md'],
      ...(supplied ? { forecast_check: [{ verdict: 'met' }] } : {}) });
    expect(finished.isError).not.toBe(true);
    const payload = JSON.parse(finished.content);
    expect(payload).toMatchObject({ ok: true, acceptance: 'waiting_confirmation' });
    expect(payload.forecast_check).toBeUndefined();
    expect(finished.finalizeWithPrompt).toMatch(/UNVERIFIED/i);
    const store = await import('../../../../src/main/features/kstar/requirement-store');
    const saved = await store.readKstarRequirement('user-a', opened.requirement_id);
    expect(saved?.completionEvidence?.finalStatus).toBe('waiting_confirmation');
    expect(saved?.completionEvidence?.forecastCheck).toBeUndefined();
  });
});

it('serializes duplicate opens and keeps a rebuilt stale tool from closing a later requirement', async () => {
  const store = await import('../../../../src/main/features/kstar/requirement-store');
  const a = await buildTool('msg-1'), b = await buildTool('msg-1');
  const open = { action: 'open', goal: '汇总本周报销' };
  const pair = await Promise.all([a.execute(open), b.execute(open)]);
  const first = JSON.parse(pair[0].content);
  expect(first.requirement_id).toBeTruthy();
  expect(JSON.parse(pair[1].content).requirement_id).toBe(first.requirement_id);
  const state = await store.readConversationTaskState('user-a', 'cid-a');
  expect(state?.routingDecisions?.filter(d => d.kind === 'model_tool_open')).toHaveLength(1);
  const next = await buildTool('msg-2');
  const later = JSON.parse((await next.execute({ action: 'open', goal: '核对下周预算' })).content);
  const stale = await buildTool('msg-1');
  expect((await stale.execute(open)).isError).toBe(true);
  const finish = await stale.execute({ action: 'finish', reason: '旧结果', evidence: ['check: ok'] });
  expect(JSON.parse(finish.content).already_closed).toBe(true);
  expect((await store.readKstarRequirement('user-a', later.requirement_id))?.status).toBe('open');
});

it('keeps a host-rejected deliverable pending even when the model claims a completed write', async () => {
  const store = await import('../../../../src/main/features/kstar/requirement-store');
  const { buildKstarTaskTool } = await import('../../../../src/main/features/group_chat/kstar-task-tool');
  const review = vi.fn();
  const tool = buildKstarTaskTool({ uid: 'user-a', cid: 'cid-a', actorId: 'commander', turnId: 'task-turn',
    sourceMessageId: 'msg-1', hasIncompleteOutputs: () => true, onReviewRequired: review });
  const opened = JSON.parse((await tool.execute({ action: 'open', goal: '生成报销表' })).content);
  const finish = { action: 'finish', reason: '已生成', evidence: ['artifact: report.md 已写入'] };
  const pair = await Promise.all([tool.execute(finish), tool.execute(finish)]);
  expect(JSON.parse(pair[0].content).acceptance).toBe('waiting_confirmation');
  expect(JSON.parse(pair[1].content).already_closed).toBe(true);
  expect(review).toHaveBeenCalledTimes(1);
  expect(review).toHaveBeenCalledWith('incomplete_output');
  expect((await store.readKstarRequirement('user-a', opened.requirement_id))?.completionEvidence?.reviewReason)
    .toBe('incomplete_output');
  expect((await store.readKstarRequirement('user-a', opened.requirement_id))?.completionEvidence?.finalStatus)
    .toBe('waiting_confirmation');
});

it('restores the pending review after a lost projection without closing the task twice', async () => {
  const store = await import('../../../../src/main/features/kstar/requirement-store');
  const { buildKstarTaskTool } = await import('../../../../src/main/features/group_chat/kstar-task-tool');
  const host = { uid: 'user-a', cid: 'cid-a', actorId: 'commander', turnId: 'task-turn', sourceMessageId: 'msg-1' };
  const first = buildKstarTaskTool({ ...host, onReviewRequired: async () => { throw new Error('projection interrupted'); } });
  await first.execute({ action: 'open', goal: '核对报销' });
  const finish = { action: 'finish', reason: '缺少凭证' };
  expect(JSON.parse((await first.execute(finish)).content)).toMatchObject({
    ok: true, acceptance: 'waiting_confirmation', review_projection: 'pending',
  });
  const restored = vi.fn();
  const rebuilt = buildKstarTaskTool({ ...host, onReviewRequired: restored });
  expect(JSON.parse((await rebuilt.execute(finish)).content).already_closed).toBe(true);
  expect(restored).toHaveBeenCalledTimes(1);
  expect(restored).toHaveBeenCalledWith('missing_evidence');
  const state = await store.readConversationTaskState('user-a', 'cid-a');
  expect(state?.controlReceipts?.filter(r => r.operation === 'finish')).toHaveLength(1);
});

it('keeps an acknowledged legacy root closed when an old finish without a reason is replayed', async () => {
  const uid = 'user-a', cid = 'cid-a', runId = 'legacy-run';
  const requirements = await import('../../../../src/main/features/kstar/requirement-store');
  const tasks = await import('../../../../src/main/features/cogseed_backend/task-store');
  const { recordGroupChatReview, acknowledgeTaskReview } = await import('../../../../src/main/features/cogseed_backend/task-review');
  const { buildKstarTaskTool } = await import('../../../../src/main/features/group_chat/kstar-task-tool');
  const host = { uid, cid, actorId: 'commander', turnId: 'task-turn', sourceMessageId: 'msg-1' };
  const first = buildKstarTaskTool(host);
  const opened = JSON.parse((await first.execute({ action: 'open', goal: '核对报销' })).content);
  const finish = { action: 'finish', reason: '缺少凭证' };
  await first.execute(finish);
  const old = (await requirements.readKstarRequirement(uid, opened.requirement_id))!;
  expect(old.completionEvidence?.reviewReason).toBe('missing_evidence');
  delete old.completionEvidence!.reviewReason;
  await requirements.replaceKstarRequirement(uid, old);
  const { task: { taskId } } = await tasks.createCogSeedTask(uid, { requestId: 'req-legacy-review', task: 'Legacy',
    executionKind: 'group-chat', groupChatRunId: runId, conversationId: cid });
  await tasks.updateCogSeedTask(uid, taskId, row => ({ ...row, status: 'completed', reviewStatus: 'waiting_confirmation' }));
  expect(await acknowledgeTaskReview(uid, taskId, 1, 'req-legacy-read')).toBe('applied');
  const receipt = await tasks.readCogSeedTask(uid, taskId);
  const restored = vi.fn((reason: import('../../../../src/shared/task-review').TaskReviewReason) =>
    recordGroupChatReview(uid, cid, runId, taskId, reason));
  const rebuilt = buildKstarTaskTool({ ...host, onReviewRequired: restored });
  expect(JSON.parse((await rebuilt.execute(finish)).content).already_closed).toBe(true);
  expect(restored).toHaveBeenCalledWith('legacy');
  expect(await tasks.readCogSeedTask(uid, taskId)).toEqual(receipt);
});
