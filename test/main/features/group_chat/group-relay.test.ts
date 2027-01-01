/**
 * W02 — sequential relay and dependency blocking.
 *
 * Fixtures are synthetic same-user conversations only. They exercise the pure
 * read/decision contract of resolveGroupRelay; bus adoption (persisting a
 * blocked state and resuming a waiting attempt) is wired separately.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { createHash } from 'node:crypto';

const UID = 'w02uid';
let CID: string;
const TRIGGER_ID = 'msg-w02-trigger';
const RUN_TEXT = '先由甲生成，再由乙复核';

let root: string;
let previousRoot: string | undefined;

beforeEach(async () => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'cogseed-w02-'));
  previousRoot = process.env.COGSEED_WORKSPACE_ROOT;
  process.env.COGSEED_WORKSPACE_ROOT = root;
  vi.resetModules();
  const users = await import('../../../../src/main/features/users');
  users.activateUser(UID);
  const memberAgentIds = ['agent-a', 'agent-b', 'agent-c'];
  for (const id of memberAgentIds) {
    const dir = path.join(root, UID, 'cloud/agents', id);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'agent.json'), JSON.stringify({ agent_id: id, name: id, workflow: 'Synthetic review' }));
  }
  const { createGroup } = await import('../../../../src/main/features/group_chat/create-group');
  CID = (await createGroup(UID, { requestId: 'relay', title: 'Relay', memberAgentIds })).conversation_id;
});

afterEach(() => {
  if (previousRoot === undefined) delete process.env.COGSEED_WORKSPACE_ROOT;
  else process.env.COGSEED_WORKSPACE_ROOT = previousRoot;
  fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
});

async function appendMessage(record: Record<string, unknown>, cid = CID): Promise<void> {
  const { conversationLayout } = await import('../../../../src/main/util/project-layout');
  const { appendJsonlAtomic } = await import('../../../../src/main/storage');
  const layout = conversationLayout(UID, cid);
  fs.mkdirSync(path.dirname(layout.messageFile), { recursive: true });
  await appendJsonlAtomic(layout.messageFile, record);
}

async function loadStore() {
  return import('../../../../src/main/features/group_chat/run_store');
}

async function loadRelay() {
  return import('../../../../src/main/features/group_chat/group-relay');
}

async function writePublishedSnapshot(name: string, content: string) {
  const { publishedOutputSnapshotPath } = await import(
    '../../../../src/main/features/cogseed_backend/published-output-snapshots'
  );
  const version = createHash('sha256').update(content).digest('hex');
  const snapshot = publishedOutputSnapshotPath(UID, CID, version, name);
  expect(snapshot, 'published snapshot path').toBeTruthy();
  fs.mkdirSync(path.dirname(snapshot!), { recursive: true });
  fs.writeFileSync(snapshot!, content);
  return { path: snapshot!, version };
}

async function writeWorkflow(runId: string, steps: Array<{
  id: string;
  actorId: string;
  dependsOn?: string[];
  artifactRequired?: boolean;
}>) {
  const { collaborationPaths } = await import('../../../../src/main/features/group_chat/collaboration');
  const { writeJson } = await import('../../../../src/main/storage');
  const now = new Date().toISOString();
  await writeJson(collaborationPaths(UID, CID).activeFile, {
    version: 1, run_id: 'wfw-m1p02', context_id: 'wctx-m1p02',
  });
  await writeJson(collaborationPaths(UID, CID).runFile('wfw-m1p02'), {
    version: 1, id: 'wfw-m1p02', cid: CID, context_id: 'wctx-m1p02',
    status: 'running', phase: 'running', created_at: now, updated_at: now,
    steps: steps.map((step) => ({
      id: step.id, run_id: 'wfw-m1p02', group_chat_run_id: runId, title: step.id,
      actor_id: step.actorId, type: 'dispatch', status: 'pending',
      depends_on: step.dependsOn ?? [],
      ...(step.artifactRequired ? {
        expected_output: { kind: 'dispatch_result', required_fields: [], artifact_required: true },
      } : {}),
    })),
  });
}

/**
 * Build a direct-delivery run with the frozen mention order, persist the
 * original user request, and register one dispatched turn per native actor.
 */
async function startRun(
  members: string[] = ['agent-a', 'agent-b'],
  options: { requiresSequential?: boolean; externalIds?: string[]; personalOwnerId?: string } = {},
): Promise<string> {
  const store = await loadStore();
  const external = options.externalIds ?? [];
  const run = await store.createRun({
    uid: UID,
    cid: CID,
    submittedText: RUN_TEXT,
    memberAgentIds: members,
    mentionAgentIds: members,
    externalAgentIds: external,
    directDelivery: true,
    requiresSequential: options.requiresSequential ?? true,
    ...(options.personalOwnerId
      ? { personalBotOwnerId: options.personalOwnerId, personalBotRoot: true }
      : {}),
  });
  expect(run, 'createRun').not.toBeNull();
  const runId = run!.run_id;
  await appendMessage({
    id: TRIGGER_ID,
    ts: new Date().toISOString(),
    from: 'user',
    to: [...members],
    text: RUN_TEXT,
    run_id: runId,
  });
  for (const id of members) {
    if (external.includes(id)) continue;
    await store.recordRunDispatch(UID, CID, runId, id, `turn-${id}-1`);
  }
  return runId;
}

function actorFinal(messageId: string, runId: string, turnId: string, text: string, extra: Record<string, unknown> = {}) {
  return {
    id: messageId,
    ts: new Date().toISOString(),
    from: 'agent-a',
    to: ['user'],
    text,
    run_id: runId,
    turn_id: turnId,
    turn_end: true,
    terminal_status: 'completed',
    ...extra,
  };
}

describe('group_chat › W02 sequential relay and dependency blocking', () => {
  it('W02-01 keeps the entire V2 delivery across 300 unrelated records and page boundaries', async () => {
    const runId = await startRun();
    for (let index = 0; index < 300; index += 1) {
      await appendMessage({
        id: `noise-${index}`,
        ts: new Date().toISOString(),
        from: 'user',
        to: ['user'],
        text: `unrelated record ${index}`,
        run_id: `noise-run-${index % 5}`,
      });
    }
    const header = 'VERSION=V1:';
    const body = `${header}${'x'.repeat(1800 - header.length)}VERSION=V2`;
    expect(body.indexOf('VERSION=V2')).toBe(1800);
    await appendMessage(actorFinal('msg-w02-a-result', runId, 'turn-agent-a-1', body));
    const store = await loadStore();
    await store.recordRunActorTerminal(UID, CID, runId, 'agent-a', {
      terminal: 'done', messages: 1, artifacts: [],
    });

    const { resolveGroupRelay } = await loadRelay();
    const result = await resolveGroupRelay(UID, CID, runId, 'agent-b', TRIGGER_ID);
    expect(result.blocked).toBeUndefined();
    expect(result.text).toContain('VERSION=V2');
    expect(result.text).toContain('msg-w02-a-result');
    expect(result.text).toContain('turn-agent-a-1');
    expect((result.text || '').length).toBeGreaterThan(1800);
  });

  it('W02-02 blocks a failed prerequisite as failed and exposes no relay text', async () => {
    const runId = await startRun();
    const store = await loadStore();
    await store.recordRunActorTerminal(UID, CID, runId, 'agent-a', {
      terminal: 'failed', reason: 'model_failed',
    });
    const { resolveGroupRelay } = await loadRelay();
    const result = await resolveGroupRelay(UID, CID, runId, 'agent-b', TRIGGER_ID);
    expect(result).toEqual({ blocked: 'failed' });
  });

  it('W02-02 keeps a pending or waiting prerequisite resumable instead of blocking it terminally', async () => {
    const runId = await startRun();
    const store = await loadStore();
    const { resolveGroupRelay } = await loadRelay();
    let result = await resolveGroupRelay(UID, CID, runId, 'agent-b', TRIGGER_ID);
    expect(result).toEqual({ blocked: 'waiting', allowSilence: true });

    await store.recordRunActorTerminal(UID, CID, runId, 'agent-a', {
      terminal: 'blocked', reason: 'waiting_user',
    });
    result = await resolveGroupRelay(UID, CID, runId, 'agent-b', TRIGGER_ID);
    expect(result).toEqual({ blocked: 'waiting', allowSilence: true });
  });

  it('W02-02 treats a deleted upstream final as missing', async () => {
    const runId = await startRun();
    const store = await loadStore();
    await appendMessage(actorFinal(
      'msg-w02-a-deleted', runId, 'turn-agent-a-1', 'withdrawn delivery',
      { deleted_at: new Date().toISOString() },
    ));
    await store.recordRunActorTerminal(UID, CID, runId, 'agent-a', {
      terminal: 'done', messages: 1, artifacts: [],
    });
    const { resolveGroupRelay } = await loadRelay();
    const result = await resolveGroupRelay(UID, CID, runId, 'agent-b', TRIGGER_ID);
    expect(result.blocked).toBe('missing');
    expect(result.text).toBeUndefined();
  });

  it('W02-02 blocks a bare workspace filename (no version evidence) as unverified', async () => {
    const runId = await startRun();
    const store = await loadStore();
    const fake = path.join(root, 'report.md');
    fs.writeFileSync(fake, 'unversioned working file');
    await appendMessage(actorFinal(
      'msg-w02-a-bare-file', runId, 'turn-agent-a-1', '见 report.md',
      { produced: [fake] },
    ));
    await store.recordRunActorTerminal(UID, CID, runId, 'agent-a', {
      terminal: 'done', messages: 1, artifacts: [],
    });
    const { resolveGroupRelay } = await loadRelay();
    const result = await resolveGroupRelay(UID, CID, runId, 'agent-b', TRIGGER_ID);
    expect(result.blocked).toBe('unverified');
    expect(result.text).toBeUndefined();
  });

  it('W02-02 lets a parallel discussion member continue after a peer failed', async () => {
    const runId = await startRun(['agent-a', 'agent-b'], { requiresSequential: false });
    const store = await loadStore();
    await store.recordRunActorTerminal(UID, CID, runId, 'agent-a', {
      terminal: 'failed', reason: 'model_failed',
    });
    const { resolveGroupRelay } = await loadRelay();
    const result = await resolveGroupRelay(UID, CID, runId, 'agent-b', TRIGGER_ID);
    expect(result.blocked).toBeUndefined();
  });

  it('W02-03 relays only the content-addressed published file version, never an absolute path', async () => {
    const runId = await startRun();
    const store = await loadStore();
    const { publishedOutputSnapshotPath } = await import(
      '../../../../src/main/features/cogseed_backend/published-output-snapshots'
    );
    const published = 'verified report body';
    const version = createHash('sha256').update(published).digest('hex');
    const snapshot = publishedOutputSnapshotPath(UID, CID, version, 'report.md');
    expect(snapshot).toBeTruthy();
    fs.mkdirSync(path.dirname(snapshot!), { recursive: true });
    fs.writeFileSync(snapshot!, published);
    // The same-named working file is replaced after publication. The relay
    // must still point to the immutable published version, by digest only.
    fs.writeFileSync(path.join(root, 'report.md'), 'new replacement bytes after publication');
    await appendMessage(actorFinal(
      'msg-w02-a-published', runId, 'turn-agent-a-1', '',
      { produced: [snapshot!] },
    ));
    await store.recordRunActorTerminal(UID, CID, runId, 'agent-a', {
      terminal: 'done', messages: 1, artifacts: [],
    });
    const { resolveGroupRelay } = await loadRelay();
    const result = await resolveGroupRelay(UID, CID, runId, 'agent-b', TRIGGER_ID);
    expect(result.blocked).toBeUndefined();
    expect(result.text).toContain('"name":"report.md"');
    expect(result.text).toContain(version);
    expect(result.text).toContain(published);
    expect(result.text).not.toContain(root);
    expect(result.text).not.toContain('new replacement bytes after publication');

    fs.writeFileSync(snapshot!, 'tampered after publication');
    const tampered = await resolveGroupRelay(UID, CID, runId, 'agent-b', TRIGGER_ID);
    expect(tampered.blocked).toBe('unverified');
    expect(tampered.text).toBeUndefined();
  });

  it('W02-03 refuses to guess a same-named working file version without a publish snapshot', async () => {
    const runId = await startRun();
    const store = await loadStore();
    const working = path.join(root, 'report.md');
    fs.writeFileSync(working, 'some content');
    await appendMessage(actorFinal(
      'msg-w02-a-working', runId, 'turn-agent-a-1', '',
      { produced: [working] },
    ));
    await store.recordRunActorTerminal(UID, CID, runId, 'agent-a', {
      terminal: 'done', messages: 1, artifacts: [],
    });
    const { resolveGroupRelay } = await loadRelay();
    const result = await resolveGroupRelay(UID, CID, runId, 'agent-b', TRIGGER_ID);
    expect(result.blocked).toBe('unverified');
  });

  it('W02-04 uses only the latest dispatched attempt and never revives an old receipt', async () => {
    const runId = await startRun();
    const store = await loadStore();
    await appendMessage(actorFinal('msg-w02-a-old', runId, 'turn-agent-a-1', 'OLD-ATTEMPT'));
    await store.recordRunActorTerminal(UID, CID, runId, 'agent-a', {
      terminal: 'failed', reason: 'model_failed',
    });
    const retried = await store.prepareRunRetry(UID, CID, runId, ['agent-a']);
    expect(retried?.retry_agent_ids).toEqual(['agent-a']);
    await store.recordRunDispatch(UID, CID, runId, 'agent-a', 'turn-agent-a-2');
    const { resolveGroupRelay } = await loadRelay();
    let result = await resolveGroupRelay(UID, CID, runId, 'agent-b', TRIGGER_ID);
    expect(result).toEqual({ blocked: 'waiting', allowSilence: true });
    expect(result.text).toBeUndefined();

    await appendMessage(actorFinal('msg-w02-a-new', runId, 'turn-agent-a-2', 'NEW-ATTEMPT'));
    await store.recordRunActorTerminal(UID, CID, runId, 'agent-a', {
      terminal: 'done', messages: 1, artifacts: [],
    });
    result = await resolveGroupRelay(UID, CID, runId, 'agent-b', TRIGGER_ID);
    expect(result.blocked).toBeUndefined();
    expect(result.text).toContain('NEW-ATTEMPT');
    expect(result.text).not.toContain('OLD-ATTEMPT');
  });

  it('W02-04 ignores same-named members and records from another conversation or run', async () => {
    const runId = await startRun();
    const store = await loadStore();
    await appendMessage(actorFinal('msg-w02-a-other-run', 'other-run', 'turn-agent-a-1', 'OTHER-RUN-LEAK'));
    await appendMessage(actorFinal('msg-w02-a-other-cid', runId, 'turn-agent-a-1', 'OTHER-CID-LEAK'), 'other-cid');
    await appendMessage(actorFinal('msg-w02-a-here', runId, 'turn-agent-a-1', 'THIS-GROUP-ONELYY'));
    await store.recordRunActorTerminal(UID, CID, runId, 'agent-a', {
      terminal: 'done', messages: 1, artifacts: [],
    });
    const { resolveGroupRelay } = await loadRelay();
    const result = await resolveGroupRelay(UID, CID, runId, 'agent-b', TRIGGER_ID);
    expect(result.blocked).toBeUndefined();
    expect(result.text).toContain('THIS-GROUP-ONELYY');
    expect(result.text).not.toContain('OTHER-RUN-LEAK');
    expect(result.text).not.toContain('OTHER-CID-LEAK');
  });

  it('W02-04 gives an external recipient no native member list, text or file facts', async () => {
    const runId = await startRun(['agent-a', 'ext-1', 'agent-b'], { externalIds: ['ext-1'], requiresSequential: false });
    const store = await loadStore();
    await appendMessage(actorFinal('msg-w02-a-native', runId, 'turn-agent-a-1', 'NATIVE-ONLY'));
    await store.recordRunActorTerminal(UID, CID, runId, 'agent-a', {
      terminal: 'done', messages: 1, artifacts: [],
    });
    const { resolveGroupRelay } = await loadRelay();
    const external = await resolveGroupRelay(UID, CID, runId, 'ext-1', TRIGGER_ID);
    expect(external).toEqual({});
    expect(JSON.stringify(external)).not.toContain('agent-a');

    const native = await resolveGroupRelay(UID, CID, runId, 'agent-b', TRIGGER_ID);
    expect(native.blocked).toBeUndefined();
    expect(native.text).toContain('NATIVE-ONLY');
    expect(native.text).not.toContain('ext-1');
  });

  it('blocks an unverified external dependency in a required sequence', async () => {
    const runId = await startRun(['agent-a', 'ext-1'], { externalIds: ['ext-1'] });
    const { resolveGroupRelay } = await loadRelay();
    expect((await resolveGroupRelay(UID, CID, runId, 'ext-1', TRIGGER_ID)).blocked).toBe('unverified');
  });

  it('denies a settled result after its author loses access', async () => {
    const runId = await startRun();
    await appendMessage(actorFinal('revoked', runId, 'turn-agent-a-1', 'SECRET'));
    await (await loadStore()).recordRunActorTerminal(UID, CID, runId, 'agent-a', { terminal: 'done', messages: 1, artifacts: [] });
    (await import('../../../../src/main/features/component_enabled')).setAgentEnabled(UID, 'agent-a', false);
    const { resolveGroupRelay } = await loadRelay();
    expect(await resolveGroupRelay(UID, CID, runId, 'agent-b', TRIGGER_ID)).toEqual({ blocked: 'unverified' });
  });

  it('W02 rejects more than one valid final delivery in the same turn', async () => {
    const runId = await startRun();
    const store = await loadStore();
    await appendMessage(actorFinal('msg-w02-a-first', runId, 'turn-agent-a-1', 'FIRST-FINAL'));
    await appendMessage(actorFinal('msg-w02-a-second', runId, 'turn-agent-a-1', 'SECOND-FINAL'));
    await store.recordRunActorTerminal(UID, CID, runId, 'agent-a', {
      terminal: 'done', messages: 1, artifacts: [],
    });
    const { resolveGroupRelay } = await loadRelay();
    const result = await resolveGroupRelay(UID, CID, runId, 'agent-b', TRIGGER_ID);
    expect(result.blocked).toBe('unverified');
  });

  it('W02 prefers a workflow depends_on declaration over mention order', async () => {
    const runId = await startRun(['agent-a', 'agent-b', 'agent-c'], { requiresSequential: false });
    const store = await loadStore();
    await appendMessage(actorFinal('msg-w02-a-declared', runId, 'turn-agent-a-1', 'DECLARED-SOURCE-A'));
    await store.recordRunActorTerminal(UID, CID, runId, 'agent-a', {
      terminal: 'done', messages: 1, artifacts: [],
    });
    await appendMessage(actorFinal('msg-w02-b-declared', runId, 'turn-agent-b-1', 'UNRELATED-B'));
    await store.recordRunActorTerminal(UID, CID, runId, 'agent-b', {
      terminal: 'done', messages: 1, artifacts: [],
    });
    const { collaborationPaths } = await import('../../../../src/main/features/group_chat/collaboration');
    const { writeJson } = await import('../../../../src/main/storage');
    const now = new Date().toISOString();
    await writeJson(collaborationPaths(UID, CID).activeFile, {
      version: 1, run_id: 'wfw02', context_id: 'wctx02',
    });
    await writeJson(collaborationPaths(UID, CID).runFile('wfw02'), {
      version: 1, id: 'wfw02', cid: CID, context_id: 'wctx02',
      status: 'running', phase: 'running', created_at: now, updated_at: now,
      steps: [
        { id: 'wstep-a', run_id: 'wfw02', group_chat_run_id: runId, title: 'a', actor_id: 'agent-a', type: 'dispatch', status: 'completed', depends_on: [] },
        { id: 'wstep-b', run_id: 'wfw02', group_chat_run_id: runId, title: 'b', actor_id: 'agent-b', type: 'dispatch', status: 'completed', depends_on: [] },
        { id: 'wstep-c', run_id: 'wfw02', group_chat_run_id: runId, title: 'c', actor_id: 'agent-c', type: 'dispatch', status: 'pending', depends_on: ['wstep-a'] },
      ],
    });
    const { resolveGroupRelay } = await loadRelay();
    const result = await resolveGroupRelay(UID, CID, runId, 'agent-c', TRIGGER_ID);
    expect(result.blocked).toBeUndefined();
    expect(result.text).toContain('DECLARED-SOURCE-A');
    expect(result.text).not.toContain('UNRELATED-B');
  });

  it('W02 reports missing when the triggering request message cannot be found in this run', async () => {
    const runId = await startRun();
    const store = await loadStore();
    await appendMessage(actorFinal('msg-w02-a-lost-trigger', runId, 'turn-agent-a-1', 'RESULT'));
    await store.recordRunActorTerminal(UID, CID, runId, 'agent-a', {
      terminal: 'done', messages: 1, artifacts: [],
    });
    const { resolveGroupRelay } = await loadRelay();
    const result = await resolveGroupRelay(UID, CID, runId, 'agent-b', 'msg-does-not-exist');
    expect(result.blocked).toBe('missing');
  });

  it('W02-03 reads the fixed CSV V2 snapshot and ignores the same-name V3 working file', async () => {
    const runId = await startRun();
    const store = await loadStore();
    const v2 = 'row,version\n1,V2-CSV-ONLY\n';
    const v3 = 'row,version\n1,V3-REPLACEMENT\n';
    const snapshot = await writePublishedSnapshot('report.csv', v2);
    await writePublishedSnapshot('report.csv', v3);
    fs.writeFileSync(path.join(root, 'report.csv'), v3);
    await appendMessage(actorFinal(
      'msg-w02-csv-v2', runId, 'turn-agent-a-1', '', { produced: [snapshot.path] },
    ));
    await store.recordRunActorTerminal(UID, CID, runId, 'agent-a', {
      terminal: 'done', messages: 1, artifacts: [],
    });
    const { resolveGroupRelay } = await loadRelay();
    const result = await resolveGroupRelay(UID, CID, runId, 'agent-b', TRIGGER_ID);
    expect(result.blocked).toBeUndefined();
    expect(result.text).toContain('V2-CSV-ONLY');
    expect(result.text).not.toContain('V3-REPLACEMENT');
    expect(result.text).toContain(snapshot.version);
    expect(result.text).toContain(`"read":{"sha256":"${snapshot.version}"`);
    expect(result.text).toContain('"complete":true');
    expect(result.text).not.toContain(root);
    expect(result.deliveries?.[0]?.files?.[0]).toMatchObject({
      name: 'report.csv',
      version: snapshot.version,
      read: { sha256: snapshot.version, complete: true },
    });
  });

  it('W02-03 reads a fixed common-code snapshot as text and never executes it', async () => {
    const runId = await startRun();
    const store = await loadStore();
    const v2 = 'export function buildMarker() {\n  return "CODE-V2-ONLY";\n}\n';
    const snapshot = await writePublishedSnapshot('pipeline.ts', v2);
    fs.writeFileSync(path.join(root, 'pipeline.ts'), 'export function buildMarker() { return "CODE-V3-REPLACEMENT"; }\n');
    await appendMessage(actorFinal(
      'msg-w02-code-v2', runId, 'turn-agent-a-1', '', { produced: [snapshot.path] },
    ));
    await store.recordRunActorTerminal(UID, CID, runId, 'agent-a', {
      terminal: 'done', messages: 1, artifacts: [],
    });
    const { resolveGroupRelay } = await loadRelay();
    const result = await resolveGroupRelay(UID, CID, runId, 'agent-b', TRIGGER_ID);
    expect(result.blocked).toBeUndefined();
    expect(result.text).toContain('CODE-V2-ONLY');
    expect(result.text).not.toContain('CODE-V3-REPLACEMENT');
    expect(result.text).toContain('"name":"pipeline.ts"');
  });

  it('W02-03 blocks a snapshot whose version directory does not match its bytes', async () => {
    const runId = await startRun();
    const store = await loadStore();
    const { publishedOutputSnapshotPath } = await import(
      '../../../../src/main/features/cogseed_backend/published-output-snapshots'
    );
    const claimedVersion = createHash('sha256').update('a different version').digest('hex');
    const wrong = publishedOutputSnapshotPath(UID, CID, claimedVersion, 'report.csv');
    expect(wrong).toBeTruthy();
    fs.mkdirSync(path.dirname(wrong!), { recursive: true });
    fs.writeFileSync(wrong!, 'row,version\n1,V2-BYTES-UNDER-V3-NAME\n');
    await appendMessage(actorFinal(
      'msg-w02-wrong-version', runId, 'turn-agent-a-1', '已完成', { produced: [wrong!] },
    ));
    await store.recordRunActorTerminal(UID, CID, runId, 'agent-a', {
      terminal: 'done', messages: 1, artifacts: [],
    });
    const { resolveGroupRelay } = await loadRelay();
    expect(await resolveGroupRelay(UID, CID, runId, 'agent-b', TRIGGER_ID))
      .toEqual({ blocked: 'unverified' });
  });

  it('W02-03 accepts a 32,000-byte text snapshot exactly and blocks 32,001 bytes as unreadable', async () => {
    const exact = `${'数'.repeat(10_666)}ab`;
    expect(Buffer.byteLength(exact, 'utf8')).toBe(32_000);
    const exactRun = await startRun();
    const exactStore = await loadStore();
    const exactSnapshot = await writePublishedSnapshot('limit.txt', exact);
    await appendMessage(actorFinal(
      'msg-w02-exact-limit', exactRun, 'turn-agent-a-1', '', { produced: [exactSnapshot.path] },
    ));
    await exactStore.recordRunActorTerminal(UID, CID, exactRun, 'agent-a', {
      terminal: 'done', messages: 1, artifacts: [],
    });
    const { resolveGroupRelay } = await loadRelay();
    const accepted = await resolveGroupRelay(UID, CID, exactRun, 'agent-b', TRIGGER_ID);
    expect(accepted.blocked).toBeUndefined();
    expect(accepted.text).toContain(exact);

    const { createGroup } = await import('../../../../src/main/features/group_chat/create-group');
    CID = (await createGroup(UID, {
      requestId: 'relay-limit-over', title: 'Relay over limit', memberAgentIds: ['agent-a', 'agent-b'],
    })).conversation_id;
    const over = '数'.repeat(10_667);
    expect(Buffer.byteLength(over, 'utf8')).toBe(32_001);
    const overRun = await startRun();
    const overStore = await loadStore();
    const overSnapshot = await writePublishedSnapshot('limit.txt', over);
    await appendMessage(actorFinal(
      'msg-w02-over-limit', overRun, 'turn-agent-a-1', '已完成并已发布', { produced: [overSnapshot.path] },
    ));
    await overStore.recordRunActorTerminal(UID, CID, overRun, 'agent-a', {
      terminal: 'done', messages: 1, artifacts: [],
    });
    expect(await resolveGroupRelay(UID, CID, overRun, 'agent-b', TRIGGER_ID))
      .toEqual({ blocked: 'unreadable' });
  });

  it('W02-03 enforces the whole-relay JSON cap across multiple inlined snapshots', async () => {
    const runId = await startRun();
    const store = await loadStore();
    const first = await writePublishedSnapshot('part-a.txt', 'a'.repeat(32_000));
    const second = await writePublishedSnapshot('part-b.txt', 'b'.repeat(32_000));
    await appendMessage(actorFinal(
      'msg-w02-total-cap', runId, 'turn-agent-a-1', '', { produced: [first.path, second.path] },
    ));
    await store.recordRunActorTerminal(UID, CID, runId, 'agent-a', {
      terminal: 'done', messages: 1, artifacts: [],
    });
    const { resolveGroupRelay } = await loadRelay();
    expect(await resolveGroupRelay(UID, CID, runId, 'agent-b', TRIGGER_ID))
      .toEqual({ blocked: 'unverified' });
  });

  it('W02-03 blocks when one of multiple required published snapshots is missing', async () => {
    const runId = await startRun();
    const store = await loadStore();
    const first = await writePublishedSnapshot('first.csv', 'a,V2\n');
    const second = await writePublishedSnapshot('second.csv', 'b,V2\n');
    fs.rmSync(second.path);
    await appendMessage(actorFinal(
      'msg-w02-multi-missing', runId, 'turn-agent-a-1', '', { produced: [first.path, second.path] },
    ));
    await store.recordRunActorTerminal(UID, CID, runId, 'agent-a', {
      terminal: 'done', messages: 1, artifacts: [],
    });
    const { resolveGroupRelay } = await loadRelay();
    expect(await resolveGroupRelay(UID, CID, runId, 'agent-b', TRIGGER_ID))
      .toEqual({ blocked: 'unverified' });
  });

  it('W02-03 blocks completion prose for a step declared artifact_required', async () => {
    const runId = await startRun();
    await writeWorkflow(runId, [
      { id: 'wstep-a', actorId: 'agent-a', artifactRequired: true },
      { id: 'wstep-b', actorId: 'agent-b', dependsOn: ['wstep-a'] },
    ]);
    const store = await loadStore();
    await appendMessage(actorFinal(
      'msg-w02-prose-only', runId, 'turn-agent-a-1', '已完成，文件已发布。',
    ));
    await store.recordRunActorTerminal(UID, CID, runId, 'agent-a', {
      terminal: 'done', messages: 1, artifacts: [],
    });
    const { resolveGroupRelay } = await loadRelay();
    expect(await resolveGroupRelay(UID, CID, runId, 'agent-b', TRIGGER_ID))
      .toEqual({ blocked: 'unverified' });
  });

  it('W02-03 accepts a verified readable file for an artifact_required step', async () => {
    const runId = await startRun();
    await writeWorkflow(runId, [
      { id: 'wstep-a', actorId: 'agent-a', artifactRequired: true },
      { id: 'wstep-b', actorId: 'agent-b', dependsOn: ['wstep-a'] },
    ]);
    const store = await loadStore();
    const snapshot = await writePublishedSnapshot('required.csv', 'row,version\n1,REQUIRED-V2\n');
    await appendMessage(actorFinal(
      'msg-w02-required-file', runId, 'turn-agent-a-1', '', { produced: [snapshot.path] },
    ));
    await store.recordRunActorTerminal(UID, CID, runId, 'agent-a', {
      terminal: 'done', messages: 1, artifacts: [],
    });
    const { resolveGroupRelay } = await loadRelay();
    const result = await resolveGroupRelay(UID, CID, runId, 'agent-b', TRIGGER_ID);
    expect(result.blocked).toBeUndefined();
    expect(result.text).toContain('REQUIRED-V2');
  });

  it('W02-03 requires every host-declared file name and fails closed on missing or path-like names', async () => {
    const runId = await startRun();
    await writeWorkflow(runId, [
      { id: 'wstep-a', actorId: 'agent-a' },
      { id: 'wstep-b', actorId: 'agent-b', dependsOn: ['wstep-a'] },
    ]);
    const store = await loadStore();
    const snapshot = await writePublishedSnapshot('a.csv', 'a,V2\n');
    await appendMessage(actorFinal(
      'msg-w02-named-requirement', runId, 'turn-agent-a-1', '', { produced: [snapshot.path] },
    ));
    await store.recordRunActorTerminal(UID, CID, runId, 'agent-a', {
      terminal: 'done', messages: 1, artifacts: [],
    });
    const { readRelayFacts } = await loadRelay();
    const base = {
      userId: UID, cid: CID, runId, actorId: 'agent-b', messageId: TRIGGER_ID,
      access: { memberIds: ['agent-a', 'agent-b'], assertCurrent: () => {} },
    };
    expect(await readRelayFacts({ ...base, byStep: { 'wstep-a': ['a.csv', 'b.csv'] } }))
      .toEqual({ blocked: 'unverified' });
    expect(await readRelayFacts({ ...base, byStep: { 'wstep-a': ['../a.csv'] } }))
      .toEqual({ blocked: 'unverified' });
    expect(await readRelayFacts({ ...base, byStep: { 'wstep-missing': ['a.csv'] } }))
      .toEqual({ blocked: 'unverified' });
    const present = await readRelayFacts({ ...base, byStep: { 'wstep-a': ['a.csv'] } });
    expect(present.blocked).toBeUndefined();
    expect(present.text).toContain('a,V2');
    const byActor = await readRelayFacts({ ...base, byActor: { 'agent-a': ['a.csv'] } });
    expect(byActor.blocked).toBeUndefined();
    expect(await readRelayFacts({ ...base, byActor: { 'agent-b': ['a.csv'] } }))
      .toEqual({ blocked: 'unverified' });
  });

  it('W02-03 explicitly blocks a required file format the host cannot read as text', async () => {
    const runId = await startRun();
    await writeWorkflow(runId, [
      { id: 'wstep-a', actorId: 'agent-a', artifactRequired: true },
      { id: 'wstep-b', actorId: 'agent-b', dependsOn: ['wstep-a'] },
    ]);
    const store = await loadStore();
    const snapshot = await writePublishedSnapshot('sheet.xlsx', 'not a text deliverable');
    await appendMessage(actorFinal(
      'msg-w02-unreadable-type', runId, 'turn-agent-a-1', '', { produced: [snapshot.path] },
    ));
    await store.recordRunActorTerminal(UID, CID, runId, 'agent-a', {
      terminal: 'done', messages: 1, artifacts: [],
    });
    const { resolveGroupRelay } = await loadRelay();
    expect(await resolveGroupRelay(UID, CID, runId, 'agent-b', TRIGGER_ID))
      .toEqual({ blocked: 'unreadable' });
  });

  it('W02-04 blocks a settled relay after the recipient loses access', async () => {
    const runId = await startRun();
    const store = await loadStore();
    await appendMessage(actorFinal('msg-w02-recipient-access', runId, 'turn-agent-a-1', 'AUTHORIZED-RESULT'));
    await store.recordRunActorTerminal(UID, CID, runId, 'agent-a', {
      terminal: 'done', messages: 1, artifacts: [],
    });
    const { resolveGroupRelay } = await loadRelay();
    const allowed = await resolveGroupRelay(UID, CID, runId, 'agent-b', TRIGGER_ID);
    expect(allowed.blocked).toBeUndefined();
    expect(allowed.text).toContain('AUTHORIZED-RESULT');

    (await import('../../../../src/main/features/component_enabled')).setAgentEnabled(UID, 'agent-b', false);
    const revoked = await resolveGroupRelay(UID, CID, runId, 'agent-b', TRIGGER_ID);
    expect(revoked).toEqual({ blocked: 'unverified' });
    expect(revoked.text).toBeUndefined();
  });

  it('M1-P02 reuses relay facts for a personal run only through an explicit authorized scope', async () => {
    const runId = await startRun(['agent-a', 'agent-b'], { personalOwnerId: 'agent-a' });
    const store = await loadStore();
    await appendMessage(actorFinal('msg-m1p02-personal', runId, 'turn-agent-a-1', 'PERSONAL-V2-TEXT'));
    await store.recordRunActorTerminal(UID, CID, runId, 'agent-a', {
      terminal: 'done', messages: 1, artifacts: [],
    });
    const { resolveGroupRelay, readRelayFacts } = await loadRelay();
    // A personal run without an actual host binding must stop before execution.
    expect(await resolveGroupRelay(UID, CID, runId, 'agent-b', TRIGGER_ID)).toEqual({ blocked: 'unverified' });

    const base = { userId: UID, cid: CID, runId, actorId: 'agent-b', messageId: TRIGGER_ID };
    expect(await readRelayFacts({ ...base } as any)).toEqual({ blocked: 'unverified' });
    expect(await readRelayFacts({
      ...base, access: { memberIds: [], assertCurrent: () => {} },
    })).toEqual({ blocked: 'unverified' });
    expect(await readRelayFacts({
      ...base, access: { memberIds: ['agent-b'], assertCurrent: () => {} },
    })).toEqual({ blocked: 'unverified' });
    expect(await readRelayFacts({
      ...base,
      access: { memberIds: ['agent-a', 'agent-b'], assertCurrent: () => { throw new Error('revoked'); } },
    })).toEqual({ blocked: 'unverified' });
    const allowed = await readRelayFacts({
      ...base, access: { memberIds: ['agent-a', 'agent-b'], assertCurrent: () => {} },
    });
    expect(allowed.blocked).toBeUndefined();
    expect(allowed.text).toContain('PERSONAL-V2-TEXT');
  });
});
