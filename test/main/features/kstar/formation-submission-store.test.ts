/** Local durable intent and real host contention; no scheduler or model. */
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { spawn } from 'node:child_process';
let root: string;
let previous: string | undefined;
beforeEach(() => {
  vi.resetModules();
  previous = process.env.COGSEED_WORKSPACE_ROOT;
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'formation-submission-'));
  process.env.COGSEED_WORKSPACE_ROOT = root;
});
afterEach(() => {
  if (previous === undefined) delete process.env.COGSEED_WORKSPACE_ROOT;
  else process.env.COGSEED_WORKSPACE_ROOT = previous;
  fs.rmSync(root, { recursive: true, force: true });
});
const uid = 'submission-user';
const binding = { referenceId: 'fref:instance-1', idempotencyKey: 'fref:instance-1', referenceHash: 'a'.repeat(64) };

it('does not overwrite a prepared binding or regress a durable accepted receipt', async () => {
  const store = await import('../../../../src/main/features/kstar/formation-submission-store');
  await store.writeFormationSubmission(uid, { ...binding, phase: 'prepared' });
  await expect(store.writeFormationSubmission(uid, { ...binding, referenceHash: 'b'.repeat(64), phase: 'prepared' })).rejects.toThrow(/conflict/);
  await store.writeFormationSubmission(uid, { ...binding, phase: 'accepted', draftId: 'draft-1' });
  await expect(store.writeFormationSubmission(uid, { ...binding, phase: 'unknown', reason: 'lost' })).rejects.toThrow(/conflict/);
  await expect(store.writeFormationSubmission(uid, { ...binding, phase: 'accepted', draftId: 'other' })).rejects.toThrow(/conflict/);
  expect(await store.readFormationSubmission(uid, binding.referenceId)).toMatchObject({ phase: 'accepted', draftId: 'draft-1' });
});

it('fails closed on corrupt intent and separates user ownership', async () => {
  const store = await import('../../../../src/main/features/kstar/formation-submission-store');
  await store.writeFormationSubmission(uid, { ...binding, phase: 'prepared' });
  const file = store.formationSubmissionPath(uid, binding.referenceId);
  fs.writeFileSync(file, '{broken');
  await expect(store.readFormationSubmission(uid, binding.referenceId)).rejects.toThrow();
  expect(await store.readFormationSubmission('other-user', binding.referenceId)).toBeNull();
});

it('refuses a live claimant and fences a released owner', async () => {
  const store = await import('../../../../src/main/features/kstar/formation-submission-store');
  const lease = await store.acquireFormationSubmissionLease(uid, binding.referenceId);
  expect(lease).not.toBeNull();
  try {
    expect(await store.acquireFormationSubmissionLease(uid, binding.referenceId)).toBeNull();
    expect(store.formationSubmissionLeasePath(uid, binding.referenceId)).toContain(`${path.sep}local${path.sep}`);
  } finally { await lease!.release(); }
  await expect(lease!.assertOwned()).rejects.toThrow();
});

function child(mode: string) {
  const processChild = spawn(process.execPath, ['--import', 'tsx', path.join(__dirname, 'fixtures/formation-submission-child.ts'), root, mode],
    { cwd: process.cwd(), env: { ...process.env, COGSEED_HUB_ENABLED: 'false' }, stdio: ['ignore', 'pipe', 'pipe'] });
  let output = '';
  let stderr = '';
  let ready!: () => void;
  const started = new Promise<void>(resolve => { ready = resolve; });
  processChild.stdout.on('data', chunk => { output += String(chunk); if (output.includes('FORMATION_READY')) ready(); });
  processChild.stderr.on('data', chunk => { stderr += String(chunk); });
  const closed = new Promise<void>((resolve, reject) => {
    processChild.once('error', reject);
    processChild.once('close', (code, signal) => {
      if (code !== 0 && signal !== 'SIGKILL') reject(new Error(stderr + output)); else resolve();
    });
  });
  const timeout = setTimeout(() => processChild.kill('SIGKILL'), 15_000);
  return { processChild, started, closed: closed.finally(() => clearTimeout(timeout)) };
}

it('allows only one trigger claimant across independent hosts and recovers a killed prepared host through lookup', async () => {
  const first = child('hold');
  try {
    await Promise.race([first.started, first.closed.then(() => { throw new Error('host exited before prepared'); })]);
    const second = child('contend');
    await second.closed;
    expect(JSON.parse(fs.readFileSync(path.join(root, 'contend.json'), 'utf8')).status).toBe('pending');
    expect(fs.readFileSync(path.join(root, 'enqueue.log'), 'utf8').trim().split('\n')).toHaveLength(1);
    first.processChild.kill('SIGKILL');
    await first.closed;
    // Simulate a second host dying while fencing dead-owner eviction. A crash
    // in lease recovery must remain recoverable without stealing a live owner.
    const reaper = child('hold-reaper');
    try {
      await Promise.race([reaper.started, reaper.closed.then(() => { throw new Error('reaper exited before ready'); })]);
      reaper.processChild.kill('SIGKILL');
      await reaper.closed;
    } finally { reaper.processChild.kill('SIGKILL'); await reaper.closed; }
    const recovery = child('recover');
    await recovery.closed;
    expect(JSON.parse(fs.readFileSync(path.join(root, 'recover.json'), 'utf8'))).toMatchObject({ status: 'draft', draftId: 'remote-draft' });
    expect(fs.readFileSync(path.join(root, 'enqueue.log'), 'utf8').trim().split('\n')).toHaveLength(1);
  } finally { first.processChild.kill('SIGKILL'); await first.closed; }
}, 25_000);
