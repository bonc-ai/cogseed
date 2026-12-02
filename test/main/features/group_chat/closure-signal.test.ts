import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

let tmpDir: string;
let prev: string | undefined;
beforeEach(async () => {
  vi.resetModules();
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'closure-signal-'));
  prev = process.env.COGSEED_WORKSPACE_ROOT;
  process.env.COGSEED_WORKSPACE_ROOT = tmpDir;
  const { conversationLayout } = await import('../../../../src/main/util/project-layout');
  for (const [cid, id, text] of [
    ['cid-judge', 'm2', '帮我写个 Python 脚本处理 CSV'], ['cid-fresh', 'm1', '完成'],
  ]) {
    const file = conversationLayout('closure-user', cid).messageFile;
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify({ id, ts: '2026-11-13T00:00:00Z', from: 'user', to: ['commander'], text }) + '\n');
  }
});
afterEach(() => {
  if (prev === undefined) delete process.env.COGSEED_WORKSPACE_ROOT;
  else process.env.COGSEED_WORKSPACE_ROOT = prev;
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

describe('kstar_task supersede (user moved to a new request)', () => {
  it('open finishes the old open task and opens a fresh governed one', async () => {
    const store = await import('../../../../src/main/features/kstar/requirement-store');
    const task = store.createKstarTaskRecord('closure-user', { conversationId: 'cid-judge', title: 'Report task' });
    const requirement = store.createKstarRequirementRecord('closure-user', {
      taskId: task.id, conversationId: 'cid-judge', userMessageIds: ['m1'],
      title: 'Report task', goalText: '写一份架构报告',
    });
    task.requirementIds = [requirement.id];
    task.currentRequirementId = requirement.id;
    await store.replaceKstarTask('closure-user', task);
    await store.replaceKstarRequirement('closure-user', requirement);
    await store.writeConversationTaskState('closure-user', {
      ...store.createInitialConversationTaskState('closure-user', 'cid-judge'),
      currentTaskId: task.id,
      currentRequirementId: requirement.id,
    });

    const { buildKstarTaskTool } = await import('../../../../src/main/features/group_chat/kstar-task-tool');
    const tool = buildKstarTaskTool({
      uid: 'closure-user',
      cid: 'cid-judge',
      actorId: 'commander', turnId: 'closure-turn',
      sourceMessageId: 'm2',
      sourceMessageText: '帮我写个 Python 脚本处理 CSV',
    });
    const result = await tool.execute({ action: 'open', goal: '写个 Python 脚本处理 CSV' });
    const payload = JSON.parse(String((result as { content: string }).content));
    expect(payload.ok).toBe(true);
    expect(payload.task_id).toMatch(/^kst-/);
    expect(payload.requirement_id).not.toBe(requirement.id);

    // 旧任务经 finish 关闭（取代语义），新需求成为当前态。
    const old = await store.readKstarRequirement('closure-user', requirement.id);
    expect(old?.status).not.toBe('open');
    const state = await store.readConversationTaskState('closure-user', 'cid-judge');
    expect(state?.currentRequirementId).toBe(payload.requirement_id);
    expect(state?.routingDecisions?.some(
      (decision) => decision.kind === 'model_tool_open' && decision.sourceMessageId === 'm2',
    )).toBe(true);
  });

  it('finish without an open task reports already closed', async () => {
    const { buildKstarTaskTool } = await import('../../../../src/main/features/group_chat/kstar-task-tool');
    const tool = buildKstarTaskTool({ uid: 'closure-user', cid: 'cid-fresh', actorId: 'commander', turnId: 'closure-turn', sourceMessageId: 'm1' });

    const finish = await tool.execute({ action: 'finish', reason: '完成' });
expect((finish as { isError?: boolean }).isError).toBe(false);
    expect(JSON.parse(finish.content)).toMatchObject({ already_closed: true });
    expect(String((finish as { content: string }).content)).toContain('No open tracked task');
  });
});
