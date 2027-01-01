/**
 * Q2-Retry combined fault cases (A04 / A06 / A09 / A11).
 *
 * These cover the cross-module decisions the individual suites leave out:
 * an explicit retry reopens only the failed step, keeps completed branches and
 * the confirmed upstream message intact, never settles a new attempt with an
 * old turn delivery, preserves a waiting owner's ownership, and stays
 * retryable after a failed stop write. No terminal, model or network path is
 * touched: the fixtures write the same durable facts the bus writes.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import type { PlannedDependencyStep } from '../../../../src/main/features/group_chat/dependency-plan';

const storageControl = vi.hoisted(() => ({ failNextWrite: false }));

vi.mock('../../../../src/main/storage', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../../src/main/storage')>();
  return {
    ...actual,
    writeJson: async (...args: Parameters<typeof actual.writeJson>) => {
      if (storageControl.failNextWrite) {
        storageControl.failNextWrite = false;
        throw new Error('synthetic durable write failure');
      }
      return actual.writeJson(...args);
    },
  };
});

const UID = 'u-q2-retry';
let tmpDir = '';
let previousWorkspace: string | undefined;
let messageSequence = 0;

beforeEach(async () => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cogseed-q2-retry-'));
  previousWorkspace = process.env.COGSEED_WORKSPACE_ROOT;
  process.env.COGSEED_WORKSPACE_ROOT = tmpDir;
  storageControl.failNextWrite = false;
  messageSequence = 0;
  vi.resetModules();
  (await import('../../../../src/main/features/users')).activateUser(UID);
});

afterEach(() => {
  if (previousWorkspace === undefined) delete process.env.COGSEED_WORKSPACE_ROOT;
  else process.env.COGSEED_WORKSPACE_ROOT = previousWorkspace;
  fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
});

async function createDirectRun(input: {
  runId?: string;
  agents: string[];
  dependencySteps?: PlannedDependencyStep[];
  requiresSequential?: boolean;
  directDelivery?: boolean;
  submittedText?: string;
}) {
  const chats = await import('../../../../src/main/features/chats');
  const store = await import('../../../../src/main/features/group_chat/run_store');
  const direct = await import('../../../../src/main/features/group_chat/direct-delivery');
  const { conversationLayout } = await import('../../../../src/main/util/project-layout');
  const cid = (await chats.createConversation(UID, {
    title: `Q2 retry ${++messageSequence}`,
  })).conversation_id;
  const file = conversationLayout(UID, cid).messageFile;
  const run = await store.createRun({
    uid: UID,
    cid,
    ...(input.runId ? { runId: input.runId } : {}),
    submittedText: input.submittedText || '先让开发修复导出，再让测试验证 CSV；文档整理独立交付',
    memberAgentIds: input.agents,
    mentionAgentIds: input.agents,
    directDelivery: input.directDelivery !== false,
    requiresSequential: input.requiresSequential === true,
    ...(input.dependencySteps ? { dependencySteps: input.dependencySteps } : {}),
  });
  expect(run, 'run fixture must be accepted').not.toBeNull();
  const appendFinal = async (agentId: string, turnId: string, text: string, extra: Record<string, unknown> = {}) => {
    const row = {
      id: `q2-message-${++messageSequence}`,
      ts: new Date().toISOString(),
      from: agentId,
      to: ['user'],
      text,
      turn_end: true,
      run_id: run!.run_id,
      turn_id: turnId,
      ...extra,
    };
    await (await import('../../../../src/main/storage')).appendJsonlAtomic(file, row);
    return row;
  };
  const dispatch = async (agentId: string, turnId: string) => {
    await store.recordRunDispatch(UID, cid, run!.run_id, agentId, turnId);
  };
  return { cid, file, run: run!, store, direct, appendFinal, dispatch };
}

function directSteps(runId: string): PlannedDependencyStep[] {
  // Frozen direct plan: dev -> test (file dependency) and an independent doc.
  return [
    { step_id: `dplan-${runId}-dev`, agent_id: 'dev', depends_on: [], required_inputs: [] },
    { step_id: `dplan-${runId}-test`, agent_id: 'test', depends_on: [`dplan-${runId}-dev`], required_inputs: ['file'] },
    { step_id: `dplan-${runId}-docs`, agent_id: 'docs', depends_on: [], required_inputs: [] },
  ];
}

describe('Q2-Retry › direct delivery retry combinations', () => {
  it('A04/A09 reopens only the failed step and keeps the confirmed upstream version', async () => {
    const runId = 'run_q2_a04';
    const env = await createDirectRun({
      runId,
      agents: ['dev', 'test', 'docs'],
      dependencySteps: directSteps(runId),
      requiresSequential: true,
    });
    const store = env.store;

    const devMessage = await env.appendFinal('dev', 'turn-dev-1', 'export.csv V2-CSV-ONLY');
    await env.dispatch('dev', 'turn-dev-1');
    await store.recordRunActorTerminal(UID, env.cid, runId, 'dev', {
      terminal: 'done', messages: 1, artifacts: [],
    });

    const docsMessage = await env.appendFinal('docs', 'turn-docs-1', 'independent document delivery');
    await env.dispatch('docs', 'turn-docs-1');
    await store.recordRunActorTerminal(UID, env.cid, runId, 'docs', {
      terminal: 'done', messages: 1, artifacts: [],
    });

    const staleTest = await env.appendFinal('test', 'turn-test-1', 'old test attempt');
    await env.dispatch('test', 'turn-test-1');
    await store.recordRunActorTerminal(UID, env.cid, runId, 'test', {
      terminal: 'failed', reason: 'runtime_failed',
    });

    const blocked = await store.finalizeRun(UID, env.cid, runId);
    expect(blocked?.status).toBe('failed');
    expect(blocked?.summary?.missing).toEqual([
      { agent_id: 'test', reason: 'runtime_failed' },
    ]);

    const scope = store.decideRunActorRetryScope(blocked!, ['dev', 'test', 'docs']);
    expect(scope).toMatchObject({
      retry_agent_ids: ['test'],
      recipient_ids: ['test'],
      root_owner_resumed: false,
    });
    const prepared = await store.prepareRunRetry(UID, env.cid, runId, scope!.retry_agent_ids);
    expect(prepared?.retry_agent_ids).toEqual(['test']);
    const reopened = prepared!.run;
    expect(reopened.actors.find(actor => actor.agent_id === 'dev')).toMatchObject({
      terminal: 'done', produced: { messages: 1, artifacts: [] },
    });
    expect(reopened.actors.find(actor => actor.agent_id === 'docs')?.terminal).toBe('done');
    expect(reopened.actors.find(actor => actor.agent_id === 'test')?.terminal).toBe('pending');
    expect(reopened.actors.find(actor => actor.agent_id === 'dev')?.dispatched)
      .toEqual(['turn-dev-1']);

    await env.dispatch('test', 'turn-test-2');
    const freshTest = await env.appendFinal('test', 'turn-test-2', 'verified V2-CSV-ONLY');
    await store.recordRunActorTerminal(UID, env.cid, runId, 'test', {
      terminal: 'done', messages: 1, artifacts: [],
    });
    const completed = await store.finalizeRun(UID, env.cid, runId);
    expect(completed?.status).toBe('completed');
    expect(completed?.summary?.missing).toEqual([]);
    expect(completed?.summary?.contributed.map(item => item.agent_id).sort())
      .toEqual(['dev', 'docs', 'test']);

    // Only the latest attempt of each actor counts; the upstream V2 message is
    // still the exact one confirmed before the retry, and the old test turn is
    // not reused for the reopened step.
    const inspection = await env.direct.inspectDirectDeliveries({
      messageFile: env.file,
      runId,
      snapshot: completed!.input_snapshot,
      actors: completed!.actors.filter(actor => actor.terminal === 'done'),
    });
    const byAgent = Object.fromEntries(inspection.checks.map(check => [check.agent_id, check]));
    expect(byAgent.dev.message_ids).toEqual([devMessage.id]);
    expect(byAgent.docs.message_ids).toEqual([docsMessage.id]);
    expect(byAgent.test.message_ids).toEqual([freshTest.id]);
    expect(byAgent.test.message_ids).not.toContain(staleTest.id);
    expect(byAgent.test.outcome).toBe('delivered');

    // Re-running finalization is idempotent and does not reopen completed work.
    const again = await store.finalizeRun(UID, env.cid, runId);
    expect(again?.status).toBe('completed');
    expect(again?.actors.find(actor => actor.agent_id === 'dev')?.attempts).toBe(1);
  });

  it('A06/A09 an old-turn delivery cannot settle the reopened step', async () => {
    const env = await createDirectRun({ agents: ['agent-a'] });
    const store = env.store;
    await env.dispatch('agent-a', 'turn-1');
    await store.recordRunActorTerminal(UID, env.cid, env.run.run_id, 'agent-a', {
      terminal: 'failed', reason: 'runtime_failed',
    });
    expect((await store.finalizeRun(UID, env.cid, env.run.run_id))?.status).toBe('failed');
    // Read the durable record instead of the creation-time snapshot: the
    // snapshot still has every actor pending and would hide the failed state.
    const persisted = await store.readRun(UID, env.cid, env.run.run_id);
    expect(persisted?.actors.find(actor => actor.agent_id === 'agent-a')).toMatchObject({
      terminal: 'failed', reason: 'runtime_failed', dispatched: ['turn-1'],
    });

    const scope = store.decideRunActorRetryScope(persisted!, ['agent-a']);
    expect(scope?.retry_agent_ids).toEqual(['agent-a']);
    await store.prepareRunRetry(UID, env.cid, env.run.run_id, scope!.retry_agent_ids);
    await env.dispatch('agent-a', 'turn-2');
    const reopened = await store.readRun(UID, env.cid, env.run.run_id);
    expect(reopened?.status).toBe('running');
    expect(reopened?.actors.find(actor => actor.agent_id === 'agent-a')).toMatchObject({
      terminal: 'pending', dispatched: ['turn-1', 'turn-2'],
    });

    const stale = await env.appendFinal('agent-a', 'turn-1', 'OLD-TURN-DELIVERY');
    await store.recordRunActorTerminal(UID, env.cid, env.run.run_id, 'agent-a', {
      terminal: 'done', messages: 1, artifacts: [],
    });
    // The durable run is still open at this point: the late old-turn delivery
    // did not count, so only finalization can refuse it.
    const beforeFinalize = await store.readRun(UID, env.cid, env.run.run_id);
    expect(beforeFinalize?.status).toBe('running');
    const blocked = await store.finalizeRun(UID, env.cid, env.run.run_id);
    expect(blocked?.status).toBe('blocked');
    expect(blocked?.actors.find(actor => actor.agent_id === 'agent-a')).toMatchObject({
      terminal: 'blocked', reason: 'direct_delivery_missing',
    });
    const persistedBlocked = await store.readRun(UID, env.cid, env.run.run_id);
    expect(persistedBlocked?.status).toBe('blocked');
    expect(persistedBlocked?.actors.find(actor => actor.agent_id === 'agent-a')).toMatchObject({
      terminal: 'blocked', reason: 'direct_delivery_missing',
    });
    expect(persistedBlocked?.summary?.missing).toContainEqual({
      agent_id: 'agent-a', reason: 'direct_delivery_missing',
    });

    // The old row still exists in the transcript; it is the latest turn that
    // decides the reopened attempt.
    const inspection = await env.direct.inspectDirectDeliveries({
      messageFile: env.file,
      runId: env.run.run_id,
      snapshot: persistedBlocked!.input_snapshot,
      actors: [{ agent_id: 'agent-a', dispatched: ['turn-1', 'turn-2'] }],
    });
    expect(inspection.checks[0].outcome).toBe('missing');
    expect(inspection.checks[0].message_ids).not.toContain(stale.id);
  });

  it('A04/A09 explicit retry of the failed branch leaves the successful branch untouched', async () => {
    const runId = 'run_q2_explicit_retry';
    const upstream = `dplan-${runId}-up`;
    const downstream = `dplan-${runId}-down`;
    const env = await createDirectRun({
      runId,
      agents: ['up', 'down'],
      requiresSequential: true,
      dependencySteps: [
        { step_id: upstream, agent_id: 'up', depends_on: [], required_inputs: [] },
        { step_id: downstream, agent_id: 'down', depends_on: [upstream], required_inputs: ['result'] },
      ],
    });
    const store = env.store;
    await env.dispatch('up', 'turn-up-1');
    await env.appendFinal('up', 'turn-up-1', 'confirmed export V2');
    await store.recordRunActorTerminal(UID, env.cid, runId, 'up', {
      terminal: 'done', messages: 1, artifacts: ['kept-up-artifact'],
    });
    await env.dispatch('down', 'turn-down-1');
    await store.recordRunActorTerminal(UID, env.cid, runId, 'down', {
      terminal: 'failed', reason: 'runtime_failed',
    });
    expect((await store.finalizeRun(UID, env.cid, runId))?.status).toBe('failed');

    const persisted = await store.readRun(UID, env.cid, runId);
    const upBefore = persisted!.actors.find(actor => actor.agent_id === 'up');
    expect(upBefore).toMatchObject({
      terminal: 'done', attempts: 1, dispatched: ['turn-up-1'],
      produced: { messages: 1, artifacts: ['kept-up-artifact'] },
    });
    // The user names both branches explicitly; the successful one is still
    // never reopened or dispatched again.
    const scope = store.decideRunActorRetryScope(persisted!, ['up', 'down']);
    expect(scope).toMatchObject({
      retry_agent_ids: ['down'], recipient_ids: ['down'], root_owner_resumed: false,
    });
    expect(store.decideRunActorRetryScope(persisted!, ['up'])).toBeNull();
    await store.prepareRunRetry(UID, env.cid, runId, scope!.retry_agent_ids);
    const reopened = await store.readRun(UID, env.cid, runId);
    expect(reopened?.actors.find(actor => actor.agent_id === 'up')).toEqual(upBefore);

    await env.dispatch('down', 'turn-down-2');
    await env.appendFinal('down', 'turn-down-2', 'confirmed export V2 verified');
    await store.recordRunActorTerminal(UID, env.cid, runId, 'down', {
      terminal: 'done', messages: 1, artifacts: [],
    });
    const completed = await store.finalizeRun(UID, env.cid, runId);
    expect(completed?.status).toBe('completed');
    expect(completed?.summary?.missing).toEqual([]);
    expect(completed?.actors.find(actor => actor.agent_id === 'up')).toEqual(upBefore);
    expect(completed?.actors.find(actor => actor.agent_id === 'down')?.attempts).toBe(2);
    // A further finalization cannot reopen the successful branch either.
    expect((await store.finalizeRun(UID, env.cid, runId))?.actors
      .find(actor => actor.agent_id === 'up')).toEqual(upBefore);
  });

  it('A06/A09 valid silence only survives as an allowed non-contribution', async () => {
    const env = await createDirectRun({
      agents: ['agent-a', 'agent-b'],
      submittedText: '这个方案大家聊聊，有兴趣可以补充意见',
    });
    const store = env.store;
    await env.dispatch('agent-a', 'turn-a');
    await env.appendFinal('agent-a', 'turn-a', 'a real contribution');
    await store.recordRunActorTerminal(UID, env.cid, env.run.run_id, 'agent-a', {
      terminal: 'done', messages: 1, artifacts: [],
    });
    await env.dispatch('agent-b', 'turn-b');
    await env.appendFinal('agent-b', 'turn-b', 'NO_REPLY', { group_ack: true });
    await store.recordRunActorTerminal(UID, env.cid, env.run.run_id, 'agent-b', {
      terminal: 'done', messages: 1, artifacts: [],
    });
    const decided = await store.finalizeRun(UID, env.cid, env.run.run_id);
    expect(decided?.status).toBe('completed');
    expect(decided?.actors.find(actor => actor.agent_id === 'agent-b')).toMatchObject({
      terminal: 'done', reason: 'allowed_silence', produced: { messages: 0, artifacts: [] },
    });
    expect(decided?.summary?.contributed.map(item => item.agent_id)).toEqual(['agent-a']);
    expect(decided?.summary?.missing).toEqual([]);
  });

  it('A11 stop then retry reopens only the stopped member and fences its old receipt', async () => {
    const env = await createDirectRun({ agents: ['agent-a', 'agent-b'] });
    const store = env.store;
    await env.dispatch('agent-a', 'turn-a-1');
    await env.appendFinal('agent-a', 'turn-a-1', 'kept delivery');
    await store.recordRunActorTerminal(UID, env.cid, env.run.run_id, 'agent-a', {
      terminal: 'done', messages: 1, artifacts: [],
    });
    await env.dispatch('agent-b', 'turn-b-1');
    await store.stopRun(UID, env.cid, env.run.run_id, {
      agentIds: ['agent-b'], reason: 'user_stopped', terminal: 'stopped',
    });
    const stopped = await store.readRun(UID, env.cid, env.run.run_id);
    expect(stopped?.actors.find(actor => actor.agent_id === 'agent-a')).toMatchObject({
      terminal: 'done', produced: { messages: 1, artifacts: [] },
    });
    expect(stopped?.actors.find(actor => actor.agent_id === 'agent-b')?.terminal).toBe('stopped');

    const scope = store.decideRunActorRetryScope(stopped!, ['agent-a', 'agent-b']);
    expect(scope?.retry_agent_ids).toEqual(['agent-b']);
    const prepared = await store.prepareRunRetry(UID, env.cid, env.run.run_id, scope!.retry_agent_ids);
    const retryOwner = prepared!.run.actors.find(actor => actor.agent_id === 'agent-b')?.retry_operation_id;
    expect(retryOwner).toBeTruthy();
    await env.dispatch('agent-b', 'turn-b-2');

    // A receipt for the stopped first attempt cannot settle the new attempt.
    await store.recordRunActorTerminal(UID, env.cid, env.run.run_id, 'agent-b', {
      terminal: 'failed', reason: 'runtime_failed',
      executionTurnId: 'turn-b-1',
    });
    const stillPending = await store.readRun(UID, env.cid, env.run.run_id);
    expect(stillPending?.actors.find(actor => actor.agent_id === 'agent-b')?.terminal).toBe('pending');

    await env.appendFinal('agent-b', 'turn-b-2', 'retried result');
    await store.recordRunActorTerminal(UID, env.cid, env.run.run_id, 'agent-b', {
      terminal: 'done', messages: 1, artifacts: [],
      executionTurnId: 'turn-b-2', executionRetryOperationId: retryOwner,
    });
    const completed = await store.finalizeRun(UID, env.cid, env.run.run_id);
    expect(completed?.status).toBe('completed');
    expect(completed?.actors.find(actor => actor.agent_id === 'agent-a')?.attempts).toBe(1);
    expect(completed?.actors.find(actor => actor.agent_id === 'agent-a')?.terminal).toBe('done');

    // A completed run is terminal and cannot be stopped retroactively; the
    // explicit stop has to happen while the retried attempt is still open.
    expect((await store.stopRun(UID, env.cid, env.run.run_id, { reason: 'user_stopped' }))?.status)
      .toBe('completed');
    expect((await store.readRun(UID, env.cid, env.run.run_id))?.status).toBe('completed');
  });

  it('A11 a full stop while a retried attempt is open then another explicit retry opens a new generation', async () => {
    const env = await createDirectRun({ agents: ['agent-a', 'agent-b'] });
    const store = env.store;
    await env.dispatch('agent-a', 'turn-a-1');
    await env.appendFinal('agent-a', 'turn-a-1', 'kept delivery');
    await store.recordRunActorTerminal(UID, env.cid, env.run.run_id, 'agent-a', {
      terminal: 'done', messages: 1, artifacts: [],
    });
    await env.dispatch('agent-b', 'turn-b-1');
    await store.recordRunActorTerminal(UID, env.cid, env.run.run_id, 'agent-b', {
      terminal: 'failed', reason: 'runtime_failed',
    });
    const scope = store.decideRunActorRetryScope(
      (await store.readRun(UID, env.cid, env.run.run_id))!, ['agent-a', 'agent-b'],
    );
    await store.prepareRunRetry(UID, env.cid, env.run.run_id, scope!.retry_agent_ids);
    await env.dispatch('agent-b', 'turn-b-2');
    const stopped = await store.stopRun(UID, env.cid, env.run.run_id, { reason: 'user_stopped' });
    expect(stopped?.status).toBe('stopped');
    expect(stopped?.actors.find(actor => actor.agent_id === 'agent-b')?.terminal).toBe('stopped');

    const afterStop = await store.prepareRunRetry(UID, env.cid, env.run.run_id, ['agent-b']);
    expect(afterStop?.retry_agent_ids).toEqual(['agent-b']);
    expect(afterStop?.run.actors.find(actor => actor.agent_id === 'agent-a')?.terminal).toBe('done');
  });
});

describe('Q2-Retry › stop failure is retryable', () => {
  it('A11 a failed durable stop write leaves the run running and the next stop succeeds', async () => {
    const env = await createDirectRun({ agents: ['agent-a'] });
    const store = env.store;
    await env.dispatch('agent-a', 'turn-a-1');

    storageControl.failNextWrite = true;
    const failed = await store.stopRun(UID, env.cid, env.run.run_id, { reason: 'user_stopped' });
    expect(failed).toBeNull();
    const stillRunning = await store.readRun(UID, env.cid, env.run.run_id);
    expect(stillRunning?.status).toBe('running');
    expect(stillRunning?.actors[0].terminal).toBe('pending');

    const stopped = await store.stopRun(UID, env.cid, env.run.run_id, { reason: 'user_stopped' });
    expect(stopped?.status).toBe('stopped');
    expect(stopped?.actors[0]).toMatchObject({ terminal: 'stopped', reason: 'user_stopped' });
  });
});

describe('Q2-Retry › pure decisions', () => {
  it('decideDirectDeliverySettlement maps delivered/silent/duplicate/missing without inventing work', async () => {
    const direct = await import('../../../../src/main/features/group_chat/direct-delivery');
    const inspection: Awaited<ReturnType<typeof direct.inspectDirectDeliveries>> = {
      has_real_delivery: true,
      silence_allowed: true,
      checks: [
        { agent_id: 'a', turn_id: 't-a', outcome: 'delivered', message_ids: ['m-a'], delivery_count: 1, acknowledged: false },
        { agent_id: 'b', turn_id: 't-b', outcome: 'silent', message_ids: [], delivery_count: 0, acknowledged: true },
        { agent_id: 'c', turn_id: 't-c', outcome: 'duplicate', message_ids: ['m-c1', 'm-c2'], delivery_count: 2, acknowledged: false },
        { agent_id: 'd', turn_id: 't-d', outcome: 'missing', message_ids: [], delivery_count: 0, acknowledged: false },
      ],
    };
    const decisions = direct.decideDirectDeliverySettlement([
      { agent_id: 'a', produced: { messages: 0, artifacts: ['kept'] } },
      { agent_id: 'b', produced: { messages: 3, artifacts: ['drop'] } },
      { agent_id: 'c', produced: { messages: 1, artifacts: [] } },
      { agent_id: 'd', produced: { messages: 1, artifacts: [] } },
    ], inspection);
    expect(decisions).toEqual([
      { agent_id: 'a', outcome: 'delivered', terminal: 'done', produced: { messages: 1, artifacts: ['kept'] } },
      { agent_id: 'b', outcome: 'silent', terminal: 'done', reason: 'allowed_silence', produced: { messages: 0, artifacts: [] } },
      { agent_id: 'c', outcome: 'duplicate', terminal: 'blocked', reason: 'direct_delivery_duplicate' },
      { agent_id: 'd', outcome: 'missing', terminal: 'blocked', reason: 'direct_delivery_missing' },
    ]);
  });

  it('decideRunActorRetryScope returns a personal-root retry to its original owner', async () => {
    const chats = await import('../../../../src/main/features/chats');
    const store = await import('../../../../src/main/features/group_chat/run_store');
    const cid = (await chats.createConversation(UID, { title: 'Q2 root ownership' })).conversation_id;
    const run = await store.createRun({
      uid: UID,
      cid,
      submittedText: 'original goal',
      memberAgentIds: ['owner', 'policy'],
      mentionAgentIds: ['owner', 'policy'],
      personalBotOwnerId: 'owner',
      personalBotRoot: true,
    });
    expect(run).not.toBeNull();
    await store.recordRunDispatch(UID, cid, run!.run_id, 'owner', 'owner-1');
    await store.recordRunActorTerminal(UID, cid, run!.run_id, 'owner', {
      terminal: 'blocked', reason: 'waiting_user',
    });
    await store.recordRunActorTerminal(UID, cid, run!.run_id, 'policy', {
      terminal: 'failed', reason: 'runtime_failed',
    });
    const record = await store.readRun(UID, cid, run!.run_id);
    const scope = store.decideRunActorRetryScope(record!, ['policy']);
    expect(scope).toMatchObject({
      retry_agent_ids: ['policy', 'owner'],
      recipient_ids: ['owner'],
      root_owner_resumed: true,
      root_owner_id: 'owner',
    });
    // An owner that is already done is not reopened just because a child failed.
    const doneRun = await store.createRun({
      uid: UID,
      cid,
      submittedText: 'second goal',
      memberAgentIds: ['owner', 'policy'],
      mentionAgentIds: ['owner', 'policy'],
      personalBotOwnerId: 'owner',
      personalBotRoot: true,
    });
    await store.recordRunDispatch(UID, cid, doneRun!.run_id, 'owner', 'owner-2');
    await store.recordRunActorTerminal(UID, cid, doneRun!.run_id, 'owner', {
      terminal: 'done', messages: 1, artifacts: ['kept'],
    });
    await store.recordRunActorTerminal(UID, cid, doneRun!.run_id, 'policy', {
      terminal: 'failed', reason: 'runtime_failed',
    });
    const doneScope = store.decideRunActorRetryScope(
      (await store.readRun(UID, cid, doneRun!.run_id))!, ['owner', 'policy'],
    );
    expect(doneScope).toMatchObject({
      retry_agent_ids: ['policy'],
      recipient_ids: ['owner'],
      root_owner_resumed: false,
    });
  });

  it('decideRunActorRetryScope never reopens a done actor and routes direct retries to the failed recipients', async () => {
    const chats = await import('../../../../src/main/features/chats');
    const store = await import('../../../../src/main/features/group_chat/run_store');
    const cid = (await chats.createConversation(UID, { title: 'Q2 direct retry scope' })).conversation_id;
    const run = await store.createRun({
      uid: UID,
      cid,
      submittedText: 'three branches',
      memberAgentIds: ['a', 'b', 'c'],
      mentionAgentIds: ['a', 'b', 'c'],
      directDelivery: true,
    });
    await store.recordRunActorTerminal(UID, cid, run!.run_id, 'a', {
      terminal: 'done', messages: 1, artifacts: ['kept'],
    });
    await store.recordRunActorTerminal(UID, cid, run!.run_id, 'b', {
      terminal: 'failed', reason: 'runtime_failed',
    });
    const record = await store.readRun(UID, cid, run!.run_id);
    expect(store.decideRunActorRetryScope(record!, ['a', 'b'])).toMatchObject({
      retry_agent_ids: ['b'], recipient_ids: ['b'],
    });
    expect(store.decideRunActorRetryScope(record!, ['a'])).toBeNull();
    // Direct sequential runs still return each failed recipient its own
    // retry; only non-direct sequential runs route through the commander.
    const sequential = await store.createRun({
      uid: UID,
      cid,
      submittedText: 'sequential retry',
      memberAgentIds: ['a', 'b'],
      mentionAgentIds: ['a', 'b'],
      directDelivery: true,
      requiresSequential: true,
    });
    await store.recordRunActorTerminal(UID, cid, sequential!.run_id, 'a', {
      terminal: 'failed', reason: 'runtime_failed',
    });
    await store.recordRunActorTerminal(UID, cid, sequential!.run_id, 'b', {
      terminal: 'failed', reason: 'runtime_failed',
    });
    const seqRecord = await store.readRun(UID, cid, sequential!.run_id);
    expect(store.decideRunActorRetryScope(seqRecord!, ['a', 'b'])).toMatchObject({
      retry_agent_ids: ['a', 'b'], recipient_ids: ['a', 'b'],
    });
    const commanderSequential = await store.createRun({
      uid: UID,
      cid,
      submittedText: 'sequential commander retry',
      memberAgentIds: ['a', 'b'],
      mentionAgentIds: ['a', 'b'],
      requiresSequential: true,
    });
    await store.recordRunActorTerminal(UID, cid, commanderSequential!.run_id, 'a', {
      terminal: 'failed', reason: 'runtime_failed',
    });
    await store.recordRunActorTerminal(UID, cid, commanderSequential!.run_id, 'b', {
      terminal: 'failed', reason: 'runtime_failed',
    });
    expect(store.decideRunActorRetryScope(
      (await store.readRun(UID, cid, commanderSequential!.run_id))!, ['a', 'b'],
    )).toMatchObject({
      retry_agent_ids: ['a', 'b'], recipient_ids: ['commander'],
    });
  });

  it('countAwaitingRunActors waits for peer work but never for its own waiting form', async () => {
    const turnDelivery = await import('../../../../src/main/features/group_chat/turn-delivery');
    const actors: any = [
      { agent_id: 'owner', terminal: 'blocked' as const, reason: 'waiting_user' },
      { agent_id: 'policy', terminal: 'pending' as const },
      { agent_id: 'done', terminal: 'done' as const },
      { agent_id: 'waiting', terminal: 'blocked' as const, reason: 'waiting_user' },
    ];
    expect(turnDelivery.countAwaitingRunActors({ actors }, 'owner', true)).toBe(2);
    expect(turnDelivery.countAwaitingRunActors({ actors }, 'owner', false)).toBe(1);
    expect(turnDelivery.countAwaitingRunActors({ actors }, 'policy', true)).toBe(2);
    expect(turnDelivery.countAwaitingRunActors(null, 'owner', true)).toBe(0);
  });

  it('persistedDispatchRunIsOpen rejects a missing direct actor and any terminal run', async () => {
    const recovery = await import('../../../../src/main/features/group_chat/dispatch-recovery');
    expect(recovery.persistedDispatchRunIsOpen({
      runStatus: 'running', directDelivery: true, recipientId: 'agent-a', actor: undefined,
    })).toBe(false);
    expect(recovery.persistedDispatchRunIsOpen({
      runStatus: 'running', directDelivery: true, recipientId: 'agent-a', actor: { terminal: 'pending' },
    })).toBe(true);
    expect(recovery.persistedDispatchRunIsOpen({
      runStatus: 'running', directDelivery: true, recipientId: 'agent-a', actor: { terminal: 'done' },
    })).toBe(false);
    // Legacy commander runs have no actor row for the commander.
    expect(recovery.persistedDispatchRunIsOpen({
      runStatus: 'running', directDelivery: false, recipientId: 'commander', actor: undefined,
    })).toBe(true);
    expect(recovery.persistedDispatchRunIsOpen({
      runStatus: 'running', directDelivery: false, recipientId: 'agent-a', actor: undefined,
    })).toBe(true);
    expect(recovery.persistedDispatchRunIsOpen({
      runStatus: 'stopped', directDelivery: false, recipientId: 'commander', actor: undefined,
    })).toBe(false);
  });

  it('workflowStepCanBeRetried only opens failed, blocked or skipped steps', async () => {
    const collaboration = await import('../../../../src/main/features/group_chat/collaboration');
    for (const status of ['failed', 'blocked', 'skipped'] as const) {
      expect(collaboration.workflowStepCanBeRetried({ status })).toBe(true);
    }
    for (const status of ['pending', 'running', 'completed'] as const) {
      expect(collaboration.workflowStepCanBeRetried({ status })).toBe(false);
    }
  });

  it('executionOwnerHoldsPendingActor fences a settled receipt by its retry owner', async () => {
    const receipts = await import('../../../../src/main/features/group_chat/execution-receipts');
    const owner = { retryOperationId: 'retry-op-1' };
    expect(receipts.executionOwnerHoldsPendingActor(
      { status: 'running' }, { terminal: 'pending', retry_operation_id: 'retry-op-1' }, owner,
    )).toBe(true);
    expect(receipts.executionOwnerHoldsPendingActor(
      { status: 'running' }, { terminal: 'pending', retry_operation_id: 'retry-op-2' }, owner,
    )).toBe(false);
    expect(receipts.executionOwnerHoldsPendingActor(
      { status: 'stopped' }, { terminal: 'pending', retry_operation_id: 'retry-op-1' }, owner,
    )).toBe(false);
    expect(receipts.executionOwnerHoldsPendingActor(
      { status: 'running' }, { terminal: 'done', retry_operation_id: 'retry-op-1' }, owner,
    )).toBe(false);
    expect(receipts.executionOwnerHoldsPendingActor({ status: 'running' }, undefined, owner)).toBe(false);
  });

  it('conversationStopApplies keeps completed outcomes and includes a waiting form', async () => {
    const stop = await import('../../../../src/main/features/group_chat/run-stop');
    expect(stop.conversationStopApplies({ status: 'running' as const, actors: [] })).toBe(true);
    expect(stop.conversationStopApplies({
      status: 'blocked' as const,
      actors: [{ terminal: 'blocked', reason: 'waiting_user' } as any],
    })).toBe(true);
    expect(stop.conversationStopApplies({
      status: 'blocked' as const,
      actors: [{ terminal: 'blocked', reason: 'dependency' } as any],
    })).toBe(false);
    expect(stop.conversationStopApplies({ status: 'completed' as const, actors: [] })).toBe(false);
    expect(stop.conversationStopApplies(null)).toBe(false);
  });
});
