import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

vi.mock('../../../src/main/logger', () => ({
  createLogger: () => ({ debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }),
}));
vi.mock('node:fs', async importOriginal => {
  const actual = await importOriginal<typeof import('node:fs')>();
  return { ...actual, readdirSync: vi.fn(actual.readdirSync) };
});

const LOOP = 'for f in *.md; do echo "== $f =="; cat "$f"; done';
const quote = (value: string) => `'${value.replace(/'/g, "'\\''")}'`;
let tmpDir: string;
let workspace: string;
let previousRoot: string | undefined;

beforeEach(async () => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cogseed-bash-guidance-'));
  workspace = path.join(tmpDir, 'workspace');
  fs.mkdirSync(workspace);
  previousRoot = process.env.COGSEED_WORKSPACE_ROOT;
  process.env.COGSEED_WORKSPACE_ROOT = tmpDir;
  vi.resetModules();
  const users = await import('../../../src/main/features/users');
  users.activateUser('u-bash-guidance');
  const permissions = await import('../../../src/main/features/permissions');
  permissions.setLocalExecMode('workspace_approval');
  const ws = await import('../../../src/main/features/user_workspace');
  expect(ws.setWorkspacePath('u-bash-guidance', workspace).ok).toBe(true);
});

afterEach(() => {
  if (previousRoot === undefined) delete process.env.COGSEED_WORKSPACE_ROOT;
  else process.env.COGSEED_WORKSPACE_ROOT = previousRoot;
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

async function hostBash(hostPlatform?: NodeJS.Platform) {
  const { createLocalTools } = await import('../../../src/main/model/core-agent/local-tools');
  const bash = createLocalTools({ userId: 'u-bash-guidance', hostPlatform }).find(tool => tool.name === 'bash')!;
  return (command: string, cwd = workspace) => bash.execute(
    { command, timeoutMs: 5000 }, { workingDir: cwd, state: {} } as any,
  );
}

function mdFixture(dir: string) {
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'a.md'), 'FIRST-MARKDOWN\n');
  fs.writeFileSync(path.join(dir, 'b space.md'), 'SECOND-MARKDOWN\n');
  fs.writeFileSync(path.join(dir, '.hidden.md'), 'HIDDEN-MARKDOWN\n');
  fs.writeFileSync(path.join(dir, 'other.txt'), 'NON-MARKDOWN\n');
  fs.mkdirSync(path.join(dir, 'nested'));
  fs.writeFileSync(path.join(dir, 'nested', 'deep.md'), 'NESTED-MARKDOWN\n');
}

describe.skipIf(process.platform === 'win32')('COGSEED-689.5 host bash read guidance', () => {
  it.each(['literal cd', 'literal cwd', 'symlink cd', 'symlink cwd'])(
    'does not enumerate an unapproved sensitive base for guidance: %s', async kind => {
      const sensitive = path.join(workspace, '.ssh');
      mdFixture(sensitive);
      const alias = path.join(workspace, 'innocent-alias');
      fs.symlinkSync(sensitive, alias);
      const base = kind.startsWith('symlink') ? alias : sensitive;
      const run = await hostBash();
      const permissions = await import('../../../src/main/model/core-agent/bash-permissions');
      const readdir = vi.mocked(fs.readdirSync);
      readdir.mockClear();
      const probes = () => readdir.mock.calls.filter(([target]) => [base, sensitive].includes(String(target)));
      const prompts: number[] = [];
      permissions._setBroadcastForTest((_channel, info: any) => {
        prompts.push(probes().length);
        permissions.respond(info.request_id, 'deny');
      });
      try {
        const useCwd = kind.endsWith('cwd');
        const result = await run(useCwd ? LOOP : `cd ${quote(base)} && ${LOOP}`, useCwd ? base : workspace);
        expect(result.isError).toBe(true);
        expect(result.content).toMatch(/E_BASH_DYNAMIC_PATH_UNSUPPORTED|E_SENSITIVE_PATH_DENIED/);
        expect(probes(), 'guidance must not list a sensitive directory before approval').toHaveLength(0);
        expect(result.content).not.toMatch(/^cat -- /m);
        // Only the pre-existing literal cd path gate may ask; guidance itself
        // must never add a prompt (including for a sensitive symlink target).
        expect(prompts).toEqual(kind === 'literal cd' ? [0] : []);
      } finally {
        readdir.mockClear();
        permissions._setBroadcastForTest(null);
        permissions._resetForTest();
      }
    },
  );

  it('withholds POSIX guidance for the win32 host fixture', async () => {
    mdFixture(workspace);
    const run = await hostBash('win32');
    const result = await run(LOOP);
    expect(result.isError).toBe(true);
    expect(result.content).toContain('E_BASH_DYNAMIC_PATH_UNSUPPORTED');
    expect(result.content).not.toMatch(/^cat -- /m);
  });

  it('withholds guidance when a matching md symlink targets a sensitive file inside the workspace', async () => {
    const docs = path.join(workspace, 'docs');
    const sensitive = path.join(workspace, '.ssh');
    fs.mkdirSync(docs);
    fs.mkdirSync(sensitive);
    const secret = path.join(sensitive, 'secret.md');
    fs.writeFileSync(secret, 'SENSITIVE-SYMLINK-CONTENT');
    fs.symlinkSync(secret, path.join(docs, 'alias.md'));
    const { createLocalTools } = await import('../../../src/main/model/core-agent/local-tools');
    const beforeExecute = vi.fn(async () => undefined);
    const bash = createLocalTools({ userId: 'u-bash-guidance', beforeUnverifiedAction: beforeExecute })
      .find(tool => tool.name === 'bash')!;
    const permissions = await import('../../../src/main/model/core-agent/bash-permissions');
    const prompt = vi.fn((_channel, info: any) => permissions.respond(info.request_id, 'deny'));
    permissions._setBroadcastForTest(prompt);
    try {
      const result = await bash.execute({ command: `cd ${quote(docs)} && ${LOOP}`, timeoutMs: 5000 },
        { workingDir: workspace, state: {} } as any);
      expect(result.isError).toBe(true);
      expect(result.content).toContain('E_BASH_DYNAMIC_PATH_UNSUPPORTED');
      expect(beforeExecute).not.toHaveBeenCalled();
      expect(prompt).not.toHaveBeenCalled();
      expect(result.content).not.toContain('SENSITIVE-SYMLINK-CONTENT');
      expect(result.content).not.toMatch(/^cat -- /m);
    } finally {
      permissions._setBroadcastForTest(null);
      permissions._resetForTest();
    }
  });

  it.each(['plain', 'space dir', "single'quote dir", 'same cwd', 'relative cd'])(
    'rejects the original loop and executes its concrete same-scope alternative: %s', async kind => {
      const dir = kind === 'same cwd' ? workspace : path.join(workspace, kind);
      mdFixture(dir);
      const command = kind === 'same cwd' ? LOOP
        : `cd ${kind === 'plain' ? dir : quote(kind === 'relative cd' ? `./${kind}` : dir)} && ${LOOP}`;
      const run = await hostBash();
      const rejected = await run(command);
      expect(rejected.isError).toBe(true);
      expect(rejected.content).toContain('E_BASH_DYNAMIC_PATH_UNSUPPORTED');
      const alternative = rejected.content.split('\n').find(line => line.startsWith('cat -- '));
      expect(alternative, rejected.content).toBe(`cat -- ${quote(dir)}/*.md`);
      expect(rejected.content).not.toMatch(/all.files|<dir>|<literal dir>/i);
      const read = await run(alternative!);
      expect(read.isError, read.content).toBeFalsy();
      expect(read.content).toContain('FIRST-MARKDOWN');
      expect(read.content).toContain('SECOND-MARKDOWN');
      expect(read.content).not.toMatch(/HIDDEN-MARKDOWN|NON-MARKDOWN|NESTED-MARKDOWN/);
    },
  );

  it('keeps unknown dynamic reads/writes and dangerous look-alikes rejected without a concrete rewrite', async () => {
    const run = await hostBash();
    const marker = path.join(workspace, 'must-not-run');
    for (const command of [
      'cat "$UNKNOWN_DIR/x"',
      'printf nope > "$UNKNOWN_TARGET"',
      `cd "$UNKNOWN_DIR" && ${LOOP}`,
      `cd "$(pwd)" && ${LOOP}`,
      `DIR=${quote(workspace)}; cd "$DIR" && ${LOOP}`,
      `${LOOP}; touch ${quote(marker)}`,
      LOOP.replace('cat "$f"', 'cat "$f" > "$OUTPUT"'),
      LOOP.replace('cat "$f"', 'cat "$(echo "$f")"'),
      LOOP.replace('*.md', '*.txt'),
      LOOP.replace('cat "$f"', 'cat "$f" /etc/passwd'),
    ]) {
      const result = await run(command);
      expect(result.isError, command).toBe(true);
      expect(result.content, command).toMatch(/E_BASH_DYNAMIC_PATH_UNSUPPORTED|E_BASH_READ_PATH_OUT_OF_SCOPE/);
      expect(result.content, command).not.toMatch(/^cat -- /m);
      expect(result.content, command).not.toMatch(/all.files/i);
    }
    expect(fs.existsSync(marker)).toBe(false);
  });

  it('withholds guidance for an outside base or escaping symlink, including a matching md symlink', async () => {
    const outside = path.join(tmpDir, 'outside');
    mdFixture(outside);
    fs.symlinkSync(outside, path.join(workspace, 'escape'));
    const mixed = path.join(workspace, 'mixed');
    mdFixture(mixed);
    fs.symlinkSync(path.join(outside, 'a.md'), path.join(mixed, 'escape.md'));
    const run = await hostBash();
    for (const dir of [outside, path.join(workspace, 'escape'), mixed]) {
      const result = await run(`cd ${quote(dir)} && ${LOOP}`);
      expect(result.isError).toBe(true);
      expect(result.content).not.toMatch(/^cat -- /m);
    }
    const direct = await run(`cat -- ${quote(path.join(workspace, 'escape', 'a.md'))}`);
    expect(direct.isError).toBe(true);
    expect(direct.content).toContain('E_BASH_READ_PATH_OUT_OF_SCOPE');
  });
});
