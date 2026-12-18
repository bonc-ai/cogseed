import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

let root: string;
const uid = 'workspace-scope-owner';

beforeEach(async () => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'cogseed-p3394-workspace-'));
  vi.stubEnv('COGSEED_WORKSPACE_ROOT', root);
  vi.stubEnv('COGSEED_VARIANT_BASE_DIR', root);
  vi.resetModules();
  (await import('../../../../src/main/features/users')).activateUser(uid);
});

afterEach(() => {
  vi.unstubAllEnvs();
  fs.rmSync(root, { recursive: true, force: true });
});

it('shares context across conversations only for the same BOT, workspace and peer', async () => {
  const { createPersonalAssistantForUser } = await import('../../../../src/main/features/agents');
  const { createConversation } = await import('../../../../src/main/features/chats');
  const { createSpace } = await import('../../../../src/main/features/spaces');
  const { captureP3394WorkspaceScope } = await import('../../../../src/main/features/p3394_bridge/workspace-scope');
  const { sessionFor } = await import('../../../../src/main/features/p3394_bridge/session-store');
  const botA = await createPersonalAssistantForUser(uid, { name: 'Assistant A' });
  const botB = await createPersonalAssistantForUser(uid, { name: 'Assistant B' });
  const first = await createSpace(uid, { name: 'First', extra_agents: [botA.agent_id, botB.agent_id] });
  const second = await createSpace(uid, { name: 'Second', extra_agents: [botA.agent_id] });
  if (!first.ok || !second.ok) throw new Error('workspace fixture failed');
  const firstSpace = first.space.space_id;
  const secondSpace = second.space.space_id;
  const session = async (agentId: string, spaceId?: string, peer = 'peer-A') => {
    const record = await createConversation(uid, { agentId, personalBotAgentId: agentId,
      ...(spaceId ? { spaceId } : { personalBotDefaultScope: true }) });
    const scope = await captureP3394WorkspaceScope(uid, record.conversation_id);
    expect(scope).toBeDefined();
    return { cid: record.conversation_id, id: sessionFor(scope!.key, peer) };
  };
  const a = await session(botA.agent_id, firstSpace);
  const aAgain = await session(botA.agent_id, firstSpace);
  const b = await session(botB.agent_id, firstSpace);
  const otherSpace = await session(botA.agent_id, secondSpace);
  const otherPeer = await session(botA.agent_id, firstSpace, 'peer-B');
  const defaultSpace = await session(botA.agent_id);
  expect(aAgain.cid).not.toBe(a.cid);
  expect(aAgain.id).toBe(a.id);
  expect((await session(botA.agent_id)).id).toBe(defaultSpace.id);
  expect(new Set([a.id, b.id, otherSpace.id, otherPeer.id, defaultSpace.id]).size).toBe(5);
  const legacy = await createConversation(uid, { agentId: botA.agent_id, personalBotAgentId: botA.agent_id });
  expect(await captureP3394WorkspaceScope(uid, legacy.conversation_id)).toBeUndefined();
});
