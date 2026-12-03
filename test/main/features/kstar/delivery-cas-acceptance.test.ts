/** A deterministic overlapping-read schedule over the real filesystem store. */
import { afterEach, expect, it, vi } from 'vitest';

afterEach(() => vi.restoreAllMocks());

it('FK-13 allows only one concurrent activation against the same predecessor', async () => {
  const records = await import('../../../../src/main/features/kstar/episode-store');
  const { startOrdinaryInstance } = await import('../../../../src/main/features/kstar/execution-instance-service');
  const { activateExecutionInstance } = await import('../../../../src/main/features/kstar/execution-instance-store');
  const user = 'delivery-cas';
  const first = await startOrdinaryInstance(user, { taskId: 'task-cas', requestId: 'req-cas', route: 'joint-v1' });
  let arrivals = 0;
  let release!: () => void;
  const bothRead = new Promise<void>(resolve => { release = resolve; });
  const originalRead = records.readKstarJsonRecord;
  vi.spyOn(records, 'readKstarJsonRecord').mockImplementation(async (...args) => {
    const snapshot = await originalRead(...args);
    if (args[1] === 'execution-active') {
      if (++arrivals === 2) release();
      await bothRead;
    }
    return snapshot;
  });
  const results = await Promise.all(['a', 'b'].map(suffix => activateExecutionInstance(user, {
    instance: { ...first, instanceId: `inst-cas-${suffix}`, taskRevision: `rev-${suffix}`, supersedesInstanceId: first.instanceId },
    expectedActiveInstanceId: first.instanceId,
  })));
  expect(results.map(result => result.status).sort()).toEqual(['activated', 'conflict']);
});
