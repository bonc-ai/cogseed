/** Budget summaries remain bounded failed replies through the public projector. */
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { CogSeedGroupChatProjectionDeps } from '../../../../src/main/features/cogseed_backend/group-chat-projection';

let root: string;
beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'budget-reply-projection-'));
  vi.stubEnv('COGSEED_WORKSPACE_ROOT', root);
  vi.resetModules();
});
afterEach(() => {
  vi.unstubAllEnvs();
  fs.rmSync(root, { recursive: true, force: true });
});

async function fixture() {
  const { createCogSeedGroupChatProjection } = await import('../../../../src/main/features/cogseed_backend/group-chat-projection');
  const { t } = await import('../../../../src/main/i18n');
  const appendTerminalMessage = vi.fn<CogSeedGroupChatProjectionDeps['appendTerminalMessage']>(async () => true);
  const projection = createCogSeedGroupChatProjection({
    conversationExists: async () => true,
    appendProcessEvent: async () => undefined,
    appendTerminalMessage,
  });
  const base = { userId: 'budget-projection-user', conversationId: 'cid-budget-projection', agentId: 'budget-agent',
    taskId: 'cogseed-task-budget-projection', executionId: 'cogseed-exec-budget-projection', sessionId: 'cogseed-session-budget-projection' };
  return { projection, appendTerminalMessage, base, notice: t('cogseed.runtime_failed') };
}

describe('budget failure reply projection', () => {
  it('shows the partial reply with a localized failure notice, keeps its code, and rejects a late completion', async () => {
    const { projection, appendTerminalMessage, base, notice } = await fixture();
    const reply = '  已写入 a.txt；b.txt 尚未完成。\n请继续核验。  ';
    const failure = { ...base, event: { eventId: 'budget-failed', type: 'task.failed' as const,
      payload: { code: 'tool_call_limit', incomplete: true, reply, error: 'Tool budget exhausted.' } } };
    expect(await projection.project(failure)).toBe('projected');
    expect(appendTerminalMessage).toHaveBeenCalledWith(expect.objectContaining({
      text: `${notice}\n\n${reply.trim()}`, failureKind: 'runtime', failureCode: 'tool_call_limit', terminalStatus: 'failed',
    }));
    expect(await projection.project(failure)).toBe('duplicate');
    expect(await projection.project({ ...base, event: { eventId: 'late-completion', type: 'task.completed', payload: { text: 'all done' } } })).toBe('dropped');
    expect(appendTerminalMessage).toHaveBeenCalledTimes(1);
  });

  it('bounds the partial reply to 4000 characters', async () => {
    const { projection, appendTerminalMessage, base, notice } = await fixture();
    await projection.project({ ...base, event: { eventId: 'budget-long-reply', type: 'task.failed',
      payload: { code: 'tool_call_limit', incomplete: true, reply: `  ${'a'.repeat(4000)}SHOULD_NOT_APPEAR  ` } } });
    expect(appendTerminalMessage).toHaveBeenCalledWith(expect.objectContaining({
      text: `${notice}\n\n${'a'.repeat(4000)}`, failureCode: 'tool_call_limit', terminalStatus: 'failed',
    }));
  });

  it.each([undefined, '  \n  ', { text: 'not a reply string' }])('preserves bounded error fallback and the budget code for reply=%j', async reply => {
    const { projection, appendTerminalMessage, base, notice } = await fixture();
    await projection.project({ ...base, event: { eventId: 'budget-empty-reply', type: 'task.failed',
      payload: { code: 'tool_call_limit', incomplete: true, reply, error: 'e'.repeat(600) } } });
    expect(appendTerminalMessage).toHaveBeenCalledWith(expect.objectContaining({
      text: `${notice}\n\n${'e'.repeat(500)}`, failureKind: 'runtime', failureCode: 'tool_call_limit', terminalStatus: 'failed',
    }));
  });
});
