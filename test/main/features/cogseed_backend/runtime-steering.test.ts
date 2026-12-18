import { describe, expect, it, vi } from 'vitest';
import {
  CogSeedSteeringRegistry, steerContentDigest, steerError,
} from '../../../../src/main/features/cogseed_backend/runtime-steering';

const digest = (content: string) => steerContentDigest(content);

function registryWithRun() {
  const registry = new CogSeedSteeringRegistry();
  registry.begin('task-1', 'req-run-1');
  return registry;
}

describe('CogSeed Runtime steering registry', () => {
  it('accepts once, is idempotent by request id, and tracks consumption', () => {
    const registry = registryWithRun();
    const deliver = vi.fn(() => true);
    const receipt = registry.submit({
      taskId: 'task-1', runId: 'req-run-1', requestId: 'req-steer-1', messageId: 'steer_1',
      contentDigest: digest('check the source first'), deliver,
    });
    expect(receipt).toMatchObject({ taskId: 'task-1', runId: 'req-run-1', status: 'accepted', messageId: 'steer_1' });
    expect(deliver).toHaveBeenCalledTimes(1);

    const duplicate = registry.submit({
      taskId: 'task-1', runId: 'req-run-1', requestId: 'req-steer-1', messageId: 'steer_2',
      contentDigest: digest('check the source first'), deliver,
    });
    expect(duplicate.messageId).toBe('steer_1');
    expect(deliver).toHaveBeenCalledTimes(1);

    expect(() => registry.submit({
      taskId: 'task-1', runId: 'req-run-1', requestId: 'req-steer-1', messageId: 'steer_3',
      contentDigest: digest('different content'), deliver,
    })).toThrow(expect.objectContaining({ code: 'steer_request_conflict' }));
    expect(deliver).toHaveBeenCalledTimes(1);

    expect(registry.consumed('task-1', 'steer_1')).toBe(true);
    expect(registry.status('task-1').steers[0].status).toBe('consumed');
    expect(registry.consumed('task-1', 'steer_1')).toBe(false);
  });

  it('marks accepted-but-unconsumed work on finish and never replays it', () => {
    const registry = registryWithRun();
    registry.submit({
      taskId: 'task-1', runId: 'req-run-1', requestId: 'req-steer-1', messageId: 'steer_1',
      contentDigest: digest('keep this for later'), deliver: () => true,
    });
    registry.finish('task-1');
    expect(registry.status('task-1')).toMatchObject({
      active: false,
      steers: [{ requestId: 'req-steer-1', messageId: 'steer_1', status: 'unconsumed' }],
    });
    const duplicate = registry.submit({
      taskId: 'task-1', runId: 'req-run-1', requestId: 'req-steer-1', messageId: 'steer_2',
      contentDigest: digest('keep this for later'), deliver: () => true,
    });
    expect(duplicate).toMatchObject({ status: 'unconsumed', messageId: 'steer_1' });
    expect(registry.byRequest('task-1', 'req-steer-1')).toMatchObject({ status: 'unconsumed' });
    expect(() => registry.submit({
      taskId: 'task-1', runId: 'req-run-1', requestId: 'req-steer-3', messageId: 'steer_3',
      contentDigest: digest('new'), deliver: () => true,
    })).toThrow(expect.objectContaining({ code: 'steer_task_not_running' }));
  });

  it('rejects undeliverable and mismatched-run submissions without recording them', () => {
    const registry = registryWithRun();
    expect(() => registry.submit({
      taskId: 'task-1', runId: 'req-run-1', requestId: 'req-steer-1', messageId: 'steer_1',
      contentDigest: digest('drop'), deliver: () => false,
    })).toThrow(expect.objectContaining({ code: 'steer_not_delivered' }));
    expect(registry.status('task-1').steers).toHaveLength(0);
    expect(() => registry.submit({
      taskId: 'task-1', runId: 'req-run-2', requestId: 'req-steer-2', messageId: 'steer_2',
      contentDigest: digest('stale'), deliver: () => true,
    })).toThrow(expect.objectContaining({ code: 'steer_task_not_running' }));
  });

  it('carries a prior accepted record into a new run as unconsumed', () => {
    const registry = registryWithRun();
    registry.submit({
      taskId: 'task-1', runId: 'req-run-1', requestId: 'req-steer-1', messageId: 'steer_1',
      contentDigest: digest('old'), deliver: () => true,
    });
    registry.begin('task-1', 'req-run-2');
    expect(registry.activeRunId('task-1')).toBe('req-run-2');
    expect(registry.status('task-1').steers[0].status).toBe('unconsumed');
    expect(registry.byRequest('task-1', 'req-steer-1')?.status).toBe('unconsumed');
    const retry = registry.submit({
      taskId: 'task-1', runId: 'req-run-2', requestId: 'req-steer-1', messageId: 'steer_2',
      contentDigest: digest('old'), deliver: () => true,
    });
    expect(retry).toMatchObject({ runId: 'req-run-1', messageId: 'steer_1', status: 'unconsumed' });
  });

  it('exposes a stable error type for IPC mapping', () => {
    expect(steerError('steer_space_changed', 'space changed')).toMatchObject({
      name: 'CogSeedSteerError', code: 'steer_space_changed', message: 'space changed',
    });
  });
});
