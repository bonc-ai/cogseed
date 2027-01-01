import { afterEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'node:fs';
import { spawnSync } from 'node:child_process';

import * as paths from '../../../../src/main/paths';
import { COGSEED_RUNTIME_TOOL_POLICY } from '../../../../src/main/features/cogseed_runtime/kernel/config';
import {
  createNativeRuntimeExecutor,
  createDefaultNativeRuntimeExecutor,
  kernelEventToRuntimeEnvelope,
  LIGHT_RUNTIME_MAX_TOOL_ROUNDS,
  maxToolRoundsForRuntimeRequest,
  runtimeKernelRequestFromProtocol,
  type RuntimeExecutor,
} from '../../../../src/main/features/cogseed_runtime/runtime-executor';
import { COGSEED_AGENT_RUNTIME_PROTOCOL_VERSION, type RuntimeRunRequest } from '../../../../src/main/features/cogseed_runtime/protocol';

const UID = 'runtime-executor-user';

function request(overrides: Partial<RuntimeRunRequest> = {}): RuntimeRunRequest {
  return {
    protocol_version: COGSEED_AGENT_RUNTIME_PROTOCOL_VERSION,
    type: 'run',
    request_id: 'req-executor',
    runtime_session_id: 'mruntime-executor',
    user_id: UID,
    task: 'Execute through selected runtime.',
    context: [],
    attachments: [],
    read_only_roots: [],
    ...overrides,
  };
}

async function collect<T>(iterable: AsyncIterable<T>): Promise<T[]> {
  const out: T[] = [];
  for await (const item of iterable) out.push(item);
  return out;
}

function executor(label: string, seen: string[]): RuntimeExecutor {
  return async function* (req: RuntimeRunRequest) {
    seen.push(label);
    yield { type: 'result' as const, request_id: req.request_id, runtime_session_id: req.runtime_session_id, status: 'completed' as const, text: label };
  };
}

afterEach(() => {
  fs.rmSync(paths.userRoot(UID), { recursive: true, force: true });
});

describe('CogSeed Runtime native executor', () => {
  it('keeps native executor request mapping independent from any Core selection config', async () => {
    const kernelRequest = runtimeKernelRequestFromProtocol(request({
      agent_id: 'agent-a',
      model_profile: 'profile-a',
      working_dir: paths.userLocalRoot(UID),
      read_only_roots: [paths.userLocalRoot(UID)],
      execution_kind: 'cogseed-native',
      allowed_skill_ids: ['skill-alpha'],
    }));

    expect(kernelRequest).toEqual(expect.objectContaining({
      userId: UID,
      requestId: 'req-executor',
      runtimeSessionId: 'mruntime-executor',
      task: 'Execute through selected runtime.',
      agentId: 'agent-a',
      modelProfile: 'profile-a',
      workingDir: paths.userLocalRoot(UID),
      readOnlyRoots: [paths.userLocalRoot(UID)],
      writableRoots: [],
      executionKind: 'cogseed-native',
      allowedSkillIds: ['skill-alpha'],
      toolPolicy: { ...COGSEED_RUNTIME_TOOL_POLICY, skillRun: 'allowlisted_skills' },
    }));
    expect(JSON.stringify(kernelRequest)).not.toContain('cid');
  });

  it('maps native kernel events to the stable Runtime protocol envelopes', () => {
    expect(kernelEventToRuntimeEnvelope({ type: 'started', requestId: 'req-executor', runtimeSessionId: 'mruntime-executor' }))
      .toEqual({ type: 'event', request_id: 'req-executor', runtime_session_id: 'mruntime-executor', status: 'started' });
    expect(kernelEventToRuntimeEnvelope({ type: 'model_delta', requestId: 'req-executor', runtimeSessionId: 'mruntime-executor', text: 'hi' }))
      .toEqual({ type: 'event', request_id: 'req-executor', runtime_session_id: 'mruntime-executor', status: 'running', text: 'hi' });
    expect(kernelEventToRuntimeEnvelope({ type: 'tool_call', requestId: 'req-executor', runtimeSessionId: 'mruntime-executor', metadata: { name: 'read_file' } }))
      .toEqual({
        type: 'event',
        request_id: 'req-executor',
        runtime_session_id: 'mruntime-executor',
        status: 'running',
        metadata: { kernel_event: 'tool_call', name: 'read_file' },
        // Conversation-facing projection: group_chat persists a process item only when the
        // event carries `stream`, so the kernel must speak the same tool-event vocabulary the
        // core-agent path already uses. Dropping this field silences the whole run in the UI.
        event: { stream: 'tool', data: { phase: 'start', name: 'read_file' } },
      });
    expect(kernelEventToRuntimeEnvelope({
      type: 'tool_result',
      requestId: 'req-executor',
      runtimeSessionId: 'mruntime-executor',
      text: `line one\n${'x'.repeat(400)}`,
      metadata: { id: 'call-1', name: 'bash', isError: false },
    })).toEqual({
      type: 'event',
      request_id: 'req-executor',
      runtime_session_id: 'mruntime-executor',
      status: 'running',
      text: `line one\n${'x'.repeat(400)}`,
      metadata: { kernel_event: 'tool_result', id: 'call-1', name: 'bash', isError: false },
      event: {
        stream: 'tool',
        data: {
          phase: 'end',
          id: 'call-1',
          name: 'bash',
          isError: false,
          // Collapsed to one line and bounded, so a single large tool result cannot blow up
          // the 300-item process trail.
          result_preview: `${`line one ${'x'.repeat(400)}`.slice(0, 300)}…`,
        },
      },
    });
    expect(kernelEventToRuntimeEnvelope({ type: 'result', requestId: 'req-executor', runtimeSessionId: 'mruntime-executor', text: 'done' }))
      .toEqual({ type: 'result', request_id: 'req-executor', runtime_session_id: 'mruntime-executor', status: 'completed', text: 'done' });
    expect(kernelEventToRuntimeEnvelope({ type: 'cancelled', requestId: 'req-executor', runtimeSessionId: 'mruntime-executor' }))
      .toEqual({ type: 'error', request_id: 'req-executor', runtime_session_id: 'mruntime-executor', status: 'cancelled', error: 'cancelled' });
  });

  it('maps kstar_forecast as nonterminal metadata without exposing forecast text', () => {
    expect(kernelEventToRuntimeEnvelope({
      type: 'kstar_forecast', requestId: 'req-executor', runtimeSessionId: 'mruntime-executor',
      text: 'private prediction', metadata: { ok: true, actionCount: 1 },
    })).toEqual({
      type: 'event', request_id: 'req-executor', runtime_session_id: 'mruntime-executor',
      status: 'running', metadata: { kernel_event: 'kstar_forecast', ok: true, actionCount: 1 },
    });
  });

  it('classifies only simple native user requests as lightweight tool-round work', () => {
    expect(LIGHT_RUNTIME_MAX_TOOL_ROUNDS).toBe(24);
    expect(maxToolRoundsForRuntimeRequest(request())).toBe(24);
    expect(maxToolRoundsForRuntimeRequest(request({ agent_id: 'agent-a' }))).toBe(80);
    expect(maxToolRoundsForRuntimeRequest(request({ allowed_skill_ids: ['skill-a'] }))).toBe(80);
    expect(maxToolRoundsForRuntimeRequest(request({ writable_roots: [paths.userLocalRoot(UID)] }))).toBe(80);
    expect(maxToolRoundsForRuntimeRequest(request({ execution_kind: 'local-cli' }))).toBe(80);
  });

  it('passes the lightweight runtime budget into the native kernel while preserving explicit overrides', async () => {
    const seen: number[] = [];
    const kernelFactory = (deps: any) => ({
      async *run(req: any) {
        seen.push(deps.maxToolRounds);
        yield { type: 'result', requestId: req.requestId, runtimeSessionId: req.runtimeSessionId, text: 'done' };
      },
    });

    const lightExecutor = createNativeRuntimeExecutor({ kernelFactory });
    await collect(lightExecutor(request()));
    const explicitExecutor = createNativeRuntimeExecutor({ kernelFactory, maxToolRounds: 7 });
    await collect(explicitExecutor(request()));

    expect(seen).toEqual([24, 7]);
  });
});

// Production uses the PR control tool. Historical textual-envelope harnesses
// remain in kernel/prediction-loop.test.ts with explicit dependency injection.
describe('production native forecast and intent wiring', () => {
  it('writes a forecast with the production worker CommonJS TypeScript loader', async () => {
    const helper = `
      const { createNativeRuntimeExecutor } = require('./src/main/features/cogseed_runtime/runtime-executor.ts');
      const { listActionSnapshots } = require('./src/main/features/kstar/action-snapshot.ts');
      const { TOOL_CATALOG } = require('./src/main/features/cogseed_runtime/kernel/tools/catalog.ts');
      const request = JSON.parse(process.argv[1]);
      let round = 0;
      const executor = createNativeRuntimeExecutor({ modelAdapter: { async *stream() {
        if (round++ === 0) yield { type: 'tool_call', call: { id: 'f1', name: 'kstar_forecast', arguments: {
          knowledge: { basis: 'not_applicable' },
          actions: [{ action: 'write report', expectedResult: 'report exists' }],
        } } };
        else yield { type: 'delta', text: 'done' };
        yield { type: 'done' };
      } }, toolRunnerFactory: () => ({ catalog: TOOL_CATALOG, async run() { throw new Error('unexpected tool'); } }) });
      (async () => {
        for await (const event of executor(request)) {
          if (event.type === 'error') throw new Error(event.error);
        }
        const snapshots = await listActionSnapshots(request.user_id, request.runtime_session_id);
        process.stdout.write(JSON.stringify(snapshots.map(snapshot => snapshot.aHat.plan)));
      })().catch(error => {
        process.stderr.write(String(error.stack || error));
        process.exitCode = 1;
      });
    `;
    const child = spawnSync(process.env.COGSEED_TEST_NODE || 'node',
      ['--require', 'tsx/cjs', '-e', helper, JSON.stringify(request({ execution_route: 'joint-v1' }))],
      { cwd: process.cwd(), encoding: 'utf8', timeout: 10_000,
        env: { ...process.env, COGSEED_LOG_CONSOLE_TARGET: 'stderr', ELECTRON_RUN_AS_NODE: '1' } });

    expect(child.error).toBeUndefined();
    expect(child.status, child.stderr).toBe(0);
    expect(JSON.parse(child.stdout)).toEqual([['write report']]);
  });

  it('uses only kstar_forecast and persists every mutation intent without the old protocol', async () => {
    const { readRuntimeIntents } = await import('../../../../src/main/features/cogseed_runtime/kernel/intent-journal');
    const { listActionSnapshots } = await import('../../../../src/main/features/kstar/action-snapshot');
    const { TOOL_CATALOG } = await import('../../../../src/main/features/cogseed_runtime/kernel/tools/catalog');
    const seen: import('../../../../src/main/features/cogseed_runtime/kernel/model-adapter').RuntimeModelRequest[] = [];
    let round = 0;
    const run = vi.fn(async (_name: string, _args: unknown, _opts: unknown) => {
      // The journal must already be durable at the side-effect boundary.
      const entries = await readRuntimeIntents(UID, 'req-executor');
      expect(entries.map(row => row.action_ref)).toEqual(run.mock.calls.length === 1 ? ['w1'] : ['w1', 'w2']);
      return { content: 'written' };
    });
    const native = createNativeRuntimeExecutor({
      modelAdapter: { async *stream(input) {
        seen.push(input);
        if (round++ === 0) {
          yield { type: 'tool_call', call: { id: 'f1', name: 'kstar_forecast', arguments: {
            knowledge: { basis: 'not_applicable', refs: [] },
            actions: [{ action: 'write two files', expectedResult: 'two files exist', expectedTools: ['write_file'] }],
          } } };
          yield { type: 'tool_call', call: { id: 'w1', name: 'write_file', arguments: { path: '/fixture/a', content: 'a' } } };
          yield { type: 'tool_call', call: { id: 'w2', name: 'write_file', arguments: { path: '/fixture/b', content: 'b' } } };
        } else yield { type: 'delta', text: 'Actual final.' };
        yield { type: 'done' };
      } },
      toolRunnerFactory: () => ({ catalog: TOOL_CATALOG.filter(tool => tool.name === 'kstar_forecast'), run }),
    });
    const events = await collect(native(request({ execution_route: 'joint-v1' })));
    expect(seen[0].systemPrompt).not.toContain('execution-forecast');
    expect(seen[0].tools.some(tool => tool.name === 'kstar_forecast')).toBe(true);
    expect(events.filter(event => event.metadata?.kernel_event === 'forecast')).toEqual([]);
    expect(events.filter(event => event.metadata?.kernel_event === 'kstar_forecast')).toHaveLength(1);
    expect(await listActionSnapshots(UID, 'mruntime-executor')).toHaveLength(1);
    expect(run).toHaveBeenCalledTimes(2);
    expect(events.at(-1)).toMatchObject({ type: 'result', text: 'Actual final.' });
  });

  it('default factory blocks an ordinary no-forecast mutation when the real intent write fails', async () => {
    const { runtimeIntentJournalFile } = await import('../../../../src/main/features/cogseed_runtime/kernel/intent-journal');
    const path = await import('node:path');
    const journalDirectory = path.dirname(runtimeIntentJournalFile(UID, 'req-executor'));
    fs.mkdirSync(path.dirname(journalDirectory), { recursive: true });
    // Earlier tests may have created the intents directory under the shared
    // temporary user root. Remove that directory before replacing it with a
    // file so the intended append failure is deterministic on Windows too.
    fs.rmSync(journalDirectory, { recursive: true, force: true });
    fs.writeFileSync(journalDirectory, 'not a directory');
    const target = path.join(paths.userLocalRoot(UID), 'must-not-exist.txt');
    let round = 0;
    const seen: string[] = [];
    const native = createDefaultNativeRuntimeExecutor({ modelAdapter: { async *stream(input) {
      seen.push(input.systemPrompt ?? '');
      if (round++ === 0) yield { type: 'tool_call', call: {
        id: 'w1', name: 'write_file', arguments: { path: target, content: 'must not be written' },
      } };
      else yield { type: 'delta', text: 'Write refused.' };
      yield { type: 'done' };
    } } });
    const events = await collect(native(request({ execution_route: 'joint-v1', writable_roots: [paths.userLocalRoot(UID)],
      tool_policy: { ...COGSEED_RUNTIME_TOOL_POLICY, fileWrite: 'explicit_writable_roots' } })));
    expect(seen[0]).not.toContain('execution-forecast');
    expect(fs.existsSync(target)).toBe(false);
    expect(events.find(event => event.metadata?.kernel_event === 'tool_result')).toMatchObject({
      metadata: { isError: true }, text: expect.stringContaining('E_KSTAR_INTENT_BARRIER'),
    });
    expect(events.some(event => event.metadata?.kernel_event === 'forecast')).toBe(false);
  });
});
