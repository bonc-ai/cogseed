import { beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

// edu_write 宿主工具编排测试：身份准入 → 策略/角色 → 确认卡 → 批准文件 → 执行 →
// 审计。用 mock 隔离 action_approval / plugin_ui / gate 的 I/O，验证调用契约。

const mocks = vi.hoisted(() => ({
  admit: vi.fn(),
  approve: vi.fn(),
  record: vi.fn(),
  invoke: vi.fn(),
  policy: vi.fn(),
  find: vi.fn(),
  needs: vi.fn(),
  roleAllowed: vi.fn(),
  issue: vi.fn(),
  remove: vi.fn(),
  account: vi.fn(),
}));

vi.mock('../../../src/main/features/eduseed_bot', () => ({ admitEduSeedBot: mocks.admit }));
vi.mock('../../../src/main/features/action_approval', () => ({
  requestActionApproval: mocks.approve,
  recordActionApprovalExecution: mocks.record,
}));
vi.mock('../../../src/main/features/plugin_ui', () => ({ invokePluginRuntime: mocks.invoke }));
vi.mock('../../../src/main/features/eduseed_write_gate', () => ({
  readEduSeedCommandPolicy: mocks.policy,
  findEduSeedWritePolicy: mocks.find,
  eduSeedWriteNeedsApproval: mocks.needs,
  eduSeedWriteRoleAllowed: mocks.roleAllowed,
  issueEduSeedWriteApproval: mocks.issue,
  removeEduSeedWriteApproval: mocks.remove,
}));
vi.mock('../../../src/main/features/eduseed_bot_lifecycle', () => ({
  eduSeedError: (code: string, message: string) => Object.assign(new Error(message), { code: `E_EDUSEED_${code}` }),
}));
vi.mock('../../../src/main/model/core-agent/session-store', () => ({
  captureSessionAccountGuard: () => mocks.account,
}));
vi.mock('../../../src/main/logger', () => ({
  createLogger: () => ({ info: () => {}, warn: () => {}, error: () => {}, debug: () => {} }),
}));

import { buildEduSeedChatReadTool, buildEduSeedChatWriteTool, runEduSeedReadTool, runEduSeedWriteTool } from '../../../src/main/features/eduseed_bot_tools';

const USER = 'tool-user';
const AGENT = 'edu-bot-agent';
const CONTEXT = { runtimeSessionId: 'rt-session', runtimeRequestId: 'req-1', actor: 'EduSeed BOT' };
const ADMITTED = {
  botId: AGENT, revision: 'rev-1', role: 'student' as const, personId: 'student-1',
  serverUrl: 'https://edu.example.test/edu', courseId: 'course-1', hubGeneration: 1,
};
const ENTRY = { name: 'submit-project', when: 'always' as const, role: 'student' as const };

beforeEach(() => {
  for (const fn of Object.values(mocks)) fn.mockReset();
  mocks.admit.mockReturnValue(ADMITTED);
  mocks.policy.mockReturnValue({ version: 1, write_commands: [ENTRY] });
  mocks.find.mockReturnValue(ENTRY);
  mocks.needs.mockReturnValue(true);
  mocks.roleAllowed.mockReturnValue(true);
  mocks.approve.mockResolvedValue({ approved: true, requestId: 'approval-1' });
  mocks.record.mockResolvedValue({ handled: true });
  mocks.issue.mockReturnValue({ file: '/tmp/approval-file.json', expiresAt: new Date(Date.now() + 60_000).toISOString() });
  mocks.invoke.mockResolvedValue({ ok: true, result: { ok: true, submission_id: 'sub-1' } });
});

describe('edu_write host tool', () => {
  it('rejects malformed input before any approval', async () => {
    await expect(runEduSeedWriteTool(USER, AGENT, { command: '', args: {} }, CONTEXT)).resolves.toMatchObject({
      ok: false, error: { code: 'INVALID_INPUT' },
    });
    await expect(runEduSeedWriteTool(USER, AGENT, { command: 'submit-project', args: [] }, CONTEXT)).resolves.toMatchObject({
      ok: false, error: { code: 'INVALID_INPUT' },
    });
    await expect(runEduSeedWriteTool(USER, '', { command: 'submit-project', args: {} }, CONTEXT)).resolves.toMatchObject({
      ok: false, error: { code: 'INVALID_AGENT' },
    });
    expect(mocks.approve).not.toHaveBeenCalled();
    expect(mocks.invoke).not.toHaveBeenCalled();
  });

  it('rejects commands outside the installed write policy', async () => {
    mocks.find.mockReturnValue(undefined);
    await expect(runEduSeedWriteTool(USER, AGENT, { command: 'list-challenges', args: {} }, CONTEXT)).resolves.toMatchObject({
      ok: false, error: { code: 'E_EDUSEED_NOT_WRITE_COMMAND' },
    });
    expect(mocks.approve).not.toHaveBeenCalled();
  });

  it('rejects when role does not allow the command', async () => {
    mocks.roleAllowed.mockReturnValue(false);
    await expect(runEduSeedWriteTool(USER, AGENT, { command: 'submit-project', args: {} }, CONTEXT)).resolves.toMatchObject({
      ok: false, error: { code: 'E_EDUSEED_ROLE_DENIED' },
    });
    expect(mocks.approve).not.toHaveBeenCalled();
  });

  it('does not execute when the user denies the confirmation card', async () => {
    mocks.approve.mockResolvedValue({ approved: false, code: 'E_ACTION_APPROVAL_DENIED' });
    await expect(runEduSeedWriteTool(USER, AGENT, { command: 'submit-project', args: { challengeId: 'C1' } }, CONTEXT)).resolves.toMatchObject({
      ok: false, error: { code: 'E_ACTION_APPROVAL_DENIED' },
    });
    expect(mocks.invoke).not.toHaveBeenCalled();
    expect(mocks.issue).not.toHaveBeenCalled();
    expect(mocks.record).not.toHaveBeenCalled();
  });

  it('shows a confirmation card with identity/args, then issues an approval and executes', async () => {
    const args = { challengeId: 'C1', projectTitle: 'P' };
    const outcome = await runEduSeedWriteTool(USER, AGENT, { command: 'submit-project', args }, CONTEXT);
    expect(outcome).toEqual({ ok: true, command: 'submit-project', result: { ok: true, submission_id: 'sub-1' } });
    expect(mocks.approve).toHaveBeenCalledWith(expect.objectContaining({
      userId: USER, runtimeSessionId: 'rt-session', runtimeRequestId: 'req-1',
      action: 'edu_write', risk: 'high', reasons: ['edu_seed_write'],
      target: expect.stringContaining('submit-project'),
      scope: expect.stringContaining('student-1'),
      fingerprint: expect.stringMatching(/^[a-f0-9]{64}$/),
    }));
    expect(mocks.approve.mock.calls[0][0].target).toContain('challengeId');
    expect(mocks.issue).toHaveBeenCalledWith(USER, expect.objectContaining({
      command: 'submit-project', args, approvalId: 'approval-1',
    }));
    expect(mocks.invoke).toHaveBeenCalledWith(USER, 'eduseed-course-client', 'runtime',
      { skill: 'eduseed-student-submit', command: 'submit-project', args },
      expect.objectContaining({
        writeApprovalFile: '/tmp/approval-file.json', allowPolicyCommands: true,
        assertAuthority: expect.any(Function),
      }));
    const options = mocks.invoke.mock.calls[0][4] as { assertAuthority: (m: string, r: string, p: string, s: string) => void };
    expect(() => options.assertAuthority('oauth', ADMITTED.role, ADMITTED.personId, ADMITTED.serverUrl)).not.toThrow();
    expect(() => options.assertAuthority('oauth', 'teacher', ADMITTED.personId, ADMITTED.serverUrl)).toThrow('authorization changed');
    expect(mocks.remove).toHaveBeenCalledWith('/tmp/approval-file.json');
    expect(mocks.record.mock.calls.map((call) => call[0].phase)).toEqual(['started', 'succeeded']);
  });

  it('fails the audit and returns the platform error when the runtime rejects the write', async () => {
    mocks.invoke.mockResolvedValue({ ok: true, result: { ok: false, error: { code: 'CONFIRM_REQUIRED', message: '需要确认' } } });
    const outcome = await runEduSeedWriteTool(USER, AGENT, { command: 'submit-project', args: {} }, CONTEXT);
    expect(outcome).toMatchObject({ ok: false, error: { code: 'CONFIRM_REQUIRED' } });
    expect(mocks.remove).toHaveBeenCalledWith('/tmp/approval-file.json');
    expect(mocks.record.mock.calls.map((call) => call[0].phase)).toEqual(['started', 'failed']);
  });

  it('stops when the course identity changes between confirmation and execution', async () => {
    mocks.admit.mockReturnValueOnce(ADMITTED).mockReturnValueOnce({ ...ADMITTED, personId: 'student-2' });
    const outcome = await runEduSeedWriteTool(USER, AGENT, { command: 'submit-project', args: {} }, CONTEXT);
    expect(outcome).toMatchObject({ ok: false, error: { code: 'E_EDUSEED_AUTH_CHANGED' } });
    expect(mocks.invoke).not.toHaveBeenCalled();
    expect(mocks.issue).not.toHaveBeenCalled();
    expect(mocks.record.mock.calls.map((call) => call[0].phase)).toEqual(['started', 'failed']);
  });

  it('uses the teacher skill for a teacher identity', async () => {
    const teacher = { ...ADMITTED, role: 'teacher' as const };
    mocks.admit.mockReturnValue(teacher);
    mocks.find.mockReturnValue({ name: 'publish-challenge', when: 'always', role: 'teacher' });
    await runEduSeedWriteTool(USER, AGENT, { command: 'publish-challenge', args: {} }, CONTEXT);
    expect(mocks.invoke.mock.calls[0][3]).toMatchObject({
      skill: 'eduseed-teacher-publish', command: 'publish-challenge',
    });
  });
});


describe('edu_write core-agent tool wrapper', () => {
  it('exposes an AgentTool that delegates to the host write flow', async () => {
    const tool = buildEduSeedChatWriteTool({
      userId: USER, agentId: AGENT, runtimeSessionId: 'edu-chat-cid', runtimeRequestId: 'turn-1', actor: 'EduSeed BOT',
    });
    expect(tool.name).toBe('edu_write');
    expect((tool.inputSchema as any).required).toEqual(['command', 'args']);
    expect(tool.executionMode).toBeUndefined();
    const result = await tool.execute({ command: 'submit-project', args: { challengeId: 'C1' } }, {} as any);
    expect(result.isError).toBeFalsy();
    expect(JSON.parse(result.content)).toEqual({ ok: true, command: 'submit-project', result: { ok: true, submission_id: 'sub-1' } });
    expect(mocks.approve).toHaveBeenCalledWith(expect.objectContaining({
      runtimeSessionId: 'edu-chat-cid', runtimeRequestId: 'turn-1', action: 'edu_write',
    }));
    expect(mocks.invoke).toHaveBeenCalledWith(USER, 'eduseed-course-client', 'runtime',
      { skill: 'eduseed-student-submit', command: 'submit-project', args: { challengeId: 'C1' } },
      expect.objectContaining({ allowPolicyCommands: true }));
  });

  it('marks failures as tool errors with JSON content', async () => {
    mocks.approve.mockResolvedValue({ approved: false, code: 'E_ACTION_APPROVAL_DENIED' });
    const tool = buildEduSeedChatWriteTool({
      userId: USER, agentId: AGENT, runtimeSessionId: 'edu-chat-cid', runtimeRequestId: 'turn-2',
    });
    const result = await tool.execute({ command: 'submit-project', args: {} }, {} as any);
    expect(result.isError).toBe(true);
    expect(JSON.parse(result.content)).toMatchObject({ ok: false, error: { code: 'E_ACTION_APPROVAL_DENIED' } });
  });
});


describe('edu_read host tool', () => {
  it('executes a read command without confirmation and returns the runtime result', async () => {
    mocks.find.mockReturnValue(undefined);
    mocks.invoke.mockResolvedValue({ ok: true, result: { ok: true, challenges: [{ challenge_id: 'C1' }] } });
    const outcome = await runEduSeedReadTool(USER, AGENT, { command: 'list-challenges', args: {} }, CONTEXT);
    expect(outcome).toEqual({ ok: true, command: 'list-challenges', result: { ok: true, challenges: [{ challenge_id: 'C1' }] } });
    expect(mocks.approve).not.toHaveBeenCalled();
    expect(mocks.invoke).toHaveBeenCalledWith(USER, 'eduseed-course-client', 'runtime',
      { skill: 'eduseed-student-submit', command: 'list-challenges', args: {} },
      expect.objectContaining({ allowUnlistedReadCommands: true, assertAuthority: expect.any(Function) }));
    expect((mocks.invoke.mock.calls[0][4] as Record<string, unknown>).writeApprovalFile).toBeUndefined();
  });

  it('refuses write commands that require confirmation', async () => {
    const outcome = await runEduSeedReadTool(USER, AGENT, { command: 'submit-project', args: { challengeId: 'C1' } }, CONTEXT);
    expect(outcome).toMatchObject({ ok: false, error: { code: 'E_EDUSEED_USE_EDU_WRITE' } });
    expect(mocks.invoke).not.toHaveBeenCalled();
  });

  it('allows when=apply previews (no approval needed) through the read tool', async () => {
    mocks.find.mockReturnValue({ name: 'class-add-members', when: 'apply', role: 'teacher' });
    mocks.needs.mockReturnValue(false);
    mocks.invoke.mockResolvedValue({ ok: true, result: { ok: true, preview: [] } });
    const outcome = await runEduSeedReadTool(USER, AGENT, {
      command: 'class-add-members', args: { classId: 'c1', studentIds: ['s1'], mode: 'preview' },
    }, CONTEXT);
    expect(outcome.ok).toBe(true);
    expect(mocks.invoke).toHaveBeenCalledTimes(1);
  });

  it('bounds workdir-taking commands to the current assistant workspace', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'edu-read-scope-'));
    const inside = path.join(root, 'project');
    fs.mkdirSync(inside, { recursive: true });
    mocks.find.mockReturnValue(undefined);
    try {
      const denied = await runEduSeedReadTool(USER, AGENT, {
        command: 'check-deliverables', args: { workdir: path.join(os.tmpdir(), 'elsewhere'), requiredDeliverables: 'README.md' },
      }, { ...CONTEXT, workspaceRoot: root });
      expect(denied).toMatchObject({ ok: false, error: { code: 'E_EDUSEED_SCOPE_DENIED' } });
      expect(mocks.invoke).not.toHaveBeenCalled();

      mocks.invoke.mockResolvedValue({ ok: true, result: { ok: true, found: [] } });
      const allowed = await runEduSeedReadTool(USER, AGENT, {
        command: 'check-deliverables', args: { workdir: inside, requiredDeliverables: 'README.md' },
      }, { ...CONTEXT, workspaceRoot: root });
      expect(allowed.ok).toBe(true);
      expect(mocks.invoke).toHaveBeenCalledTimes(1);
    } finally {
      fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    }
  });

  it('exposes an AgentTool wrapper for edu_read', async () => {
    mocks.find.mockReturnValue(undefined);
    mocks.invoke.mockResolvedValue({ ok: true, result: { ok: true, challenges: [] } });
    const tool = buildEduSeedChatReadTool({
      userId: USER, agentId: AGENT, runtimeSessionId: 'edu-chat-cid', runtimeRequestId: 'turn-3',
    });
    expect(tool.name).toBe('edu_read');
    const result = await tool.execute({ command: 'list-challenges', args: {} }, {} as any);
    expect(result.isError).toBeFalsy();
    expect(JSON.parse(result.content)).toMatchObject({ ok: true, command: 'list-challenges' });
    expect(mocks.approve).not.toHaveBeenCalled();
  });
});
