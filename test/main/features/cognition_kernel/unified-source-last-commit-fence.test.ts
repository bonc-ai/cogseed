/** Unified cognition main-file last-commit fence, storage contract only.
 * Original recall update -> persistCognitionSource -> document batch -> kernel
 * fsynced tmp + atomic rename. Synthetic compatibility candidate metadata tests
 * storage, not source admission/approval. No storage owner is mocked successful.
 * The synchronous kernel cannot await a test gate: pause at the real tmp fsync
 * return boundary, invalidate supplied currentness, then resume its own rename.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { syncBuiltinESMExports } from 'node:module';

vi.mock('../../../../src/main/logger', () => ({ createLogger: () => ({ debug() {}, info() {}, warn() {}, error() {} }) }));
let root: string, previous: string | undefined;
const uid = 'unified-last-commit-user', id = 'candidate-storage-fence';
beforeEach(() => {
  vi.resetModules();
  previous = process.env.COGSEED_WORKSPACE_ROOT;
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'unified-last-commit-'));
  process.env.COGSEED_WORKSPACE_ROOT = root;
});
afterEach(() => {
  vi.restoreAllMocks(); syncBuiltinESMExports();
  if (previous === undefined) delete process.env.COGSEED_WORKSPACE_ROOT;
  else process.env.COGSEED_WORKSPACE_ROOT = previous;
  fs.rmSync(root, { recursive: true, force: true });
});

async function observeUnifiedCommit(mode: 'current' | 'false' | 'throw') {
  const bridge = await import('../../../../src/main/features/cognition_bridge');
  const kernel = await import('../../../../src/main/features/cognition_kernel/store');
  const recall = await import('../../../../src/main/features/cognition/store');
  const paths = await import('../../../../src/main/features/cognition/paths');
  const at = '2026-12-03T00:00:00.000Z';
  await bridge.replaceCognitionSources(uid, { mode: 'unified', revision: 1,
    records: { 'ability-assets': {}, candidates: {} }, po: { groups: [], trash: [] },
    pendingProjection: false, migratedAt: at });
  const main = kernel.cognitionStorePath(uid);
  const legacy = paths.recallJsonRecordPath(uid, 'candidates', id);
  const beforeBytes = fs.readFileSync(main);
  const beforeDoc = structuredClone(kernel.loadCognitionStoreSync(uid));
  expect(beforeDoc.compatibility).toMatchObject({ mode: 'unified', records: { candidates: {} } });
  expect(fs.existsSync(legacy), 'SETUP: no legacy candidate may authorize the test').toBe(false);
  const record = { schemaVersion: 2, ownerId: uid, id,
    fixtureLabel: 'Synthetic unified STORAGE metadata; not approved candidate content' };
  let current = true, callbackCalls = 0;
  const isCurrent = () => {
    callbackCalls++;
    if (!current && mode === 'throw') throw new Error('original source fence changed at final unified commit');
    return current;
  };
  // Native wrappers call the actual filesystem. They identify ONLY the real
  // cognition main-file tmp descriptor, after the original producer serialized
  // and fsynced it. No fake successful writer, mocked persist or kernel edit.
  const opened = new Map<number, string>();
  const nativeOpen = fs.openSync.bind(fs), nativeFsync = fs.fsyncSync.bind(fs), nativeRename = fs.renameSync.bind(fs);
  let boundary: { file: string; originalMain: Buffer; draft: any } | undefined;
  let renameAfterInvalidation = 0;
  vi.spyOn(fs, 'openSync').mockImplementation(((...args: any[]) => {
    const fd = (nativeOpen as any)(...args);
    const file = String(args[0]);
    if (file.startsWith(main + '.tmp-')) opened.set(fd, file);
    return fd;
  }) as typeof fs.openSync);
  vi.spyOn(fs, 'fsyncSync').mockImplementation(fd => {
    nativeFsync(fd);
    const tmp = opened.get(fd);
    if (!boundary && tmp) {
      boundary = { file: tmp, originalMain: fs.readFileSync(main), draft: JSON.parse(fs.readFileSync(tmp, 'utf8')) };
      if (mode !== 'current') current = false;
      // Return to the ORIGINAL sync kernel. Its next commit step must validate
      // the SAME supplied callback before replacing cognition-store.json.
    }
  });
  vi.spyOn(fs, 'renameSync').mockImplementation(((from: fs.PathLike, to: fs.PathLike) => {
    if (String(to) === main && !current) renameAfterInvalidation++;
    return nativeRename(from, to);
  }) as typeof fs.renameSync);
  syncBuiltinESMExports();
  let result: unknown, error: unknown;
  try {
    result = await recall.updateRecallJsonRecord(uid, 'candidates', id, () => record, { isCurrent });
  } catch (caught) { error = caught; }
  // Assertions after the original operation, so a hook assertion cannot be
  // mistaken for the owner refusing a stale source.
  expect(boundary, 'SETUP: original unified main-file temporary write did not reach its fsync boundary').toBeDefined();
  expect(boundary!.originalMain, 'SETUP: invalidation must precede the authoritative rename').toEqual(beforeBytes);
  expect(boundary!.draft.compatibility).toMatchObject({ mode: 'unified', records: { candidates: { [id]: record } } });
  return { main, legacy, beforeBytes, beforeDoc, record, result, error, callbackCalls,
    renameAfterInvalidation, kernel, recall, tmp: boundary!.file };
}

describe('unified source final commit currentness', () => {
  it('commits through the actual unified owner while the supplied synchronous fence stays current', async () => {
    const f = await observeUnifiedCommit('current');
    expect(f.error).toBeUndefined();
    expect(f.result).toEqual(f.record);
    expect(JSON.parse(fs.readFileSync(f.main, 'utf8')).compatibility.records.candidates[id]).toEqual(f.record);
    expect((await f.recall.readRecallJsonRecord(uid, 'candidates', id))).toEqual(f.record);
    expect(f.renameAfterInvalidation).toBe(0);
  });

  it.each(['false', 'throw'] as const)(
    'refuses the late unified main-file rename when the supplied original fence becomes %s after tmp fsync', async mode => {
      const f = await observeUnifiedCommit(mode);
      const diagnostic = JSON.stringify({ mode, returned: f.result !== undefined,
        error: f.error instanceof Error ? f.error.message : f.error,
        callbackCalls: f.callbackCalls, lateRenames: f.renameAfterInvalidation });
      expect(f.error, diagnostic).toBeInstanceOf(Error);
      expect((f.error as Error).message, diagnostic).toMatch(/source|current|fence|changed/i);
      expect(f.result, diagnostic).toBeUndefined();
      expect(f.callbackCalls, 'the original supplied callback must reach the unified commit owner').toBeGreaterThan(0);
      expect(f.renameAfterInvalidation, 'no authoritative main-file rename may happen after revocation').toBe(0);
      expect(fs.readFileSync(f.main), 'original main bytes must not be committed late').toEqual(f.beforeBytes);
      expect(f.kernel.loadCognitionStoreSync(uid), 'no late shared-store/cache mutation').toEqual(f.beforeDoc);
      expect(await f.recall.readRecallJsonRecord(uid, 'candidates', id)).toBeUndefined();
      expect(fs.existsSync(f.legacy), 'unified refusal must not fall back to legacy candidate write').toBe(false);
      expect(fs.existsSync(f.tmp), 'refused atomic draft must be cleaned up by its original owner').toBe(false);
    });
});
