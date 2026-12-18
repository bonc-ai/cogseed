/**
 * T02d test-only contract: a host-derived PERSONAL BOT workspace replaces the
 * inherited user-default root for original core file/local tools. It keeps the
 * current cid attachment lane. No reception identity is fabricated here.
 *
 * scopedWorkspaceRoot is a proposed host-only factory option, deliberately cast
 * until production implements it. extraRoots mirrors existing runner wiring;
 * workspaceOnly alone must not leave the inherited default root in the union.
 * These are real factory/filesystem tests, not runner-wiring, shell/CLI sandbox,
 * learning-source, or skill-admission certification. Parent owns RED execution.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

vi.mock('../../../../src/main/logger', () => ({
  createLogger: () => ({ debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }),
}));

type FileFactory = typeof import('../../../../src/main/model/core-agent/file-tools').createFileTools;
type LocalFactory = typeof import('../../../../src/main/model/core-agent/local-tools').createLocalTools;
type Tool = ReturnType<FileFactory>[number];

const UID = 'u-t02d-scoped-root';
const CID = 'conv-t02d-scoped-root';
const MODES = ['workspace_approval', 'all_files_auto'] as const;
let tmp: string;
let previousContainer: string | undefined;
let previousTccGuard: string | undefined;
let defaultRoot: string;
let scopedRoot: string;
let attachmentRoot: string;

beforeEach(async () => {
  tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cogseed-t02d-root-')));
  previousContainer = process.env.COGSEED_WORKSPACE_ROOT;
  previousTccGuard = process.env.COGSEED_TCC_GUARD_FORCE;
  process.env.COGSEED_WORKSPACE_ROOT = path.join(tmp, 'container');
  delete process.env.COGSEED_TCC_GUARD_FORCE;
  vi.resetModules();
  const users = await import('../../../../src/main/features/users');
  users.activateUser(UID);

  defaultRoot = path.join(tmp, 'user-default');
  scopedRoot = path.join(tmp, 'explicit-space');
  attachmentRoot = path.join(tmp, 'container', UID, 'cloud', 'chat_attachments', CID);
  for (const root of [defaultRoot, scopedRoot, attachmentRoot]) {
    fs.mkdirSync(root, { recursive: true });
  }
  const workspace = await import('../../../../src/main/features/user_workspace');
  const selected = workspace.setWorkspacePath(UID, defaultRoot);
  if (!selected.ok) throw new Error(`setWorkspacePath failed: ${selected.error}`);
  fs.writeFileSync(path.join(defaultRoot, 'scope-probe-default.txt'), 'DEFAULT-PRIVATE-CONTENT');
  fs.writeFileSync(path.join(scopedRoot, 'scope-probe-own.txt'), 'OWN-SPACE-CONTENT');
  fs.writeFileSync(path.join(attachmentRoot, 'scope-probe-attachment.txt'), 'OWN-ATTACHMENT-CONTENT');
});

afterEach(() => {
  if (previousContainer === undefined) delete process.env.COGSEED_WORKSPACE_ROOT;
  else process.env.COGSEED_WORKSPACE_ROOT = previousContainer;
  if (previousTccGuard === undefined) delete process.env.COGSEED_TCC_GUARD_FORCE;
  else process.env.COGSEED_TCC_GUARD_FORCE = previousTccGuard;
  vi.restoreAllMocks();
  fs.rmSync(tmp, { recursive: true, force: true });
});

async function buildTools(mode: typeof MODES[number], scoped: boolean) {
  const permissions = await import('../../../../src/main/features/permissions');
  permissions.setLocalExecMode(mode);
  const { createFileTools } = await import('../../../../src/main/model/core-agent/file-tools');
  const { createLocalTools } = await import('../../../../src/main/model/core-agent/local-tools');
  const options = {
    userId: UID,
    cid: CID,
    permissionMode: 'full' as const,
    ...(scoped ? {
      scopedWorkspaceRoot: scopedRoot,
      workspaceOnly: true,
      extraRoots: [scopedRoot],
    } : {}),
  };
  return {
    files: createFileTools(options as Parameters<FileFactory>[0]),
    local: createLocalTools(options as Parameters<LocalFactory>[0]),
  };
}

function run(tools: Tool[], name: string, input: Record<string, unknown>) {
  const tool = tools.find((candidate) => candidate.name === name);
  if (!tool) throw new Error(`Missing real tool: ${name}`);
  // cwd is already the explicit space; this alone must not authorize siblings.
  const ctx = { workingDir: scopedRoot, state: {}, signal: undefined } as Parameters<Tool['execute']>[1];
  return tool.execute(input, ctx);
}

describe.each(MODES)('T02d personal scoped root (%s)', (mode) => {
  it('rejects direct read_file of a sibling user-default file', async () => {
    const { files } = await buildTools(mode, true);
    const result = await run(files, 'read_file', { path: path.join(defaultRoot, 'scope-probe-default.txt') });
    expect(result.isError).toBe(true);
    expect(result.content).toContain('E_PATH_OUT_OF_SCOPE');
    expect(result.content).not.toContain('DEFAULT-PRIVATE-CONTENT');
  });

  it('search_files omits the sibling default root while actually scanning the scoped root', async () => {
    const { files } = await buildTools(mode, true);
    const result = await run(files, 'search_files', { query: 'scope-probe' });
    expect(result.isError).toBeFalsy();
    expect(result.content).toContain(path.join(scopedRoot, 'scope-probe-own.txt'));
    expect(result.content).not.toContain('scope-probe-default.txt');
    expect(result.content).not.toContain(defaultRoot);
  });

  it('rejects write_file into the sibling default root without creating any output', async () => {
    const { local } = await buildTools(mode, true);
    const before = fs.readdirSync(defaultRoot).sort();
    const result = await run(local, 'write_file', {
      path: path.join(defaultRoot, 'blocked-write.txt'), content: 'MUST-NOT-BE-WRITTEN',
    });
    expect(result.isError).toBe(true);
    expect(result.content).toContain('E_PATH_OUT_OF_SCOPE');
    expect(fs.readdirSync(defaultRoot).sort()).toEqual(before);
    expect(fs.readFileSync(path.join(defaultRoot, 'scope-probe-default.txt'), 'utf8')).toBe('DEFAULT-PRIVATE-CONTENT');
  });

  it.each(['own root', 'own cid attachment'] as const)('keeps read/search/write working for %s', async (lane) => {
    const { files, local } = await buildTools(mode, true);
    const root = lane === 'own root' ? scopedRoot : attachmentRoot;
    const filename = lane === 'own root' ? 'scope-probe-own.txt' : 'scope-probe-attachment.txt';
    const body = lane === 'own root' ? 'OWN-SPACE-CONTENT' : 'OWN-ATTACHMENT-CONTENT';
    const read = await run(files, 'read_file', { path: path.join(root, filename) });
    expect(read.isError).toBeFalsy();
    expect(read.content).toContain(body);
    const search = await run(files, 'search_files', { query: filename });
    expect(search.isError).toBeFalsy();
    expect(search.content).toContain(path.join(root, filename));
    const target = path.join(root, 'allowed-write.txt');
    const write = await run(local, 'write_file', { path: target, content: 'KEPT-OUTPUT' });
    expect(write.isError).toBeFalsy();
    expect(fs.readFileSync(target, 'utf8')).toBe('KEPT-OUTPUT');
  });

  it('ordinary factories retain user-default read/search/write with the same scoped cwd', async () => {
    const { files, local } = await buildTools(mode, false);
    const read = await run(files, 'read_file', { path: path.join(defaultRoot, 'scope-probe-default.txt') });
    expect(read.isError).toBeFalsy();
    expect(read.content).toContain('DEFAULT-PRIVATE-CONTENT');
    const search = await run(files, 'search_files', { query: 'scope-probe-default.txt' });
    expect(search.isError).toBeFalsy();
    expect(search.content).toContain(path.join(defaultRoot, 'scope-probe-default.txt'));
    const target = path.join(defaultRoot, 'ordinary-write.txt');
    const write = await run(local, 'write_file', { path: target, content: 'ORDINARY-OUTPUT' });
    expect(write.isError).toBeFalsy();
    expect(fs.readFileSync(target, 'utf8')).toBe('ORDINARY-OUTPUT');
  });
});
