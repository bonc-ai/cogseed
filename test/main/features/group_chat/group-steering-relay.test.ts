/**
 * W06 / A05 downstream propagation review.
 *
 * The steering receipt owner is `steering-receipts.ts`; the consumer is
 * `group-relay.ts`. These fixtures are synthetic, same-user conversations and
 * call the relay reader directly so a failure points at the source/supplement
 * mapping rather than at a live model.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

const UID = 'w06-relay-uid';
const TRIGGER_ID = 'msg-w06-relay-trigger';
const RUN_ID = 'run-w06-relay';
const AGENTS = ['agent-a', 'agent-b', 'agent-c'];

let root: string;
let previousRoot: string | undefined;
let CID: string;

beforeEach(async () => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'cogseed-w06-relay-'));
  previousRoot = process.env.COGSEED_WORKSPACE_ROOT;
  process.env.COGSEED_WORKSPACE_ROOT = root;
  vi.resetModules();
  const users = await import('../../../../src/main/features/users');
  users.activateUser(UID);
  for (const id of AGENTS) {
    const dir = path.join(root, UID, 'cloud/agents', id);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'agent.json'), JSON.stringify({
      agent_id: id, name: id, workflow: 'Synthetic W06 review',
    }));
  }
  const { createGroup } = await import('../../../../src/main/features/group_chat/create-group');
  CID = (await createGroup(UID, {
    requestId: 'w06-relay-group', title: 'W06 relay', memberAgentIds: AGENTS,
  })).conversation_id;
});

afterEach(() => {
  if (previousRoot === undefined) delete process.env.COGSEED_WORKSPACE_ROOT;
  else process.env.COGSEED_WORKSPACE_ROOT = previousRoot;
  fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
});

async function appendMessage(record: Record<string, unknown>): Promise<void> {
  const { conversationLayout } = await import('../../../../src/main/util/project-layout');
  const { appendJsonlAtomic } = await import('../../../../src/main/storage');
  const layout = conversationLayout(UID, CID);
  fs.mkdirSync(path.dirname(layout.messageFile), { recursive: true });
  await appendJsonlAtomic(layout.messageFile, record);
}

function final(agentId: string, text: string): Record<string, unknown> {
  return {
    id: `msg-w06-relay-${agentId}`,
    ts: new Date().toISOString(),
    from: agentId,
    to: ['user'],
    text,
    run_id: RUN_ID,
    turn_id: `turn-${agentId}-1`,
    turn_end: true,
    terminal_status: 'completed',
  };
}

async function startCascade(options: { personalOwnerId?: string } = {}): Promise<void> {
  const store = await import('../../../../src/main/features/group_chat/run_store');
  const stepId = (id: string) => `dplan-${RUN_ID}-${id}`;
  const run = await store.createRun({
    uid: UID,
    cid: CID,
    runId: RUN_ID,
    submittedText: '先由甲，再由乙，再由丙',
    memberAgentIds: AGENTS,
    mentionAgentIds: AGENTS,
    externalAgentIds: [],
    directDelivery: true,
    requiresSequential: true,
    ...(options.personalOwnerId
      ? { personalBotOwnerId: options.personalOwnerId, personalBotRoot: true }
      : {}),
    dependencySteps: [
      { step_id: stepId('agent-a'), agent_id: 'agent-a', depends_on: [], required_inputs: [] },
      { step_id: stepId('agent-b'), agent_id: 'agent-b', depends_on: [stepId('agent-a')], required_inputs: ['result'] },
      { step_id: stepId('agent-c'), agent_id: 'agent-c', depends_on: [stepId('agent-b')], required_inputs: ['result'] },
    ],
  });
  expect(run, 'createRun').not.toBeNull();
  await appendMessage({
    id: TRIGGER_ID, ts: new Date().toISOString(), from: 'user', to: AGENTS,
    text: '先由甲，再由乙，再由丙', run_id: RUN_ID,
  });
  for (const id of AGENTS) await store.recordRunDispatch(UID, CID, RUN_ID, id, `turn-${id}-1`);
  await appendMessage(final('agent-a', 'A-RESULT'));
  await store.recordRunActorTerminal(UID, CID, RUN_ID, 'agent-a', { terminal: 'done', messages: 1, artifacts: [] });
  await appendMessage(final('agent-b', 'B-RESULT'));
  await store.recordRunActorTerminal(UID, CID, RUN_ID, 'agent-b', { terminal: 'done', messages: 1, artifacts: [] });
}

async function consumeSupplement(actorId: string, turnId: string, requestId: string, content: string) {
  const receipts = await import('../../../../src/main/features/group_chat/steering-receipts');
  const { GroupSteering } = await import('../../../../src/main/features/group_chat/group-steering');
  const steering = new GroupSteering({ runId: RUN_ID, turnId }, receipts.steeringReceiptStore(UID, CID, actorId));
  const pending = steering.submit({ runId: RUN_ID, turnId, requestId, content }, () => true);
  expect(steering.drain()).toEqual([content]);
  steering.confirmApplied();
  await expect(pending).resolves.toEqual({ consumed: true });
}

describe('group_chat › W06 steering → downstream relay', () => {
  it('W06 downstream: a confirmed supplement reaches the dependent step and does not leak from a non-source', async () => {
    await startCascade();
    await consumeSupplement('agent-a', 'turn-agent-a-1', 'req-w06-relay-a', '只处理 CSV');
    await consumeSupplement('agent-c', 'turn-agent-c-1', 'req-w06-relay-c', '越界的补充');
    const { resolveGroupRelay } = await import('../../../../src/main/features/group_chat/group-relay');
    const result = await resolveGroupRelay(UID, CID, RUN_ID, 'agent-b', TRIGGER_ID);
    expect(result.blocked).toBeUndefined();
    expect(result.text).toContain('A-RESULT');
    expect(result.text).toContain('Confirmed user requirements');
    expect(result.text).toContain('只处理 CSV');
    expect(result.text).not.toContain('越界的补充');
  });

  it('W06 cascade: a confirmed supplement to a two-hop prerequisite is propagated to the far end', async () => {
    await startCascade();
    await consumeSupplement('agent-a', 'turn-agent-a-1', 'req-w06-relay-a', '只处理 CSV');
    const { resolveGroupRelay } = await import('../../../../src/main/features/group_chat/group-relay');
    const direct = await resolveGroupRelay(UID, CID, RUN_ID, 'agent-b', TRIGGER_ID);
    expect(direct.blocked).toBeUndefined();
    expect(direct.text).toContain('只处理 CSV');
    const far = await resolveGroupRelay(UID, CID, RUN_ID, 'agent-c', TRIGGER_ID);
    expect(far.blocked).toBeUndefined();
    expect(far.text).toContain('B-RESULT');
    expect(far.text).not.toContain('A-RESULT');
    expect(far.deliveries?.map(row => row.author)).toEqual(['agent-b']);
    expect(far.text?.match(/只处理 CSV/g)).toHaveLength(1);
    const { readRelayFacts } = await import('../../../../src/main/features/group_chat/group-relay');
    const revoked = await readRelayFacts({
      userId: UID, cid: CID, runId: RUN_ID, actorId: 'agent-c', messageId: TRIGGER_ID,
      access: { memberIds: ['agent-b', 'agent-c'], assertCurrent: () => {} },
    });
    expect(revoked).toEqual({ blocked: 'unverified' });
  });

  it('W06 personal entry: readRelayFacts applies the same confirmed-supplement reader for a personal-owner run', async () => {
    await startCascade({ personalOwnerId: 'agent-a' });
    await consumeSupplement('agent-a', 'turn-agent-a-1', 'req-w06-relay-personal', '只处理 CSV');
    const { readRelayFacts } = await import('../../../../src/main/features/group_chat/group-relay');
    const result = await readRelayFacts({
      userId: UID,
      cid: CID,
      runId: RUN_ID,
      actorId: 'agent-b',
      messageId: TRIGGER_ID,
      access: { memberIds: ['agent-a', 'agent-b', 'agent-c'], assertCurrent: () => {} },
    });
    expect(result.blocked).toBeUndefined();
    expect(result.text).toContain('Confirmed user requirements');
    expect(result.text).toContain('只处理 CSV');
  });
});
