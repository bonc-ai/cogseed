/** COGSEED-689.1: real Core runner + production host file tools, offline transport only. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { AgentRunner, LOOP_HARD, NEAR_DUP_LOOP_HARD, READ_ONLY_STREAK_HARD } from '../../../../src/core-agent/src/agent/runner';
import { Session } from '../../../../src/core-agent/src/agent/session';
import { createConfig } from '../../../../src/core-agent/src/config/loader';
import { ProviderRegistry } from '../../../../src/core-agent/src/providers/registry';
import type { CompletionParams, CompletionResult, LLMProvider } from '../../../../src/core-agent/src/providers/base';
import type { AgentTool, ToolResult } from '../../../../src/core-agent/src/tools/base';

vi.mock('../../../../src/main/logger', () => ({
  createLogger: () => ({ debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }),
}));
const uid = 'read-progress-user';
let root: string;
let previousRoot: string | undefined;
let previousGuard: string | undefined;
beforeEach(async () => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'read-progress-'));
  previousRoot = process.env.COGSEED_WORKSPACE_ROOT;
  previousGuard = process.env.COGSEED_TCC_GUARD_FORCE;
  process.env.COGSEED_WORKSPACE_ROOT = root;
  delete process.env.COGSEED_TCC_GUARD_FORCE;
  vi.resetModules();
  (await import('../../../../src/main/features/users')).activateUser(uid);
});
afterEach(() => {
  if (previousRoot === undefined) delete process.env.COGSEED_WORKSPACE_ROOT;
  else process.env.COGSEED_WORKSPACE_ROOT = previousRoot;
  if (previousGuard === undefined) delete process.env.COGSEED_TCC_GUARD_FORCE;
  else process.env.COGSEED_TCC_GUARD_FORCE = previousGuard;
  fs.rmSync(root, { recursive: true, force: true });
});
type Call = [string, Record<string, unknown>];
async function fixture() {
  const ws = path.join(root, 'workspace');
  fs.mkdirSync(ws);
  const selection = (await import('../../../../src/main/features/user_workspace')).setWorkspacePath(uid, ws);
  if (!selection.ok) throw new Error(selection.error);
  const tools = (await import('../../../../src/main/model/core-agent/file-tools')).createFileTools({ userId: uid, cid: 'progress' });
  // createFileTools supplies readers; count the actual Core builtin writer too.
  tools.push((await import('../../../../src/core-agent/src/tools/builtin')).writeFileTool);
  const source = path.join(ws, 'source.md');
  const body = '# Source\n' + 'abcdefghij\n'.repeat(600);
  fs.writeFileSync(source, body);
  const output = path.join(ws, 'summary.md');
  const write: Call = ['write_file', { path: output, content: 'Verified summary' }];
  return { ws, tools, source, body, output, write };
}
async function run(tools: AgentTool[], rounds: Call[][], policies: {
  afterToolExecute?: ConstructorParameters<typeof AgentRunner>[0]['afterToolExecute'];
  transformToolResult?: ConstructorParameters<typeof AgentRunner>[0]['transformToolResult'];
} = {}) {
  const requests: CompletionParams[] = [];
  const executed: Call[] = [];
  const raw: ToolResult[] = [];
  let step = 0;
  const provider: LLMProvider = {
    id: 'offline', name: 'Offline',
    async complete() { throw new Error('No auxiliary/model/network calls permitted'); },
    async validateAuth() { return true; },
    async *stream(params) {
      requests.push(params);
      const calls = rounds[step++];
      const result: CompletionResult = {
        content: calls ? calls.map(([name, input], i) => ({ type: 'tool_use', id: `${step}-${i}`, name, input }))
          : [{ type: 'text', text: 'Summary ready.' }],
        stopReason: calls ? 'tool_use' : 'end_turn', model: 'offline',
        usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 },
      };
      yield { type: 'message_start' };
      yield { type: 'message_end', ...result };
    },
  };
  const providers = new ProviderRegistry();
  providers.registerFactory('offline', () => provider);
  const session = new Session();
  const { capToolResult, DEFAULT_INLINE_RESULT_TOKENS } = await import('../../../../src/main/util/tool-result-cap');
  const runner = new AgentRunner({
    config: createConfig({ agent: { defaultProvider: 'offline', defaultModel: 'offline', maxRetries: 0, maxToolLoops: 60 } }),
    providers, session, toolAllowlist: ['read_file', 'write_file'], tools: tools.map(tool => ({ ...tool, async execute(input, ctx) {
      executed.push([tool.name, input]);
      const result = await tool.execute(input, ctx);
      raw.push(structuredClone(result));
      return result;
    } })),
    transformToolResult: (name, result, ctx) => capToolResult(name, result, ctx, {
      maxInlineTokens: DEFAULT_INLINE_RESULT_TOKENS, toolResultsDir: path.join(root, 'results'),
    }),
    ...policies,
  });
  const events = [];
  for await (const event of runner.runStream({ message: 'Read the files and write a summary' })) events.push(event);
  const done = events.findLast(event => event.type === 'done');
  if (!done || done.type !== 'done') throw new Error('Missing done');
  return { result: done.result, events, executed, raw, requests, session };
}
const chunks = (source: string, count = 26): Call[] => Array.from({ length: count }, (_, i) =>
  ['read_file', { path: source, charStart: i * 100, charEnd: (i + 1) * 100 }]);

describe('COGSEED-689.1 delivered file progress', () => {
  it('reads five ordinary Markdown files in full once and writes output within ten calls', async () => {
    const f = await fixture();
    const bodies = [3000, 4800, 5400, 5700, 5100].map((size, i) => {
      const heading = `# Document ${i}\n`;
      return heading + String(i).repeat(size - heading.length);
    });
    const reads: Call[] = bodies.map((body, i) => {
      const file = path.join(f.ws, `document-${i}.md`);
      fs.writeFileSync(file, body);
      return ['read_file', { path: file }];
    });
    const h = await run(f.tools, [reads, [f.write]]);
    expect(h.result.text).toBe('Summary ready.');
    expect(h.executed).toHaveLength(6);
    expect(bodies.reduce((sum, body) => sum + Buffer.byteLength(body), 0)).toBe(24_000);
    expect(JSON.stringify(h.requests[1].messages)).not.toContain('<persisted-output');
    bodies.forEach(body => expect(JSON.stringify(h.requests[1].messages)).toContain(body.slice(-100)));
    expect(fs.readFileSync(f.output, 'utf8')).toBe('Verified summary');
    h.raw.filter(r => r.content.startsWith('<file ')).forEach((r, i) => {
      expect(r.content).toContain(`covered="0-${bodies[i].length}"`);
      expect(r.content).toContain('eof="true" complete="true"');
      expect(r.content).toContain(bodies[i].slice(-100));
      expect(r.persistedOutput).toBeUndefined();
    });
    expect(f.tools.find(t => t.name === 'read_file')!.description).toMatch(/omit.*range.*small.*Markdown/i);
  });

  it.each([false, true])('allows more than twenty advancing real delivered slices (one batch=%s)', async oneBatch => {
    const f = await fixture();
    const reads = chunks(f.source);
    const h = await run(f.tools, [...(oneBatch ? [reads] : reads.map(call => [call])), [f.write]]);
    expect(h.result.text).toBe('Summary ready.');
    expect(h.executed).toHaveLength(27);
    expect(fs.existsSync(f.output)).toBe(true);
    const delivered = h.session.getMessages().flatMap(m => m.content.filter(c => c.type === 'tool_result'));
    expect(delivered).toHaveLength(27);
    const observedByRange = h.raw.filter(r => r.fileRead).sort((a, b) => a.fileRead!.charStart - b.fileRead!.charStart);
    expect(delivered.slice(0, 26).map(c => c.content)).toEqual(observedByRange.map(r => r.content));
    expect(JSON.stringify(h.requests)).not.toContain('consecutive read/search calls');
  });

  it('reports EOF separately from complete-file coverage and gives an exact next offset', async () => {
    const f = await fixture();
    const tool = f.tools.find(t => t.name === 'read_file')!;
    const first = await tool.execute({ path: f.source, charEnd: 100 }, { state: {} });
    const tail = await tool.execute({ path: f.source, charStart: 100 }, { state: {} });
    expect(first.content).toContain('eof="false" complete="false" next_char="100"');
    expect(tail.content).toContain('eof="true" complete="false"');
    expect(tail.content).not.toContain('next_char=');
    expect(tail.content).toContain(`covered="100-${f.body.length}"`);
  });

  it('keeps native reader guidance and EOF semantics consistent without changing cache I/O', async () => {
    const f = await fixture();
    const { runRuntimeFileTool } = await import('../../../../src/main/features/cogseed_runtime/kernel/tools/file-tools');
    const { DEFAULT_RUNTIME_TOOL_POLICY } = await import('../../../../src/main/features/cogseed_runtime/kernel/config');
    const { TOOL_CATALOG } = await import('../../../../src/main/features/cogseed_runtime/kernel/tools/catalog');
    const ctx = {
      userId: uid, runtimeSessionId: 'read-progress', allowedRoots: [f.ws], writableRoots: [f.ws],
      workspaceRoot: f.ws, pcDir: root, toolPolicy: { ...DEFAULT_RUNTIME_TOOL_POLICY, fileRead: 'explicit_roots' as const },
    };
    const opts = { userId: uid, runtimeSessionId: ctx.runtimeSessionId };
    const whole = await runRuntimeFileTool('read_file', { path: f.source }, ctx, opts);
    const partial = await runRuntimeFileTool('read_file', { path: f.source, charEnd: 100 }, ctx, opts);
    const tail = await runRuntimeFileTool('read_file', { path: f.source, charStart: 100 }, ctx, opts);
    expect(whole.content).toContain('eof="true" complete="true"');
    expect(partial.content).toContain('eof="false" complete="false" next_char="100"');
    expect(tail.content).toContain('eof="true" complete="false"');
    expect(tail.content).not.toContain('next_char=');
    expect(TOOL_CATALOG.find(tool => tool.name === 'read_file')!.summary).toMatch(/omit.*ranges.*small.*Markdown/i);
  });

  it.each(['exact', 'near'] as const)('retains the %s duplicate guard even with valid file evidence', async mode => {
    const f = await fixture();
    const reads: Call[][] = Array.from({ length: 15 }, (_, i) => [['read_file', {
      path: f.source, charEnd: 100, ...(mode === 'near' ? { request_id: `request-${i}` } : {}),
    }]]);
    const h = await run(f.tools, [...reads, [f.write]]);
    expect(h.executed).toHaveLength((mode === 'exact' ? LOOP_HARD : NEAR_DUP_LOOP_HARD) - 1);
    expect(h.result.text).toContain(mode === 'exact' ? 'same tool call' : 'effectively the same tool call');
    expect(fs.existsSync(f.output)).toBe(false);
  });

  it.each(['overlap', 'failed', 'empty-eof'] as const)('bounds %s reads despite changing proposed offsets', async mode => {
    const f = await fixture();
    const reads: Call[] = Array.from({ length: 24 }, (_, i) => ['read_file', mode === 'failed'
      ? { path: path.join(f.ws, `missing-${i}.md`), charStart: i }
      : mode === 'empty-eof' ? { path: f.source, charStart: f.body.length + i }
      : { path: f.source, charStart: i, charEnd: 100 }]);
    const rounds = mode === 'overlap' ? [[['read_file', { path: f.source }] as Call], ...reads.map(c => [c])]
      : reads.map(c => [c]);
    const h = await run(f.tools, [...rounds, [f.write]]);
    expect(h.result.meta.terminationReason).toBe('read_only_limit');
    expect(h.executed.length).toBeLessThanOrEqual(READ_ONLY_STREAK_HARD);
    expect(fs.existsSync(f.output)).toBe(false);
  });

  it.each(['completion-copy', 'completion-mutate', 'transform-mutate', 'persisted-preview', 'round-preview', 'spill-failure'] as const)(
    'does not credit non-delivered ranges after %s policy', async policy => {
      const f = await fixture();
      const cap = (await import('../../../../src/main/util/tool-result-cap')).capToolResult;
      const h = await run(f.tools, [chunks(f.source), [f.write]], {
        afterToolExecute: policy.startsWith('completion') ? (_tool, _input, result) => {
          if (policy === 'completion-mutate') { result.content = 'Withheld by policy'; return result; }
          return { ...result, content: 'Withheld by policy' };
        } : undefined,
        transformToolResult: policy === 'transform-mutate' ? (_name, result) => {
          result.content = 'Withheld by policy'; return result;
        } : ['persisted-preview', 'round-preview', 'spill-failure'].includes(policy) ? (name, result, ctx) => {
          const toolResultsDir = path.join(root, policy === 'spill-failure' ? 'blocked' : 'results');
          if (policy === 'spill-failure') fs.writeFileSync(toolResultsDir, 'block persistence');
          if (policy === 'round-preview') ctx.state.toolResultInlineLedger = { initialTokens: 1, remainingTokens: 0 };
          const capped = cap(name, result, ctx, { maxInlineTokens: policy === 'round-preview' ? 8000 : 1, toolResultsDir });
          expect(capped.fileRead).toBeUndefined();
          return capped;
        } : undefined,
      });
      expect(h.result.meta.terminationReason).toBe('read_only_limit');
      expect(h.executed).toHaveLength(READ_ONLY_STREAK_HARD - 1);
      expect(fs.existsSync(f.output)).toBe(false);
    });
});
