/**
 * Q2-version-dependency acceptance (A04 / A06 / A09).
 *
 * A publishes CSV V2. B reads V2 and delivers, C delivers independently and D
 * depends on B. Then A publishes V3 in the same root task through the normal
 * published-output snapshot path. Only B and D become historical; C stays
 * valid; the old message ids, turn ids and sha256 versions remain traceable.
 *
 * The fixtures are synthetic, local and same-user. No completed actor is
 * reopened, no retry scope is widened, no message text is parsed for a
 * version, and no enqueue happens from the version ledger.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { createHash } from 'node:crypto';
import type { PlannedDependencyStep } from '../../../../src/main/features/group_chat/dependency-plan';
import type { DependencyVersionReport } from '../../../../src/main/features/group_chat/dependency-version';

const UID = 'q2-version-uid';
const AGENTS = ['agent-a', 'agent-b', 'agent-c', 'agent-d'] as const;
const TRIGGER_ID = 'msg-q2-version-trigger';
const V3_MESSAGE_ID = 'msg-q2-version-a-v3';
const RUN_TEXT = 'A 先产出 CSV，B 基于它交付，C 独立交付，D 依赖 B';

let root = '';
let previousRoot: string | undefined;
let CID = '';

beforeEach(async () => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'cogseed-q2-version-'));
  previousRoot = process.env.COGSEED_WORKSPACE_ROOT;
  process.env.COGSEED_WORKSPACE_ROOT = root;
  vi.resetModules();
  const users = await import('../../../../src/main/features/users');
  users.activateUser(UID);
  for (const id of AGENTS) {
    const dir = path.join(root, UID, 'cloud/agents', id);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'agent.json'), JSON.stringify({
      agent_id: id, name: id, workflow: 'Synthetic Q2 version dependency',
    }));
  }
  const { createGroup } = await import('../../../../src/main/features/group_chat/create-group');
  CID = (await createGroup(UID, {
    requestId: 'q2-version', title: 'Q2 version dependency', memberAgentIds: [...AGENTS],
  })).conversation_id;
});

afterEach(() => {
  if (previousRoot === undefined) delete process.env.COGSEED_WORKSPACE_ROOT;
  else process.env.COGSEED_WORKSPACE_ROOT = previousRoot;
  fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
});

function stepId(runId: string, agentId: string): string {
  return `dplan-${runId}-${agentId}`;
}

async function appendMessage(record: Record<string, unknown>, cid = CID): Promise<void> {
  const { conversationLayout } = await import('../../../../src/main/util/project-layout');
  const { appendJsonlAtomic } = await import('../../../../src/main/storage');
  const layout = conversationLayout(UID, cid);
  fs.mkdirSync(path.dirname(layout.messageFile), { recursive: true });
  await appendJsonlAtomic(layout.messageFile, record);
}

async function writePublishedSnapshot(name: string, content: string, cid = CID) {
  const { publishedOutputSnapshotPath } = await import(
    '../../../../src/main/features/cogseed_backend/published-output-snapshots'
  );
  const version = createHash('sha256').update(content).digest('hex');
  const snapshot = publishedOutputSnapshotPath(UID, cid, version, name);
  expect(snapshot, 'published snapshot path').toBeTruthy();
  fs.mkdirSync(path.dirname(snapshot!), { recursive: true });
  fs.writeFileSync(snapshot!, content);
  return { path: snapshot!, version };
}

function agentFinal(
  id: string,
  runId: string,
  agentId: string,
  turnId: string,
  text: string,
  extra: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    id,
    ts: new Date().toISOString(),
    from: agentId,
    to: ['user'],
    text,
    run_id: runId,
    turn_id: turnId,
    turn_end: true,
    terminal_status: 'completed',
    ...extra,
  };
}

async function createVersionRun(runId: string) {
  const store = await import('../../../../src/main/features/group_chat/run_store');
  const dependencySteps: PlannedDependencyStep[] = [
    { step_id: stepId(runId, 'agent-a'), agent_id: 'agent-a', depends_on: [], required_inputs: [] },
    { step_id: stepId(runId, 'agent-b'), agent_id: 'agent-b', depends_on: [stepId(runId, 'agent-a')], required_inputs: ['file'] },
    { step_id: stepId(runId, 'agent-c'), agent_id: 'agent-c', depends_on: [], required_inputs: [] },
    { step_id: stepId(runId, 'agent-d'), agent_id: 'agent-d', depends_on: [stepId(runId, 'agent-b')], required_inputs: ['result'] },
  ];
  const run = await store.createRun({
    uid: UID,
    cid: CID,
    runId,
    submittedText: RUN_TEXT,
    memberAgentIds: [...AGENTS],
    mentionAgentIds: [...AGENTS],
    directDelivery: true,
    requiresSequential: true,
    dependencySteps,
  });
  expect(run, 'createRun').not.toBeNull();
  await appendMessage({
    id: TRIGGER_ID,
    ts: new Date().toISOString(),
    from: 'user',
    to: [...AGENTS],
    text: RUN_TEXT,
    run_id: runId,
  });
  for (const agentId of AGENTS) {
    await store.recordRunDispatch(UID, CID, runId, agentId, `turn-${agentId}-1`);
  }
  return { store, dependencySteps };
}

interface SeededChain {
  runId: string;
  v2: { path: string; version: string };
  messages: { a2: string; b2: string; c2: string; d2: string };
  beforeRepublish: DependencyVersionReport;
}

async function reconcile(runId: string): Promise<DependencyVersionReport> {
  const relay = await import('../../../../src/main/features/group_chat/group-relay');
  const report = await relay.reconcileRunDependencyVersions(UID, CID, runId);
  expect(report, 'dependency version report').not.toBeNull();
  return report!;
}

/**
 * Build the full accepted chain exactly as the host would: published snapshot
 * paths on the persisted message row, the relay reading them, durable terminal
 * facts, and the frozen direct-plan steps.
 */
async function seedDeliveredChain(runId: string): Promise<SeededChain> {
  const { store } = await createVersionRun(runId);
  const messages = {
    a2: 'msg-q2-version-a-v2',
    b2: 'msg-q2-version-b-v2',
    c2: 'msg-q2-version-c-v2',
    d2: 'msg-q2-version-d-v2',
  };

  const v2 = await writePublishedSnapshot('export.csv', 'row,version\n1,V2-CSV-ONLY\n');
  await appendMessage(agentFinal(messages.a2, runId, 'agent-a', 'turn-agent-a-1', '', {
    produced: [v2.path],
  }));
  await store.recordRunActorTerminal(UID, CID, runId, 'agent-a', {
    terminal: 'done', messages: 1, artifacts: [],
  });

  const relay = await import('../../../../src/main/features/group_chat/group-relay');
  const bRelay = await relay.resolveGroupRelay(UID, CID, runId, 'agent-b', TRIGGER_ID);
  expect(bRelay.blocked).toBeUndefined();
  expect(bRelay.text).toContain('V2-CSV-ONLY');
  expect(bRelay.deliveries?.[0]?.files?.[0]).toMatchObject({
    name: 'export.csv', version: v2.version, read: { sha256: v2.version, complete: true },
  });
  await appendMessage(agentFinal(messages.b2, runId, 'agent-b', 'turn-agent-b-1', 'B: reviewed CSV V2'));
  await store.recordRunActorTerminal(UID, CID, runId, 'agent-b', {
    terminal: 'done', messages: 1, artifacts: [],
  });

  await appendMessage(agentFinal(messages.c2, runId, 'agent-c', 'turn-agent-c-1', 'C: independent result'));
  await store.recordRunActorTerminal(UID, CID, runId, 'agent-c', {
    terminal: 'done', messages: 1, artifacts: [],
  });

  const dRelay = await relay.resolveGroupRelay(UID, CID, runId, 'agent-d', TRIGGER_ID);
  expect(dRelay.blocked).toBeUndefined();
  expect(dRelay.text).toContain('B: reviewed CSV V2');
  await appendMessage(agentFinal(messages.d2, runId, 'agent-d', 'turn-agent-d-1', 'D: validated B output'));
  await store.recordRunActorTerminal(UID, CID, runId, 'agent-d', {
    terminal: 'done', messages: 1, artifacts: [],
  });

  const beforeRepublish = await reconcile(runId);
  expect(beforeRepublish.evidence).toBe('persisted');
  expect(beforeRepublish.standings.map(entry => entry.state)).toEqual(['current', 'current']);
  expect(beforeRepublish.deliveries.map(entry => entry.state)).toEqual([
    'current', 'current', 'current', 'current',
  ]);
  return { runId, v2, messages, beforeRepublish };
}

/** The same-name replacement arrives as a new immutable published snapshot. */
async function publishV3(runId: string) {
  const v3 = await writePublishedSnapshot('export.csv', 'row,version\n1,V3-REPLACEMENT\n');
  await appendMessage(agentFinal(V3_MESSAGE_ID, runId, 'agent-a', 'turn-agent-a-2', '', {
    produced: [v3.path],
  }));
  return v3;
}

/**
 * Restore a historical multi-attempt record from disk: the persisted dispatch
 * list already contains A's second turn (`turn-agent-a-2`) and its attempts
 * counter agrees. This is a fixture boundary only — it models a record that
 * legitimately came from a past dispatch history. No completed retry is
 * opened and no republish/dispatch API is added; `workflowStepCanBeRetried`
 * and every retry set remain untouched.
 */
async function restoreHistoricSecondDispatch(runId: string): Promise<void> {
  const store = await import('../../../../src/main/features/group_chat/run_store');
  const { readJson, writeJson } = await import('../../../../src/main/storage');
  const file = store.runFileOf(UID, CID, runId);
  const raw = await readJson<any>(file);
  const actor = raw?.actors?.find((entry: any) => entry?.agent_id === 'agent-a');
  expect(actor, 'historically dispatched agent').toBeTruthy();
  if (!actor.dispatched.includes('turn-agent-a-2')) actor.dispatched.push('turn-agent-a-2');
  actor.attempts = actor.dispatched.length;
  await writeJson(file, raw);
}

describe('Q2-version-dependency › same-root-task republish', () => {
  it('A04/A06/A09 republishes V3 and moves only B and D to history, keeping C current', async () => {
    const runId = 'run_q2_version_chain';
    const seeded = await seedDeliveredChain(runId);
    const store = await import('../../../../src/main/features/group_chat/run_store');
    const beforeRun = (await store.readRun(UID, CID, runId))!;
    const beforeConsumptions = structuredClone(beforeRun.dependency_versions!.consumptions);

    // Frozen consumption at read time: B consumed A V2 (message/turn/sha), and
    // D consumed B's delivered message. No prose or workflow status is a proof.
    expect(beforeConsumptions).toHaveLength(2);
    expect(beforeConsumptions[0]).toMatchObject({
      step_id: stepId(runId, 'agent-b'),
      agent_id: 'agent-b',
      turn_id: 'turn-agent-b-1',
      inputs: [{
        step_id: stepId(runId, 'agent-a'),
        agent_id: 'agent-a',
        message_id: seeded.messages.a2,
        turn_id: 'turn-agent-a-1',
        files: [{ name: 'export.csv', version: seeded.v2.version }],
      }],
    });
    expect(beforeConsumptions[1]).toMatchObject({
      step_id: stepId(runId, 'agent-d'),
      agent_id: 'agent-d',
      turn_id: 'turn-agent-d-1',
      inputs: [{
        step_id: stepId(runId, 'agent-b'),
        agent_id: 'agent-b',
        message_id: seeded.messages.b2,
        turn_id: 'turn-agent-b-1',
        files: [],
      }],
    });

    const messageFile = (await import('../../../../src/main/util/project-layout'))
      .conversationLayout(UID, CID).messageFile;
    const runFile = store.runFileOf(UID, CID, runId);

    // The same-name replacement arrives as a new immutable published snapshot
    // and a persisted message. Before the persisted dispatch list has a second
    // turn, that message is undispatched and cannot become a current version.
    const v3 = await publishV3(runId);
    const forged = await reconcile(runId);
    expect(forged.supersessions).toEqual([]);
    expect(forged.current.find(entry => entry.agent_id === 'agent-a')?.message_id)
      .toBe(seeded.messages.a2);

    // Restore the historical multi-attempt record from disk (dispatch list has
    // a1 -> a2). This is a read-side fixture boundary only: no completed retry
    // is opened and no republish API is added.
    await restoreHistoricSecondDispatch(runId);
    const report = await reconcile(runId);
    expect(report.evidence).toBe('persisted');
    expect(report.supersessions).toHaveLength(2);
    expect(report.current.find(entry => entry.agent_id === 'agent-a')).toMatchObject({
      message_id: V3_MESSAGE_ID,
      turn_id: 'turn-agent-a-2',
      files: [{ name: 'export.csv', version: v3.version }],
    });

    const bStale = report.supersessions.find(entry => entry.step_id === stepId(runId, 'agent-b'))!;
    expect(bStale).toMatchObject({
      agent_id: 'agent-b',
      turn_id: 'turn-agent-b-1',
      delivery_message_id: seeded.messages.b2,
      reason: 'upstream_republished',
      input: {
        step_id: stepId(runId, 'agent-a'),
        agent_id: 'agent-a',
        message_id: seeded.messages.a2,
        turn_id: 'turn-agent-a-1',
        files: [{ name: 'export.csv', version: seeded.v2.version }],
      },
      current: {
        message_id: V3_MESSAGE_ID,
        turn_id: 'turn-agent-a-2',
        files: [{ name: 'export.csv', version: v3.version }],
      },
    });
    const dStale = report.supersessions.find(entry => entry.step_id === stepId(runId, 'agent-d'))!;
    expect(dStale).toMatchObject({
      agent_id: 'agent-d',
      turn_id: 'turn-agent-d-1',
      delivery_message_id: seeded.messages.d2,
      reason: 'upstream_superseded',
      input: { message_id: seeded.messages.b2, turn_id: 'turn-agent-b-1' },
      current: { message_id: seeded.messages.b2, turn_id: 'turn-agent-b-1' },
    });

    const byAgent = Object.fromEntries(report.deliveries.map(entry => [entry.agent_id, entry.state]));
    expect(byAgent).toEqual({
      'agent-a': 'current',
      'agent-b': 'superseded',
      'agent-c': 'current',
      'agent-d': 'superseded',
    });
    expect(report.deliveries.some(entry => entry.agent_id === 'agent-c'
      && entry.state !== 'current')).toBe(false);
    expect(report.supersessions.some(entry => entry.agent_id === 'agent-c')).toBe(false);

    // Original evidence is still on disk: old rows, old consumed witness, old
    // terminals. The ledger is an addition, not a rewrite.
    const after = (await store.readRun(UID, CID, runId))!;
    expect(after.dependency_versions!.consumptions).toEqual(beforeConsumptions);
    expect(after.dependency_versions!.supersessions).toHaveLength(2);
    expect(after.actors.every(actor => actor.terminal === 'done')).toBe(true);
    expect(after.actors.find(actor => actor.agent_id === 'agent-a')).toMatchObject({
      terminal: 'done', attempts: 2, dispatched: ['turn-agent-a-1', 'turn-agent-a-2'],
    });
    for (const agentId of ['agent-b', 'agent-c', 'agent-d']) {
      expect(after.actors.find(actor => actor.agent_id === agentId)).toMatchObject({
        terminal: 'done', attempts: 1, dispatched: [`turn-${agentId}-1`],
      });
    }
    expect(after.status).toBe('running');
    expect(store.decideRunActorRetryScope(after, [...AGENTS])).toBeNull();
    expect(store.retryableRunActorIds(after, [...AGENTS])).toEqual([]);

    const rowsAfter = fs.readFileSync(messageFile, 'utf8').trim().split('\n');
    const persistedIds = rowsAfter.map(line => JSON.parse(line).id);
    for (const id of [
      seeded.messages.a2, seeded.messages.b2, seeded.messages.c2, seeded.messages.d2, V3_MESSAGE_ID,
    ]) {
      expect(persistedIds).toContain(id);
    }

    // Repeated read with stable evidence does not rewrite the run record.
    const runBytes = fs.readFileSync(runFile);
    const replay = await reconcile(runId);
    expect(replay.supersessions).toHaveLength(2);
    expect(fs.readFileSync(runFile)).toEqual(runBytes);

    // A fresh process (new module instances) reads the durable ledger back.
    vi.resetModules();
    const freshStore = await import('../../../../src/main/features/group_chat/run_store');
    const freshRun = (await freshStore.readRun(UID, CID, runId))!;
    expect(freshRun.dependency_versions!.supersessions).toHaveLength(2);
    expect(freshRun.dependency_versions!.consumptions[0].inputs[0].files[0].version).toBe(seeded.v2.version);
    const { reconcileRunDependencyVersions } = await import(
      '../../../../src/main/features/group_chat/group-relay'
    );
    const freshReport = await reconcileRunDependencyVersions(UID, CID, runId);
    expect(freshReport?.supersessions).toHaveLength(2);
  });

  it('A06 an undispatched new message cannot become a current version', async () => {
    const runId = 'run_q2_version_forged';
    const seeded = await seedDeliveredChain(runId);
    await publishV3(runId);
    const report = await reconcile(runId);
    expect(report.supersessions).toEqual([]);
    expect(report.current.find(entry => entry.agent_id === 'agent-a')).toMatchObject({
      message_id: seeded.messages.a2,
      turn_id: 'turn-agent-a-1',
      files: [{ name: 'export.csv', version: seeded.v2.version }],
    });
    for (const entry of report.deliveries) expect(entry.state).toBe('current');
  });

  it('A06 a late old receipt cannot make a superseded branch current again', async () => {
    const runId = 'run_q2_version_late_receipt';
    const seeded = await seedDeliveredChain(runId);
    const v3 = await publishV3(runId);
    await restoreHistoricSecondDispatch(runId);
    expect((await reconcile(runId)).supersessions).toHaveLength(2);

    const store = await import('../../../../src/main/features/group_chat/run_store');
    const runFile = store.runFileOf(UID, CID, runId);
    const runBytes = fs.readFileSync(runFile);
    // A duplicate/late delivery for the old turn (V2 sha, same basename)
    // arrives after the supersession. The latest dispatched turn still decides.
    await appendMessage(agentFinal('msg-q2-version-a-late-old-turn', runId, 'agent-a', 'turn-agent-a-1', '', {
      produced: [seeded.v2.path],
    }));
    const late = await reconcile(runId);
    expect(late.supersessions).toHaveLength(2);
    expect(late.current.find(entry => entry.agent_id === 'agent-a')).toMatchObject({
      message_id: V3_MESSAGE_ID,
      files: [{ name: 'export.csv', version: v3.version }],
    });
    const byAgent = Object.fromEntries(late.deliveries.map(entry => [entry.agent_id, entry.state]));
    expect(byAgent['agent-b']).toBe('superseded');
    expect(byAgent['agent-d']).toBe('superseded');
    expect(byAgent['agent-c']).toBe('current');
    expect(fs.readFileSync(runFile)).toEqual(runBytes);
  });

  it('A06 repeated reconciliation reads leave the persisted run record byte-identical', async () => {
    const runId = 'run_q2_version_repeated_read';
    await seedDeliveredChain(runId);
    const store = await import('../../../../src/main/features/group_chat/run_store');
    const runFile = store.runFileOf(UID, CID, runId);
    const before = fs.readFileSync(runFile);
    const first = await reconcile(runId);
    const second = await reconcile(runId);
    expect(second.supersessions).toEqual(first.supersessions);
    expect(fs.readFileSync(runFile)).toEqual(before);

    await publishV3(runId);
    await restoreHistoricSecondDispatch(runId);
    const changed = await reconcile(runId);
    expect(changed.supersessions).toHaveLength(2);
    const afterChange = fs.readFileSync(runFile);
    await reconcile(runId);
    await reconcile(runId);
    expect(fs.readFileSync(runFile)).toEqual(afterChange);
  });

  it('A06 a superseded source blocks a required relay without rewriting the record', async () => {
    const runId = 'run_q2_version_relay_block';
    await seedDeliveredChain(runId);
    await publishV3(runId);
    await restoreHistoricSecondDispatch(runId);
    expect((await reconcile(runId)).supersessions).toHaveLength(2);
    const store = await import('../../../../src/main/features/group_chat/run_store');
    const runFile = store.runFileOf(UID, CID, runId);
    const before = fs.readFileSync(runFile);
    const { resolveGroupRelay } = await import('../../../../src/main/features/group_chat/group-relay');
    expect(await resolveGroupRelay(UID, CID, runId, 'agent-d', TRIGGER_ID)).toEqual({ blocked: 'unverified' });
    expect(fs.readFileSync(runFile)).toEqual(before);
  });

  it('A06 a stale or late turn cannot freeze a consumption against the newest dispatch', async () => {
    const runId = 'run_q2_version_turn_check';
    const seeded = await seedDeliveredChain(runId);
    const store = await import('../../../../src/main/features/group_chat/run_store');
    const before = (await store.readRun(UID, CID, runId))!;
    const v2Witness = structuredClone(before.dependency_versions!.consumptions[0].inputs[0]);
    const { resolveGroupRelay } = await import('../../../../src/main/features/group_chat/group-relay');

    const staleCall = await resolveGroupRelay(
      UID, CID, runId, 'agent-d', TRIGGER_ID, undefined, 'turn-agent-d-0',
    );
    expect(staleCall).toEqual({ blocked: 'unverified' });
    const acceptedCall = await resolveGroupRelay(
      UID, CID, runId, 'agent-d', TRIGGER_ID, undefined, 'turn-agent-d-1',
    );
    expect(acceptedCall.blocked).toBeUndefined();
    expect((await store.readRun(UID, CID, runId))!.dependency_versions!.consumptions).toHaveLength(2);

    await publishV3(runId);
    await restoreHistoricSecondDispatch(runId);
    const staleSource = await store.recordDependencyVersionConsumption(UID, CID, runId, {
      step_id: stepId(runId, 'agent-b'),
      agent_id: 'agent-b',
      turn_id: 'turn-agent-b-1',
      inputs: [v2Witness],
    });
    expect(staleSource).toBeNull();
    expect(seeded.beforeRepublish.supersessions).toEqual([]);
  });

  it('A06 a partial ledger cannot mark an uncovered dependent delivery current', async () => {
    const runId = 'run_q2_version_partial_ledger';
    await seedDeliveredChain(runId);
    const store = await import('../../../../src/main/features/group_chat/run_store');
    await store.updateRun(UID, CID, runId, (record) => {
      const ledger = record.dependency_versions!;
      record.dependency_versions = {
        ...ledger,
        consumptions: ledger.consumptions.filter(entry => entry.agent_id !== 'agent-d'),
      };
      return record;
    });
    const report = await reconcile(runId);
    expect(report.evidence).toBe('persisted');
    const byAgent = Object.fromEntries(report.deliveries.map(entry => [entry.agent_id, entry.state]));
    expect(byAgent['agent-d']).toBe('unverified');
    expect(byAgent['agent-b']).toBe('current');
    expect(byAgent['agent-c']).toBe('current');
  });

  it('A06 a failed or waiting actor is not a delivered witness', async () => {
    const runId = 'run_q2_version_not_delivered';
    await seedDeliveredChain(runId);
    const store = await import('../../../../src/main/features/group_chat/run_store');
    for (const [terminal, reason] of [
      ['blocked', 'waiting_user'], ['failed', 'runtime_failed'],
    ] as const) {
      await store.updateRun(UID, CID, runId, (record) => {
        const actor = record.actors.find(entry => entry.agent_id === 'agent-c')!;
        actor.terminal = terminal;
        actor.reason = reason;
        return record;
      });
      const report = await reconcile(runId);
      expect(report.current.some(entry => entry.agent_id === 'agent-c')).toBe(false);
      expect(report.deliveries.some(entry => entry.agent_id === 'agent-c')).toBe(false);
    }
  });

  it('A09 a superseded branch is never auto-retried or re-enqueued', async () => {
    const runId = 'run_q2_version_no_auto_retry';
    await seedDeliveredChain(runId);
    await publishV3(runId);
    await restoreHistoricSecondDispatch(runId);
    await reconcile(runId);
    const store = await import('../../../../src/main/features/group_chat/run_store');
    const record = (await store.readRun(UID, CID, runId))!;
    expect(record.status).toBe('running');
    expect(store.retryableRunActorIds(record, ['agent-b', 'agent-d'])).toEqual([]);
    expect(store.decideRunActorRetryScope(record, ['agent-b', 'agent-d'])).toBeNull();
    expect(record.actors.find(actor => actor.agent_id === 'agent-b')?.dispatched)
      .toEqual(['turn-agent-b-1']);
    expect(record.actors.find(actor => actor.agent_id === 'agent-d')?.dispatched)
      .toEqual(['turn-agent-d-1']);
  });
});

describe('Q2-version-dependency › durable evidence and legacy compatibility', () => {
  it('keeps a legacy run readable and never reports missing evidence as fresh', async () => {
    const runId = 'run_q2_version_legacy';
    const { store } = await createVersionRun(runId);
    const v2 = await writePublishedSnapshot('export.csv', 'row,version\n1,V2\n');
    await appendMessage(agentFinal('msg-q2-version-legacy-a', runId, 'agent-a', 'turn-agent-a-1', '', {
      produced: [v2.path],
    }));
    await store.recordRunActorTerminal(UID, CID, runId, 'agent-a', {
      terminal: 'done', messages: 1, artifacts: [],
    });
    const run = (await store.readRun(UID, CID, runId))!;
    expect(run.dependency_versions).toBeUndefined();

    const report = await reconcile(runId);
    expect(report.evidence).toBe('missing');
    expect(report.supersessions).toEqual([]);
    expect(report.deliveries.length).toBeGreaterThan(0);
    expect(report.deliveries.every(entry => entry.state === 'unverified')).toBe(true);
    expect(report.standings).toEqual([]);
  });

  it('does not invent version_basis when latest_attempt comes from workflow state', async () => {
    const { dependencyStepsFromWorkflow } = await import(
      '../../../../src/main/features/group_chat/dependency-plan'
    );
    const converted = dependencyStepsFromWorkflow([{
      id: 'wstep-a',
      actor_id: 'agent-a',
      depends_on: [],
      group_chat_run_id: 'run_q2_version_wf',
      attempts: [{ attempt: 1, actor_id: 'agent-a', status: 'completed' }],
    }], { runId: 'run_q2_version_wf' });
    expect(converted[0].latest_attempt).toMatchObject({
      attempt: 1, actor_id: 'agent-a', status: 'completed',
    });
    expect(converted[0].version_basis).toBeUndefined();
  });

  it('treats a consumption without a current verified witness as unverified, never current', async () => {
    const version = await import('../../../../src/main/features/group_chat/dependency-version');
    const witness = version.canonicalDependencyDeliveryVersion({
      step_id: 'dplan-run_q2_pure-agent-a',
      agent_id: 'agent-a',
      message_id: 'msg-a-v2',
      turn_id: 'turn-a-1',
      files: [{ name: 'export.csv', version: 'a'.repeat(64) }],
      artifacts: [],
    });
    const ledger = {
      version: 1 as const,
      consumptions: [{
        step_id: 'dplan-run_q2_pure-agent-b',
        agent_id: 'agent-b',
        turn_id: 'turn-b-1',
        inputs: [witness],
        recorded_at: '2026-01-01T00:00:00.000Z',
      }],
      supersessions: [],
    };
    expect(version.isDependencyVersionLedger(ledger)).toBe(true);
    expect(version.assessDependencyVersions(ledger, new Map())[0]).toMatchObject({
      state: 'unverified', reason: 'upstream_unverified',
    });
    expect(version.sameDependencyDeliveryVersion(witness, witness)).toBe(true);
    expect(version.sameDependencyDeliveryVersion(witness, {
      ...witness,
      files: [{ name: 'export.csv', version: 'b'.repeat(64) }],
    })).toBe(false);
    expect(version.isDependencyVersionLedger({ ...ledger, version: 2 })).toBe(false);
    expect(version.isDependencyVersionLedger({
      ...ledger,
      consumptions: [{ ...ledger.consumptions[0], inputs: [{ ...witness, files: [{ name: 'export.csv', version: 'not-a-sha' }] }] }],
    })).toBe(false);
  });

  it('keeps another group with the same member names and message ids out of this run', async () => {
    const runId = 'run_q2_version_scoped';
    await seedDeliveredChain(runId);
    const { createGroup } = await import('../../../../src/main/features/group_chat/create-group');
    const otherCid = (await createGroup(UID, {
      requestId: 'q2-version-other', title: 'Q2 same names', memberAgentIds: [...AGENTS],
    })).conversation_id;
    const otherV3 = await writePublishedSnapshot('export.csv', 'row,version\n1,V3-OTHER-GROUP\n', otherCid);
    await appendMessage({
      id: V3_MESSAGE_ID,
      ts: new Date().toISOString(),
      from: 'agent-a',
      to: ['user'],
      text: '',
      run_id: runId,
      turn_id: 'turn-agent-a-2',
      turn_end: true,
      terminal_status: 'completed',
      produced: [otherV3.path],
    }, otherCid);
    const report = await reconcile(runId);
    expect(report.evidence).toBe('persisted');
    // The other group's newer file must not supersede this run's delivery.
    expect(report.supersessions).toEqual([]);
    expect(report.deliveries.every(entry => entry.state === 'current')).toBe(true);
  });

  it('re-checks the caller authorization before freezing a consumption', async () => {
    const runId = 'run_q2_version_auth';
    const { store } = await createVersionRun(runId);
    const v2 = await writePublishedSnapshot('export.csv', 'row,version\n1,V2\n');
    await appendMessage(agentFinal('msg-q2-version-auth-a', runId, 'agent-a', 'turn-agent-a-1', '', {
      produced: [v2.path],
    }));
    await store.recordRunActorTerminal(UID, CID, runId, 'agent-a', {
      terminal: 'done', messages: 1, artifacts: [],
    });
    const { resolveGroupRelay, readRelayFacts } = await import(
      '../../../../src/main/features/group_chat/group-relay'
    );
    const allowed = await resolveGroupRelay(UID, CID, runId, 'agent-b', TRIGGER_ID);
    expect(allowed.blocked).toBeUndefined();
    const frozen = structuredClone((await store.readRun(UID, CID, runId))!.dependency_versions!);
    expect(frozen.consumptions).toHaveLength(1);

    const denied = await readRelayFacts({
      userId: UID,
      cid: CID,
      runId,
      actorId: 'agent-b',
      messageId: TRIGGER_ID,
      access: {
        memberIds: ['agent-a', 'agent-b'],
        assertCurrent: () => { throw new Error('authorization revoked'); },
      },
    });
    expect(denied).toEqual({ blocked: 'unverified' });
    const after = (await store.readRun(UID, CID, runId))!;
    expect(after.dependency_versions).toEqual(frozen);
  });

  it('re-checks caller authorization after the ledger write and before final delivery', async () => {
    const runId = 'run_q2_version_auth_recheck';
    const { store } = await createVersionRun(runId);
    const v2 = await writePublishedSnapshot('export.csv', 'row,version\n1,V2\n');
    await appendMessage(agentFinal('msg-q2-version-auth-recheck-a', runId, 'agent-a', 'turn-agent-a-1', '', {
      produced: [v2.path],
    }));
    await store.recordRunActorTerminal(UID, CID, runId, 'agent-a', {
      terminal: 'done', messages: 1, artifacts: [],
    });
    const { readRelayFacts } = await import('../../../../src/main/features/group_chat/group-relay');
    let checks = 0;
    const denied = await readRelayFacts({
      userId: UID,
      cid: CID,
      runId,
      actorId: 'agent-b',
      messageId: TRIGGER_ID,
      access: {
        memberIds: ['agent-a', 'agent-b'],
        assertCurrent: () => {
          checks += 1;
          if (checks > 1) throw new Error('authorization revoked after write');
        },
      },
    });
    // One proof before the durable write, one again before the model can see
    // the relay text. The second proof revoked the delivery.
    expect(checks).toBe(2);
    expect(denied).toEqual({ blocked: 'unverified' });
    const after = await store.readRun(UID, CID, runId);
    expect(after?.dependency_versions?.consumptions).toHaveLength(1);
  });
});
