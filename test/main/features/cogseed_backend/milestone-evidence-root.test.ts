/** Host evidence must survive split updates, but never a version or scope change. */
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { CogSeedTaskRecord } from '../../../../src/main/features/cogseed_backend/types';
const state = vi.hoisted(() => ({ task: null as unknown as CogSeedTaskRecord }));
vi.mock('../../../../src/main/features/cogseed_backend/task-store', () => ({
  readCogSeedTaskByRequestId: async () => state.task,
  updateCogSeedTask: async (_uid: string, _id: string, mutate: (task: CogSeedTaskRecord) => Promise<CogSeedTaskRecord>) => {
    state.task = await mutate(state.task); return state.task;
  },
}));
import { applyMilestoneEvidence, checkMilestoneFiles } from '../../../../src/main/features/cogseed_backend/milestone-evidence';
let root: string;
beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'milestone-root-'));
  state.task = { taskId: 'cogseed-task-parent', runtimeSessionId: 'mruntime-parent', workingDir: root,
    milestones: [{ id: 'm', goal: 'deliver', requiredEvidence: ['a.txt', 'b.txt'], status: 'pending' }] } as CogSeedTaskRecord;
  fs.writeFileSync(path.join(root, 'a.txt'), 'aaa'); fs.writeFileSync(path.join(root, 'b.txt'), 'bbb');
});
afterEach(() => fs.rmSync(root, { recursive: true, force: true }));
it('accumulates split receipts for exact normalized paths', async () => {
  await applyMilestoneEvidence('u', 'req', { files: [path.join(root, './a.txt')] });
  await applyMilestoneEvidence('u', 'req', { files: ['b.txt'] });
  expect(state.task.milestones![0].status).toBe('verified');
});
it('invalidates verified files after same-size replacement and requires a new receipt', async () => {
  await applyMilestoneEvidence('u', 'req', { files: ['a.txt', 'b.txt'] });
  expect(state.task.milestones![0].status).toBe('verified');
  fs.writeFileSync(path.join(root, 'a.txt'), 'new');
  await applyMilestoneEvidence('u', 'req', {});
  expect(state.task.milestones![0].status).toBe('incomplete');
  expect(state.task.milestones![0].verifiedAt).toBeUndefined();
  await applyMilestoneEvidence('u', 'req', { files: ['a.txt'] });
  expect(state.task.milestones![0].status).toBe('verified');
});
it('does not let a later receipt revalidate an earlier changed file', async () => {
  await applyMilestoneEvidence('u', 'req', { files: ['a.txt'] });
  fs.writeFileSync(path.join(root, 'a.txt'), 'new');
  await applyMilestoneEvidence('u', 'req', { files: ['b.txt'] });
  expect(state.task.milestones![0].status).not.toBe('verified');
});
it('rejects a same basename outside the required directory', async () => {
  fs.mkdirSync(path.join(root, 'other')); fs.writeFileSync(path.join(root, 'other/a.txt'), 'aaa');
  await applyMilestoneEvidence('u', 'req', { files: ['other/a.txt', 'b.txt'] });
  expect(state.task.milestones![0].status).not.toBe('verified');
});
it('does not promote an existing file or missing file without a valid current receipt', async () => {
  await applyMilestoneEvidence('u', 'req', {});
  expect(state.task.milestones![0].status).not.toBe('verified');
  fs.unlinkSync(path.join(root, 'a.txt'));
  await applyMilestoneEvidence('u', 'req', { files: ['a.txt', 'b.txt'] });
  expect(state.task.milestones![0].status).not.toBe('verified');
});
it.runIf(process.platform !== 'win32')('rejects external symlinks both in file checking and evidence application', async () => {
  fs.mkdirSync(path.join(root, 'work')); fs.symlinkSync(path.join(root, 'a.txt'), path.join(root, 'work/a.txt'));
  state.task.workingDir = path.join(root, 'work'); state.task.milestones![0].requiredEvidence = ['a.txt'];
  expect(await checkMilestoneFiles(state.task.workingDir, state.task.milestones!)).toHaveLength(1);
  await applyMilestoneEvidence('u', 'req', { files: ['a.txt'] });
  expect(state.task.milestones![0].status).not.toBe('verified');
});
it('does not reuse receipts after the working directory changes', async () => {
  await applyMilestoneEvidence('u', 'req', { files: ['a.txt', 'b.txt'] });
  fs.mkdirSync(path.join(root, 'other')); fs.writeFileSync(path.join(root, 'other/a.txt'), 'aaa');
  fs.writeFileSync(path.join(root, 'other/b.txt'), 'bbb'); state.task.workingDir = path.join(root, 'other');
  await applyMilestoneEvidence('u', 'req', {});
  expect(state.task.milestones![0].status).toBe('incomplete');
});

it('requires a completed valid structured join response and revokes a later failed receipt', async () => {
  state.task.milestones![0].requiredEvidence = ['join:cogseed-task-child'];
  const valid = { taskId: 'cogseed-task-child', status: 'completed', updatedAt: '2026-11-11T00:00:00Z',
    structured: { status: 'completed', summary: 'done', files: [], openQuestions: [] } };
  for (const invalid of [
    { ...valid, status: 'running', timedOut: true }, { ...valid, status: 'failed' },
    { ...valid, structuredError: 'invalid_shape' }, { ...valid, structured: undefined },
    { ...valid, structured: { ...valid.structured, status: 'partial' } },
    { ...valid, structured: { status: 'completed' } },
  ]) {
    await applyMilestoneEvidence('u', 'req', { joinedTasks: [invalid] } as never);
    expect(state.task.milestones![0].status).not.toBe('verified');
  }
  await applyMilestoneEvidence('u', 'req', { joinedTasks: [valid] } as never);
  expect(state.task.milestones![0].status).toBe('verified');
  await applyMilestoneEvidence('u', 'req', {});
  expect(state.task.milestones![0].status).toBe('verified');
  await applyMilestoneEvidence('u', 'req', { joinedTasks: [{ ...valid, status: 'failed' }] } as never);
  expect(state.task.milestones![0].status).toBe('incomplete');
});
