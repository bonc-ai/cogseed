import { afterEach, describe, expect, it, vi } from 'vitest';
import { readRuntimeSteerStatus, submitRuntimeSteer } from '../../src/renderer-next/src/api/runtimeSteering';

describe('runtime steering renderer contract', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('submits content with a host request id and parses the accepted receipt', async () => {
    const invoke = vi.fn(async (channel: string, payload: unknown) => {
      expect(channel).toBe('cogseed.task.steer');
      expect(payload).toEqual({
        taskId: 'cogseed-task-1', requestId: 'req-steer-1', content: 'Check the source first.',
      });
      return {
        taskId: 'cogseed-task-1', requestId: 'req-steer-1', messageId: 'steer_1', runId: 'req-run-1',
        status: 'accepted', acceptedAt: '2026-12-11T00:00:00.000Z',
      };
    });
    vi.stubGlobal('window', { cogseed: { invoke } });
    await expect(submitRuntimeSteer('cogseed-task-1', 'Check the source first.', 'req-steer-1'))
      .resolves.toMatchObject({ status: 'accepted', messageId: 'steer_1' });
  });

  it('reads accepted/consumed/unconsumed status without starting a task', async () => {
    const invoke = vi.fn(async (channel: string, payload: unknown) => {
      expect(channel).toBe('cogseed.task.steer.status');
      expect(payload).toEqual({ taskId: 'cogseed-task-1', requestIds: ['req-steer-1'] });
      return {
        taskId: 'cogseed-task-1', active: false,
        steers: [{
          requestId: 'req-steer-1', messageId: 'steer_1', runId: 'req-run-1', status: 'unconsumed',
          acceptedAt: '2026-12-11T00:00:00.000Z',
        }],
      };
    });
    vi.stubGlobal('window', { cogseed: { invoke } });
    await expect(readRuntimeSteerStatus('cogseed-task-1', ['req-steer-1']))
      .resolves.toMatchObject({ active: false, steers: [{ status: 'unconsumed' }] });
  });

  it('surfaces the stable rejection code instead of treating it as accepted', async () => {
    vi.stubGlobal('window', { cogseed: { invoke: vi.fn(async () => ({
      ok: false, error: 'the original task ended', code: 'steer_task_not_running',
    })) } });
    await expect(submitRuntimeSteer('cogseed-task-1', 'late', 'req-steer-2'))
      .rejects.toMatchObject({ code: 'steer_task_not_running' });
  });
});
