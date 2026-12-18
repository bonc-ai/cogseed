import { afterEach, expect, it, vi } from 'vitest';
import { localPermission, readPromptMode, respondLocalPermission } from '../../src/renderer-next/src/api/actionApproval';

afterEach(() => { vi.unstubAllGlobals(); });

const request = {
  request_id: 'r1', agent_name: 'Agent', agent_id: 'a1', cid: 'c1', command: 'fixture', reasons: ['network_egress'],
};

it('requires identity and a displayable target and preserves unknown risk codes', () => {
  for (const invalid of [{ request_id: '' }, { cid: undefined }, { command: '  ' }, { reasons: [] }, { reasons: [null] }]) {
    expect(localPermission.safeParse({ ...request, ...invalid }).success).toBe(false);
  }
  const file = { ...request, operation: 'read_file', subject: '<tag>', command: '', reasons: ['future_code'] };
  expect(localPermission.parse(file)).toEqual(file);
});

it.each([{ ok: false, mode: 'all_files_auto' }, { mode: 'other' }, {}])('never substitutes an access level if lookup is invalid: %j', async result => {
  const invoke = vi.fn().mockResolvedValue(result);
  vi.stubGlobal('window', { cogseed: { invoke } });
  await expect(readPromptMode()).rejects.toThrow();
  expect(invoke.mock.calls).toEqual([['permissions.getLocalExec', {}]]);
});

it('sends a mode change only with the live decision and never with refusal', async () => {
  const invoke = vi.fn().mockResolvedValue({ handled: true });
  vi.stubGlobal('window', { cogseed: { invoke } });
  const modes = { previousMode: 'workspace_approval', mode: 'all_files_auto' } as const;
  await respondLocalPermission('a', 'approve', modes);
  await respondLocalPermission('b', 'run', modes);
  await respondLocalPermission('c', 'deny', modes);
  expect(invoke.mock.calls).toEqual([
    ['bash.permission_response', { request_id: 'a', decision: 'allow_once', ...modes }],
    ['bash.permission_response', { request_id: 'b', decision: 'allow_run', ...modes }],
    ['bash.permission_response', { request_id: 'c', decision: 'deny' }],
  ]);
});

it('distinguishes stale replies from transport failures and malformed success', async () => {
  const invoke = vi.fn().mockResolvedValueOnce({ handled: false }).mockRejectedValueOnce(new Error('closed'))
    .mockResolvedValueOnce({ handled: 'true' });
  vi.stubGlobal('window', { cogseed: { invoke } });
  await expect(respondLocalPermission('old', 'deny')).resolves.toEqual({ handled: false });
  await expect(respondLocalPermission('current', 'deny')).rejects.toThrow('closed');
  await expect(respondLocalPermission('current', 'deny')).rejects.toThrow('invalid envelope');
});
