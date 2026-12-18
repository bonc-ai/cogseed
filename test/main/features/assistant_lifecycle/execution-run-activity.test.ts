/** Strict activity observes durable owners, never repairs or reads transcript bodies. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'node:fs';
import fsp from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import * as os from 'node:os';
import * as path from 'node:path';
let root: string, previous: string | undefined;
const uid = 'execution-activity-user', agent = 'execution-activity-agent', cid = 'execution-activity-cid';
beforeEach(() => { previous = process.env.COGSEED_WORKSPACE_ROOT; root = fs.mkdtempSync(path.join(os.tmpdir(), 'execution-activity-')); process.env.COGSEED_WORKSPACE_ROOT = root; vi.resetModules(); });
afterEach(() => { vi.restoreAllMocks(); syncBuiltinESMExports(); if (previous === undefined) delete process.env.COGSEED_WORKSPACE_ROOT; else process.env.COGSEED_WORKSPACE_ROOT = previous; fs.rmSync(root, { recursive: true, force: true }); });
async function fixture() {
  const store = await import('../../../../src/main/features/group_chat/run_store');
  const run = await store.createRun({ uid, cid, submittedText: 'synthetic source', memberAgentIds: [agent], mentionAgentIds: [agent], personalBotOwnerId: agent });
  if (!run) throw new Error('fixture run not created');
  return { store, run, file: store.runFileOf(uid, cid, run.run_id) };
}
async function query(store: Record<string, any>) {
  // Assert a missing contract as semantic RED instead of an unresolved import.
  expect(store.listAssistantRunActivityStrict).toBeTypeOf('function');
  return store.listAssistantRunActivityStrict(uid, agent);
}
describe('DS04 execution strict run activity', () => {
  it('counts the actual pending owner while preserving disk bytes and excluding unrelated users', async () => {
    const { store, run, file } = await fixture();
    await store.recordRunDispatch(uid, cid, run.run_id, agent, 'activity-turn');
    await store.createRun({ uid: 'other-activity-user', cid, submittedText: 'other user', memberAgentIds: [agent], mentionAgentIds: [agent] });
    const bytes = fs.readFileSync(file), mtime = fs.statSync(file).mtimeMs;
    const layout = (await import('../../../../src/main/util/project-layout')).conversationLayout(uid, cid);
    fs.writeFileSync(layout.messageFile, 'not readable business JSONL');
    const activity = await query(store);
    expect(activity.activeTaskIds).toEqual([`run:${cid}:${run.run_id}`]);
    expect(activity.waitingTaskIds).toEqual([]);
    expect(fs.readFileSync(file)).toEqual(bytes);
    expect(fs.statSync(file).mtimeMs).toBe(mtime);
    expect(fs.readFileSync(layout.messageFile, 'utf8')).toBe('not readable business JSONL');
  });
  it('retains the original waiting obligation after the actor owner records waiting_user', async () => {
    const { store, run } = await fixture();
    await store.recordRunDispatch(uid, cid, run.run_id, agent, 'activity-turn');
    await store.recordRunActorTerminal(uid, cid, run.run_id, agent, { terminal: 'blocked', reason: 'waiting_user', messages: 0, artifacts: [] });
    const activity = await query(store);
    expect(activity.waitingTaskIds).toEqual([`run:${cid}:${run.run_id}`]);
    expect(activity.activeTaskIds).toContain(`run:${cid}:${run.run_id}`);
  });
  it.each(['malformed', 'invalid-ledger', 'directory'])('rejects actual %s run input rather than hiding it as no activity', async kind => {
    const { store, file, run } = await fixture();
    if (kind === 'directory') { fs.unlinkSync(file); fs.mkdirSync(file); }
    else fs.writeFileSync(file, kind === 'malformed' ? '{broken' : JSON.stringify({ ...run, execution_ledger: {} }));
    // Missing API is outside rejects: an AssertionError is never disk evidence.
    expect((store as any).listAssistantRunActivityStrict).toBeTypeOf('function');
    const read = vi.spyOn(fsp, 'readFile');
    const scan = vi.spyOn(fsp, 'readdir');
    // The owner imports the native ESM namespace; synchronize patched methods
    // rather than mistaking a spy on the default export for an observed read.
    syncBuiltinESMExports();
    await expect((store as any).listAssistantRunActivityStrict(uid, agent)).rejects.toMatchObject({
      code: 'E_ASSISTANT_LIFECYCLE_INVALID', path: file,
      message: expect.stringContaining(kind === 'directory' ? 'not a regular run file' : kind === 'malformed' ? 'malformed run JSON' : 'invalid run record'),
    });
    expect(scan.mock.calls.some(([location]) => String(location) === path.dirname(file))).toBe(true);
    if (kind !== 'directory') expect(read.mock.calls.filter(([location]) => String(location) === file)).toHaveLength(1);
    if (kind === 'directory') expect(fs.statSync(file).isDirectory()).toBe(true);
    else expect(fs.readFileSync(file, 'utf8')).toBe(kind === 'malformed' ? '{broken' : JSON.stringify({ ...run, execution_ledger: {} }));
  });
  it('treats only genuinely absent roots as empty and creates no storage', async () => {
    const store = await import('../../../../src/main/features/group_chat/run_store');
    expect((store as any).listAssistantRunActivityStrict).toBeTypeOf('function');
    // Import side effects (e.g. logger/runtime support folders) are already in
    // the baseline. Compare all storage before/after the reader itself; no
    // query-owned write can be hidden by only checking the user's directory.
    const snapshot = (): Array<{ path: string; kind: string; bytes?: string }> => {
      const rows: Array<{ path: string; kind: string; bytes?: string }> = [];
      const scan = (dir: string) => {
        for (const entry of fs.readdirSync(dir, { withFileTypes: true }).sort((a,b) => a.name.localeCompare(b.name))) {
          const file = path.join(dir, entry.name), relative = path.relative(root, file);
          if (entry.isDirectory()) { rows.push({ path: relative, kind: 'directory' }); scan(file); }
          else if (entry.isSymbolicLink()) rows.push({ path: relative, kind: 'symlink', bytes: fs.readlinkSync(file) });
          else rows.push({ path: relative, kind: 'file', bytes: fs.readFileSync(file).toString('hex') });
        }
      };
      scan(root); return rows;
    };
    const before = snapshot();
    expect(await query(store)).toEqual({ activeTaskIds: [], waitingTaskIds: [], recoverableTaskIds: [], unknownTaskIds: [] });
    expect(snapshot()).toEqual(before);
  });
});
