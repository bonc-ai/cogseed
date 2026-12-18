import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
const mocks = vi.hoisted(() => ({ uid: 'a1-user', send: vi.fn(), build: vi.fn(), find: vi.fn(), bind: vi.fn(), admit: vi.fn() }));
vi.mock('../../../../src/main/features/users', () => ({ getActiveUserId: () => mocks.uid }));
vi.mock('../../../../src/main/features/p3394_bridge/gateway-dispatch-gate.js', () => ({ gatewayDispatchBlock: async () => null }));
vi.mock('../../../../src/main/features/local_agents/registry.js', () => ({ detectOne: vi.fn() }));
vi.mock('../../../../src/main/features/p3394_bridge/app-wiring', () => ({
  getP3394OutboundHub: () => ({ sendAndWait: mocks.send, findHostExecution: mocks.find }),
  listP3394Peers: async () => [{ agent_id: 'hermes', endpoints: ['fixture-only'] }],
  getP3394BridgeHandle: () => ({ ownerUserId: 'a1-user', assertCurrentAccount: () => { expect(mocks.uid).toBe('a1-user'); }, bindSessionCid: mocks.bind }),
}));
vi.mock('../../../../src/main/features/group_chat/execution-receipts', () => ({
  assertOriginalExternalAdmission: mocks.admit,
}));
vi.mock('../../../../src/main/features/p3394_bridge/external-gateways', () => ({ p3394ExternalGatewayIdFor: () => 'hermes', listExternalGateways: () => [], startExternalGateway: vi.fn() }));
vi.mock('../../../../src/main/features/cogseed_backend/p3394-host-adapter', () => ({ buildP3394OutboundEnvelope: mocks.build }));
import { runP3394GatewayTurn } from '../../../../src/main/features/p3394_bridge/p3394-gateway-turn';
import { outboxRecordSubmitted, outboxFilePath, outboxListRecords, outboxListForReplay, outboxFindHostExecution, validateHostExecutionBinding } from '../../../../src/main/features/p3394_bridge/outbound-outbox';
import { backgroundJobsFile, getBackgroundJob, listUndeliveredBackgroundJobs, loadBackgroundJobs, putBackgroundJob, patchBackgroundJob, requeueBackgroundJob } from '../../../../src/main/features/p3394_bridge/background-job-store';
import { resolveSessionPath } from '../../../../src/main/model/core-agent/session-store';

const parent = { toolUseId: 'sdk-real-provider-call', toolName: 'dispatch_to', sessionId: 'gconv-a1-parent', turnId: 17,
  uiTurnId: 'parent-ui-turn', sourceMessageId: 'parent-real-message', actorId: 'commander', runId: 'group-run', rootTaskId: 'root-task', observedTaskId: 'parent-observed-task' };
const binding = () => ({ uid: mocks.uid, cid: 'cid-a1', actorId: 'child-agent', turnId: 'child-ui-turn', executionId: 'child-execution',
  runId: 'group-run', rootTaskId: 'root-task', observedTaskId: 'child-observed-task', sourceMessageId: 'child-synthetic-message',
  workflowStepId: 'wstep-real', workflowRunId: 'wrun-real', workflowAttempt: 2, nested: true, parentInvocation: { ...parent } });
const envelope = () => ({ message_id: 'wire-message', session_id: 'wire-session', task_id: 'wire-task', kind: 'task' as const, performative: 'request', sender: { agent_id: 'cogseed' }, recipients: [{ agent_id: 'hermes' }], payload: { parts: [{ type: 'text' as const, text: 'task' }] } });
const job = (jobId = 'bg-a1-job') => ({ job_id: jobId, peer: 'hermes', reply_endpoint: 'fixture', reply_token: 'fixture-token', deadline: '2099-01-01T00:00:00.000Z', state: 'pending' as const, accepted_at: '2026-01-01T00:00:00.000Z', updated_at: '2026-01-01T00:00:00.000Z', session_id: 'wire-session', conversation_id: 'cid-a1', task_id: 'wire-task' });
let sessionFile: string;
beforeEach(() => {
  mocks.bind.mockReset().mockResolvedValue(undefined);
  mocks.admit.mockReset().mockResolvedValue(() => {});
  mocks.uid = 'a1-user'; mocks.send.mockReset(); mocks.find.mockReset().mockReturnValue(undefined); mocks.build.mockReset().mockImplementation(envelope);
  sessionFile = resolveSessionPath(mocks.uid, parent.sessionId); fs.mkdirSync(path.dirname(sessionFile), { recursive: true });
  fs.writeFileSync(sessionFile, JSON.stringify({ role: 'assistant', turnId: 17, content: [{ type: 'tool_use', id: parent.toolUseId, name: parent.toolName, input: { to: 'child-agent' } }] }) + '\n');
  for (const f of [outboxFilePath(), backgroundJobsFile(mocks.uid)]) fs.rmSync(f, { force: true });
  mocks.send.mockImplementation(async (_peer, env, _onStream, options) => { outboxRecordSubmitted(env, 'hermes', options?.hostBinding); (await options.authorizeBeforeSend())(); return { text: 'ok' }; });
});
afterEach(() => { for (const f of [sessionFile, outboxFilePath(), backgroundJobsFile('a1-user')]) fs.rmSync(f, { force: true }); });

describe('A1 exact LOCAL parent/attempt binding', () => {
  it('accepts complete actual identities and preserves distinct child/parent ids only in local outbox', async () => {
    const b = binding(); expect(validateHostExecutionBinding(b)).toBe(true);
    const result = await runP3394GatewayTurn({ uid: mocks.uid, cid: b.cid, agent: { agent_id: b.actorId }, cli: 'hermes', prompt: 'task', ...b } as any);
    expect(result.error).toBeUndefined(); expect(mocks.send).toHaveBeenCalledTimes(1);
    expect(mocks.admit).toHaveBeenCalledTimes(2);
    expect(mocks.admit).toHaveBeenCalledWith(mocks.uid, b);
    expect(mocks.bind).toHaveBeenCalledWith('wire-session', b.cid);
    expect(outboxListRecords()[0].hostBinding).toEqual(b);
    expect(outboxFindHostExecution(b as any)?.message_id).toBe('wire-message'); expect(outboxListForReplay()).toEqual([]);
    const wire = mocks.send.mock.calls[0][1]; expect(wire).toEqual(envelope());
    expect(JSON.stringify(wire)).not.toContain(parent.toolUseId); expect(JSON.stringify(mocks.build.mock.calls)).not.toContain(parent.toolUseId);
    expect(fs.readFileSync(sessionFile, 'utf8')).not.toContain('interrupted');
  });
  it.each(['unknown', 'partial-persistent', 'wrong-tool', 'zero-turn', 'string-turn', 'conflicting-run', 'conflicting-root', 'attempt-no-step', 'attempt-no-run', 'bad-attempt', 'unknown-parent'])('strictly rejects malformed/conflicting %s', shape => {
    const b: any = binding();
    if (shape === 'unknown') b.remoteMetadata = {};
    if (shape === 'partial-persistent') delete b.parentInvocation.uiTurnId;
    if (shape === 'wrong-tool') b.parentInvocation.toolName = 'read_file';
    if (shape === 'zero-turn') b.parentInvocation.turnId = 0;
    if (shape === 'string-turn') b.parentInvocation.turnId = '17';
    if (shape === 'conflicting-run') b.parentInvocation.runId = 'other-run';
    if (shape === 'conflicting-root') b.parentInvocation.rootTaskId = 'other-root';
    if (shape === 'attempt-no-step') delete b.workflowStepId;
    if (shape === 'attempt-no-run') delete b.workflowRunId;
    if (shape === 'bad-attempt') b.workflowAttempt = 1.5;
    if (shape === 'unknown-parent') b.parentInvocation.extra = 'prose';
    expect(validateHostExecutionBinding(b)).toBe(false);
    expect(() => outboxRecordSubmitted(envelope() as any, 'hermes', b)).toThrow(/binding/);
  });
  it('keeps legacy binding string acceptance when new optional parent/attempt identity is absent', () => {
    const legacy: any = binding(); delete legacy.parentInvocation; delete legacy.workflowAttempt; delete legacy.workflowRunId;
    legacy.sourceMessageId = ' legacy-source '; // Previously accepted by the frozen F3a validator.
    expect(validateHostExecutionBinding(legacy)).toBe(true);
    outboxRecordSubmitted(envelope() as any, 'hermes', legacy);
    expect(outboxFindHostExecution(legacy)?.hostBinding).toEqual(legacy);
  });
  it('supports legacy absence and nonpersistent invocation without inventing session/turn ids', async () => {
    const b: any = binding(); delete b.parentInvocation; delete b.workflowAttempt; delete b.workflowRunId;
    expect(validateHostExecutionBinding(b)).toBe(true);
    b.parentInvocation = { toolUseId: 'direct-call', toolName: 'dispatch_to' }; expect(validateHostExecutionBinding(b)).toBe(true);
    await runP3394GatewayTurn({ uid: mocks.uid, cid: b.cid, agent: { agent_id: b.actorId }, cli: 'hermes', prompt: 'task', ...b });
    expect(outboxListRecords()[0].hostBinding).toEqual(b);
  });
  it('refuses a valid SDK call with no original admission before sending', async () => {
    mocks.admit.mockRejectedValueOnce(new Error('original policy-backed admission unavailable'));
    const b = binding();
    const result = await runP3394GatewayTurn({ ...b, agent: { agent_id: b.actorId }, cli: 'hermes', prompt: 'task' } as any);
    expect(result).toMatchObject({ failureCode: 'p3394_parent_invocation_invalid', deliveryPhase: 'pre_send' });
    expect(mocks.send).not.toHaveBeenCalled();
    expect(mocks.bind).not.toHaveBeenCalled();
  });
  it('requires actual child UI turn identity for a persistent parent rather than substituting execution id', async () => {
    const b: any = binding(); delete b.turnId;
    const result = await runP3394GatewayTurn({ uid: b.uid, cid: b.cid, agent: { agent_id: b.actorId }, cli: 'hermes', prompt: 'task', ...b });
    expect(result).toMatchObject({ failureCode: 'p3394_parent_invocation_invalid', deliveryPhase: 'pre_send' }); expect(mocks.send).not.toHaveBeenCalled();
  });
  it.each(['missing', 'account'])('reports truthful pre-send failure when parent proof changes across await: %s', async shape => {
    const b = binding();
    const pending = runP3394GatewayTurn({ uid: b.uid, cid: b.cid, agent: { agent_id: b.actorId }, cli: 'hermes', prompt: 'task', ...b } as any);
    if (shape === 'missing') fs.unlinkSync(sessionFile); else mocks.uid = 'switched-account';
    const result = await pending;
    const code = shape === 'account' ? 'p3394_original_conversation_unproven' : 'p3394_parent_invocation_invalid';
    expect(result).toMatchObject({ error: code, failureCode: code, failureKind: 'config', deliveryPhase: 'pre_send' });
    expect(mocks.send).not.toHaveBeenCalled();
  });
  it.each(['missing', 'name', 'turn', 'duplicate', 'account'])('refuses bound wire send when canonical parent proof fails: %s', async shape => {
    if (shape === 'missing') fs.unlinkSync(sessionFile);
    if (shape === 'name' || shape === 'turn') { const row = JSON.parse(fs.readFileSync(sessionFile, 'utf8')); if (shape === 'name') row.content[0].name = 'hand_off_to'; else row.turnId = 18; fs.writeFileSync(sessionFile, JSON.stringify(row) + '\n'); }
    if (shape === 'duplicate') fs.appendFileSync(sessionFile, fs.readFileSync(sessionFile));
    const b = binding(); if (shape === 'account') mocks.uid = 'other-active-user';
    const result = await runP3394GatewayTurn({ uid: b.uid, cid: b.cid, agent: { agent_id: b.actorId }, cli: 'hermes', prompt: 'task', ...b } as any);
    expect(result).toMatchObject({ failureCode: 'p3394_parent_invocation_invalid', deliveryPhase: 'pre_send' }); expect(mocks.send).not.toHaveBeenCalled(); expect(mocks.build).not.toHaveBeenCalled();
  });
});

describe('A1 optional background binding + per-job quarantine', () => {
  it('roundtrips valid local binding and keeps legacy absence distinguishable', () => {
    putBackgroundJob(mocks.uid, { ...job(), hostBinding: binding() } as any); putBackgroundJob(mocks.uid, job('bg-legacy'));
    expect(getBackgroundJob(mocks.uid, 'bg-a1-job')?.hostBinding).toEqual(binding()); expect(getBackgroundJob(mocks.uid, 'bg-legacy')).not.toHaveProperty('hostBinding');
  });
  it('quarantines duplicate conflicting identity for one id while preserving all raw rows across unrelated writes', () => {
    const file = backgroundJobsFile(mocks.uid); fs.mkdirSync(path.dirname(file), { recursive: true });
    const rows = [{ ...job('bg-conflict'), hostBinding: binding() }, { ...job('bg-conflict'), hostBinding: { ...binding(), executionId: 'another-execution' } }, job('bg-valid')];
    fs.writeFileSync(file, JSON.stringify({ schema_version: 1, jobs: rows }));
    expect(getBackgroundJob(mocks.uid, 'bg-conflict')).toMatchObject({ state: 'isolated', hostBindingError: { code: 'p3394_host_binding_invalid' } });
    expect(listUndeliveredBackgroundJobs(mocks.uid).map(j => j.job_id)).toEqual(['bg-valid']);
    patchBackgroundJob(mocks.uid, 'bg-valid', { attempts: 1 });
    const saved = JSON.parse(fs.readFileSync(file, 'utf8')).jobs;
    expect(saved).toContainEqual(rows[0]); expect(saved).toContainEqual(rows[1]);
  });
  it.each(['bad-binding', 'wrong-account', 'wrong-conversation', 'null-binding', 'bad-record'])('retains invalid declared job-id as isolated with raw evidence; unrelated job still writable: %s', shape => {
    const bad: any = { ...job('bg-corrupt'), hostBinding: binding() };
    if (shape === 'bad-binding') bad.hostBinding.parentInvocation.turnId = 0;
    if (shape === 'wrong-account') bad.hostBinding.uid = 'other';
    if (shape === 'wrong-conversation') bad.hostBinding.cid = 'other';
    if (shape === 'null-binding') bad.hostBinding = null;
    if (shape === 'bad-record') { bad.hostBinding = {}; delete bad.peer; delete bad.state; }
    const file = backgroundJobsFile(mocks.uid); fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, JSON.stringify({ schema_version: 1, jobs: [bad, job('bg-valid')] }));
    const before = fs.readFileSync(file, 'utf8');
    expect(getBackgroundJob(mocks.uid, 'bg-corrupt')).toMatchObject({ state: 'isolated', hostBindingError: { code: 'p3394_host_binding_invalid', rawRecord: bad } });
    expect(fs.readFileSync(file, 'utf8')).toBe(before); expect(listUndeliveredBackgroundJobs(mocks.uid).map(j => j.job_id)).toEqual(['bg-valid']);
    expect(() => patchBackgroundJob(mocks.uid, 'bg-corrupt', { state: 'finished' })).toThrow(/binding/);
    expect(() => putBackgroundJob(mocks.uid, job('bg-corrupt'))).toThrow(/binding/); expect(requeueBackgroundJob(mocks.uid, 'bg-corrupt')).toBe(false);
    patchBackgroundJob(mocks.uid, 'bg-valid', { attempts: 1 }); putBackgroundJob(mocks.uid, job('bg-another'));
    expect(JSON.parse(fs.readFileSync(file, 'utf8')).jobs).toContainEqual(bad);
    expect(loadBackgroundJobs(mocks.uid).find(j => j.job_id === 'bg-valid')?.attempts).toBe(1);
  });
});


describe('A1 declared attempt proof requires binding', () => {
  const cases: Array<[string, unknown, Record<string, unknown>]> = [
    ['run / missing execution', undefined, { workflowRunId: 'wrun-real' }],
    ['empty run / blank execution', '', { workflowRunId: '' }],
    ['false run / zero execution', 0, { workflowRunId: false }],
    ['attempt / missing execution', undefined, { workflowRunId: 'wrun-real', workflowAttempt: 2 }],
    ['zero attempt / blank execution', '', { workflowAttempt: 0 }],
    ['false attempt / null execution', null, { workflowAttempt: false }],
    ['parent / blank execution', '', { parentInvocation: parent }],
    ['null parent / missing execution', undefined, { parentInvocation: null }],
    ['false parent / zero execution', 0, { parentInvocation: false }],
    ['undefined run / bound execution', 'child-execution', { workflowRunId: undefined }],
    ['undefined attempt / bound execution', 'child-execution', { workflowRunId: 'wrun-real', workflowAttempt: undefined }],
    ['undefined parent / bound execution', 'child-execution', { parentInvocation: undefined }],
    ['null run / bound execution', 'child-execution', { workflowRunId: null }],
    ['null attempt / bound execution', 'child-execution', { workflowAttempt: null }],
    ['empty attempt / bound execution', 'child-execution', { workflowAttempt: '' }],
    ['zero parent / bound execution', 'child-execution', { parentInvocation: 0 }],
    ['run / whitespace execution', '   ', { workflowRunId: 'wrun-real' }],
  ];
  it.each(cases)('rejects declared %s before envelope/hub send', async (_label, executionId, proof) => {
    const input = { uid: mocks.uid, cid: 'cid-a1', agent: { agent_id: 'child-agent' }, cli: 'hermes', prompt: 'task',
      turnId: 'child-ui-turn', workflowStepId: 'wstep-real',
      ...(executionId !== undefined ? { executionId } : {}), ...proof };
    const result = await runP3394GatewayTurn(input as unknown as Parameters<typeof runP3394GatewayTurn>[0]);
    expect(result).toMatchObject({ error: 'p3394_parent_invocation_invalid', failureCode: 'p3394_parent_invocation_invalid', failureKind: 'config', deliveryPhase: 'pre_send' });
    expect(mocks.build).not.toHaveBeenCalled(); expect(mocks.send).not.toHaveBeenCalled();
  });
  it('keeps truly absent new fields compatible with unbound legacy dispatch', async () => {
    const result = await runP3394GatewayTurn({ uid: mocks.uid, cid: 'cid-a1', agent: { agent_id: 'child-agent' }, cli: 'hermes', prompt: 'task' });
    expect(result.error).toBeUndefined(); expect(mocks.send).toHaveBeenCalledTimes(1);
    expect(mocks.send.mock.calls[0][3]).not.toHaveProperty('hostBinding');
    expect(mocks.send.mock.calls[0][1]).toEqual(envelope());
  });
});
