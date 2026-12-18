/** Offline Office continuation contract: fake CLI only; real cap, JSONL,
 * owning authorization, Runtime result tools and shared result reader. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { createHash } from 'node:crypto';
import * as paths from '../../../../src/main/paths';
import { createCogSeedOfficeAdapter, resolveRuntimeOfficePath } from '../../../../src/main/features/cogseed_backend/office-adapter';
import { authorizeRuntimeHistorySources, authorizeRuntimeResultSource } from '../../../../src/main/features/cogseed_backend/result-source-authorization';
import { appendNativeSessionRecord, createNativeRuntimeSession, readNativeRuntimeSession, type NativeRuntimeTurnRecord } from '../../../../src/main/features/cogseed_runtime/kernel/session-store';
import { buildPromptCheckpoint, checkpointMatches, promptScopeHash, sourceDigest, stablePromptJson } from '../../../../src/main/features/cogseed_runtime/kernel/prompt-checkpoint';
import { promptRecordDigest } from '../../../../src/main/features/cogseed_runtime/kernel/prompt-transcript';
import { createRuntimeToolRunner } from '../../../../src/main/features/cogseed_runtime/kernel/tools/runner';
import type { RuntimeKernelRequest } from '../../../../src/main/features/cogseed_runtime/kernel/types';

const owner = vi.hoisted(() => ({ live: true, agentId: undefined as string | undefined, ownerId: 'office-fixture' }));
vi.mock('../../../../src/main/features/cogseed_backend/task-store', () => ({ readCogSeedTaskByRequestId: async () => owner.live ? { taskId: 'cogseed-task-office', task: 'fixture', sessionId: 'session', runtimeSessionId: 'mruntime-office', agentId: owner.agentId } : null }));
vi.mock('../../../../src/main/features/cogseed_backend/session-store', () => ({ readCogSeedSession: async () => ({ ownerId: owner.ownerId, lifecycleState: 'active', runtimeSessionId: 'mruntime-office', activeTaskId: 'cogseed-task-office', sessionKind: 'commander', actorRole: 'commander', actorId: 'commander' }) }));
vi.mock('../../../../src/main/features/cogseed_backend/coordinator', () => ({ readCogSeedCoordination: async () => null }));

const uid = 'office-fixture', sid = 'mruntime-office';
const marker = 'OFFICE_UNIQUE_MIDDLE_MARKER_9371';
const prefix = 'office document body\n'.repeat(2500);
const body = prefix + marker + '\n' + 'office document tail\n'.repeat(2500);
let root: string, workspace: string, req: RuntimeKernelRequest;

beforeEach(async () => {
  owner.live = true; owner.agentId = undefined; owner.ownerId = uid;
  const created = fs.mkdtempSync(path.join(os.tmpdir(), 'f1-office-'));
  // Native realpath returns a long Windows path; strip the Win32 namespace
  // prefix because Node's recursive rmSync adds it internally and a prefixed
  // 8.3 short path cannot be resolved by the system.
  root = process.platform === 'win32'
    ? fs.realpathSync.native(created).replace(/^\\\\\?\\/, '')
    : fs.realpathSync(created);
  workspace = path.join(root, 'workspace');
  fs.mkdirSync(workspace);
  fs.writeFileSync(path.join(workspace, 'large.docx'), 'synthetic Office input; fake CLI reads no document bytes');
  vi.spyOn(paths, 'cogseedRuntimeSessionFile').mockImplementation((user, session) => path.join(root, user, session + '.jsonl'));
  vi.spyOn(paths, 'cogseedRuntimeSessionToolResultsDir').mockImplementation((user, session) => path.join(root, user, session, 'results'));
  vi.spyOn(paths, 'userCognitionDir').mockReturnValue(path.join(workspace, 'private', 'cognition'));
  vi.spyOn(paths, 'userMemoryDir').mockReturnValue(path.join(workspace, 'private', 'memory'));
  vi.spyOn(paths, 'userCloudConfigDir').mockReturnValue(path.join(workspace, 'private', 'config'));
  vi.spyOn(paths, 'userCloudRoot').mockReturnValue(path.join(workspace, 'private', 'cloud'));
  req = { userId: uid, requestId: 'req-office', runtimeSessionId: sid, task: '', context: [], attachments: [],
    workingDir: workspace, readOnlyRoots: [workspace], writableRoots: [],
    toolPolicy: { fileRead: 'explicit_roots', fileWrite: 'none', shell: 'none', skillRun: 'none', network: 'none', connectors: 'none' },
    capabilities: [], executionKind: 'cogseed-native', allowedSkillIds: [], skillVersionPins: [] };
  await createNativeRuntimeSession(uid, sid, 'fixture');
});
afterEach(() => {
  vi.restoreAllMocks();
  // Windows junction removal must not be left to the recursive temp-root delete.
  // rmdir removes a junction without following its target; unlink is the POSIX
  // symlink path (rmdir on a symlink throws ENOTDIR there).
  for (const link of [path.join(workspace, 'link'), path.join(workspace, 'escape')]) {
    try { fs.rmdirSync(link); } catch { /* POSIX symlink or already gone */ }
    try { fs.unlinkSync(link); } catch { /* already gone */ }
  }
  fs.rmSync(root, { recursive: true, force: true });
});

function legacyCanonicalScopeHash(): string {
  // Frozen pre-P2 wire shape. Fixture cwd/roots were realpathed at setup;
  // this intentionally omits the new lexical identity, rather than mocking it.
  return createHash('sha256').update(stablePromptJson({
    userId: uid, runtimeSessionId: sid, readOnlyRoots: [workspace], writableRoots: [], workingDir: workspace,
    toolPolicy: req.toolPolicy, capabilities: [], allowedSkillIds: [], skillVersionPins: [], attachments: [], contextFiles: [],
  })).digest('hex');
}

async function capture(rawPath = 'large.docx', request = req, code = 0) {
  const runOfficeCli = vi.fn(async () => ({ code, stdout: body, stderr: '' }));
  const closeOfficeFile = vi.fn(async () => {});
  const adapter = createCogSeedOfficeAdapter({ officeCliAvailable: () => true, runOfficeCli, closeOfficeFile });
  const result = await adapter.run('office_read', { path: rawPath }, request);
  expect(result.persistedOutput).toBeDefined(); // Setup must really spill before testing authorization.
  const row: NativeRuntimeTurnRecord = { type: 'turn', role: 'tool', request_id: request.requestId, created_at: 'fixture',
    prompt_scope_hash: promptScopeHash(request), content: result.content, tool: { name: 'office_read', input: { path: rawPath }, result: structuredClone(result) } };
  return { row, result, ref: result.persistedOutput!.ref, runOfficeCli, closeOfficeFile, adapter };
}
function runner(request: RuntimeKernelRequest, row: NativeRuntimeTurnRecord) {
  const receipt = row.tool!.result.persistedOutput!;
  const tools = createRuntimeToolRunner({ userId: uid, requestId: request.requestId, runtimeSessionId: request.runtimeSessionId,
    allowedRoots: [...request.readOnlyRoots, ...request.writableRoots], toolPolicy: request.toolPolicy,
    authorizeResultSource: ref => authorizeRuntimeResultSource(uid, request, ref) });
  tools.beginModelStep!({ epoch: 0, evidence: [{ ref: receipt.ref, sourceVersion: receipt.sourceVersion,
    sourceStatus: receipt.sourceStatus ?? 'unknown', sourceIsError: row.tool!.result.isError === true,
    sourceUnconfirmed: row.tool!.result.execution?.outcome === 'unknown' }], restoredReads: [] });
  return tools;
}

describe('Office persisted-result source authorization', () => {
  it.each(['../large.docx', './../large.docx', 'child/../../large.docx'])('rejects scope alias collision for input=%s', async raw => {
    const realSub = path.join(workspace, 'real', 'sub');
    fs.mkdirSync(realSub, { recursive: true });
    const link = path.join(workspace, 'link'); fs.symlinkSync(realSub, link, 'junction');
    const original = { ...req, workingDir: link };
    const next = { ...req, requestId: 'req-next', workingDir: realSub };
    const oldFile = resolveRuntimeOfficePath(raw, original)!;
    const nextFile = resolveRuntimeOfficePath(raw, next)!;
    expect(oldFile).not.toBe(nextFile);
    fs.writeFileSync(oldFile, body);
    fs.writeFileSync(nextFile, 'DIFFERENT_CURRENT_OFFICE_SOURCE');
    expect(fs.realpathSync(original.workingDir)).toBe(fs.realpathSync(next.workingDir));
    expect.soft(promptScopeHash(original)).not.toBe(promptScopeHash(next));
    const runOfficeCli = vi.fn(async (args: string[]) => ({ code: 0, stdout: fs.readFileSync(args[1], 'utf8'), stderr: '' }));
    const adapter = createCogSeedOfficeAdapter({ officeCliAvailable: () => true, runOfficeCli, closeOfficeFile: async () => {} });
    const result = await adapter.run('office_read', { path: raw }, original);
    expect(result.persistedOutput).toBeDefined();
    expect(fs.readFileSync(result.persistedOutput!.path, 'utf8')).toBe(body);
    const row: NativeRuntimeTurnRecord = { type: 'turn', role: 'tool', request_id: original.requestId,
      created_at: 'fixture', prompt_scope_hash: promptScopeHash(original), content: result.content,
      tool: { name: 'office_read', input: { path: raw }, result: structuredClone(result) } };
    await appendNativeSessionRecord(uid, sid, row);
    const rawFile = paths.cogseedRuntimeSessionFile(uid, sid), before = fs.readFileSync(rawFile, 'utf8');
    // Parent segments are still legitimate under the unchanged lexical cwd;
    // source identity, rather than a path-text blacklist, is the boundary.
    expect(await authorizeRuntimeResultSource(uid, original, result.persistedOutput!.ref)).not.toBeNull();
    expect.soft(await authorizeRuntimeResultSource(uid, next, result.persistedOutput!.ref)).toBeNull();
    const read = await runner(next, row).run('tool_result_search', { ref: result.persistedOutput!.ref, query: marker });
    expect.soft(read.content).toContain('E_RESULT_SOURCE_RECHECK_REQUIRED');
    expect.soft(read.content).not.toContain(marker);
    expect(runOfficeCli).toHaveBeenCalledExactlyOnceWith(['view', oldFile, 'text'], { cwd: path.dirname(oldFile) });
    expect(fs.readFileSync(rawFile, 'utf8')).toBe(before);
  });

  it('keeps an ordinary alias cwd result readable when the lexical cwd is unchanged', async () => {
    const realSub = path.join(workspace, 'real', 'sub'); fs.mkdirSync(realSub, { recursive: true });
    fs.writeFileSync(path.join(realSub, 'large.docx'), 'synthetic fixture');
    const link = path.join(workspace, 'link'); fs.symlinkSync(realSub, link, 'junction');
    const original = { ...req, workingDir: link };
    const h = await capture('large.docx', original);
    await appendNativeSessionRecord(uid, sid, h.row);
    const next = { ...original, requestId: 'req-next' };
    expect(await authorizeRuntimeResultSource(uid, next, h.ref)).not.toBeNull();
    expect((await runner(next, h.row).run('tool_result_search', { ref: h.ref, query: marker })).content).toContain(marker);
    expect(h.runOfficeCli).toHaveBeenCalledTimes(1);
  });

  it('conservatively rejects an alias-to-real cwd switch even for a plain relative filename', async () => {
    const realSub = path.join(workspace, 'real', 'sub'); fs.mkdirSync(realSub, { recursive: true });
    fs.writeFileSync(path.join(realSub, 'large.docx'), 'synthetic fixture');
    const link = path.join(workspace, 'link'); fs.symlinkSync(realSub, link, 'junction');
    const original = { ...req, workingDir: link };
    const h = await capture('large.docx', original);
    await appendNativeSessionRecord(uid, sid, h.row);
    const next = { ...req, requestId: 'req-next', workingDir: realSub };
    expect.soft(promptScopeHash(original)).not.toBe(promptScopeHash(next));
    expect.soft(await authorizeRuntimeResultSource(uid, next, h.ref)).toBeNull();
    const read = await runner(next, h.row).run('tool_result_search', { ref: h.ref, query: marker });
    expect.soft(read.content).toContain('E_RESULT_SOURCE_RECHECK_REQUIRED');
    expect.soft(read.content).not.toContain(marker);
    expect(h.runOfficeCli).toHaveBeenCalledTimes(1);
  });

  it('keeps equivalent lexical cwd spellings readable even when the raw cwd contains parent segments', async () => {
    const realSub = path.join(workspace, 'real', 'sub'); fs.mkdirSync(realSub, { recursive: true });
    const lexicalDir = path.join(workspace, 'dir'); fs.mkdirSync(lexicalDir);
    fs.writeFileSync(path.join(lexicalDir, 'large.docx'), 'synthetic fixture');
    const link = path.join(workspace, 'link'); fs.symlinkSync(realSub, link, 'junction');
    // The owning resolver and fs.realpathSync both first normalize this cwd.
    const original = { ...req, workingDir: link + path.sep + '..' + path.sep + 'dir' };
    const next = { ...req, requestId: 'req-next', workingDir: lexicalDir };
    expect(resolveRuntimeOfficePath('large.docx', original)).toBe(resolveRuntimeOfficePath('large.docx', next));
    expect(promptScopeHash(original)).toBe(promptScopeHash(next));
    const h = await capture('large.docx', original);
    await appendNativeSessionRecord(uid, sid, h.row);
    expect(await authorizeRuntimeResultSource(uid, next, h.ref)).not.toBeNull();
    expect((await runner(next, h.row).run('tool_result_search', { ref: h.ref, query: marker })).content).toContain(marker);
    expect(h.runOfficeCli).toHaveBeenCalledTimes(1);
  });

  it('rejects a legacy canonical-only cwd hash and accepts the rebuilt lexical cwd checkpoint', async () => {
    const h = await capture();
    const legacyHash = legacyCanonicalScopeHash();
    h.row.prompt_scope_hash = legacyHash;
    await appendNativeSessionRecord(uid, sid, h.row);
    expect.soft(await authorizeRuntimeResultSource(uid, req, h.ref)).toBeNull();
    const read = await runner(req, h.row).run('tool_result_search', { ref: h.ref, query: marker });
    expect.soft(read.content).toContain('E_RESULT_SOURCE_RECHECK_REQUIRED');
    const records = [{ record: 0, role: 'tool' as const, text: h.result.content }];
    const old = buildPromptCheckpoint({ scopeHash: legacyHash, records });
    const current = { scopeHash: promptScopeHash(req), sourceDigest: sourceDigest(records) };
    expect.soft(checkpointMatches(old, current)).toBe(false);
    const rebuilt = buildPromptCheckpoint({ scopeHash: current.scopeHash, records });
    expect(checkpointMatches(rebuilt, current)).toBe(true);
    expect(h.runOfficeCli).toHaveBeenCalledTimes(1);
  });

  it.each([0, 1])('continues a same-scope relative Office result through search and chunk (CLI exit %s)', async code => {
    const h = await capture('large.docx', req, code);
    await appendNativeSessionRecord(uid, sid, h.row);
    const rawFile = paths.cogseedRuntimeSessionFile(uid, sid), before = fs.readFileSync(rawFile, 'utf8');
    const stored = fs.readFileSync(h.result.persistedOutput!.path, 'utf8');
    expect(h.result.content).not.toContain(marker);
    expect(stored).toBe(code === 0 ? body : '[E_OFFICE_READ_FAILED] ' + body);
    const version = createHash('sha256').update(stored).digest('hex');
    // Request ids are volatile; the original cwd/scope is still provable.
    const next = { ...req, requestId: 'req-next' };
    expect(promptScopeHash(next)).toBe(h.row.prompt_scope_hash);
    expect(await authorizeRuntimeResultSource(uid, next, h.ref)).toEqual({ sourceVersion: version,
      sourceStatus: 'complete', sourceIsError: code !== 0, sourceUnconfirmed: false });
    const tools = runner(next, h.row);
    const search = await tools.run('tool_result_search', { ref: h.ref, query: marker });
    const cursor = stored.indexOf(marker);
    const chunk = await tools.run('tool_result_read_chunk', { ref: h.ref, cursor, maxTokens: 256 });
    for (const read of [search, chunk]) {
      expect(read.isError).not.toBe(true);
      expect(read.content).toContain(marker);
      expect(read.retrieval).toMatchObject({ ref: h.ref, sourceVersion: version, sourceStatus: 'complete',
        sourceIsError: code !== 0, sourceUnconfirmed: false });
    }
    expect(chunk.retrieval?.covered?.start).toBe(cursor);
    expect(h.runOfficeCli).toHaveBeenCalledExactlyOnceWith(['view', path.join(workspace, 'large.docx'), 'text'], { cwd: workspace });
    expect(h.closeOfficeFile).toHaveBeenCalledExactlyOnceWith(path.join(workspace, 'large.docx'), workspace);
    expect(fs.readFileSync(rawFile, 'utf8')).toBe(before);
    expect((await readNativeRuntimeSession(uid, sid)).records[1]).toEqual(h.row);
  });

  it.each(['unknown', 'incomplete'] as const)('preserves a host %s receipt and unconfirmed/error state on continuation', async status => {
    const h = await capture();
    // Host-record fixtures for degraded producer receipts; bytes/version stay real.
    h.row.tool!.result.persistedOutput!.sourceStatus = status;
    h.row.tool!.result.isError = true;
    h.row.tool!.result.execution = { outcome: 'unknown', reasonCode: 'runtime_tool_timeout' };
    await appendNativeSessionRecord(uid, sid, h.row);
    const tools = runner(req, h.row);
    for (const read of [await tools.run('tool_result_search', { ref: h.ref, query: marker }),
      await tools.run('tool_result_read_chunk', { ref: h.ref, cursor: prefix.length, maxTokens: 256 })]) {
      expect(read.content).toContain(marker);
      expect(read.retrieval).toMatchObject({ sourceVersion: h.result.persistedOutput!.sourceVersion,
        sourceStatus: status, sourceIsError: true, sourceUnconfirmed: true });
    }
    expect(h.runOfficeCli).toHaveBeenCalledTimes(1);
  });

  it.each(['none', 'cwd', 'roots', 'missing-proof', 'missing-cwd'] as const)('denies relative continuation after %s changes without substituting a same-name source', async mode => {
    const original = mode === 'missing-cwd' ? { ...req, workingDir: undefined } : req;
    const h = await capture();
    if (mode === 'missing-proof') delete h.row.prompt_scope_hash;
    if (mode === 'missing-cwd') h.row.prompt_scope_hash = promptScopeHash(original);
    await appendNativeSessionRecord(uid, sid, h.row);
    const other = path.join(workspace, 'other'); fs.mkdirSync(other); fs.writeFileSync(path.join(other, 'large.docx'), 'replacement');
    const next = mode === 'none' ? { ...req, toolPolicy: { ...req.toolPolicy, fileRead: 'none' as const } }
      : mode === 'cwd' ? { ...req, workingDir: other }
      : mode === 'roots' ? { ...req, readOnlyRoots: [workspace, other] } : original;
    expect(await authorizeRuntimeResultSource(uid, next, h.ref)).toBeNull();
    const read = await runner(next, h.row).run('tool_result_search', { ref: h.ref, query: marker });
    expect(read.content).toContain('E_RESULT_SOURCE_RECHECK_REQUIRED');
    expect(read.content).not.toContain(marker);
    expect(h.runOfficeCli).toHaveBeenCalledTimes(1);
  });

  it('requires relative proof even under all-policy and ignores model/prose origin claims', async () => {
    const current = { ...req, toolPolicy: { ...req.toolPolicy, fileRead: 'all' as const } };
    const h = await capture('large.docx', current);
    delete h.row.prompt_scope_hash;
    h.row.content = 'origin scope ' + promptScopeHash(current);
    h.row.tool!.input.prompt_scope_hash = promptScopeHash(current);
    h.row.tool!.input.resolvedPath = path.join(workspace, 'large.docx');
    await appendNativeSessionRecord(uid, sid, h.row);
    expect(await authorizeRuntimeResultSource(uid, current, h.ref)).toBeNull();
  });

  it.each(['explicit_roots', 'all'] as const)('rechecks an absolute legacy source using current Office roots (%s)', async fileRead => {
    const h = await capture(path.join(workspace, 'large.docx'));
    delete h.row.prompt_scope_hash;
    await appendNativeSessionRecord(uid, sid, h.row);
    const current = { ...req, workingDir: root, toolPolicy: { ...req.toolPolicy, fileRead } };
    expect(await authorizeRuntimeResultSource(uid, current, h.ref)).not.toBeNull();
    expect((await runner(current, h.row).run('tool_result_search', { ref: h.ref, query: marker })).content).toContain(marker);
    for (const readOnlyRoots of [[], [path.join(root, 'other')]]) {
      expect(await authorizeRuntimeResultSource(uid, { ...current, readOnlyRoots }, h.ref)).toBeNull();
    }
  });

  it.each(['traversal', 'extension', 'protected', 'symlink'] as const)('applies owning Office path checks to %s origins, including under all-policy', async mode => {
    const current = { ...req, toolPolicy: { ...req.toolPolicy, fileRead: 'all' as const } };
    const h = await capture('large.docx', current);
    const outside = path.join(root, 'outside.docx'); fs.writeFileSync(outside, 'outside');
    const protectedFile = path.join(paths.userCognitionDir(uid), 'secret.docx');
    fs.mkdirSync(path.dirname(protectedFile), { recursive: true }); fs.writeFileSync(protectedFile, 'protected');
    const link = path.join(workspace, 'escape'); fs.symlinkSync(root, link, 'junction');
    const candidate = mode === 'traversal' ? '../outside.docx' : mode === 'extension' ? 'bad.txt'
      : mode === 'protected' ? protectedFile : path.join(link, 'outside.docx');
    // Adversarial/legacy raw row: a receipt alone cannot authorize a bad origin.
    h.row.tool!.input.path = candidate;
    await appendNativeSessionRecord(uid, sid, h.row);
    expect((await h.adapter.run('office_read', { path: candidate }, current)).isError).toBe(true);
    expect(await authorizeRuntimeResultSource(uid, current, h.ref)).toBeNull();
    expect((await runner(current, h.row).run('tool_result_read_chunk', { ref: h.ref, cursor: prefix.length })).isError).toBe(true);
    expect(h.runOfficeCli).toHaveBeenCalledTimes(1);
  });

  it.each((['legacy-hash', 'changed-current-scope'] as const).flatMap(proof =>
    (['valid', 'task', 'actor', 'owner', 'capability-scope'] as const).map(mode => ({ proof, mode }))))(
    'requires the owning gate for absolute Office history across $proof with $mode authority', async ({ proof, mode }) => {
      const h = await capture(path.join(workspace, 'large.docx'));
      if (proof === 'legacy-hash') h.row.prompt_scope_hash = legacyCanonicalScopeHash();
      await appendNativeSessionRecord(uid, sid, h.row);
      const current = { ...req, requestId: 'req-next', workingDir: proof === 'changed-current-scope' ? root : workspace };
      expect(h.row.prompt_scope_hash).not.toBe(promptScopeHash(current));
      const sources = [{ rawIndex: 0, sourceDigest: promptRecordDigest(h.row) }];
      const rawFile = paths.cogseedRuntimeSessionFile(uid, sid), before = fs.readFileSync(rawFile, 'utf8');
      // First prove that this historical source has valid current path/owner permissions.
      expect(await authorizeRuntimeHistorySources(uid, current, sources, { userId: uid })).toEqual({ allowed: [0], denied: [] });
      if (mode === 'task') owner.live = false;
      if (mode === 'actor') owner.agentId = 'other-actor';
      if (mode === 'owner') owner.ownerId = 'other-owner';
      const scope = { userId: mode === 'capability-scope' ? 'other-user' : uid };
      expect.soft(await authorizeRuntimeHistorySources(uid, current, sources, scope)).toEqual(mode === 'valid'
        ? { allowed: [0], denied: [] }
        : { allowed: [], denied: [{ rawIndex: 0, reason: 'source_unavailable' }] });
      // Ordinary ref retrieval is a separate, current-path permission contract.
      expect(await authorizeRuntimeResultSource(uid, current, h.ref, scope)).toMatchObject({
        sourceVersion: h.result.persistedOutput!.sourceVersion, sourceStatus: 'complete', sourceIsError: false, sourceUnconfirmed: false,
      });
      const read = await runner(current, h.row).run('tool_result_search', { ref: h.ref, query: marker });
      expect(read.content).toContain(marker);
      expect(h.runOfficeCli).toHaveBeenCalledTimes(1);
      expect(fs.readFileSync(rawFile, 'utf8')).toBe(before);
    });

  it.each(['task', 'actor', 'owner', 'capability-scope', 'none'] as const)('retains the same-scope history owning gate after %s revocation', async mode => {
    const h = await capture();
    await appendNativeSessionRecord(uid, sid, h.row);
    const sources = [{ rawIndex: 0, sourceDigest: promptRecordDigest(h.row) }];
    expect((await authorizeRuntimeHistorySources(uid, req, sources))?.allowed).toEqual([0]);
    let current = req;
    if (mode === 'task') owner.live = false;
    if (mode === 'actor') owner.agentId = 'other-actor';
    if (mode === 'owner') owner.ownerId = 'other-owner';
    if (mode === 'none') {
      current = { ...req, toolPolicy: { ...req.toolPolicy, fileRead: 'none' } };
      // Same-scope none row exercises the history shortcut itself.
      h.row.prompt_scope_hash = promptScopeHash(current);
      await appendNativeSessionRecord(uid, sid, h.row);
      sources[0].rawIndex = 1;
      sources[0].sourceDigest = promptRecordDigest(h.row);
    }
    const scope = mode === 'capability-scope' ? { userId: 'other-user' } : undefined;
    expect((await authorizeRuntimeHistorySources(uid, current, sources, scope))?.allowed).toEqual([]);
  });
});
