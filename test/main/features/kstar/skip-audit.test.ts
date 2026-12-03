import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

let tmpDir: string;
let previousWorkspaceRoot: string | undefined;

beforeEach(() => {
  vi.resetModules();
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cogseed-kstar-skip-audit-'));
  previousWorkspaceRoot = process.env.COGSEED_WORKSPACE_ROOT;
  process.env.COGSEED_WORKSPACE_ROOT = tmpDir;
});

afterEach(() => {
  if (previousWorkspaceRoot === undefined) delete process.env.COGSEED_WORKSPACE_ROOT;
  else process.env.COGSEED_WORKSPACE_ROOT = previousWorkspaceRoot;
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

async function modules() {
  const [audit, store] = await Promise.all([
    import('../../../../src/main/features/kstar/skip-audit'),
    import('../../../../src/main/features/kstar/requirement-store'),
  ]);
  return { audit, store };
}

const WORK = {
  userId: 'user-a',
  conversationId: 'cid-a',
  turnId: 'turn-audit-1',
  actorId: 'commander',
  sourceMessageId: 'msg-a',
  userText: '审查一下 bus.ts 的守卫实现',
  toolCalls: 2,
  toolNames: ['read_file', 'grep_files'],
  producedFiles: [] as string[],
  finalTextChars: 400,
};

describe('KSTAR skipped-loop audit', () => {
  it('collects only tool starts and keeps unique names', async () => {
    const { audit } = await modules();
    const signals = audit.collectKstarToolSignals([
      { type: 'event', event: { stream: 'tool', data: { phase: 'start', name: 'read_file' } } },
      { type: 'event', event: { stream: 'tool', data: { phase: 'progress', name: 'read_file' } } },
      { type: 'event', event: { stream: 'tool', data: { phase: 'start', name: 'write_file' } } },
      { type: 'progress', text: '...', event: { stream: 'context', data: {} } },
    ]);
    expect(signals).toEqual({ toolCalls: 2, toolNames: ['read_file', 'write_file'] });
  });

  it('requires deterministic verifiable-work signals', async () => {
    const { audit } = await modules();
    expect(audit.detectSkippedKstarWork({
      taskShaped: true, toolCalls: 2, toolNames: ['read_file', 'grep_files'],
      producedFiles: [], finalTextChars: 300,
    })).toMatchObject({ shouldAudit: true, signals: ['multi_step_task'] });

    // 2026-11-19 真机事故形态：任务形「统计字数存文件」+ 4 次 bash、交付物
    // 写在工作区外（producedFiles 为空）。bash 不是写工具（读取型 bash 常见），
    // multi_step_task 是唯一正确信号——动词表修复后该形态必须被接住。
    expect(audit.detectSkippedKstarWork({
      taskShaped: true, toolCalls: 4, toolNames: ['bash'],
      producedFiles: [], finalTextChars: 500,
    })).toMatchObject({ shouldAudit: true, signals: ['multi_step_task'], writeTools: [] });

    expect(audit.detectSkippedKstarWork({
      taskShaped: false, toolCalls: 1, toolNames: ['write_file'],
      producedFiles: [], finalTextChars: 200,
    })).toMatchObject({ shouldAudit: true, writeTools: ['write_file'] });

    expect(audit.detectSkippedKstarWork({
      taskShaped: false, toolCalls: 3, toolNames: ['read_file', 'grep_files', 'stat_file'],
      producedFiles: [], finalTextChars: 300,
    })).toMatchObject({ shouldAudit: false });

    // 概念讨论：即使回答很长，只要只有一次读取，也不是可验证任务。
    // 2026-11-11 真机本轮（KSTAR/SKILL 讨论）：1 次 search_ability_assets
    // + 2239 字回答，宿主判定不进行跳环审计。
    expect(audit.detectSkippedKstarWork({
      taskShaped: true, toolCalls: 1, toolNames: ['search_ability_assets'],
      producedFiles: [], finalTextChars: 2239,
    })).toMatchObject({ shouldAudit: false });

    expect(audit.detectSkippedKstarWork({
      taskShaped: true, toolCalls: 0, toolNames: [],
      producedFiles: ['/tmp/report.md'], finalTextChars: 0,
    })).toMatchObject({ shouldAudit: true, signals: ['produced_files'] });
  });

  it('records once per turn and lists audits by conversation', async () => {
    const { audit } = await modules();
    const first = await audit.auditSkippedKstarTurn(WORK);
    expect(first).toMatchObject({
      conversationId: 'cid-a',
      turnId: 'turn-audit-1',
      signals: ['multi_step_task'],
      reason: 'verifiable_work_without_kstar_loop',
    });
    expect(await audit.auditSkippedKstarTurn(WORK)).toBeNull();
    const rows = await audit.listKstarSkipAudits('user-a', { conversationId: 'cid-a' });
    expect(rows).toHaveLength(1);
    expect(rows[0].toolNames).toEqual(['read_file', 'grep_files']);
    expect(await audit.listKstarSkipAudits('user-a', { conversationId: 'cid-other' })).toEqual([]);
  });

  it('does not audit when the turn used a KSTAR tool or recorded a KSTAR decision', async () => {
    const { audit, store } = await modules();
    expect(await audit.auditSkippedKstarTurn({
      ...WORK,
      turnId: 'turn-audit-tool',
      toolNames: ['kstar_task', 'write_file'],
    })).toBeNull();

    // Delegated work decides KSTAR at dispatch; the commander turn is not a
    // skipped loop even when it also wrote a file.
    expect(await audit.auditSkippedKstarTurn({
      ...WORK,
      turnId: 'turn-audit-delegate',
      toolNames: ['dispatch_to', 'write_file'],
    })).toBeNull();

    await store.recordKstarRoutingDecision('user-a', 'cid-a', {
      at: '2026-11-11T08:00:00.000Z',
      kind: 'model_tool_open',
      isTask: true,
      sourceMessageId: 'msg-a',
    });
    expect(await audit.auditSkippedKstarTurn({
      ...WORK,
      turnId: 'turn-audit-decision',
    })).toBeNull();
  });

  it('does not audit while a KSTAR loop is still open', async () => {
    const { audit, store } = await modules();
    const task = store.createKstarTaskRecord('user-a', { conversationId: 'cid-a', title: 'Open task' });
    const requirement = store.createKstarRequirementRecord('user-a', {
      taskId: task.id,
      conversationId: 'cid-a',
      userMessageIds: ['msg-a'],
      title: 'Open task',
      goalText: 'Check the guard',
    });
    task.requirementIds = [requirement.id];
    task.currentRequirementId = requirement.id;
    await store.replaceKstarRequirement('user-a', requirement);
    await store.replaceKstarTask('user-a', task);
    await store.writeConversationTaskState('user-a', {
      ...store.createInitialConversationTaskState('user-a', 'cid-a'),
      currentTaskId: task.id,
      currentRequirementId: requirement.id,
      taskComplete: false,
    });

    expect(await audit.auditSkippedKstarTurn(WORK)).toBeNull();
  });

  it('surfaces the audit in the conversation KSTAR trace', async () => {
    const { audit } = await modules();
    await audit.auditSkippedKstarTurn({ ...WORK, conversationId: 'cid-trace' });
    const trace = await (await import('../../../../src/main/features/kstar/trace'))
      .readKstarTrace('user-a', { conversationId: 'cid-trace' });
    expect(trace.nodes.find((entry) => entry.source === 'host_skip_audit')).toMatchObject({
      status: 'skipped',
      primaryId: 'turn-audit-1',
      summary: expect.stringContaining('可验证工作未开 KSTAR'),
    });
  });
});
