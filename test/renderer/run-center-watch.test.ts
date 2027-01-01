// SPDX-FileCopyrightText: 2026 CogSeed contributors
// SPDX-License-Identifier: MIT

import { afterEach, expect, it, vi } from 'vitest';
import { affectsRunCenterDetail, watchRunCenterBoard, type BoardTask } from '../../src/renderer-next/src/api/runCenter';

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

it('preserves the entire collaboration scope and unknown invalidations when skipping unrelated drawer reads', () => {
  const selected: BoardTask = {
    taskId: 'selected', sessionId: 'session', conversationId: 'chat', parentTaskId: 'parent', groupId: 'group',
    coordinationId: 'team', status: 'running', title: 'Test', updatedAt: '2026-12-28', sourceKind: 'agent', column: 'running',
  };
  const other: BoardTask = {
    ...selected, taskId: 'other', sessionId: 'different', conversationId: 'elsewhere',
    groupId: 'another', coordinationId: 'unrelated', parentTaskId: undefined,
  };
  expect(affectsRunCenterDetail(selected, other, other)).toBe(false);
  expect(affectsRunCenterDetail(selected, other)).toBe(true);
  expect(affectsRunCenterDetail(selected, undefined, other)).toBe(true);
  expect(affectsRunCenterDetail(selected, other, { taskId: other.taskId, sessionId: 'mismatch' })).toBe(true);
  for (const relation of [
    { taskId: 'selected' }, { taskId: 'parent' }, { parentTaskId: 'selected' },
    { groupId: 'group' }, { coordinationId: 'team' }, { sessionId: 'session' }, { conversationId: 'chat' },
  ]) {
    const related = { ...other, ...relation };
    expect(affectsRunCenterDetail(selected, related, related), JSON.stringify(relation)).toBe(true);
  }
});

it('backs off after failure or EOF, fills the subscription gap and ignores old frames', async () => {
  vi.useFakeTimers();
  const notify = vi.fn();
  const cancel = vi.fn();
  const stream = vi.fn()
    .mockImplementationOnce(() => { throw new Error('unavailable'); })
    .mockImplementationOnce(() => ({ promise: Promise.reject(new Error('closed')), cancel }))
    .mockImplementationOnce(() => ({ promise: Promise.resolve(), cancel }))
    .mockImplementation(() => ({ promise: new Promise(() => {}), cancel }));
  vi.stubGlobal('window', { cogseed: { stream } });
  const handle = watchRunCenterBoard(notify, () => true);
  expect(stream).toHaveBeenCalledTimes(1);
  for (const [index, delay] of [500, 1000, 2000].entries()) {
    await vi.advanceTimersByTimeAsync(delay - 1);
    expect(stream).toHaveBeenCalledTimes(index + 1);
    await vi.advanceTimersByTimeAsync(1);
    expect(stream).toHaveBeenCalledTimes(index + 2);
  }
  expect(notify.mock.calls).toEqual([[], [], []]);
  const change = { eventType: 'task.completed' };
  stream.mock.calls[1][2]({ type: 'change', change });
  expect(notify).toHaveBeenCalledTimes(3);
  stream.mock.calls[3][2]({ type: 'change', change });
  expect(notify).toHaveBeenLastCalledWith(change);
  handle?.cancel();
  handle?.cancel();
  stream.mock.calls[3][2]({ type: 'change', change });
  expect(notify).toHaveBeenCalledTimes(4);
  expect(cancel).toHaveBeenCalledOnce();
});

it('still schedules a reconnect when the preload throws synchronously while reporting a failed subscription', async () => {
  vi.useFakeTimers();
  const notify = vi.fn();
  const invoke = vi.fn(() => { throw new Error('detached log channel'); });
  const stream = vi.fn()
    .mockImplementationOnce(() => { throw new Error('watch unavailable'); })
    .mockImplementation(() => ({ promise: new Promise(() => {}), cancel: vi.fn() }));
  vi.stubGlobal('window', { cogseed: { stream, invoke } });
  const handle = watchRunCenterBoard(notify, () => true);
  expect(invoke).toHaveBeenCalledWith('log.record', expect.objectContaining({ level: 'warn' }));
  await vi.advanceTimersByTimeAsync(500);
  expect(stream).toHaveBeenCalledTimes(2);
  expect(notify).toHaveBeenCalledOnce();
  handle?.cancel();
});

it.each(['dispose', 'account'])('does not reconnect after %s while backing off', async reason => {
  vi.useFakeTimers();
  let current = true;
  const stream = vi.fn(() => ({ promise: Promise.resolve(), cancel: vi.fn() }));
  vi.stubGlobal('window', { cogseed: { stream } });
  const notify = vi.fn();
  const handle = watchRunCenterBoard(notify, () => current);
  await vi.advanceTimersByTimeAsync(1);
  if (reason === 'dispose') handle?.cancel();
  else current = false;
  await vi.advanceTimersByTimeAsync(30_000);
  expect(stream).toHaveBeenCalledOnce();
  expect(notify).not.toHaveBeenCalled();
});
