import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  filterRuntimeToolCatalogByCapabilities, getRuntimeToolCatalog,
} from '../../../../src/main/features/cogseed_runtime/kernel/tools/catalog';
import { RUNTIME_CAPABILITIES, RUNTIME_HOST_TOOL_NAMES } from '../../../../src/main/features/cogseed_runtime/protocol';
import { resolveRuntimeCapabilities } from '../../../../src/main/features/cogseed_backend/messaging-capability-policy';

// 只测能力推导与目录门控：持久化 store 用 mock 提供，避免本机 baseline 上
// 已有的 coordinator 循环导入噪声（与本功能无关）。
const mocks = vi.hoisted(() => ({
  readTask: vi.fn(),
  readSession: vi.fn(),
  readCoord: vi.fn(),
  readyBotId: undefined as string | undefined,
}));
vi.mock('../../../../src/main/features/cogseed_backend/task-store', () => ({
  readCogSeedTaskByRequestId: mocks.readTask,
}));
vi.mock('../../../../src/main/features/cogseed_backend/session-store', () => ({
  readCogSeedSession: mocks.readSession,
}));
vi.mock('../../../../src/main/features/cogseed_backend/coordinator', () => ({
  readCogSeedCoordination: mocks.readCoord,
}));
vi.mock('../../../../src/main/features/eduseed_bot_lifecycle', () => ({
  eduSeedReadyBotId: () => mocks.readyBotId,
}));

const UID = 'edu-write-capability-user';
const RUNTIME_SESSION = 'rt-session-1';

function task(agentId?: string) {
  return { runtimeSessionId: RUNTIME_SESSION, sessionId: 'session-1', taskId: 'cogseed-task-1', ...(agentId ? { agentId } : {}) };
}
function memberSession() {
  return {
    ownerId: UID, lifecycleState: 'active', runtimeSessionId: RUNTIME_SESSION,
    sessionKind: 'member', actorRole: 'member', actorId: 'edu-bot-1',
  };
}
function commanderSession() {
  return {
    ownerId: UID, lifecycleState: 'active', runtimeSessionId: RUNTIME_SESSION,
    sessionKind: 'commander', actorRole: 'commander', actorId: 'commander',
  };
}

beforeEach(() => {
  mocks.readTask.mockReset();
  mocks.readSession.mockReset();
  mocks.readCoord.mockReset().mockResolvedValue(null);
  mocks.readyBotId = undefined;
});

describe('edu_write capability and catalog gating', () => {
  it('is declared as a host tool and gated by edu.write capability', () => {
    expect(RUNTIME_CAPABILITIES).toContain('edu.write');
    expect(RUNTIME_HOST_TOOL_NAMES).toContain('edu_write');
    const catalog = getRuntimeToolCatalog();
    expect(catalog.some((entry) => entry.name === 'edu_write' && entry.kind === 'host')).toBe(true);
    expect(filterRuntimeToolCatalogByCapabilities(catalog, []).map((entry) => entry.name)).not.toContain('edu_write');
    expect(filterRuntimeToolCatalogByCapabilities(catalog, ['edu.write']).map((entry) => entry.name)).toContain('edu_write');
  });

  it('grants edu.write only to a task whose persisted agent is the ready EduSeed BOT', async () => {
    mocks.readyBotId = 'edu-bot-1';
    mocks.readTask.mockResolvedValue(task('edu-bot-1'));
    mocks.readSession.mockResolvedValue(memberSession());
    let caps = await resolveRuntimeCapabilities(UID, 'req-edu', RUNTIME_SESSION);
    expect(caps).toContain('edu.write');
    expect(filterRuntimeToolCatalogByCapabilities(getRuntimeToolCatalog(), caps).map((entry) => entry.name))
      .toContain('edu_write');

    // 其他 agent 的任务不授予。
    mocks.readTask.mockResolvedValue(task('other-agent'));
    caps = await resolveRuntimeCapabilities(UID, 'req-other', RUNTIME_SESSION);
    expect(caps).not.toContain('edu.write');

    // BOT 未就绪（readyBotId 为空）不授予。
    mocks.readyBotId = undefined;
    mocks.readTask.mockResolvedValue(task('edu-bot-1'));
    caps = await resolveRuntimeCapabilities(UID, 'req-not-ready', RUNTIME_SESSION);
    expect(caps).not.toContain('edu.write');

    // BOT 就绪但任务没有 agentId 不授予。
    mocks.readyBotId = 'edu-bot-1';
    mocks.readTask.mockResolvedValue(task());
    caps = await resolveRuntimeCapabilities(UID, 'req-no-agent', RUNTIME_SESSION);
    expect(caps).not.toContain('edu.write');
  });

  it('does not leak edu.write through the Commander blanket capability grant', async () => {
    mocks.readyBotId = 'edu-bot-1';
    mocks.readTask.mockResolvedValue(task());
    mocks.readSession.mockResolvedValue(commanderSession());
    const caps = await resolveRuntimeCapabilities(UID, 'req-commander', RUNTIME_SESSION);
    expect(caps).toContain('messaging.proactive');
    expect(caps).not.toContain('edu.write');
  });
});
