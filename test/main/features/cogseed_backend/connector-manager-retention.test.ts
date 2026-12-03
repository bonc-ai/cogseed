import { describe, expect, it, vi } from 'vitest';
import { createCogSeedConnectorManager } from '../../../../src/main/features/cogseed_backend/connector-manager';

vi.mock('../../../../src/main/features/cogseed_backend/connector-store', () => ({
  readCogSeedConnector: async () => ({ id: 'cogseed-connector-retention-test', transport: {}, enabledSubtools: null, toolsCache: [{ name: 'search' }] }),
  updateCogSeedConnectorTools: vi.fn(), listCogSeedConnectors: async () => [],
}));

describe('native connector first loss boundary', () => {
  it('retains the original value before capability cap while default callers remain capped', async () => {
    const raw = { content: '完整 middle '.repeat(10000), isError: true, persistedOutput: { path: '/forged' } };
    const manager = createCogSeedConnectorManager({ connectionFactory: () => ({ isConnected: true,
      connect: async () => {}, listTools: async () => [], close: async () => {}, callTool: async () => raw }) });
    const retained = { content: 'host marker', isError: true, persistedOutput: { path: '/host-owned' } };
    const retainResult = vi.fn((value: unknown) => { expect(value).toBe(raw); return retained; });
    expect(await manager.callTool('retention-user', 'cogseed-connector-retention-test', 'search', {}, { retainResult })).toBe(retained);
    expect(retainResult).toHaveBeenCalledTimes(1);
    const ordinary: any = await manager.callTool('retention-user', 'cogseed-connector-retention-test', 'search', {});
    expect(ordinary).toMatchObject({ truncated: true, isError: true });
    expect(ordinary.content.length).toBeLessThanOrEqual(24000);
    expect(ordinary.persistedOutput).toBeUndefined();
  });
});
