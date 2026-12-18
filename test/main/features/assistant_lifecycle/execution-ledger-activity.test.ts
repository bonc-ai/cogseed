/** Tests-only execution review regressions. Real policy seals/checkpoints,
 * ledger decoder, run writer/readback and strict activity API; no validator,
 * reader, SDK/provider or executor mocks. These are durable ledger contracts,
 * not an end-to-end claim of source authorization or actual final delivery.
 * The only tool bodies below return small synthetic local values. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import type { AgentTool, ToolContext } from '#core-agent';
import type { CompletionPolicyCapture, CompletionPolicyTransition, PolicyCall } from '../../../../src/main/model/core-agent/completion-policy';
import type { ExecutionOwner, RunContinuationClaim, RunExecutionLedger, RunExecutionReceipt, RunPolicyBatch, RunPolicyParentContext } from '../../../../src/main/features/group_chat/execution-receipts';
import type { RunRecord } from '../../../../src/main/features/group_chat/run_store';

const uid = 'execution-ledger-user';
const agentId = 'execution-ledger-agent';
const cid = 'execution-ledger-cid';
let root: string;
let previousRoot: string | undefined;

beforeEach(() => {
  previousRoot = process.env.COGSEED_WORKSPACE_ROOT;
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'execution-ledger-activity-'));
  process.env.COGSEED_WORKSPACE_ROOT = root;
  vi.resetModules();
  // A fixture/import accidentally reaching a provider must fail immediately.
  vi.stubGlobal('fetch', () => { throw new Error('execution ledger fixture forbids network'); });
});
afterEach(() => {
  vi.restoreAllMocks();
  syncBuiltinESMExports();
  vi.unstubAllGlobals();
  if (previousRoot === undefined) delete process.env.COGSEED_WORKSPACE_ROOT;
  else process.env.COGSEED_WORKSPACE_ROOT = previousRoot;
  fs.rmSync(root, { recursive: true, force: true });
});

const clone = <T>(value: T): T => structuredClone(value);
// The consumed contract hashes retained calls in stable JSON order. Policy
// plans/transitions themselves are minted by the real controller below.
function sealHash(value: unknown): string {
  const stable = (v: unknown): unknown => Array.isArray(v) ? v.map(stable)
    : v && typeof v === 'object'
      ? Object.fromEntries(Object.entries(v).filter(([, x]) => x !== undefined)
        .sort(([a], [b]) => a.localeCompare(b)).map(([k, x]) => [k, stable(x)])) : v;
  return createHash('sha256').update(JSON.stringify(stable(value))).digest('hex');
}
const dispatch = (toolUseId: string): PolicyCall => ({ toolUseId, toolName: 'dispatch_to',
  input: { to: agentId, message: 'Synthetic scoped work' }, executionMode: 'parallel' });
const ordinary = (toolUseId: string): PolicyCall => ({ toolUseId, toolName: 'ordinary_fixture',
  input: { subject: 'Synthetic local observation' }, executionMode: 'parallel' });

async function fixture() {
  const store = await import('../../../../src/main/features/group_chat/run_store');
  const receipts = await import('../../../../src/main/features/group_chat/execution-receipts');
  const run = await store.createRun({ uid, cid, submittedText: 'Synthetic ledger activity',
    memberAgentIds: [agentId], mentionAgentIds: [agentId], personalBotOwnerId: agentId });
  if (!run) throw new Error('ledger fixture run creation failed');
  const context: RunPolicyParentContext = { cid, runId: run.run_id, sessionId: 'gconv-ledger-original',
    uiTurnId: 'parent-ui-turn', sourceMessageId: 'source-message', actorId: agentId,
    rootTaskId: 'task-ledger-root', observedTaskId: 'task-ledger-parent' };
  return { store, receipts, run, context, file: store.runFileOf(uid, cid, run.run_id) };
}
type Fixture = Awaited<ReturnType<typeof fixture>>;

/** Drive the real original policy boundaries directly, without constructing a
 * runner or calling a model. Every capture and completed transition is real;
 * deliberately unfinished calls remain only captured, as after interruption. */
async function policyBatch(f: Fixture, calls: PolicyCall[], messageIndex: number,
  context: RunPolicyParentContext = f.context, turnId = 1) {
  const { createCompletionPolicyController } = await import('../../../../src/main/model/core-agent/completion-policy');
  const { createToolFailureGuard, createToolFailureBreaker } = await import('../../../../src/main/model/core-agent/tool-failure-guard');
  const { capToolResult } = await import('../../../../src/main/util/tool-result-cap');
  const captures: CompletionPolicyCapture[] = [];
  const chain: CompletionPolicyTransition[] = [];
  const guard = createToolFailureGuard({});
  const toolResultsDir = path.join(root, 'synthetic-policy-results', context.sessionId);
  const policy = createCompletionPolicyController({
    scope: { accountId: uid, sessionId: context.sessionId, toolResultsDir },
    maxInlineTokens: 8000, guard,
    breaker: createToolFailureBreaker({ guard, endTurnInParallel: false }),
    assertAccount() { /* Pure policy fixture; no account authority is minted. */ },
    callbacks: {
      async beforeInvocation(capture) { captures.push(clone(capture)); },
      async onCompletion(transition) { chain.push(clone(transition)); },
    },
    readCluster() {
      const content = calls.map(c => ({ type: 'tool_use', id: c.toolUseId, name: c.toolName, input: clone(c.input) }));
      return { messageIndex, turnId, row: { role: 'assistant', turnId, content },
        calls: content.map(c => ({ id: c.id, name: c.name, input: c.input })) };
    },
    isUnknown() { return false; },
    normalizeUnknown() { throw new Error('unknown fixture output is not a completed result'); },
  });
  const tools: AgentTool[] = [...new Set(calls.map(c => c.toolName))].map(name => ({ name,
    description: 'Synthetic ledger result only', inputSchema: { type: 'object' }, executionMode: 'parallel',
    async execute() { return { content: `Synthetic completed result for ${name}` }; },
  }));
  const wrapped = policy.wrapTools(tools);
  const state = { toolResultInlineLedger: { initialTokens: 8000, remainingTokens: 8000 } };
  const contexts = new Map<string, ToolContext>();
  for (const call of calls) {
    const ctx: ToolContext = { state, invocation: { sessionId: context.sessionId, turnId,
      toolUseId: call.toolUseId, toolName: call.toolName } };
    contexts.set(call.toolUseId, ctx);
    await policy.beforeExecute(call.toolName, clone(call.input), ctx);
  }
  if (!captures[0]) throw new Error('real policy produced no capture');
  const batch: RunPolicyBatch = { context: clone(context), inputSnapshot: clone(f.run.input_snapshot),
    plan: clone(captures[0].plan),
    dispatchTargets: calls.filter(c => ['dispatch_to', 'hand_off_to'].includes(c.toolName))
      .map(c => ({ toolUseId: c.toolUseId, actorId: agentId })),
    captures, chain, head: { order: 0, hash: captures[0].plan.sha256, state: clone(captures[0].plan.initial) } };
  const completed = new Set<string>();
  return { batch, async finish(toolUseId: string) {
    const call = calls.find(c => c.toolUseId === toolUseId);
    const ctx = contexts.get(toolUseId);
    const tool = wrapped.find(t => t.name === call?.toolName);
    if (!call || !ctx || !tool || completed.has(toolUseId)) throw new Error('invalid fixture completion');
    const raw = await tool.execute(clone(call.input), ctx);
    const transformed = policy.afterExecute(tool, clone(call.input), raw, ctx);
    await policy.transform(call.toolName, transformed, ctx, proof => capToolResult(call.toolName, transformed, ctx,
      { toolResultsDir, maxInlineTokens: 8000, ...proof }));
    const last = chain.at(-1);
    if (!last || last.invocation.toolUseId !== toolUseId) throw new Error('real policy completion missing');
    completed.add(toolUseId);
    batch.head = { order: last.order, hash: last.sha256, state: clone(last.after) };
  } };
}

function completedExecution(batch: RunPolicyBatch, suffix: string): RunExecutionReceipt {
  const target = batch.dispatchTargets[0];
  const call = batch.plan.cluster.calls.find(c => c.toolUseId === target?.toolUseId);
  if (!target || !call) throw new Error('fixture requires an actual dispatch target');
  const c = batch.context;
  const owner: ExecutionOwner = { uid, cid, runId: c.runId, rootTaskId: c.rootTaskId,
    observedTaskId: `task-child-${suffix}`, sourceMessageId: `child-source-${suffix}`,
    actorId: target.actorId, turnId: `child-turn-${suffix}`, executionId: `turn-child-turn-${suffix}`,
    workflowStepId: `workflow-step-${suffix}`, workflowRunId: `workflow-run-${suffix}`, workflowAttempt: 1,
    parentInvocation: { toolUseId: call.toolUseId, toolName: call.toolName as 'dispatch_to',
      sessionId: c.sessionId, turnId: batch.plan.cluster.turnId, uiTurnId: c.uiTurnId,
      sourceMessageId: c.sourceMessageId, actorId: c.actorId, runId: c.runId,
      rootTaskId: c.rootTaskId, observedTaskId: c.observedTaskId },
    nested: true, fromActorId: c.actorId, outputDelivery: 'process' };
  return { owner, kind: 'native', policy: { planHash: batch.plan.sha256,
    producer: { workerName: 'Synthetic assistant', workflowStepId: owner.workflowStepId,
      outputDelivery: 'process', fromActorId: c.actorId } },
    settlement: { terminal: 'done', messageId: `child-result-${suffix}`, taskStatus: 'completed',
      workflowStatus: 'completed', artifacts: [] } };
}
function ledgerFor(batches: RunPolicyBatch[], executions: RunExecutionReceipt[],
  continuations: RunContinuationClaim[] = []): RunExecutionLedger {
  return { executions, continuations, policyBatches: batches,
    parentResults: batches.flatMap(b => b.chain.map(t => ({ invocation: clone(t.invocation), result: clone(t.canonical) }))) };
}
function claimFor(f: Fixture, batch: RunPolicyBatch, execution: RunExecutionReceipt, suffix: string): RunContinuationClaim {
  const retained = batch.plan.cluster.calls.map(call => {
    const t = batch.chain.find(t => t.invocation.toolUseId === call.toolUseId && t.invocation.toolName === call.toolName);
    if (!t) throw new Error('cannot construct claim from incomplete batch');
    return { toolUseId: call.toolUseId, toolName: call.toolName, turnId: batch.plan.cluster.turnId,
      input: clone(call.input), result: clone(t.canonical) };
  });
  return { id: `claim-${suffix}`, messageId: `claim-message-${suffix}`, dispatchTurnId: `claim-turn-${suffix}`,
    parent: clone(execution.owner.parentInvocation), owners: [clone(execution.owner)],
    inputSnapshot: clone(f.run.input_snapshot), audience: [batch.context.actorId], state: 'owed',
    policy: { planHash: batch.plan.sha256, messageIndex: batch.plan.cluster.messageIndex,
      clusterHash: batch.plan.cluster.sha256, headHash: batch.head.hash, canonicalHash: sealHash(retained) } };
}
async function persist(f: Fixture, ledger: RunExecutionLedger) {
  // This assertion is outside the activity assertion: malformed fixtures must
  // fail as setup errors, never pass a negative case by decoder rejection.
  expect(f.receipts.validExecutionLedger(ledger)).toBe(true);
  const saved = await f.store.updateRun(uid, cid, f.run.run_id, (record: RunRecord) => ({ ...record,
    status: 'completed', actors: ledger.executions.map(e => ({ agent_id: e.owner.actorId,
      dispatched: [e.owner.turnId], attempts: 1, terminal: 'done' as const }))
      .filter((row, index, rows) => rows.findIndex(r => r.agent_id === row.agent_id) === index),
    execution_ledger: clone(ledger) }));
  if (!saved) throw new Error('schema-valid fixture rejected by real run writer');
  expect(saved.execution_ledger).toEqual(ledger);
  expect((await f.store.readRun(uid, cid, f.run.run_id))?.execution_ledger).toEqual(ledger);
}
function diskSnapshot(dir = root): unknown[] {
  return fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name)).flatMap(entry => {
    const file = path.join(dir, entry.name), relative = path.relative(root, file);
    return entry.isDirectory() ? [{ path: relative, kind: 'directory' }, ...diskSnapshot(file)]
      : [{ path: relative, kind: entry.isSymbolicLink() ? 'symlink' : 'file',
        bytes: entry.isSymbolicLink() ? fs.readlinkSync(file) : fs.readFileSync(file).toString('hex') }];
  });
}
async function activity(f: Fixture) {
  expect(f.store.listAssistantRunActivityStrict).toBeTypeOf('function');
  const before = diskSnapshot();
  const bytes = fs.readFileSync(f.file), mtime = fs.statSync(f.file).mtimeMs;
  const result = await f.store.listAssistantRunActivityStrict(uid, agentId);
  expect(fs.readFileSync(f.file)).toEqual(bytes);
  expect(fs.statSync(f.file).mtimeMs).toBe(mtime);
  expect(diskSnapshot()).toEqual(before);
  return result;
}
const emptyActivity = { activeTaskIds: [], waitingTaskIds: [], recoverableTaskIds: [], unknownTaskIds: [] };

async function consumedChain() {
  const f = await fixture();
  const a = await policyBatch(f, [dispatch('a-dispatch')], 1);
  const b = await policyBatch(f, [dispatch('b-dispatch')], 3);
  await a.finish('a-dispatch'); await b.finish('b-dispatch');
  const eA = completedExecution(a.batch, 'a'), eB = completedExecution(b.batch, 'b');
  const first = claimFor(f, a.batch, eA, 'a');
  first.state = 'consumed';
  first.consumed = { messageIndex: b.batch.plan.cluster.messageIndex,
    clusterHash: b.batch.plan.cluster.sha256, planHash: b.batch.plan.sha256 };
  const final = claimFor(f, b.batch, eB, 'b');
  final.state = 'settled'; final.receipt = { taskId: b.batch.context.observedTaskId, messageId: 'actual-final-receipt-id' };
  return { f, a, b, eA, eB, first, final };
}

describe('execution ledger activity semantic gaps', () => {
  it('keeps an unfinished ordinary capture unknown after the same batch dispatch has settled', async () => {
    const f = await fixture();
    const b = await policyBatch(f, [dispatch('completed-dispatch'), ordinary('unfinished-observation')], 1);
    await b.finish('completed-dispatch');
    expect(b.batch.captures).toHaveLength(2);
    expect(b.batch.chain).toHaveLength(1);
    expect(b.batch.captures[1].invocation.toolName).toBe('ordinary_fixture');
    await persist(f, ledgerFor([b.batch], [completedExecution(b.batch, 'complete')]));
    const result = await activity(f);
    expect(result.unknownTaskIds).toContain(b.batch.context.observedTaskId);
  });

  it('does not borrow a completed execution with the same toolUseId from another session and turn', async () => {
    const f = await fixture();
    const a = await policyBatch(f, [dispatch('reused-tool-use')], 1);
    const otherContext = { ...f.context, sessionId: 'gconv-ledger-other', uiTurnId: 'other-parent-ui',
      observedTaskId: 'task-other-parent' };
    const b = await policyBatch(f, [dispatch('reused-tool-use')], 1, otherContext, 2);
    await a.finish('reused-tool-use'); await b.finish('reused-tool-use');
    const prior = completedExecution(a.batch, 'prior');
    expect(prior.owner.parentInvocation.toolUseId).toBe(b.batch.dispatchTargets[0].toolUseId);
    expect(prior.owner.parentInvocation.sessionId).not.toBe(b.batch.context.sessionId);
    expect(prior.owner.parentInvocation.turnId).not.toBe(b.batch.plan.cluster.turnId);
    // B's returned canonical alone proves no child execution/settlement.
    await persist(f, ledgerFor([a.batch, b.batch], [prior]));
    const result = await activity(f);
    expect(result.unknownTaskIds).toContain(b.batch.context.observedTaskId);
  });

  it('clears consumed history only when its exact witness successor has a settled final receipt', async () => {
    const { f, a, b, eA, eB, first, final } = await consumedChain();
    expect(first.consumed).toEqual({ messageIndex: final.policy!.messageIndex,
      clusterHash: final.policy!.clusterHash, planHash: final.policy!.planHash });
    await persist(f, ledgerFor([a.batch, b.batch], [eA, eB], [first, final]));
    expect(await activity(f)).toEqual(emptyActivity);
  });

  it('keeps a consumed witness chain unknown when the successor has no final claim receipt', async () => {
    const { f, a, b, eA, eB, first } = await consumedChain();
    // Preserve B itself, its valid seal, canonical and execution. Only the
    // successor final claim is missing; this is a VALID incomplete ledger,
    // not a forged witness that would be rejected by validExecutionLedger.
    await persist(f, ledgerFor([a.batch, b.batch], [eA, eB], [first]));
    const result = await activity(f);
    expect(result.unknownTaskIds).toContain(eA.owner.observedTaskId);
  });

  it('reports no activity for a fully completed batch without an owed continuation', async () => {
    const f = await fixture();
    const b = await policyBatch(f, [dispatch('done-dispatch'), ordinary('done-observation')], 1);
    await b.finish('done-dispatch'); await b.finish('done-observation');
    await persist(f, ledgerFor([b.batch], [completedExecution(b.batch, 'done')]));
    expect(await activity(f)).toEqual(emptyActivity);
  });
});


/** Separate newly discovered contract, NOT covered by the five ledger cases.
 * Physical placement is intentional: no space catalog, UI index or provisioning
 * resolver may be needed to discover this already-existing valid run. */
describe('execution physical space run discovery', () => {
  it.each(['legacy-id', 'display-name'] as const)('discovers a valid pending run in a %s physical space without body reads or provisioning', async kind => {
    const f = await fixture();
    const pending = await f.store.recordRunDispatch(uid, cid, f.run.run_id, agentId, 'physical-space-turn');
    if (!pending) throw new Error('physical space pending fixture rejected');
    expect(pending.status).toBe('running');
    expect(pending.actors).toContainEqual(expect.objectContaining({ agent_id: agentId, terminal: 'pending' }));
    // The original writer and decoder accept these exact bytes before placing
    // them in the supported historical physical layout. No schema mock.
    expect(await f.store.readRun(uid, cid, f.run.run_id)).toEqual(pending);
    const { userSpacesDir, SPACE_DIR_MARKER } = await import('../../../../src/main/paths');
    const sid = 'space-ledger-physical';
    const spaceRoot = path.join(userSpacesDir(uid), kind === 'legacy-id' ? sid : '合成空间 Ledger');
    const chatsRoot = path.join(spaceRoot, 'chats');
    const runFile = path.join(chatsRoot, cid, 'runs', `${f.run.run_id}.json`);
    fs.mkdirSync(path.dirname(runFile), { recursive: true });
    if (kind === 'display-name') fs.writeFileSync(path.join(spaceRoot, SPACE_DIR_MARKER), sid);
    const runBytes = fs.readFileSync(f.file);
    fs.renameSync(f.file, runFile);
    expect(fs.readFileSync(runFile)).toEqual(runBytes);
    expect(fs.existsSync(f.file)).toBe(false); // no duplicate global run can satisfy the assertion
    expect(fs.existsSync(path.join(userSpacesDir(uid), `${sid}.json`))).toBe(false);
    const body = path.join(chatsRoot, `${cid}.jsonl`), index = path.join(chatsRoot, '_index.json');
    fs.writeFileSync(body, 'BUSINESS_BODY_MUST_NOT_BE_READ');
    fs.writeFileSync(index, '{invalid UI index deliberately unrelated to run activity');
    const read = vi.spyOn(fsp, 'readFile');
    syncBuiltinESMExports();
    const result = await activity({ ...f, file: runFile });
    expect(result.activeTaskIds).toContain(`run:${cid}:${f.run.run_id}`);
    expect(read.mock.calls.filter(([file]) => String(file) === runFile)).toHaveLength(1);
    expect(read.mock.calls.some(([file]) => String(file) === body || String(file) === index)).toBe(false);
    // activity() compared the entire temp tree and the run's bytes/mtime;
    // missing metadata/index may not be healed while producing this snapshot.
  });
});
