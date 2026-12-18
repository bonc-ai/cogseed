/** Stable host (cid, agentId) -> original task/session owners.
 * No Run, completed task, alias registry, model/worker or hand-seeded mapping.
 * Existing hyphen assistant identities remain unchanged in producer fixtures. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import childProcess from 'node:child_process';
import http from 'node:http';
import https from 'node:https';
import { syncBuiltinESMExports } from 'node:module';

const uid = 'member-source-identity-user';
let root: string, previous: string | undefined;
let forbidden: string[];
beforeEach(() => {
  previous = process.env.COGSEED_WORKSPACE_ROOT;
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'member-source-identity-'));
  process.env.COGSEED_WORKSPACE_ROOT = root;
  vi.resetModules(); forbidden = [];
  const block = (name: string) => (() => { forbidden.push(name); throw new Error('Forbidden ' + name); }) as any;
  vi.spyOn(childProcess, 'spawn').mockImplementation(block('spawn'));
  vi.spyOn(childProcess, 'execFile').mockImplementation(block('execFile'));
  vi.spyOn(http, 'request').mockImplementation(block('http'));
  vi.spyOn(https, 'request').mockImplementation(block('https'));
  vi.spyOn(globalThis, 'fetch').mockImplementation(block('fetch'));
  syncBuiltinESMExports();
});
afterEach(() => {
  vi.restoreAllMocks(); syncBuiltinESMExports();
  if (previous === undefined) delete process.env.COGSEED_WORKSPACE_ROOT; else process.env.COGSEED_WORKSPACE_ROOT = previous;
  fs.rmSync(root, { recursive: true, force: true });
});

async function createInput(conversationId: string, agentId: string, requestId: string) {
  const aliases = await import('../../../../src/main/features/cogseed_backend/actor-session-facade');
  const alias = aliases.buildCogSeedMemberCompatibilityId(conversationId, agentId);
  expect(alias).toBe(`gmember-${conversationId}-${agentId}`);
  return { requestId, task: 'Keep the exact synthetic host member identity.', conversationId, agentId,
    sessionId: alias, executionKind: 'cogseed-native' as const, allowedSkillIds: [] };
}

async function assertRealTuple(conversationId: string, agentId: string, requestId: string) {
  const tasks = await import('../../../../src/main/features/cogseed_backend/task-store');
  const sessions = await import('../../../../src/main/features/cogseed_backend/session-store');
  const aliases = await import('../../../../src/main/features/cogseed_backend/actor-session-facade');
  const paths = await import('../../../../src/main/features/cogseed_backend/paths');
  const input = await createInput(conversationId, agentId, requestId);
  // Original owner creates actual task, request claim, mapping and session.
  // A mismatch rejects here, before any assertion can hide its real cause.
  const first = await tasks.createCogSeedTask(uid, input);
  expect(first.created).toBe(true);
  expect(first.task).toMatchObject({ ownerId: uid, conversationId, agentId, status: 'created', requestId });
  const session = await sessions.readCogSeedSession(uid, first.task.sessionId);
  expect(session).toMatchObject({ ownerId: uid, sessionId: first.task.sessionId, sessionKind: 'member',
    actorId: agentId, agentId, conversationId, runtimeSessionId: first.task.runtimeSessionId });
  expect(JSON.parse(fs.readFileSync(paths.cogseedAgentSessionMappingFile(uid, conversationId, agentId), 'utf8')))
    .toMatchObject({ ownerId: uid, conversationId, agentId, sessionId: first.task.sessionId });
  expect(JSON.parse(fs.readFileSync(paths.cogseedTaskFile(uid, first.task.taskId), 'utf8')))
    .toMatchObject({ conversationId, agentId, sessionId: first.task.sessionId });
  const reused = await sessions.getOrCreateCogSeedAgentSession(uid, conversationId, agentId, 'A display label is not identity');
  expect(reused.sessionId).toBe(first.task.sessionId);
  expect(reused.runtimeSessionId).toBe(first.task.runtimeSessionId);
  const replay = await tasks.createCogSeedTask(uid, input);
  expect(replay.created).toBe(false);
  expect(replay.task.taskId).toBe(first.task.taskId);
  // Canonical member form must validate against the SAME host tuple too; no
  // format migration, last-hyphen heuristic or new session mapping is allowed.
  const canonicalAlias = aliases.buildCogSeedMemberSessionId(conversationId, agentId);
  expect(canonicalAlias).toBe(`cogseed-session-gmember-${conversationId}-${agentId}`);
  const canonical = await tasks.createCogSeedTask(uid, { ...input, requestId: requestId + '-canonical', sessionId: canonicalAlias });
  expect(canonical.task).toMatchObject({ conversationId, agentId, sessionId: first.task.sessionId,
    runtimeSessionId: first.task.runtimeSessionId, status: 'created' });
  expect(await tasks.readCogSeedTask(uid, first.task.taskId)).toMatchObject({ conversationId, agentId, sessionId: first.task.sessionId });
  expect(forbidden).toEqual([]);
}

describe('member session source identity through original owners', () => {
  it('keeps a plain actor under a hyphenated cid as the existing control', async () => {
    await assertRealTuple('cid-with-hyphen', 'owner', 'req-member-plain-control');
  });

  it('uses the exact known host tuple for a legal hyphenated assistant id', async () => {
    await assertRealTuple('cidplain', 'owner-with-hyphen', 'req-member-hyphen-actor');
  });

  it('preserves both legal hyphenated cid and assistant id in task and stable session mapping', async () => {
    await assertRealTuple('cid-with-hyphen', 'owner-with-hyphen', 'req-member-both-hyphen');
  });

  it('rejects a second owner tuple with the same alias without changing the original records', async () => {
    const tasks = await import('../../../../src/main/features/cogseed_backend/task-store');
    const sessions = await import('../../../../src/main/features/cogseed_backend/session-store');
    const paths = await import('../../../../src/main/features/cogseed_backend/paths');
    // First tuple is an existing parseable contract; the second has exactly
    // the same old alias bytes but cannot acquire that historical identity.
    const firstInput = await createInput('cid-alpha', 'beta', 'req-member-collision-first');
    const secondInput = await createInput('cid', 'alpha-beta', 'req-member-collision-second');
    expect(secondInput.sessionId).toBe(firstInput.sessionId);
    const first = await tasks.createCogSeedTask(uid, firstInput);
    expect(first.task).toMatchObject({ conversationId: 'cid-alpha', agentId: 'beta', status: 'created' });
    const originalFiles = [paths.cogseedTaskFile(uid, first.task.taskId), paths.cogseedSessionFile(uid, first.task.sessionId),
      paths.cogseedAgentSessionMappingFile(uid, 'cid-alpha', 'beta'), paths.cogseedRequestClaimFile(uid, firstInput.requestId)];
    const before = originalFiles.map(file => ({ file, bytes: fs.readFileSync(file) }));
    // The real owner must reject, not an assertion/helper or a missing API.
    await expect(tasks.createCogSeedTask(uid, secondInput)).rejects.toThrow(/CogSeed .*?(?:mismatch|conflict|ambiguous)/i);
    for (const original of before) expect(fs.readFileSync(original.file)).toEqual(original.bytes);
    expect(fs.existsSync(paths.cogseedAgentSessionMappingFile(uid, 'cid', 'alpha-beta'))).toBe(false);
    expect(fs.existsSync(paths.cogseedRequestClaimFile(uid, secondInput.requestId))).toBe(false);
    expect((await tasks.listCogSeedTasks(uid)).map(task => task.taskId)).toEqual([first.task.taskId]);
    expect((await sessions.listCogSeedSessions(uid)).map(session => session.sessionId)).toEqual([first.task.sessionId]);
    expect(await sessions.readCogSeedSession(uid, first.task.sessionId)).toMatchObject({ conversationId: 'cid-alpha', actorId: 'beta', agentId: 'beta' });
    expect(forbidden).toEqual([]);
  });
});
