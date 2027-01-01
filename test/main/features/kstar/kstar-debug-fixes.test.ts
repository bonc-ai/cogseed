/**
 * Targeted regression tests for KSTAR runtime, telemetry, nightly evolution,
 * observation sweeps, observability metrics, trace store, pinned context,
 * and bounded-retention behavior.
 */
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { CogSeedAgentRuntimeFacade } from '../../../../src/main/features/cogseed_runtime';
import type { RuntimeEventEnvelope } from '../../../../src/main/features/cogseed_runtime/protocol';
import { drainMainRuntimeForTest } from '../../../helpers/drain-main-runtime';

const UID = 'user-kstar-debug-fixes';
let root: string;
let previousWs: string | undefined;
let controllers: Array<{ shutdown(): Promise<void> }> = [];

async function eventually(assertion: () => Promise<void> | void, timeoutMs = 5_000): Promise<void> {
  let lastError: unknown;
  const deadline = Date.now() + timeoutMs;
  do {
    try {
      await assertion();
      return;
    } catch (error) {
      lastError = error;
      if (Date.now() >= deadline) break;
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
  } while (Date.now() < deadline);
  throw lastError;
}

function runtimeFrom(events: RuntimeEventEnvelope[]): CogSeedAgentRuntimeFacade {
  return {
    async *run(_userId: string, input: unknown) {
      for (const event of events) {
        yield { ...event, runtime_session_id: (input as { runtime_session_id: string }).runtime_session_id };
      }
    },
    async shutdown() {},
  } as unknown as CogSeedAgentRuntimeFacade;
}

beforeEach(async () => {
  vi.resetModules();
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'cogseed-kstar-debug-fixes-'));
  previousWs = process.env.COGSEED_WORKSPACE_ROOT;
  process.env.COGSEED_WORKSPACE_ROOT = root;
  controllers = [];
  (await import('../../../../src/main/features/users')).activateUser(UID);
});

afterEach(async () => {
  await Promise.allSettled(controllers.map((c) => c.shutdown()));
  await drainMainRuntimeForTest(UID).catch(() => undefined);
  if (previousWs === undefined) delete process.env.COGSEED_WORKSPACE_ROOT;
  else process.env.COGSEED_WORKSPACE_ROOT = previousWs;
  fs.rmSync(root, { recursive: true, force: true });
});

describe('script-telemetry secret redaction', () => {
  it('redacts quoted env vars, JSON fields, YAML-style keys, and CLI flag secrets while preserving structure', async () => {
    const { redactScriptTelemetryText } = await import('../../../../src/main/features/kstar/script-telemetry');

    expect(redactScriptTelemetryText('API_KEY="my-secret"')).toBe('API_KEY="***REDACTED***"');
    expect(redactScriptTelemetryText("token='my-secret'")).toBe("token='***REDACTED***'");
    expect(redactScriptTelemetryText('{"api_key": "my-secret", "ok": true}')).toBe('{"api_key": "***REDACTED***", "ok": true}');
    expect(redactScriptTelemetryText('api_key: "my-secret"')).toBe('api_key: "***REDACTED***"');
    expect(redactScriptTelemetryText('--token "my-secret" --verbose')).toBe('--token "***REDACTED***" --verbose');
    expect(redactScriptTelemetryText("--token='my-secret' --verbose")).toBe("--token='***REDACTED***' --verbose");
    expect(redactScriptTelemetryText('--api-key=my-secret --flag')).toBe('--api-key=***REDACTED*** --flag');
    expect(redactScriptTelemetryText('OPENAI_API_KEY="super-secret-value"')).toBe('OPENAI_API_KEY="***REDACTED***"');
    expect(redactScriptTelemetryText('{"api_key": "", "author": "Alice"}')).toBe('{"api_key": "", "author": "Alice"}');
    expect(redactScriptTelemetryText('Bearer abcdefghijklmnop failed')).toBe('Bearer ***REDACTED*** failed');
    expect(redactScriptTelemetryText('token sk-secret123456789012 end')).toBe('token ***REDACTED*** end');
  });
});

describe('bus process telemetry extraction & BotKstarHarness script dedup', () => {
  it('preserves callId, result_preview fallback, error summary, and repeated tool/script executions', async () => {
    const { extractBotKstarProcessTelemetry } = await import('../../../../src/main/features/group_chat/bus');
    const { createBotKstarHarness } = await import('../../../../src/main/features/kstar/bot-kstar-harness');
    const { readBotKstarEnvelope } = await import('../../../../src/main/features/kstar/envelope-store');

    const invoked = new Set<string>();
    const processItems = [
      {
        type: 'event' as const,
        event: {
          stream: 'tool',
          data: {
            phase: 'start',
            id: 'call-1',
            name: 'bash',
            args: { command: 'node bin/run-skill.cjs demo-skill calc -- 10' },
          },
        },
      },
      {
        type: 'event' as const,
        event: {
          stream: 'tool',
          data: {
            phase: 'end',
            id: 'call-1',
            name: 'bash',
            isError: true,
            result_preview: 'TypeError: bad input exit code 2',
          },
        },
      },
      {
        type: 'event' as const,
        event: {
          stream: 'tool',
          data: {
            phase: 'start',
            id: 'call-2',
            name: 'bash',
            args: { command: 'node bin/run-skill.cjs demo-skill calc -- 20' },
          },
        },
      },
      {
        type: 'event' as const,
        event: {
          stream: 'tool',
          data: {
            phase: 'end',
            id: 'call-2',
            name: 'bash',
            isError: false,
            result_preview: 'result=20',
          },
        },
      },
    ];

    const parsed = await extractBotKstarProcessTelemetry(processItems, invoked);
    expect(parsed.harnessToolCalls).toHaveLength(2);
    expect(parsed.harnessToolCalls[0]).toMatchObject({
      id: 'call-1',
      name: 'bash',
      status: 'error',
      summary: 'TypeError: bad input exit code 2',
    });
    expect(parsed.harnessToolCalls[1]).toMatchObject({
      id: 'call-2',
      name: 'bash',
      status: 'ok',
    });
    expect(parsed.harnessScriptExecutions).toHaveLength(2);
    expect(parsed.harnessScriptExecutions[0]).toMatchObject({
      skillId: 'demo-skill',
      script: 'calc',
      argsSummary: '10',
      status: 'error',
      exitCode: 2,
      stderrExcerpt: 'TypeError: bad input exit code 2',
    });
    expect(parsed.harnessScriptExecutions[1]).toMatchObject({
      skillId: 'demo-skill',
      script: 'calc',
      argsSummary: '20',
      status: 'ok',
      exitCode: 0,
      stdoutExcerpt: 'result=20',
    });
    expect(parsed.failedSkillIds.has('demo-skill')).toBe(true);
    expect(invoked.has('demo-skill')).toBe(true);

    // Distinct script executions sharing the exact same `at` timestamp are not falsely deduped by BotKstarHarness.
    const sameAt = '2026-12-28T05:00:00.000Z';
    const harness = createBotKstarHarness({
      userId: UID,
      envelopeId: 'env-script-dedup-1',
      engineTrack: 'group-chat',
      triggerKind: 'interactive',
      learningPolicy: 'allowed',
      goalText: 'run script twice',
    });
    await harness.afterTurn({
      finalStatus: 'completed',
      toolCalls: parsed.harnessToolCalls,
      scriptExecutions: [
        { skillId: 'demo-skill', script: 'calc', argsSummary: '10', status: 'error', exitCode: 1, stderrExcerpt: 'err-a', at: sameAt },
        { skillId: 'demo-skill', script: 'calc', argsSummary: '20', status: 'error', exitCode: 1, stderrExcerpt: 'err-b', at: sameAt },
      ],
      skipAsyncReview: true,
    });
    const env = await readBotKstarEnvelope(UID, 'env-script-dedup-1');
    expect(env?.evidence.scriptExecutions).toHaveLength(2);
  });
});

describe('Native Worker runtime-controller & BotKstarHarness telemetry/recovery', () => {
  it('keeps worker dispatch, review and usage on the task snapshot across skill upgrades', async () => {
    const { createCogSeedRuntimeController } = await import('../../../../src/main/features/cogseed_backend/runtime-controller');
    const { readBotKstarEnvelope } = await import('../../../../src/main/features/kstar/envelope-store');
    const { appendFullSkillVersion } = await import('../../../../src/main/features/skills/version-store');
    const { listRecallUsage } = await import('../../../../src/main/features/cognition/usage-service');
    const { readSkillTaskUsage } = await import('../../../../src/main/features/cognition/skill-task-usage');
    const { createCogSeedTask } = await import('../../../../src/main/features/cogseed_backend/task-store');
    const skillId = 'weekly-summary';
    const install = (version: string) => appendFullSkillVersion(UID, skillId, {
      operation: 'install', version,
      files: [{ path: 'SKILL.md', content: `---\nname: weekly-summary\ndescription: fixture ${version}\n---\n` }],
      source: { kind: 'manual_edit' }, security: { outcome: 'pass', findingCount: 0 },
    });
    const first = await install('2');
    const requests: Array<import('../../../../src/main/features/cogseed_runtime').CogSeedAgentRuntimeInput> = [];
    const runtime = {
      async *run(_uid: string, input: typeof requests[number]) {
        requests.push(input);
        const base = { protocol_version: 2, runtime_session_id: input.runtime_session_id, request_id: input.request_id };
        if (requests.length === 1) await install('3');
        for (const id of ['call-1', 'call-2']) {
          yield { ...base, type: 'event', status: 'running', metadata: { kernel_event: 'tool_call', id,
            name: 'run_skill', arguments: { skill_id: skillId, script: 'run' } } };
          yield { ...base, type: 'event', status: 'running', text: 'ok', metadata: {
            kernel_event: 'tool_result', id, name: 'run_skill', isError: false } };
        }
        yield { ...base, type: 'result', status: 'completed', text: 'done' };
      },
      async shutdown() {},
    } as unknown as CogSeedAgentRuntimeFacade;
    const ctrl = createCogSeedRuntimeController({ runtime });
    controllers.push(ctrl);
    // Like Run Center, save a plan without grants. Admission at launch must
    // pick up the second version, not the one present when the plan was saved.
    const { task: planned } = await createCogSeedTask(UID, {
      requestId: 'req-plan', task: 'weekly summary', initialStatus: 'planned', spaceId: 'space-b',
    });
    for (const [spaceId, version] of [['space-a', '2'], ['space-b', '3']] as const) {
      const input = { requestId: `req-${spaceId}`, task: planned.task, workingDir: root, allowedSkillIds: [skillId, skillId] };
      const task = version === '2'
        ? await ctrl.startCogSeedTask(UID, { ...input, spaceId })
        : await ctrl.startPlannedCogSeedTask(UID, planned.taskId, input);
      await ctrl.waitForTaskTurn(UID, task.taskId);
      expect(requests.at(-1)?.allowed_skill_ids).toEqual([skillId]);
      const pin = task.skillVersionPins?.[0];
      expect(pin).toMatchObject({ skillId, version });
      if (version === '2') expect(pin?.revisionId).toBe(first.revisionId);
      expect(requests.at(-1)?.skill_version_pins).toEqual([pin]);
      const envelope = await readBotKstarEnvelope(UID, task.taskId);
      expect(envelope?.knowledge.invokedSkills).toEqual([
        expect.objectContaining({ skillId, version, revisionId: pin?.revisionId, status: 'ok' }),
      ]);
      const usage = (await listRecallUsage(UID)).filter(row => row.taskRunId === task.taskId);
      expect(usage).toEqual([expect.objectContaining({
        assetId: `skill-${skillId}`, assetVersion: version, workspaceId: spaceId, ownerId: UID, outcome: 'succeeded',
      })]);
    }
    expect((await readSkillTaskUsage(UID))[skillId]).toMatchObject({ tasks: 2, succeededTasks: 2, lastVersion: '3' });
    expect(await listRecallUsage('other-worker-owner')).toEqual([]);
  });

  it('extracts event.text on tool_result, captures l2ReadRefs, guards learning-denied skill usage, and clears stale failureCode on completion', async () => {
    const { createCogSeedRuntimeController } = await import('../../../../src/main/features/cogseed_backend/runtime-controller');
    const { readBotKstarEnvelope, openOrGetBotKstarEnvelope, updateBotKstarEnvelope } = await import('../../../../src/main/features/kstar/envelope-store');
    const { createBotKstarHarness } = await import('../../../../src/main/features/kstar/bot-kstar-harness');
    const { isTaskIndicatingTool } = await import('../../../../src/main/features/kstar/task-route');
    const { createOntologyMd, mutateOntologyMd } = await import('../../../../src/main/features/cognition/ontology-md/store');
    const { safeMdReadRefId } = await import('../../../../src/main/features/cognition/ontology-md/ref-id');
    const { recordOntologyQueryReadReceipt } = await import('../../../../src/main/features/cognition/ontology-shared/query-receipt');
    const { readSkillTaskUsage } = await import('../../../../src/main/features/cognition/skill-task-usage');

    // Expanded TASK_INDICATING_TOOLS
    for (const tool of ['exec', 'shell', 'run_command', 'create_artifact', 'edit_cognition', 'skill_manage']) {
      expect(isTaskIndicatingTool(tool)).toBe(true);
    }

    // afterTurn opens lazily on accumulated afterTool scriptExecutions & clears stale failureCode on completion
    const lazyHarness = createBotKstarHarness({
      userId: UID,
      envelopeId: 'env-lazy-script-1',
      engineTrack: 'cogseed-native',
      triggerKind: 'interactive',
      learningPolicy: 'allowed',
      goalText: 'lazy script execution',
    });
    lazyHarness.afterTool({
      id: 'tc-custom-1',
      name: 'custom_non_substantive_tool',
      status: 'ok',
      scriptExecution: {
        skillId: 's1',
        script: 'run.js',
        status: 'ok',
        exitCode: 0,
        at: new Date().toISOString(),
      },
    });
    const lazyClosed = await lazyHarness.afterTurn({
      finalStatus: 'completed',
      skipAsyncReview: true,
    });
    expect(lazyClosed?.envelope.evidence.scriptExecutions).toHaveLength(1);

    await openOrGetBotKstarEnvelope(UID, {
      id: 'env-clear-failure',
      engineTrack: 'cogseed-native',
      triggerKind: 'routine',
      learningPolicy: 'allowed',
      title: 'resumed worker',
      goalText: 'resumed worker',
    });
    await updateBotKstarEnvelope(UID, 'env-clear-failure', (cur) => ({
      ...cur,
      evidence: { ...cur.evidence, failureCode: 'stale_network_err', finalStatus: 'failed' },
    }));
    const resumedHarness = createBotKstarHarness({
      userId: UID,
      envelopeId: 'env-clear-failure',
      engineTrack: 'cogseed-native',
      triggerKind: 'routine',
      learningPolicy: 'allowed',
      goalText: 'resumed worker',
    });
    await resumedHarness.beforeTurn();
    await resumedHarness.afterTurn({ finalStatus: 'completed', skipAsyncReview: true });
    const clearedEnv = await readBotKstarEnvelope(UID, 'env-clear-failure');
    expect(clearedEnv?.evidence.finalStatus).toBe('completed');
    expect(clearedEnv?.evidence.failureCode).toBeUndefined();

    // Seed ontology rule + L2 read receipt for worker run
    await createOntologyMd(UID, { id: 'personal', title: 'Worker Ont', scope: 'personal', access: 'task' });
    const v2 = await mutateOntologyMd(UID, 'personal', {
      kind: 'upsertRule',
      title: 'Worker Rule',
      body: 'Always validate input.',
    });
    const rule = v2.parsed.rules.find((r) => r.title === 'Worker Rule')!;
    const recordId = safeMdReadRefId('rule', 'personal', rule.title, rule.anchorId);

    // Worker receives tool_result with error text only in `event.text`, and L2 read receipt
    const reqId = 'req-worker-p19';
    let releaseResult!: () => void;
    const receiptReady = new Promise<void>((resolve) => { releaseResult = resolve; });
    const workerEvents: RuntimeEventEnvelope[] = [
      {
        protocol_version: 2,
        type: 'event',
        request_id: reqId,
        runtime_session_id: 'placeholder',
        status: 'running',
        metadata: {
          kernel_event: 'tool_call',
          id: 'tc-worker-1',
          name: 'bash',
          arguments: { command: 'node bin/run-skill.cjs demo-worker check -- --x 1' },
        },
      } as RuntimeEventEnvelope,
      {
        protocol_version: 2,
        type: 'event',
        request_id: reqId,
        runtime_session_id: 'placeholder',
        status: 'running',
        text: 'SyntaxError: unexpected token exit code 3',
        metadata: {
          kernel_event: 'tool_result',
          id: 'tc-worker-1',
          name: 'bash',
          isError: true,
        },
      } as RuntimeEventEnvelope,
      {
        protocol_version: 2,
        type: 'result',
        request_id: reqId,
        runtime_session_id: 'placeholder',
        status: 'completed',
        text: 'done',
      } as RuntimeEventEnvelope,
    ];

    const gatedRuntime = {
      async *run(_userId: string, input: unknown) {
        const sid = (input as { runtime_session_id: string }).runtime_session_id;
        for (const event of workerEvents) {
          if (event.type === 'result') await receiptReady;
          yield { ...event, runtime_session_id: sid };
        }
      },
      async shutdown() {},
    } as unknown as CogSeedAgentRuntimeFacade;
    const ctrl = createCogSeedRuntimeController({ runtime: gatedRuntime });
    controllers.push(ctrl);

    const started = await ctrl.startCogSeedTask(UID, {
      requestId: reqId,
      task: 'verify worker telemetry',
      workingDir: root,
    });
    await recordOntologyQueryReadReceipt(UID, started.taskId, [{
      moduleId: 'personal',
      recordId,
      recordVersion: 2,
      kind: 'rule',
      sourceKind: 'user',
    }]);
    releaseResult();

    await eventually(async () => {
      const env = await readBotKstarEnvelope(UID, started.taskId);
      expect(env?.phase).toBe('closed');
      expect(env?.evidence.toolCalls[0]).toMatchObject({
        id: 'tc-worker-1',
        name: 'bash',
        status: 'error',
        summary: 'SyntaxError: unexpected token exit code 3',
      });
      expect(env?.evidence.scriptExecutions?.[0]).toMatchObject({
        skillId: 'demo-worker',
        script: 'check',
        status: 'error',
        exitCode: 3,
        stderrExcerpt: 'SyntaxError: unexpected token exit code 3',
      });
      expect(env?.knowledge.l2ReadRefs).toContain(recordId);
    });

    // Learning-denied worker must NOT record skill task usage
    const deniedReqId = 'req-worker-denied';
    const deniedEvents: RuntimeEventEnvelope[] = [
      {
        protocol_version: 2,
        type: 'event',
        request_id: deniedReqId,
        runtime_session_id: 'placeholder',
        status: 'running',
        metadata: {
          kernel_event: 'tool_call',
          id: 'tc-denied-1',
          name: 'run_skill',
          arguments: { skill_id: 'secret-denied-skill', script: 'run.js' },
        },
      } as RuntimeEventEnvelope,
      {
        protocol_version: 2,
        type: 'event',
        request_id: deniedReqId,
        runtime_session_id: 'placeholder',
        status: 'running',
        text: 'ok',
        metadata: {
          kernel_event: 'tool_result',
          id: 'tc-denied-1',
          name: 'run_skill',
          isError: false,
        },
      } as RuntimeEventEnvelope,
      {
        protocol_version: 2,
        type: 'result',
        request_id: deniedReqId,
        runtime_session_id: 'placeholder',
        status: 'completed',
        text: 'finished',
      } as RuntimeEventEnvelope,
    ];
    const deniedCtrl = createCogSeedRuntimeController({ runtime: runtimeFrom(deniedEvents) });
    controllers.push(deniedCtrl);
    const deniedTask = await deniedCtrl.startCogSeedTask(UID, {
      requestId: deniedReqId,
      task: 'denied task',
      workingDir: root,
      task_learning_deny_refs: ['policy:no-learn'],
    });
    const { readCogSeedTask } = await import('../../../../src/main/features/cogseed_backend/task-store');
    await eventually(async () => {
      const t = await readCogSeedTask(UID, deniedTask.taskId);
      expect(t?.status).toBe('completed');
    });
    const usage = await readSkillTaskUsage(UID);
    expect(usage['secret-denied-skill']).toBeUndefined();
    expect(await readBotKstarEnvelope(UID, deniedTask.taskId)).toBeNull();
  });

  it('keeps envelope open (not prematurely failed) when Worker ends recoverable', async () => {
    const { createCogSeedRuntimeController } = await import('../../../../src/main/features/cogseed_backend/runtime-controller');
    const { readCogSeedTask } = await import('../../../../src/main/features/cogseed_backend/task-store');
    const { readBotKstarEnvelope } = await import('../../../../src/main/features/kstar/envelope-store');

    const reqId = 'req-worker-recoverable';
    const recoverableEvents: RuntimeEventEnvelope[] = [
      {
        protocol_version: 2,
        type: 'event',
        request_id: reqId,
        runtime_session_id: 'placeholder',
        status: 'running',
        metadata: {
          kernel_event: 'tool_call',
          id: 'tc-rec-1',
          name: 'write_file',
          arguments: { path: path.join(root, 'a.txt') },
        },
      } as RuntimeEventEnvelope,
      // Stream ends abruptly without terminal event -> transitions to recoverable
    ];

    const ctrl = createCogSeedRuntimeController({ runtime: runtimeFrom(recoverableEvents) });
    controllers.push(ctrl);
    const started = await ctrl.startCogSeedTask(UID, {
      requestId: reqId,
      task: 'recoverable task',
      workingDir: root,
    });
    await eventually(async () => {
      const task = await readCogSeedTask(UID, started.taskId);
      expect(task?.status).toBe('recoverable');
    });
    const env = await readBotKstarEnvelope(UID, started.taskId);
    expect(env).not.toBeNull();
    expect(env?.phase).not.toBe('closed');
    expect(env?.evidence.failureCode).toBeUndefined();
  });
});

describe('turn-settlement skips RunTrace when turnLearningDenied is true', () => {
  it('does not append RunTrace when turnLearningDenied is set', async () => {
    const { scheduleTurnAudits } = await import('../../../../src/main/features/group_chat/turn-settlement');
    const { listRunTraces } = await import('../../../../src/main/features/kstar/run-trace-store');

    scheduleTurnAudits(
      UID,
      {
        cid: 'conv-denied-trace',
        actor: { kind: 'commander', id: 'commander', name: 'Commander' } as never,
        item: { fromActorId: 'user', turnId: 'turn-denied-1' } as never,
        aborted: false,
        errText: null,
      },
      {
        external: false,
        receptionTurn: false,
        turnLearningDenied: true,
        isPersonalRoot: false,
        rulePointerAccountFence: () => {},
        invokedSkillIds: new Set(['s1']),
        processItems: [],
        outcome: { kind: 'persist' } as never,
        markdownStandingItems: [{ recordId: 'md-rule:personal:r1' }],
        turnL2ReadRecordIds: ['md-rule:personal:r2'],
        rootTaskTracking: false,
        turnFinalCandidates: [],
        workingText: 'done',
      },
    );
    await new Promise((r) => setTimeout(r, 80));
    expect(await listRunTraces(UID, { days: 7, limit: 20 })).toEqual([]);
  });
});

describe('nightly evolution stop, hold, scan throw, and bounded retention', () => {
  it('shows the next local start after a completed overnight window, even after a manual run', async () => {
    const { updateRecallCaptureSettings } = await import('../../../../src/main/features/cognition/capture-settings');
    const { readNightlyStatus, runNightlyEvolution } = await import('../../../../src/main/features/kstar/nightly-evolution');
    await updateRecallCaptureSettings(UID, { enabled: true, nightlyStart: '23:50', nightlyEnd: '00:30' });
    const scan = { runCognitionScan: async () => ({ ok: true }) };
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      vi.setSystemTime(new Date(2030, 11, 31, 23, 55));
      expect((await runNightlyEvolution(UID, 'nightly', scan)).status).toBe('completed');
      const nextStart = new Date(2031, 0, 1, 23, 50).toISOString();
      expect((await readNightlyStatus(UID)).window.nextRunAt).toBe(nextStart);
      vi.setSystemTime(new Date(2031, 0, 1, 0, 5));
      await runNightlyEvolution(UID, 'manual', scan);
      const status = await readNightlyStatus(UID);
      expect(status.lastRun?.trigger).toBe('manual');
      expect(status.window).toMatchObject({ withinWindow: true, nextRunAt: nextStart });
      vi.setSystemTime(new Date(2031, 0, 1, 23, 51));
      expect((await readNightlyStatus(UID)).window.nextRunAt).toBe(new Date().toISOString());
    } finally {
      vi.useRealTimers();
    }
  });

  it('wakes for a newly configured short window between polls and never repeats it after midnight', async () => {
    const { updateRecallCaptureSettings } = await import('../../../../src/main/features/cognition/capture-settings');
    const { startKstarNightlyEvolutionLoop, readNightlyStatus, activeNightlyRunId } = await import('../../../../src/main/features/kstar/nightly-evolution');
    const boot = await import('../../../../src/main/util/boot_init');
    await updateRecallCaptureSettings(UID, { enabled: true, nightlyStart: '03:00', nightlyEnd: '04:00' });
    const calls = vi.fn(async () => ({ runCognitionScan: async () => ({ ok: true }) }));
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'], now: new Date(2030, 11, 31, 23, 57) });
    const drainTick = async () => {
      const barrier = boot.scheduleBootBackground('test:after-tick', () => {}, 0, { resourceClass: 'disk' });
      await vi.advanceTimersByTimeAsync(0);
      await barrier.promise;
    };
    const loop = startKstarNightlyEvolutionLoop(UID, calls);
    try {
      await drainTick();
      await updateRecallCaptureSettings(UID, { nightlyStart: '23:59', nightlyEnd: '00:01' });
      await drainTick();
      await vi.advanceTimersByTimeAsync(119_999);
      expect(calls).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      await vi.waitFor(() => expect(calls).toHaveBeenCalledOnce());
      await vi.waitFor(async () => {
        expect((await readNightlyStatus(UID)).lastRun?.status).toBe('completed');
        expect(activeNightlyRunId(UID)).toBeNull();
      });
      await vi.advanceTimersByTimeAsync(60_000);
      expect((await readNightlyStatus(UID)).window.nextRunAt).toBe(new Date(2031, 0, 1, 23, 59).toISOString());
      expect(calls).toHaveBeenCalledOnce();
    } finally {
      loop.stop();
      vi.useRealTimers();
    }
  });

  it('does not overwrite last-run.json when stopKstarEvolution is called with no active run', async () => {
    const { replaceKstarJsonRecord } = await import('../../../../src/main/features/kstar/record-store');
    const { readKstarEvolutionRun, stopKstarEvolution } = await import('../../../../src/main/features/kstar/nightly-evolution');

    const at = new Date().toISOString();
    await replaceKstarJsonRecord(UID, 'evolution-nightly', {
      schemaVersion: 1,
      ownerId: UID,
      id: 'last-run',
      runId: 'run-prev-ok',
      trigger: 'nightly',
      status: 'completed',
      scanned: 2,
      evaluated: 1,
      skipped: 0,
      failed: 0,
      blocked: 0,
      declined: 0,
      startedAt: at,
      finishedAt: at,
      lastRunAt: at,
      recent: [],
    });

    const res = await stopKstarEvolution(UID);
    expect(res.stopped).toBe(false);
    const after = await readKstarEvolutionRun(UID);
    expect(after?.status).toBe('completed');
    expect(after?.reason).toBeUndefined();
  });

  it('marks nightly runs held on heldReason/capture_model_failure_hold and failed when runCognitionScan throws', async () => {
    const { updateRecallCaptureSettings } = await import('../../../../src/main/features/cognition/capture-settings');
    const { runNightlyEvolution, readKstarEvolutionRun } = await import('../../../../src/main/features/kstar/nightly-evolution');
    await updateRecallCaptureSettings(UID, { enabled: true, modelCandidates: [] });

    const heldSummary = await runNightlyEvolution(UID, 'nightly', {
      heldReason: 'capture_model_failure_hold',
    });
    expect(heldSummary.status).toBe('held');
    expect(heldSummary.reason).toBe('capture_model_failure_hold');
    const heldLast = await readKstarEvolutionRun(UID);
    expect(heldLast?.status).toBe('held');
    expect(heldLast?.windowKey).toBeUndefined();

    const failedSummary = await runNightlyEvolution(UID, 'manual', {
      runCognitionScan: async () => {
        throw new Error('scan_boom');
      },
    });
    expect(failedSummary.status).toBe('failed');
    expect(failedSummary.reason).toBe('cognition_scan_failed');
    expect(failedSummary.failed).toBe(1);
  });

  it('prunes old nightly run-*.json receipts & stale .tmp files and prunes old execution dirs while skipping reserved subdirs', async () => {
    const { kstarRecordPath } = await import('../../../../src/main/features/kstar/paths');
    const { pruneNightlyReceipts } = await import('../../../../src/main/features/kstar/nightly-evolution');
    const { userLocalRoot } = await import('../../../../src/main/paths');
    const { pruneOldExecutionDirs } = await import('../../../../src/main/features/execution-records');

    // 1. Nightly receipt pruning
    const nightlyDir = path.dirname(kstarRecordPath(UID, 'evolution-nightly', 'last-run'));
    fs.mkdirSync(nightlyDir, { recursive: true });
    const baseMs = 1_700_000_000_000;
    for (let i = 0; i < 35; i += 1) {
      fs.writeFileSync(path.join(nightlyDir, `run-${baseMs + i * 1000}-abc${String(i).padStart(2, '0')}.json`), '{}', 'utf8');
    }
    const staleTmp = path.join(nightlyDir, 'last-run.json.1234.old.tmp');
    const freshTmp = path.join(nightlyDir, 'last-run.json.1234.fresh.tmp');
    fs.writeFileSync(staleTmp, '{}', 'utf8');
    fs.writeFileSync(freshTmp, '{}', 'utf8');
    const nowMs = Date.now();
    const twoHoursAgo = new Date(nowMs - 2 * 3_600_000);
    fs.utimesSync(staleTmp, twoHoursAgo, twoHoursAgo);

    const nightlyPruned = await pruneNightlyReceipts(UID, { maxRuns: 30, nowMs });
    expect(nightlyPruned).toEqual({ prunedRuns: 5, prunedTmp: 1 });
    const remainingRuns = fs.readdirSync(nightlyDir).filter((n) => n.startsWith('run-') && n.endsWith('.json'));
    expect(remainingRuns).toHaveLength(30);
    expect(fs.existsSync(staleTmp)).toBe(false);
    expect(fs.existsSync(freshTmp)).toBe(true);

    // 2. Execution dirs pruning (preserves reserved subdirs validations/contrasts/invocability)
    const execRoot = path.join(userLocalRoot(UID), 'kstar', 'executions');
    for (const reserved of ['validations', 'contrasts', 'invocability']) {
      const p = path.join(execRoot, reserved);
      fs.mkdirSync(p, { recursive: true });
      fs.writeFileSync(path.join(p, 'keep.json'), '{}', 'utf8');
      const ancient = new Date(nowMs - 60 * 86_400_000);
      fs.utimesSync(p, ancient, ancient);
    }
    for (let i = 0; i < 5; i += 1) {
      const p = path.join(execRoot, `exec-turn-${i}`);
      fs.mkdirSync(p, { recursive: true });
      const mtime = new Date(nowMs - (5 - i) * 3_600_000);
      fs.utimesSync(p, mtime, mtime);
    }
    const execPruned = await pruneOldExecutionDirs(UID, { maxDirs: 2, maxAgeMs: 14 * 86_400_000, nowMs });
    expect(execPruned).toEqual({ pruned: 3, kept: 2 });
    for (const reserved of ['validations', 'contrasts', 'invocability']) {
      expect(fs.existsSync(path.join(execRoot, reserved, 'keep.json'))).toBe(true);
    }
    expect(fs.existsSync(path.join(execRoot, 'exec-turn-4'))).toBe(true);
    expect(fs.existsSync(path.join(execRoot, 'exec-turn-3'))).toBe(true);
    expect(fs.existsSync(path.join(execRoot, 'exec-turn-0'))).toBe(false);
  });
});

describe('observation timestamps, account switch safety, and skill rollback_blocked', () => {
  it('sorts envelopes & pinned contexts numerically across mixed timezone offsets', async () => {
    const { openOrGetBotKstarEnvelope, listBotKstarEnvelopes } = await import('../../../../src/main/features/kstar/envelope-store');
    const { kstarEnvelopePath } = await import('../../../../src/main/features/kstar/paths');

    await openOrGetBotKstarEnvelope(UID, {
      id: 'env-tz-older',
      engineTrack: 'group-chat',
      triggerKind: 'interactive',
      title: 'older',
      goalText: 'older',
    });
    await openOrGetBotKstarEnvelope(UID, {
      id: 'env-tz-newer',
      engineTrack: 'group-chat',
      triggerKind: 'interactive',
      title: 'newer',
      goalText: 'newer',
    });
    // 2026-12-28T09:00:00+08:00 == 01:00Z (older) vs 2026-12-28T02:00:00.000Z (newer);
    // lexicographical sort would wrongly put 09:00+08:00 ahead of 02:00Z!
    const pOld = kstarEnvelopePath(UID, 'env-tz-older');
    const pNew = kstarEnvelopePath(UID, 'env-tz-newer');
    const recOld = JSON.parse(fs.readFileSync(pOld, 'utf8'));
    const recNew = JSON.parse(fs.readFileSync(pNew, 'utf8'));
    recOld.updatedAt = '2026-12-28T09:00:00+08:00';
    recNew.updatedAt = '2026-12-28T02:00:00.000Z';
    fs.writeFileSync(pOld, JSON.stringify(recOld), 'utf8');
    fs.writeFileSync(pNew, JSON.stringify(recNew), 'utf8');

    const listed = await listBotKstarEnvelopes(UID);
    expect(listed.map((e) => e.id)).toEqual(['env-tz-newer', 'env-tz-older']);
  });

  it('aborts ontology observation sweep without marking rollback_blocked on transient session account switch', async () => {
    const users = await import('../../../../src/main/features/users');
    const { createOntologyMd, mutateOntologyMd } = await import('../../../../src/main/features/cognition/ontology-md/store');
    const { safeMdReadRefId, mdRecordFingerprintIn } = await import('../../../../src/main/features/cognition/ontology-md/ref-id');
    const { openOrGetBotKstarEnvelope, updateBotKstarEnvelope } = await import('../../../../src/main/features/kstar/envelope-store');
    const {
      saveOntologyObservation,
      readOntologyObservation,
      sweepOntologyObservations,
    } = await import('../../../../src/main/features/kstar/evolution-ontology-observation');

    await createOntologyMd(UID, { id: 'personal', title: 'Ont', scope: 'personal', access: 'task' });
    const v2 = await mutateOntologyMd(UID, 'personal', {
      kind: 'upsertRule',
      title: 'Transient Switch Rule',
      body: 'Body.',
    }, { actor: 'system', sourceRef: 'ksr-transient' });
    const rule = v2.parsed.rules.find((r) => r.title === 'Transient Switch Rule')!;
    const recordId = safeMdReadRefId('rule', 'personal', rule.title, rule.anchorId);
    const fp = mdRecordFingerprintIn(v2.parsed, recordId)!;

    const nowMs = Date.now();
    const sinceIso = new Date(nowMs - 3_600_000).toISOString();
    const untilIso = new Date(nowMs + 86_400_000).toISOString();
    await saveOntologyObservation(UID, {
      schemaVersion: 1,
      ownerId: UID,
      id: 'obs-transient-switch',
      ontologyId: 'personal',
      sourceRef: 'ksr-transient',
      baselineRevision: 1,
      appliedRevision: 2,
      recordIds: [recordId],
      recordVersions: { [recordId]: 2 },
      recordFingerprints: { [recordId]: fp },
      status: 'watching',
      since: sinceIso,
      until: untilIso,
      createdAt: sinceIso,
      updatedAt: sinceIso,
    });

    for (let i = 0; i < 4; i += 1) {
      const id = `env-trans-${i}`;
      const ts = new Date(nowMs - 1_000).toISOString();
      await openOrGetBotKstarEnvelope(UID, {
        id,
        engineTrack: 'cogseed-native',
        triggerKind: 'routine',
        learningPolicy: 'allowed',
        title: id,
        goalText: id,
        knowledge: { ontologyDocIds: ['personal'], l1RuleIds: [recordId] },
      });
      await updateBotKstarEnvelope(UID, id, (cur) => ({
        ...cur,
        phase: 'closed',
        closedAt: ts,
        userConfirmation: { status: 'missed', decidedAt: ts },
      }));
    }

    // Switch active account away before sweeping
    users.activateUser('other-active-user');
    const res = await sweepOntologyObservations(UID, nowMs + 1_000);
    expect(res).toEqual({ rolledBack: 0, healthy: 0, blocked: 0 });
    expect((await readOntologyObservation(UID, 'obs-transient-switch'))?.status).toBe('watching');
  });

  it('records skill observation rollback_blocked and stops infinite retry on permanent rollback failure', async () => {
    const { openOrGetBotKstarEnvelope, updateBotKstarEnvelope } = await import('../../../../src/main/features/kstar/envelope-store');
    const skillEvo = await import('../../../../src/main/features/skill_evolution/service');
    const { sweepSkillObservations } = await import('../../../../src/main/features/kstar/evolution-skill-observation');

    const nowMs = Date.now();
    const promotedAt = new Date(nowMs - 3_600_000).toISOString();
    const watchUntil = new Date(nowMs + 86_400_000).toISOString();

    for (let i = 0; i < 4; i += 1) {
      const id = `env-sk-block-${i}`;
      const ts = new Date(nowMs - 1_000).toISOString();
      await openOrGetBotKstarEnvelope(UID, {
        id,
        engineTrack: 'cogseed-native',
        triggerKind: 'routine',
        learningPolicy: 'allowed',
        title: id,
        goalText: id,
      });
      await updateBotKstarEnvelope(UID, id, (cur) => ({
        ...cur,
        phase: 'closed',
        closedAt: ts,
        knowledge: { ...cur.knowledge, invokedSkills: [{ skillId: 'stuck-skill', version: 'v2', status: 'ok', at: ts }] },
        userConfirmation: { status: 'missed', decidedAt: ts },
      }));
    }

    const listSpy = vi.spyOn(skillEvo, 'listSkillEvolutionProposals').mockReturnValue([{
      schemaVersion: 1,
      id: 'sep-perm-block-1',
      skillId: 'stuck-skill',
      status: 'promoted',
      promotionMode: 'kstar',
      promotedVersion: 'v2',
      promotedAt,
      updatedAt: promotedAt,
      watchUntil,
      regression: 'watching',
    } as never]);
    const rollbackSpy = vi.spyOn(skillEvo, 'rollbackSkillEvolutionForKstar').mockResolvedValue({
      rolledBack: false,
      reason: 'promoted evolution binding changed',
    });

    try {
      const first = await sweepSkillObservations(UID, nowMs + 1_000);
      expect(first.blocked).toBe(1);
      expect(rollbackSpy).toHaveBeenCalledTimes(1);

      // Second sweep must skip the blocked proposal rather than retrying forever
      const second = await sweepSkillObservations(UID, nowMs + 2_000);
      expect(second.blocked).toBe(0);
      expect(rollbackSpy).toHaveBeenCalledTimes(1);
    } finally {
      listSpy.mockRestore();
      rollbackSpy.mockRestore();
    }
  });
});

describe('confirmBotEnvelopeReview resets review.status to pending on rerun', () => {
  it('resets completed review.status to pending on missed verdict or met with note, but not plain met', async () => {
    const { openOrGetBotKstarEnvelope, updateBotKstarEnvelope } = await import('../../../../src/main/features/kstar/envelope-store');
    const { confirmBotEnvelopeReview } = await import('../../../../src/main/features/kstar/bot-kstar-review');

    const at = new Date().toISOString();
    for (const id of ['env-rev-missed', 'env-rev-met-note', 'env-rev-met-plain']) {
      await openOrGetBotKstarEnvelope(UID, {
        id,
        engineTrack: 'group-chat',
        triggerKind: 'interactive',
        learningPolicy: 'allowed',
        title: id,
        goalText: id,
      });
      await updateBotKstarEnvelope(UID, id, (cur) => ({
        ...cur,
        phase: 'closed',
        closedAt: at,
        review: { status: 'completed', outcome: 'met_expected', updatedAt: at },
      }));
    }

    const missed = await confirmBotEnvelopeReview(UID, { envelopeId: 'env-rev-missed', verdict: 'missed', note: 'wrong output' });
    expect(missed.review?.status).toBe('pending');

    const metNote = await confirmBotEnvelopeReview(UID, { envelopeId: 'env-rev-met-note', verdict: 'met', note: 'keep format concise' });
    expect(metNote.review?.status).toBe('pending');

    const metPlain = await confirmBotEnvelopeReview(UID, { envelopeId: 'env-rev-met-plain', verdict: 'met' });
    expect(metPlain.review?.status).toBe('completed');
  });
});

describe('observability-metrics pending count & listRunTraces multi-day ordering', () => {
  it('only counts userConfirmation.status === pending in reviews.pending and counts envelope userConfirmation alongside turn traces', async () => {
    const { openOrGetBotKstarEnvelope, updateBotKstarEnvelope } = await import('../../../../src/main/features/kstar/envelope-store');
    const { appendRunTrace } = await import('../../../../src/main/features/kstar/run-trace-store');
    const { collectKstarObservabilitySummary } = await import('../../../../src/main/features/kstar/observability-metrics');

    const at = new Date().toISOString();
    // Auto-reviewed Routine envelope WITHOUT userConfirmation must NOT count as pending
    await openOrGetBotKstarEnvelope(UID, {
      id: 'env-routine-auto',
      engineTrack: 'cogseed-native',
      triggerKind: 'routine',
      learningPolicy: 'allowed',
      title: 'auto routine',
      goalText: 'auto routine',
    });
    await updateBotKstarEnvelope(UID, 'env-routine-auto', (cur) => ({
      ...cur,
      phase: 'closed',
      closedAt: at,
      review: { status: 'completed', outcome: 'met_expected', updatedAt: at },
    }));

    // Interactive envelope WITH turn RunTrace AND userConfirmation missed
    await appendRunTrace(UID, {
      schemaVersion: 1,
      ownerId: UID,
      id: 'rt-turn-int-99',
      kind: 'turn',
      cid: 'conv-int-99',
      turnId: 'turn-int-99',
      ts: at,
      status: 'completed',
      toolTotal: 1,
    });
    await openOrGetBotKstarEnvelope(UID, {
      id: 'env-int-99',
      rootRunId: 'env-int-99',
      turnId: 'turn-int-99',
      engineTrack: 'group-chat',
      triggerKind: 'interactive',
      learningPolicy: 'allowed',
      title: 'interactive confirmed',
      goalText: 'interactive confirmed',
    });
    await updateBotKstarEnvelope(UID, 'env-int-99', (cur) => ({
      ...cur,
      phase: 'closed',
      closedAt: at,
      userConfirmation: { status: 'missed', decidedAt: at },
      review: { status: 'completed', outcome: 'worse_than_expected', updatedAt: at },
    }));

    const summary = await collectKstarObservabilitySummary(UID);
    expect(summary.evolutionApproval.reviews.pending).toBe(0);
    expect(summary.evolutionApproval.reviews.confirmed).toBe(1);
    expect(summary.latencyAndCost.userRejectedCount).toBe(1);
  });

  it('returns the newest limit traces across multiple day files without dropping today rows', async () => {
    const { appendRunTrace, listRunTraces } = await import('../../../../src/main/features/kstar/run-trace-store');

    for (const id of ['y1', 'y2', 'y3']) {
      await appendRunTrace(UID, {
        schemaVersion: 1,
        ownerId: UID,
        id,
        kind: 'turn',
        cid: 'conv-1',
        turnId: id,
        ts: '2026-12-27T10:00:00.000Z',
        status: 'completed',
      });
    }
    for (const id of ['t1', 't2']) {
      await appendRunTrace(UID, {
        schemaVersion: 1,
        ownerId: UID,
        id,
        kind: 'turn',
        cid: 'conv-1',
        turnId: id,
        ts: '2026-12-28T10:00:00.000Z',
        status: 'completed',
      });
    }

    const rows = await listRunTraces(UID, { days: 7, limit: 3 });
    expect(rows.map((r) => r.id)).toEqual(['y3', 't1', 't2']);
  });

  it('propagates capture_model_failure_hold from createNightlyRunOptions', async () => {
    const { updateRecallCaptureSettings } = await import('../../../../src/main/features/cognition/capture-settings');
    const budget = await import('../../../../src/main/features/cognition/capture-model-budget');
    const { createNightlyRunOptions } = await import('../../../../src/main/features/kstar/nightly-authorization');

    await updateRecallCaptureSettings(UID, { enabled: true, modelCandidates: [] });
    const holdSpy = vi.spyOn(budget, 'isCaptureModelFailureHeld').mockResolvedValue(true);
    try {
      const options = await createNightlyRunOptions(UID);
      expect(options).toEqual({ heldReason: 'capture_model_failure_hold' });
    } finally {
      holdSpy.mockRestore();
    }
  });
});
