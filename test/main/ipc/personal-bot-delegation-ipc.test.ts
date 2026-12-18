import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { drainMainRuntimeForTest } from '../../helpers/drain-main-runtime';

vi.mock('../../../src/main/logger', () => ({
  createLogger: () => ({ debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }),
}));

let tmpDir: string;
let prevWs: string | undefined;
const TEST_UID = 'u1';
const PARENT = 'cogseed-task-parent';

beforeEach(async () => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cogseed-pb-deleg-ipc-'));
  prevWs = process.env.COGSEED_WORKSPACE_ROOT;
  process.env.COGSEED_WORKSPACE_ROOT = tmpDir;
  vi.resetModules();
  const users = await import('../../../src/main/features/users');
  users.activateUser(TEST_UID);
});

afterEach(async () => {
  await drainMainRuntimeForTest();
  process.env.COGSEED_WORKSPACE_ROOT = prevWs;
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

async function loadHandlers() {
  const { invokeHandlers } = await import('../../../src/main/ipc/personal-bot');
  return { invokeHandlers, ctx: { userId: TEST_UID } as any };
}

describe('personal_bot IPC — delegation', () => {
  it('pre-checks a payload before anything is sent', async () => {
    const { invokeHandlers, ctx } = await loadHandlers();
    const ok = await invokeHandlers['personal_bot.delegation_payload'](
      { payload: { clue: '公开提交链接' } }, ctx,
    ) as any;
    expect(ok.ok).toBe(true);

    const blocked = await invokeHandlers['personal_bot.delegation_payload'](
      { payload: { clue: '公开提交链接', file: '/Users/me/secret.md' } }, ctx,
    ) as any;
    expect(blocked.ok).toBe(false);
    expect(blocked.rejected).toEqual(['file']);
  });

  it('binds once and refuses the same point twice', async () => {
    const { invokeHandlers, ctx } = await loadHandlers();
    const first = await invokeHandlers['personal_bot.bind_delegation'](
      { parentTaskId: PARENT, peerId: 'peer-abc', protocolTaskId: 'p3394-task-1', purpose: '查公开提交' }, ctx,
    ) as any;
    expect(first.ok).toBe(true);

    const again = await invokeHandlers['personal_bot.bind_delegation'](
      { parentTaskId: PARENT, peerId: 'peer-abc', protocolTaskId: 'p3394-task-1' }, ctx,
    ) as any;
    expect(again).toMatchObject({ ok: false, reason: 'already_bound' });
  });

  it('applies a terminal receipt exactly once through the channel', async () => {
    const { invokeHandlers, ctx } = await loadHandlers();
    await invokeHandlers['personal_bot.bind_delegation'](
      { parentTaskId: PARENT, peerId: 'peer-abc', protocolTaskId: 'p3394-task-1' }, ctx,
    );
    const receipt = {
      parentTaskId: PARENT, peerId: 'peer-abc', protocolTaskId: 'p3394-task-1', eventId: 'evt-1', outcome: 'delivered',
    };
    expect(await invokeHandlers['personal_bot.delegation_receipt'](receipt, ctx)).toMatchObject({ ok: true, applied: true });
    expect(await invokeHandlers['personal_bot.delegation_receipt'](receipt, ctx))
      .toMatchObject({ ok: true, applied: false, reason: 'duplicate' });
  });
});
