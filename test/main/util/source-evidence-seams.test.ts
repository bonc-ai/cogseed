import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

const mocks = vi.hoisted(() => ({ bash: vi.fn(), process: vi.fn() }));
vi.mock('../../../src/core-agent/src/tools/builtin', async original => ({
  ...await original<typeof import('../../../src/core-agent/src/tools/builtin')>(),
  bashTool: { name: 'bash', inputSchema: {}, execute: mocks.bash },
}));
vi.mock('node:child_process', async original => ({
  ...await original<typeof import('node:child_process')>(), spawn: vi.fn(() => ({})),
}));
vi.mock('../../../src/main/util/process-lifecycle', () => ({ observeProcess: mocks.process }));
vi.mock('../../../src/main/features/cogseed_runtime/kernel/execution-isolation', () => ({
  beginExecutionCleanup: () => ({ ready: Promise.resolve(), finish: async () => {} }),
}));
vi.mock('../../../src/main/logger', () => ({ createLogger: () => ({ debug() {}, info() {}, warn() {}, error() {} }) }));
vi.mock('../../../src/main/features/execution_log', () => ({
  generateExecutionId: () => 'source-evidence-test', appendRecord() {}, updateRecord() {},
}));

let root: string;
beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'source-evidence-'));
  vi.stubEnv('COGSEED_WORKSPACE_ROOT', root);
  mocks.bash.mockReset(); mocks.process.mockReset();
});
afterEach(() => { vi.unstubAllEnvs(); fs.rmSync(root, { recursive: true, force: true }); });

function evidence(content: string) {
  const line = content.split('\n').find(line => line.startsWith('[HOST source-evidence] '));
  expect(line, content.slice(0, 800)).toBeDefined();
  return JSON.parse(line!.slice('[HOST source-evidence] '.length));
}
function capture(preview: string, truncated = false) {
  return { preview, previewTruncated: truncated, fileTruncated: truncated,
    receivedBytes: Buffer.byteLength(preview), savedBytes: Buffer.byteLength(preview) };
}
const cases = [
  { command: 'gh api repos/o/r/commits', body: '[]', scope: 'default', pagination: 'not_requested', count: 0 },
  { command: "gh api 'repos/o/r/commits?sha=topic' --paginate", body: JSON.stringify(Array.from({ length: 24 }, () => ({ sha: 'a'.repeat(40) }))), scope: 'explicit', pagination: 'requested', count: 24 },
  { command: 'gh api repos/o/r/branches --paginate', body: 'gh: Forbidden (HTTP 403)', error: true, scope: 'unknown', pagination: 'requested', count: 'unknown' },
  { command: 'gh api repos/o/r', body: 'gh: Not Found (HTTP 404)', error: true, scope: 'unknown', pagination: 'not_requested', count: 'unknown' },
  { command: 'gh api repos/o/r/commits --paginate', body: '[]', truncated: true, scope: 'default', pagination: 'requested', count: 'unknown' },
  { command: 'gh api repos/o/r/commits | jq length', body: '0', scope: 'unknown', pagination: 'unknown', count: 'unknown' },
] as const;

describe('source evidence at both production shell seams', () => {
  it.each(['none', 'existing', 'lazy'])('Core finalizes %s cwd and preserves process fields through cap', async cwd => {
    const { activateUser } = await import('../../../src/main/features/users'); activateUser('source-test');
    const { grantLocalExec } = await import('../../../src/main/features/permissions'); grantLocalExec();
    const { createLocalTools } = await import('../../../src/main/model/core-agent/local-tools');
    const { capToolResult } = await import('../../../src/main/util/tool-result-cap');
    const bash = createLocalTools({ permissionMode: 'full', beforeShellApproval: async () => null }).find(t => t.name === 'bash')!;
    for (const c of cases) {
      const streamPath = path.join(root, 'stream.txt');
      fs.writeFileSync(streamPath, c.body);
      const streamedOutput = 'truncated' in c ? { path: streamPath, size: c.body.length, sourceTruncated: true } : undefined;
      mocks.bash.mockResolvedValue({ content: c.body, ...('error' in c ? { isError: true } : {}), ...(streamedOutput ? { streamedOutput } : {}) });
      const ctx = { state: {}, ...(cwd !== 'none' ? { workingDir: cwd === 'lazy' ? path.join(root, 'lazy') : root } : {}) } as any;
      const result = await bash.execute({ command: c.command }, ctx);
      expect(result.isError).toBe('error' in c ? true : undefined);
      if (streamedOutput) expect(result.streamedOutput).toEqual(streamedOutput);
      const capped = capToolResult('bash', result, ctx, { maxInlineTokens: 30, toolResultsDir: path.join(root, 'results') });
      expect(evidence(capped.content)).toMatchObject({ referenceScope: c.scope, pagination: c.pagination, coverage: c.scope === 'unknown' ? 'unknown' : 'partial', observedCount: c.count });
      expect(capped.content).toContain(c.body.slice(0, 2));
    }
  });

  it('native annotates settled process output before its real cap, including formatter truncation notices', async () => {
    const { runRuntimeBashTool } = await import('../../../src/main/features/cogseed_runtime/kernel/tools/shell-tools');
    const ctx = { userId: 'source-test', runtimeSessionId: 'mruntime-source', workspaceRoot: root,
      pcDir: process.cwd(), allowedRoots: [root], writableRoots: [root], beforeAction: async () => undefined,
      toolPolicy: { fileRead: 'explicit_roots', fileWrite: 'explicit_writable_roots', shell: 'allow_with_confirmation', network: 'none' },
      actionApproval: { request: async () => ({ approved: true, requestId: 'test' }), record: async () => {} },
    } as any;
    for (const c of cases) {
      mocks.process.mockResolvedValue({ reason: 'exit', cleanup: 'confirmed', exitCode: 'error' in c ? 1 : 0,
        stdout: capture('error' in c ? '' : c.body, 'truncated' in c), stderr: capture('error' in c ? c.body : '') });
      const result = await runRuntimeBashTool({ command: c.command }, ctx, { userId: ctx.userId, runtimeSessionId: ctx.runtimeSessionId, maxInlineTokens: 30 });
      expect(result.isError).toBe('error' in c ? true : undefined);
      expect(evidence(result.content)).toMatchObject({ referenceScope: c.scope, pagination: c.pagination, coverage: c.scope === 'unknown' ? 'unknown' : 'partial', observedCount: c.count });
      if ('truncated' in c) expect(result.content).toContain('truncated');
    }
  });
});

it('delivers static source rules in shared and native prompts (delivery only)', async () => {
  const shared = fs.readFileSync(path.join(process.cwd(), 'src/main/prompts/chat_shared_rules.md'), 'utf8');
  const { buildRuntimeSystemPrompt } = await import('../../../src/main/features/cogseed_runtime/kernel/prompt-assembler');
  for (const text of [shared, buildRuntimeSystemPrompt()]) {
    expect(text).toContain('repo + full SHA');
    expect(text).toContain('gh api');
    expect(text).toContain('git clone');
    expect(text).toContain('payload.ref_type');
    expect(text).toContain('attempted/succeeded/failed');
    expect(text).toContain('404');
  }
});
