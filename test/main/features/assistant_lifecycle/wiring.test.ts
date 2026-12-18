import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

const USER = 'lifecycle-wiring-user';
let tmp: string;
let previous: string | undefined;
let controller: { shutdown(): Promise<void> } | null = null;

beforeEach(async () => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cogseed-lifecycle-wiring-'));
  previous = process.env.COGSEED_WORKSPACE_ROOT;
  process.env.COGSEED_WORKSPACE_ROOT = tmp;
  vi.resetModules();
  (await import('../../../../src/main/features/users')).activateUser(USER);
});

afterEach(async () => {
  await controller?.shutdown().catch(() => undefined);
  controller = null;
  if (previous === undefined) delete process.env.COGSEED_WORKSPACE_ROOT;
  else process.env.COGSEED_WORKSPACE_ROOT = previous;
  fs.rmSync(tmp, { recursive: true, force: true });
});

async function pendingGate(agentId: string): Promise<void> {
  const store = await import('../../../../src/main/features/assistant_lifecycle/store');
  await store.writeAssistantLifecycleGate(USER, {
    schemaVersion: 1, ownerId: USER, agentId, state: 'deletion_pending',
    revision: 'c'.repeat(64), operationId: 'op-wiring', updatedAt: new Date().toISOString(),
  });
}

async function createAssistant(name = '门禁 接线'): Promise<string> {
  const agents = await import('../../../../src/main/features/agents');
  const agent = await agents.createPersonalAssistantForUser(USER, { name });
  expect(agent).not.toBeNull();
  return agent!.agent_id;
}

describe('assistant lifecycle final admission wiring', () => {
  it('rejects a new native task before creation/queue when the agent gate is pending', async () => {
    const agentId = await createAssistant();
    const { createCogSeedRuntimeController } = await import('../../../../src/main/features/cogseed_backend/runtime-controller');
    const tasks = await import('../../../../src/main/features/cogseed_backend/task-store');
    controller = createCogSeedRuntimeController({
      runtime: { async *run() {}, async shutdown() {} } as any,
    });
    await pendingGate(agentId);
    await expect(controller.startCogSeedTask(USER, {
      requestId: 'req-lifecycle-start', task: 'blocked', agentId, conversationId: 'cid-lifecycle-start',
    } as any)).rejects.toMatchObject({ code: 'E_ASSISTANT_LIFECYCLE_BLOCKED' });
    expect(await tasks.listCogSeedTasks(USER)).toHaveLength(0);
  });

  it('rejects a planned start and a resume at the original entries when the gate is pending', async () => {
    const agentId = await createAssistant();
    const tasks = await import('../../../../src/main/features/cogseed_backend/task-store');
    const lifecycle = await import('../../../../src/main/features/cogseed_backend/lifecycle');
    const { createCogSeedRuntimeController } = await import('../../../../src/main/features/cogseed_backend/runtime-controller');
    const planned = await tasks.createCogSeedTask(USER, {
      requestId: 'req-lifecycle-planned', task: 'planned blocked', agentId,
      conversationId: 'cid-lifecycle-planned', initialStatus: 'planned',
    });
    const resumable = await tasks.createCogSeedTask(USER, {
      requestId: 'req-lifecycle-resume', task: 'resume blocked', agentId,
      conversationId: 'cid-lifecycle-resume',
    });
    await lifecycle.transitionCogSeedTask(USER, resumable.task.taskId, 'recoverable', { errorCode: 'runtime_restart' });
    controller = createCogSeedRuntimeController({
      runtime: { async *run() {}, async shutdown() {} } as any,
    });
    await pendingGate(agentId);
    await expect(controller.startPlannedCogSeedTask(USER, planned.task.taskId, {
      requestId: 'req-lifecycle-planned-start', task: 'planned blocked', agentId,
      conversationId: 'cid-lifecycle-planned',
    } as any)).rejects.toMatchObject({ code: 'E_ASSISTANT_LIFECYCLE_BLOCKED' });
    await expect(controller.resumeCogSeedTask(USER, resumable.task.taskId, {
      requestId: 'req-lifecycle-resume-run', continuation: 'continue', agentId,
    } as any)).rejects.toMatchObject({ code: 'E_ASSISTANT_LIFECYCLE_BLOCKED' });
    expect((await tasks.readCogSeedTask(USER, planned.task.taskId))?.status).toBe('planned');
    expect((await tasks.readCogSeedTask(USER, resumable.task.taskId))?.status).toBe('recoverable');
  });

  it('blocks definition edits and new personal-Bot conversation bindings under a pending gate', async () => {
    const agentId = await createAssistant();
    const agents = await import('../../../../src/main/features/agents');
    const chats = await import('../../../../src/main/features/chats');
    await pendingGate(agentId);
    await expect(agents.updateCustomAgentForUser(USER, agentId, { name: '不应写入' } as any))
      .rejects.toMatchObject({ code: 'E_ASSISTANT_LIFECYCLE_BLOCKED' });
    expect((await agents.getAgentForUser(USER, agentId))?.name).not.toBe('不应写入');
    await expect(chats.createConversation(USER, { personalBotAgentId: agentId, title: 'blocked binding' }))
      .rejects.toMatchObject({ code: 'E_ASSISTANT_LIFECYCLE_BLOCKED' });
    expect(await chats.listPersonalBotConversations(USER, agentId, 0)).toHaveLength(0);
    await expect(chats.ensurePersonalBotConversation(USER, agentId)).rejects.toMatchObject({ code: 'E_ASSISTANT_LIFECYCLE_BLOCKED' });
    await expect(agents.sendToAgentEditChat(USER, agentId, '不应进入编辑')).rejects.toMatchObject({ code: 'E_ASSISTANT_LIFECYCLE_BLOCKED' });
  });
});
