import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { FILE_SYMLINKS_SUPPORTED } from '../../../helpers/fs-capabilities';

const userId = 'checkpoint-user';
const cid = 'checkpoint-conversation';
const otherCid = 'checkpoint-other-conversation';
let root: string;
let workspace: string;
let previousRoot: string | undefined;

beforeEach(async () => {
  root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'cogseed-checkpoint-test-')));
  previousRoot = process.env.COGSEED_WORKSPACE_ROOT;
  process.env.COGSEED_WORKSPACE_ROOT = path.join(root, 'data');
  workspace = path.join(root, 'work');
  await fs.mkdir(workspace);
  vi.resetModules();
  (await import('../../../../src/main/features/users')).activateUser(userId);
  const chats = await import('../../../../src/main/features/chats');
  const group = await import('../../../../src/main/features/group_chat/state');
  for (const conversationId of [cid, otherCid]) {
    await chats.createConversation(userId, { conversationId, title: `Workspace ${conversationId}` });
    await chats.updateConversation(userId, conversationId, { personal_bot_agent_id: 'fixture-bot' });
    await group.setCodingProjectDir(userId, conversationId, workspace, { explicit: true });
  }
});

afterEach(async () => {
  vi.restoreAllMocks();
  if (previousRoot === undefined) delete process.env.COGSEED_WORKSPACE_ROOT;
  else process.env.COGSEED_WORKSPACE_ROOT = previousRoot;
  await fs.rm(root, { recursive: true, force: true });
});

it('isolates workspace checkpoint IDs and restores guarded bytes with a usable safety checkpoint', async () => {
  const checkpoints = await import('../../../../src/main/features/cogseed_backend/workspace-checkpoints');
  const report = path.join(workspace, 'report.txt');
  const temporary = path.join(workspace, 'temporary.txt');
  const credentials = path.join(workspace, '.env');
  await fs.writeFile(report, 'original report\n');
  await fs.writeFile(credentials, 'TOKEN=old-secret');
  const captured = await checkpoints.captureWorkspaceCheckpoint(userId, cid, { requestId: 'first-checkpoint' });
  await fs.writeFile(report, 'updated report\n');
  await fs.writeFile(temporary, 'intermediate\n');
  await fs.writeFile(credentials, 'TOKEN=current-secret');
  expect(await checkpoints.captureWorkspaceCheckpoint(userId, cid, { requestId: 'first-checkpoint' })).toEqual(captured);
  expect(await checkpoints.listWorkspaceCheckpoints(userId, otherCid)).toEqual([]);
  await expect(checkpoints.diffWorkspaceCheckpoints(userId, otherCid, captured.checkpointId)).rejects.toMatchObject({ code: 'E_CHECKPOINT_UNAVAILABLE' });
  const diff = await checkpoints.diffWorkspaceCheckpoints(userId, cid, captured.checkpointId);
  expect(diff.files).toMatchObject([{ path: 'report.txt', status: 'modified' }, { path: 'temporary.txt', status: 'added' }]);
  expect(diff.patch).toContain('updated report');
  expect(diff.patch).not.toContain('secret');
  await fs.writeFile(report, 'changed outside the app\n');
  await expect(checkpoints.restoreWorkspaceCheckpoint(userId, cid, captured.checkpointId, diff.currentTreeHash)).rejects.toMatchObject({ code: 'E_CHECKPOINT_CHANGED' });
  expect(await fs.readFile(report, 'utf8')).toBe('changed outside the app\n');
  const current = await checkpoints.diffWorkspaceCheckpoints(userId, cid, captured.checkpointId);
  const receipt = await checkpoints.restoreWorkspaceCheckpoint(userId, cid, captured.checkpointId, current.currentTreeHash);
  expect(receipt.safety.label).toBe('pre-revert');
  expect(await fs.readFile(report, 'utf8')).toBe('original report\n');
  await expect(fs.readFile(temporary)).rejects.toMatchObject({ code: 'ENOENT' });
  expect(await fs.readFile(credentials, 'utf8')).toBe('TOKEN=current-secret');
  const safetyDiff = await checkpoints.diffWorkspaceCheckpoints(userId, cid, receipt.safety.checkpointId);
  await checkpoints.restoreWorkspaceCheckpoint(userId, cid, receipt.safety.checkpointId, safetyDiff.currentTreeHash);
  expect(await fs.readFile(report, 'utf8')).toBe('changed outside the app\n');
  expect(await fs.readFile(temporary, 'utf8')).toBe('intermediate\n');
});

it('refuses symlinks and rejects checkpoints after rebinding the conversation workspace', async () => {
  const checkpoints = await import('../../../../src/main/features/cogseed_backend/workspace-checkpoints');
  await fs.writeFile(path.join(workspace, 'original.txt'), 'original');
  const captured = await checkpoints.captureWorkspaceCheckpoint(userId, cid);
  const outside = path.join(root, 'outside.txt');
  await fs.writeFile(outside, 'outside');
  if (FILE_SYMLINKS_SUPPORTED) {
    await fs.symlink(outside, path.join(workspace, 'link.txt'));
    await expect(checkpoints.captureWorkspaceCheckpoint(userId, cid)).rejects.toMatchObject({ code: 'E_CHECKPOINT_PATH' });
    await expect(checkpoints.diffWorkspaceCheckpoints(userId, cid, captured.checkpointId)).rejects.toMatchObject({ code: 'E_CHECKPOINT_PATH' });
  }
  const replacement = path.join(root, 'new-work');
  await fs.mkdir(replacement);
  await (await import('../../../../src/main/features/group_chat/state')).setCodingProjectDir(userId, cid, replacement, { explicit: true });
  expect(await checkpoints.listWorkspaceCheckpoints(userId, cid)).toEqual([]);
  await expect(checkpoints.diffWorkspaceCheckpoints(userId, cid, captured.checkpointId)).rejects.toMatchObject({ code: 'E_CHECKPOINT_UNAVAILABLE' });
  expect(await fs.readFile(outside, 'utf8')).toBe('outside');
});

it('blocks checkpoint writes while an admitted group runtime still owns the workspace', async () => {
  const checkpoints = await import('../../../../src/main/features/cogseed_backend/workspace-checkpoints');
  const file = path.join(workspace, 'report.txt');
  await fs.writeFile(file, 'before');
  const checkpoint = await checkpoints.captureWorkspaceCheckpoint(userId, cid);
  await fs.writeFile(file, 'now');
  const { currentTreeHash } = await checkpoints.diffWorkspaceCheckpoints(userId, cid, checkpoint.checkpointId);
  const bus = await import('../../../../src/main/features/group_chat/bus');
  const event = { uid: userId, cid, agentId: 'fixture-bot', turnId: 'live-fixture-turn', data: {} };
  await bus.appendProjectedProcessEvent({ ...event, kind: 'task.started' });
  try {
    await expect(checkpoints.captureWorkspaceCheckpoint(userId, cid)).rejects.toMatchObject({ code: 'E_CHECKPOINT_BUSY' });
    await expect(checkpoints.restoreWorkspaceCheckpoint(userId, cid, checkpoint.checkpointId, currentTreeHash)).rejects.toMatchObject({ code: 'E_CHECKPOINT_BUSY' });
    expect(await fs.readFile(file, 'utf8')).toBe('now');
  } finally {
    await bus.appendProjectedProcessEvent({ ...event, kind: 'task.cancelled' });
    await bus.dropConv(userId, cid);
  }
});

it('materializes checkpoint bytes for the exact history anchor into an empty, disjoint fork workspace', async () => {
  const checkpoints = await import('../../../../src/main/features/cogseed_backend/workspace-checkpoints');
  const { conversationLayout } = await import('../../../../src/main/util/project-layout');
  const { appendJsonlAtomic } = await import('../../../../src/main/storage');
  const msgFile = conversationLayout(userId, cid, null).messageFile;
  await appendJsonlAtomic(msgFile, { id: 'before-fork', from: 'user', to: ['fixture-bot'], text: 'before', ts: '2026-12-11T00:00:00.000Z' });
  const sourceFile = path.join(workspace, 'checkpoint.txt');
  await fs.writeFile(sourceFile, 'checkpoint content');
  const checkpoint = await checkpoints.captureWorkspaceCheckpoint(userId, cid);
  expect(checkpoint.historyAnchor).toMatchObject({ messageId: 'before-fork', frontier: { bytes: expect.any(Number), sha256: expect.any(String) } });
  await appendJsonlAtomic(msgFile, { id: 'after-fork', from: 'user', to: ['fixture-bot'], text: 'after', ts: '2026-12-11T00:01:00.000Z' });
  expect(await checkpoints.readWorkspaceCheckpoint(userId, cid, checkpoint.checkpointId)).toEqual(checkpoint);
  await fs.writeFile(sourceFile, 'original conversation has moved on');
  await expect(checkpoints.materializeWorkspaceCheckpointFork(userId, cid, checkpoint.checkpointId, otherCid)).rejects.toMatchObject({ code: 'E_CHECKPOINT_UNAVAILABLE' });
  const destination = path.join(root, 'fork-work');
  await fs.mkdir(destination);
  const state = await import('../../../../src/main/features/group_chat/state');
  await state.setCodingProjectDir(userId, otherCid, destination, { explicit: true });
  await fs.writeFile(path.join(destination, '.env'), 'untouched');
  await expect(checkpoints.materializeWorkspaceCheckpointFork(userId, cid, checkpoint.checkpointId, otherCid)).rejects.toMatchObject({ code: 'E_CHECKPOINT_CHANGED' });
  await fs.unlink(path.join(destination, '.env'));
  expect(await checkpoints.materializeWorkspaceCheckpointFork(userId, cid, checkpoint.checkpointId, otherCid)).toEqual(checkpoint);
  expect(await fs.readFile(path.join(destination, 'checkpoint.txt'), 'utf8')).toBe('checkpoint content');
  expect(await fs.readFile(sourceFile, 'utf8')).toBe('original conversation has moved on');
});

it('rejects a restore queued before an account round trip without publishing a safety checkpoint', async () => {
  const checkpoints = await import('../../../../src/main/features/cogseed_backend/workspace-checkpoints');
  const { withCogSeedConversationAdmission } = await import('../../../../src/main/features/cogseed_backend/conversation-operation-guard');
  const users = await import('../../../../src/main/features/users');
  const file = path.join(workspace, 'report.txt');
  await fs.writeFile(file, 'original');
  const saved = await checkpoints.captureWorkspaceCheckpoint(userId, cid);
  await fs.writeFile(file, 'newer');
  const diff = await checkpoints.diffWorkspaceCheckpoints(userId, cid, saved.checkpointId);
  let queued!: Promise<unknown>;
  await withCogSeedConversationAdmission(userId, cid, async () => {
    queued = checkpoints.restoreWorkspaceCheckpoint(userId, cid, saved.checkpointId, diff.currentTreeHash);
    users.activateUser('checkpoint-other-user');
    users.activateUser(userId);
  });
  await expect(queued).rejects.toThrow(/generation changed/);
  expect(await fs.readFile(file, 'utf8')).toBe('newer');
  expect(await checkpoints.listWorkspaceCheckpoints(userId, cid)).toEqual([saved]);
});
