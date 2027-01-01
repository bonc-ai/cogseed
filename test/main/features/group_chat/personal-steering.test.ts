/**
 * Personal temporary-@ steering: the same durable GroupSteering receipt owner
 * used by groups, with the personal owner + space + current membership proof.
 * These fixtures never start the bus model loop: they exercise the access and
 * receipt boundaries that decide whether a supplement can be admitted.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

const UID = 'personal-steer-uid';
let root: string;
let previous: string | undefined;
let owner = '';
let peer = '';
let spaceId = '';
let otherSpaceId = '';
let cid = '';

beforeEach(async () => {
  previous = process.env.COGSEED_WORKSPACE_ROOT;
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'cogseed-personal-steer-'));
  process.env.COGSEED_WORKSPACE_ROOT = root;
  vi.resetModules();
  (await import('../../../../src/main/features/users')).activateUser(UID);
  const agents = await import('../../../../src/main/features/agents');
  owner = (await agents.createPersonalAssistantForUser(UID, { name: 'Owner', description: 'personal steer owner' }))!.agent_id;
  peer = (await agents.createPersonalAssistantForUser(UID, { name: 'Peer', description: 'personal steer peer' }))!.agent_id;
  const spaces = await import('../../../../src/main/features/spaces');
  const created = await spaces.createSpace(UID, { name: 'Steer studio', extra_agents: [owner, peer] });
  if (!created.ok) throw new Error('steer studio unavailable');
  spaceId = created.space.space_id;
  const other = await spaces.createSpace(UID, { name: 'Steer other', extra_agents: [owner, peer] });
  if (!other.ok) throw new Error('steer other unavailable');
  otherSpaceId = other.space.space_id;
  const personal = await import('../../../../src/main/features/personal_bot');
  cid = (await personal.openPersonalBotConversation(UID, { agentId: owner, spaceId })).conversation_id;
  // A personal temporary-@ selection is persisted in members.json as agent
  // actors. The owner keeps its standing actor row; an invited collaborator
  // is task_only, exactly as the fresh-selection enrolment writes it.
  const state = await import('../../../../src/main/features/group_chat/state');
  await state.addMember(UID, cid, { kind: 'agent', id: owner, name: 'Owner' });
  await state.addMember(UID, cid, { kind: 'agent', id: peer, name: 'Peer', task_only: true });
});

afterEach(() => {
  vi.restoreAllMocks();
  if (previous === undefined) delete process.env.COGSEED_WORKSPACE_ROOT;
  else process.env.COGSEED_WORKSPACE_ROOT = previous;
  fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
});

async function personalTurn(turnId = 'turn-personal-1', runId = 'run-personal-1') {
  const store = await import('../../../../src/main/features/group_chat/run_store');
  const run = await store.createRun({
    uid: UID, cid, runId, submittedText: '导出并核验', memberAgentIds: [owner, peer],
    mentionAgentIds: [peer], directDelivery: true, personalBotOwnerId: owner, personalBotRoot: true,
  });
  expect(run, 'createRun').not.toBeNull();
  await store.recordRunDispatch(UID, cid, runId, peer, turnId);
  return run!;
}

async function pendingTurn(turnId: string, requestId: string, content: string, runId = 'run-personal-1') {
  const receipts = await import('../../../../src/main/features/group_chat/steering-receipts');
  const { GroupSteering } = await import('../../../../src/main/features/group_chat/group-steering');
  const steering = new GroupSteering({ runId, turnId }, receipts.steeringReceiptStore(UID, cid, peer));
  const pending = steering.submit({ runId, turnId, requestId, content }, () => true);
  return { receipts, steering, pending };
}

const scope = () => ({ assistantId: owner, spaceId });
const noop = () => {};

describe('group_chat › personal temporary-@ steering', () => {
  it('admits only the exact owner, space and frozen collaborator, then rechecks revocation and account', async () => {
    const run = await personalTurn();
    const receipts = await import('../../../../src/main/features/group_chat/steering-receipts');
    const access = await receipts.captureSteeringAccess(UID, cid, peer, scope(), run);
    expect(access).toBeTypeOf('function');
    access!();

    // A group-style caller cannot use the personal run, and a personal scope
    // naming another owner/space cannot redirect the receipt.
    expect(await receipts.captureSteeringAccess(UID, cid, peer, undefined, run)).toBeUndefined();
    expect(await receipts.captureSteeringAccess(UID, cid, peer, { assistantId: peer, spaceId }, run)).toBeUndefined();
    expect(await receipts.captureSteeringAccess(UID, cid, peer, { assistantId: owner, spaceId: otherSpaceId }, run)).toBeUndefined();

    const spaces = await import('../../../../src/main/features/spaces');
    expect((await spaces.removeSpaceResource(UID, spaceId, 'agent', peer)).ok).toBe(true);
    expect(() => access!()).toThrow();
    await expect(receipts.captureSteeringAccess(UID, cid, peer, scope(), run)).rejects.toThrow();

    // Switching to another account invalidates the previously captured proof.
    const users = await import('../../../../src/main/features/users');
    users.activateUser('personal-steer-other-account');
    expect(() => access!()).toThrow();
    users.activateUser(UID);
  });

  it('keeps independent per-window drafts, hides a live one and dismisses only the named request', async () => {
    await personalTurn('turn-personal-1', 'run-personal-1');
    await personalTurn('turn-personal-2', 'run-personal-2');
    const firstId = '11111111-1111-4111-8111-111111111111';
    const secondId = '22222222-2222-4222-8222-222222222222';
    const first = await pendingTurn('turn-personal-1', firstId, '只处理 CSV');
    const second = await pendingTurn('turn-personal-2', secondId, '再核对 HB', 'run-personal-2');
    const receipts = first.receipts;

    // While the owning turns are live, their pending drafts are not recoverable.
    expect(await receipts.accessSteeringDraft(UID, cid, undefined, noop, () => true, scope())).toEqual({});

    const runStore = await import('../../../../src/main/features/group_chat/run_store');
    await runStore.recordRunActorTerminal(UID, cid, 'run-personal-1', peer, { terminal: 'done', messages: 0, artifacts: [] });
    await runStore.recordRunActorTerminal(UID, cid, 'run-personal-2', peer, { terminal: 'done', messages: 0, artifacts: [] });
    const visible = await receipts.accessSteeringDraft(UID, cid, undefined, noop, () => false, scope());
    const visibleDraftContents = visible.drafts?.map(draft => draft.content).sort();
    expect(visibleDraftContents).toHaveLength(2);
    expect(visibleDraftContents).toEqual(['只处理 CSV', '再核对 HB'].sort());
    expect(visible.drafts?.every(draft => draft.uncertain === false)).toBe(true);
    expect(visible.draft?.requestId).toBe(visible.drafts?.[0].requestId);
    expect(receipts.steeringDraft(UID, cid)?.state).toBe('missed');
    expect(receipts.steeringDraft(UID, cid, firstId)?.content).toBe('只处理 CSV');

    const dismissed = await receipts.accessSteeringDraft(UID, cid, firstId, noop, () => false, scope());
    expect(dismissed).toEqual({});
    expect(receipts.steeringDrafts(UID, cid).map(row => row.requestId)).toEqual([secondId]);
    expect(await receipts.accessSteeringDraft(UID, cid, undefined, noop, () => false, scope()))
      .toMatchObject({ draft: { requestId: secondId, content: '再核对 HB' } });

    // A revoked collaborator cannot read even the retained draft.
    const spaces = await import('../../../../src/main/features/spaces');
    expect((await spaces.removeSpaceResource(UID, spaceId, 'agent', peer)).ok).toBe(true);
    expect(await receipts.accessSteeringDraft(UID, cid, undefined, noop, () => false, scope())).toEqual({});

    first.steering.close();
    second.steering.close();
    await expect(first.pending).resolves.toEqual({ consumed: false });
    await expect(second.pending).resolves.toEqual({ consumed: false });
  });

  it('reconciles a dead pending receipt to missed, but never auto-confirms taken or injects again', async () => {
    await personalTurn('turn-personal-1', 'run-personal-1');
    const requestId = '33333333-3333-4333-8333-333333333333';
    const { receipts, steering, pending } = await pendingTurn('turn-personal-1', requestId, '只处理 CSV');
    await receipts.reconcileSteeringReceipts(UID, cid, () => true);
    expect(receipts.steeringDraft(UID, cid, requestId)?.state).toBe('pending');
    await receipts.reconcileSteeringReceipts(UID, cid, () => false);
    expect(receipts.steeringDraft(UID, cid, requestId)?.state).toBe('pending');
    const runStore = await import('../../../../src/main/features/group_chat/run_store');
    await runStore.recordRunActorTerminal(UID, cid, 'run-personal-1', peer, {
      terminal: 'done', messages: 0, artifacts: [],
    });
    await expect(receipts.confirmedSupplements(UID, cid, 'run-personal-1', 'turn-personal-1', peer)).resolves.toEqual([]);
    expect(receipts.steeringDraft(UID, cid, requestId)?.state).toBe('missed');
    const { GroupSteering } = await import('../../../../src/main/features/group_chat/group-steering');
    const reopened = new GroupSteering({ runId: 'run-personal-1', turnId: 'turn-personal-1' },
      receipts.steeringReceiptStore(UID, cid, peer));
    await expect(reopened.submit({ runId: 'run-personal-1', turnId: 'turn-personal-1', requestId, content: '只处理 CSV' }, () => true))
      .resolves.toEqual({ consumed: false });
    expect(reopened.drain()).toEqual([]);
    steering.close();
    await expect(pending).resolves.toEqual({ consumed: false });

    // `taken` may already have reached the model. Reconciliation leaves it
    // uncertain and downstream requirements still fail closed until consumed.
    const takenId = '44444444-4444-4444-8444-444444444444';
    await personalTurn('turn-personal-2', 'run-personal-2');
    const taken = await pendingTurn('turn-personal-2', takenId, '只核对本月', 'run-personal-2');
    expect(taken.steering.drain()).toEqual(['只核对本月']);
    expect(receipts.steeringDraft(UID, cid, takenId)?.state).toBe('taken');
    await receipts.reconcileSteeringReceipts(UID, cid, () => false);
    expect(receipts.steeringDraft(UID, cid, takenId)?.state).toBe('taken');
    await expect(receipts.confirmedSupplements(UID, cid, 'run-personal-2', 'turn-personal-2', peer))
      .rejects.toThrow(/unconfirmed/);
    taken.steering.close();
    await expect(taken.pending).resolves.toEqual({ consumed: false, uncertain: true });
  });

  it('rejects a wrong personal scope at the bus boundary without creating a receipt', async () => {
    const run = await personalTurn('turn-personal-1', 'run-personal-1');
    const bus = await import('../../../../src/main/features/group_chat/bus');
    const request = {
      cid, runId: run.run_id, turnId: 'turn-personal-1', requestId: '55555555-5555-4555-8555-555555555555',
      content: '只处理 CSV',
    };
    expect(await bus.steerGroupTurn(UID, request)).toEqual({ consumed: false });
    expect(await bus.steerGroupTurn(UID, { ...request, personal: { assistantId: peer, spaceId } })).toEqual({ consumed: false });
    expect(await bus.steerGroupTurn(UID, { ...request, personal: { assistantId: owner, spaceId: otherSpaceId } })).toEqual({ consumed: false });
    const receipts = await import('../../../../src/main/features/group_chat/steering-receipts');
    expect(receipts.steeringDraft(UID, cid, request.requestId)).toBeUndefined();
    expect(receipts.steeringDrafts(UID, cid)).toEqual([]);
  });

  it('does not expose a personal draft to a group-style draft request without the personal scope', async () => {
    await personalTurn('turn-personal-1', 'run-personal-1');
    const pending = await pendingTurn('turn-personal-1', '66666666-6666-4666-8666-666666666666', '个人草稿');
    const bus = await import('../../../../src/main/features/group_chat/bus');
    const result = await bus.steerGroupTurn(UID, { cid, action: 'draft' });
    expect(result).toEqual({});
    expect(JSON.stringify(result)).not.toContain('个人草稿');
    pending.steering.close();
    await expect(pending.pending).resolves.toEqual({ consumed: false });
  });
});
