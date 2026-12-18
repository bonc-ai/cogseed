/** Opt-in Main completion policy proof. No business store, runner construction,
 * provider, scheduling or session writes. Hosts persist callbacks in their own
 * locked ledger and retain account/attempt/authorization responsibility.
 *
 * Failure mutation + cap are synchronous, in actual SDK completion order.
 * Durability is serialized in that same order. The raw-event observer MUST be
 * installed: SDK normalizes host errors, so throwing from a hook alone cannot
 * prevent a false processing-error result from being committed.
 */
import type { AgentRunEvent, AgentTool, ToolContext, ToolResult, ToolInvocationIdentity } from '#core-agent';
import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { capToolResult, DEFAULT_INLINE_RESULT_TOKENS, type ToolResultInlineLedger } from '../../util/tool-result-cap';
import { createToolFailureGuard, createToolFailureBreaker, type ToolFailureCheckpoint, type ToolFailureGuard } from './tool-failure-guard';
import type { CanonicalToolResultReceipt } from '../client';

export const COMPLETION_POLICY_VERSION = 'main-completion-policy-1' as const;
export type PolicyInvocation = Readonly<Required<ToolInvocationIdentity>>;
export interface CompletionScope { accountId: string; sessionId: string; toolResultsDir: string }
export interface PolicyCheckpoint { inline: ToolResultInlineLedger; failure: ToolFailureCheckpoint }
export interface PolicyCall { toolUseId: string; toolName: string; input: Record<string, unknown>; executionMode: 'sequential'|'parallel' }
export interface CompletionPolicyPlan {
  version: typeof COMPLETION_POLICY_VERSION;
  scope: CompletionScope;
  options: { maxInlineTokens: number; endTurnInParallel: false };
  cluster: { messageIndex: number; turnId: number; sha256: string; calls: PolicyCall[] };
  workingDir?: string;
  initial: PolicyCheckpoint;
  sha256: string;
}
export interface CompletionPolicyCapture {
  plan: CompletionPolicyPlan;
  invocation: PolicyInvocation;
  before: PolicyCheckpoint;
  priorOrder: number;
  priorHash: string;
}
export interface CompletionPolicyTransition {
  planHash: string;
  invocation: PolicyInvocation;
  order: number;
  previous: string;
  stage: 'returned'|'exception'|'denied'|'unknown';
  /** Actual producer return when available, otherwise SDK-normalized exception. */
  raw: ToolResult;
  /** Before synchronous production failure-policy mutation. */
  normalized: ToolResult;
  transientNetworkError?: boolean;
  policyResult: ToolResult;
  capped: ToolResult;
  before: PolicyCheckpoint;
  after: PolicyCheckpoint;
  canonical: CanonicalToolResultReceipt['result'];
  sha256: string;
}
export interface CompletionPolicyCallbacks {
  beforeInvocation(capture: CompletionPolicyCapture): Promise<void>;
  onCompletion(transition: CompletionPolicyTransition): Promise<void>;
}
export interface CompletionPolicyBoundary {
  observe(event: AgentRunEvent): Promise<CanonicalToolResultReceipt | undefined>;
}
export class CompletionPolicyError extends Error {
  constructor(readonly code: 'invalid_proof'|'unsupported'|'durability'|'conflict', message: string) {
    super(`completion policy ${code}: ${message}`); this.name = 'CompletionPolicyError';
  }
}
function fail(message: string): never { throw new CompletionPolicyError('invalid_proof', message); }
/** JSON only; rejection rather than lossy serialization of non-data values. */
function data<T>(value: T): T {
  const text = JSON.stringify(value, (_key, v) => {
    if (v === undefined) return undefined;
    if (typeof v === 'function' || typeof v === 'symbol' || typeof v === 'bigint'
      || typeof v === 'number' && !Number.isFinite(v)) fail('nonserializable proof');
    return v;
  });
  return JSON.parse(text);
}
function freeze<T>(value: T): T {
  if (value && typeof value === 'object') { for (const v of Object.values(value)) freeze(v); Object.freeze(value); }
  return value;
}
function digest(value: unknown): string {
  // Stable object ordering across JSON store reloads; array order is semantic.
  const stable = (v: any): any => Array.isArray(v) ? v.map(stable) : v && typeof v === 'object'
    ? Object.fromEntries(Object.keys(v).sort().filter(k => v[k] !== undefined).map(k => [k, stable(v[k])])) : v;
  return createHash('sha256').update(JSON.stringify(stable(value))).digest('hex');
}
function seal<T extends object>(value: T): T & { sha256: string } { return data({ ...value, sha256: digest(value) }); }
function canonical(result: ToolResult): CanonicalToolResultReceipt['result'] {
  return data({ content: result.content, ...(result.isError !== undefined ? { isError: result.isError } : {}),
    ...(result.execution !== undefined ? { execution: result.execution } : {}) });
}
function identity(ctx: ToolContext, scope: CompletionScope): PolicyInvocation {
  const i = ctx.invocation;
  if (!i || i.sessionId !== scope.sessionId || !i.toolName || !i.toolUseId || !Number.isSafeInteger(i.turnId) || i.turnId! < 1) fail('missing SDK invocation');
  return data(i) as PolicyInvocation;
}
function ledger(ctx: ToolContext): ToolResultInlineLedger {
  const v = ctx.state.toolResultInlineLedger as ToolResultInlineLedger;
  if (!v || !Number.isSafeInteger(v.initialTokens) || !Number.isSafeInteger(v.remainingTokens)
    || v.initialTokens < 0 || v.remainingTokens < 0 || v.remainingTokens > v.initialTokens) fail('missing computed inline ledger');
  return v;
}
function key(i: PolicyInvocation) { return JSON.stringify([i.sessionId, i.turnId, i.toolUseId, i.toolName]); }

type Batch = { plan: CompletionPolicyPlan; order: number; previous: string };
type Pending = { invocation: PolicyInvocation; batch: Batch; ctx: ToolContext; admitted: boolean;
  raw?: ToolResult; denial?: ToolResult; beforeFailure?: PolicyCheckpoint; normalized?: ToolResult;
  stage?: CompletionPolicyTransition['stage']; transientNetworkError?: boolean;
  transition?: CompletionPolicyTransition; durable?: Promise<void>; observed?: boolean };

export function createCompletionPolicyController(options: {
  scope: CompletionScope; callbacks: CompletionPolicyCallbacks; guard: ToolFailureGuard;
  breaker: ReturnType<typeof createToolFailureBreaker>; maxInlineTokens: number;
  assertAccount(): void;
  /** Exact persisted assistant row, not a model metadata association. */
  readCluster(invocation: PolicyInvocation): { messageIndex: number; turnId: number; row: unknown; calls: Array<{ id: string; name: string; input: Record<string, unknown> }> };
  normalizeUnknown: (execution: NonNullable<ToolResult['execution']>) => ToolResult;
  isUnknown: (value: unknown) => boolean;
}) {
  const scope = freeze(data(options.scope)); const callbacks = { ...options.callbacks };
  if (typeof callbacks.beforeInvocation !== 'function' || typeof callbacks.onCompletion !== 'function') fail('both durable callbacks required');
  const batches = new WeakMap<object, Batch>(); const pending = new Map<string, Pending>();
  const supported = new Map<string, AgentTool>();
  let fatal: unknown; let failed = false; let tail: Promise<void> = Promise.resolve();
  const unhealthy = (error: unknown) => {
    if (!failed) { failed = true; fatal = error ?? new CompletionPolicyError('durability', 'host callback rejected without an error'); }
  };
  const healthy = () => { if (failed) throw fatal; options.assertAccount(); };
  const checkpoint = (ctx: ToolContext): PolicyCheckpoint => data({ inline: ledger(ctx), failure: options.guard.checkpoint() });
  function get(ctx: ToolContext): Pending {
    healthy(); const p = pending.get(key(identity(ctx, scope))); if (!p?.admitted) fail('invocation not durably admitted'); return p;
  }
  function finish(p: Pending, policyResult: ToolResult, capped: ToolResult) {
    healthy(); if (p.transition || !p.beforeFailure || !p.normalized || !p.stage) fail('missing or duplicate completion stages');
    const b = p.batch;
    const t = seal({ planHash: b.plan.sha256, invocation: p.invocation, order: ++b.order, previous: b.previous,
      stage: p.stage, raw: p.raw ?? p.normalized, normalized: p.normalized,
      ...(p.transientNetworkError !== undefined ? { transientNetworkError: p.transientNetworkError } : {}),
      policyResult, capped, before: p.beforeFailure, after: checkpoint(p.ctx), canonical: canonical(capped) });
    p.transition = freeze(t); b.previous = t.sha256;
    // Never leave a rejected queued promise unobserved. The observer/transform
    // rethrows the retained original failure before the SDK can commit it.
    p.durable = tail = tail.then(async () => {
      healthy(); await callbacks.onCompletion(freeze(data(t))); healthy();
    }).catch(unhealthy);
  }
  const controller = {
    wrapTools(tools: readonly AgentTool[]): AgentTool[] {
      tools.forEach(t => supported.set(t.name, t));
      return tools.map(tool => ({ ...tool, async execute(input, ctx) {
        const p = get(ctx);
        const result = await tool.execute(input, ctx);
        // Late completion after cancellation is never allowed to mutate policy.
        if (ctx.signal?.aborted) return result;
        try {
          p.raw = data(result);
          if (options.isUnknown(result.execution)) {
            p.beforeFailure = checkpoint(ctx); p.normalized = options.normalizeUnknown(result.execution!); p.stage = 'unknown';
            finish(p, p.normalized, p.normalized);
          }
          return result;
        } catch (error) { unhealthy(error); throw error; }
      } }));
    },
    async beforeExecute(toolName: string, input: Record<string, unknown>, ctx: ToolContext) {
      try {
        healthy(); const i = identity(ctx, scope); if (i.toolName !== toolName || pending.has(key(i))) fail('ambiguous invocation');
        const l = ledger(ctx); let batch = batches.get(l);
        if (!batch) {
          const cluster = options.readCluster(i);
          if (cluster.turnId !== i.turnId || !cluster.calls.length || new Set(cluster.calls.map(c => c.id)).size !== cluster.calls.length) fail('ambiguous cluster');
          const calls = cluster.calls.map(c => {
            const t = supported.get(c.name); if (!t) throw new CompletionPolicyError('unsupported', `uninstrumented sibling ${c.name}`);
            return { toolUseId: c.id, toolName: c.name, input: c.input, executionMode: t.executionMode ?? 'sequential' };
          });
          if (l.initialTokens !== l.remainingTokens) fail('missing prior budget history');
          const plan = seal({ version: COMPLETION_POLICY_VERSION, scope,
            options: { maxInlineTokens: options.maxInlineTokens, endTurnInParallel: false as const },
            cluster: { messageIndex: cluster.messageIndex, turnId: cluster.turnId, sha256: digest(cluster.row), calls },
            ...(ctx.workingDir !== undefined ? { workingDir: ctx.workingDir } : {}), initial: checkpoint(ctx) });
          batch = { plan: freeze(plan), order: 0, previous: plan.sha256 }; batches.set(l, batch);
        }
        const call = batch.plan.cluster.calls.find(c => c.toolUseId === i.toolUseId && c.toolName === i.toolName);
        if (!call || !isDeepStrictEqual(call.input, input) || ctx.workingDir !== batch.plan.workingDir) fail('call or original context mismatch');
        const p: Pending = { invocation: freeze(i), batch, ctx, admitted: false }; pending.set(key(i), p);
        const capture = freeze(data({ invocation: i, plan: batch.plan, before: checkpoint(ctx), priorOrder: batch.order, priorHash: batch.previous }));
        await callbacks.beforeInvocation(capture); healthy(); p.admitted = true;
      } catch (error) { unhealthy(error); throw error; }
    },
    denial(ctx: ToolContext, value: ToolResult | undefined) { if (value) get(ctx).denial = data(value); },
    afterExecute(tool: AgentTool, input: Record<string, unknown>, result: ToolResult, ctx: ToolContext, completion?: { transientNetworkError?: boolean }) {
      try {
        const p = get(ctx); p.beforeFailure = checkpoint(ctx); p.normalized = data(result);
        p.stage = completion !== undefined ? 'exception' : 'returned';
        if (completion !== undefined) p.transientNetworkError = completion.transientNetworkError === true;
        const transformed = options.breaker.afterExecute(tool, input, result, ctx, completion);
        // SDK exceptions deliberately bypass transformResult/cap.
        if (completion !== undefined) finish(p, transformed, transformed);
        return transformed;
      } catch (error) { unhealthy(error); throw error; }
    },
    async transform(toolName: string, result: ToolResult, ctx: ToolContext, apply: (opts: { persistence: 'required' }) => ToolResult) {
      try {
        const p = get(ctx);
        if (!p.beforeFailure && p.denial) { p.beforeFailure = checkpoint(ctx); p.normalized = data(result); p.stage = 'denied'; }
        const preCap = data(result); const capped = apply({ persistence: 'required' }); finish(p, preCap, capped);
        await p.durable; healthy(); return capped;
      } catch (error) { unhealthy(error); throw error; }
    },
    async observe(event: AgentRunEvent): Promise<CanonicalToolResultReceipt | undefined> {
      healthy(); if (event.type !== 'tool_end') return;
      const matches = [...pending.values()].filter(p => p.invocation.toolUseId === event.id && p.invocation.toolName === event.name && !p.observed);
      if (matches.length !== 1) throw new CompletionPolicyError('unsupported', 'missing admitted sibling completion');
      const p = matches[0];
      if (!p.transition || !p.durable) throw new CompletionPolicyError('unsupported', 'SDK bypass without a captured producer policy transition');
      await p.durable; healthy();
      const actual = canonical({ content: event.result, isError: event.isError, execution: event.execution });
      if (!isDeepStrictEqual(actual, p.transition.canonical)) throw new CompletionPolicyError('conflict', 'SDK canonical result differs from policy receipt');
      p.observed = true; return { invocation: p.invocation, result: data(actual) };
    },
  };
  return controller;
}

export interface HistoricalCompletionInput {
  /** HOST-prevalidated, durable proof from the original builder callbacks. */
  plan: CompletionPolicyPlan;
  captures: readonly CompletionPolicyCapture[];
  chain: readonly CompletionPolicyTransition[];
  invocation: PolicyInvocation;
  outcome: { stage: CompletionPolicyTransition['stage']; raw: ToolResult };
  /** Known HOST ledger checkpoint, independent of the supplied replay chain. */
  expected: { scope: CompletionScope; planHash: string; head: { order: number; hash: string; state: PolicyCheckpoint } };
  existingCanonical?: CanonicalToolResultReceipt['result'];
  /** Existing host account-generation/result-store/attempt fence under its run
   * lock. Must validate local authority, never remote/model metadata. */
  validateScope(): Promise<void>;
}
export interface HistoricalCompletionReceipt {
  status: 'completed'|'already_canonical'|'diagnostic_unknown';
  receipt: CanonicalToolResultReceipt;
  transition: CompletionPolicyTransition;
}
function verifySeal(value: { sha256: string }) {
  if (!value || typeof value.sha256 !== 'string') fail('missing sealed proof');
  const { sha256, ...body } = value; if (digest(body) !== sha256) fail('proof hash mismatch');
}
function failureAt(checkpoint: PolicyCheckpoint): ToolFailureGuard {
  if (!checkpoint?.failure) throw new CompletionPolicyError('unsupported', 'missing full failure-policy proof');
  try {
    const guard = createToolFailureGuard({}, checkpoint.failure);
    if (!isDeepStrictEqual(guard.checkpoint(), checkpoint.failure)) fail('incomplete failure checkpoint');
    return guard;
  } catch (error) {
    if (error instanceof CompletionPolicyError) throw error;
    throw new CompletionPolicyError('unsupported', 'failure checkpoint version/options/state unsupported');
  }
}
function inlineAt(value: ToolResultInlineLedger) {
  if (!value || !Number.isSafeInteger(value.initialTokens) || !Number.isSafeInteger(value.remainingTokens)
    || value.initialTokens < 0 || value.remainingTokens < 0 || value.remainingTokens > value.initialTokens) fail('invalid chain budget');
}
function plainProducer(value: ToolResult) {
  if (!value || typeof value.content !== 'string' || value.isError !== undefined && typeof value.isError !== 'boolean') fail('invalid producer outcome');
  // A serialized path/receipt cannot reconstruct WeakMap trust, streamed file
  // ownership, image delivery or file-read authority. Keep these explicit gaps.
  if (Object.keys(value).some(k => !['content','isError','execution','endTurn','finalizeWithPrompt','workPhase'].includes(k))) {
    throw new CompletionPolicyError('unsupported', 'rich producer requires original live policy proof');
  }
  if (value.endTurn !== undefined && typeof value.endTurn !== 'boolean'
    || value.workPhase !== undefined && typeof value.workPhase !== 'boolean'
    || value.finalizeWithPrompt !== undefined && typeof value.finalizeWithPrompt !== 'string') fail('invalid producer control fields');
}

/** Original-policy completion ONLY. No SDK session/provider/tool invocation,
 * cache operations or raw transcript writes. Validation of the entire supplied
 * chain and known checkpoint precedes any new spill. Previously captured
 * canonical results are immutable. This is not continuation/ACK authority.
 */
export async function completeHistoricalToolResult(input: HistoricalCompletionInput): Promise<HistoricalCompletionReceipt> {
  const validateScope = input.validateScope;
  if (typeof validateScope !== 'function') fail('host scope validation required');
  // Snapshot all data before the first await. Late caller mutations cannot
  // swap a plan, scope, outcome or expected checkpoint during validation.
  const proof = data({ ...input, validateScope: undefined });
  await validateScope();
  const { plan, captures, chain, invocation, outcome, expected, existingCanonical } = proof;
  verifySeal(plan);
  if (plan.version !== COMPLETION_POLICY_VERSION || !isDeepStrictEqual(plan.options, { maxInlineTokens: DEFAULT_INLINE_RESULT_TOKENS, endTurnInParallel: false })
    || !expected || plan.sha256 !== expected.planHash || !isDeepStrictEqual(plan.scope, expected.scope)
    || !plan.scope.accountId || !plan.scope.sessionId || !plan.scope.toolResultsDir) fail('policy version/options/scope mismatch');
  const calls = plan.cluster?.calls;
  if (!Array.isArray(calls) || !calls.length || !Number.isSafeInteger(plan.cluster.turnId) || plan.cluster.turnId <= 0
    || !Number.isSafeInteger(plan.cluster.messageIndex) || plan.cluster.messageIndex < 0
    || !/^[a-f0-9]{64}$/.test(plan.cluster.sha256) || new Set(calls.map(c => c.toolUseId)).size !== calls.length
    || calls.some(c => !c.toolUseId || !c.toolName || !c.input || typeof c.input !== 'object' || Array.isArray(c.input)
      || !['sequential','parallel'].includes(c.executionMode))) fail('invalid original cluster');
  inlineAt(plan.initial?.inline); failureAt(plan.initial);
  if (plan.initial.inline.remainingTokens !== plan.initial.inline.initialTokens) fail('original step initial allowance missing');
  const findCall = (i: PolicyInvocation) => {
    if (!i || i.sessionId !== plan.scope.sessionId || i.turnId !== plan.cluster.turnId
      || Object.keys(i).some(k => !['sessionId','turnId','toolUseId','toolName'].includes(k))) fail('foreign chain invocation');
    const c = calls.find(c => c.toolUseId === i.toolUseId && c.toolName === i.toolName);
    if (!c) fail('foreign original cluster invocation'); return c;
  };
  findCall(invocation);
  if (!Array.isArray(chain) || !Array.isArray(captures) || captures.length !== calls.length) fail('complete cluster captures required');
  const states = [data(plan.initial)]; const hashes = [plan.sha256]; const seen = new Set<string>();

  // Only this pure module is imported, not the SDK index/provider/runner.
  const { isToolExecutionUnconfirmed, normalizeToolExecutionUnconfirmed } = await import('../../../core-agent/src/shared/tool-execution');
  const apply = (i: PolicyInvocation, raw: ToolResult, stage: CompletionPolicyTransition['stage'], before: PolicyCheckpoint,
    order: number, previous: string, persistence: 'required'|'verify-existing', exceptionProof?: boolean): CompletionPolicyTransition => {
    const call = findCall(i); plainProducer(raw); inlineAt(before.inline);
    const guard = failureAt(before); const ctx: ToolContext = { invocation: i, workingDir: plan.workingDir,
      state: { toolResultInlineLedger: data(before.inline) } };
    const breaker = createToolFailureBreaker({ guard });
    let normalized: ToolResult, policyResult: ToolResult, capped: ToolResult;
    if (stage === 'unknown') {
      if (!isToolExecutionUnconfirmed(raw.execution)) fail('missing machine-owned unknown proof');
      normalized = normalizeToolExecutionUnconfirmed(raw.execution); policyResult = normalized; capped = normalized;
    } else {
      if (raw.execution !== undefined) throw new CompletionPolicyError('unsupported', 'unrecognized execution outcome');
      if (stage !== 'returned' && stage !== 'exception') throw new CompletionPolicyError('unsupported', 'historical denial/abandonment needs original policy transition');
      normalized = data(raw);
      // The SDK's transient exception classification is retained by the actual
      // afterExecute callback. Never infer it from a formatted error message.
      if (stage === 'exception' && exceptionProof === undefined) throw new CompletionPolicyError('unsupported', 'missing SDK exception classification proof');
      const afterFailure = breaker.afterExecute({ name: call.toolName, executionMode: call.executionMode }, call.input, data(normalized), ctx,
        stage === 'exception' ? { transientNetworkError: exceptionProof } : undefined);
      policyResult = data(afterFailure);
      capped = stage === 'exception' ? afterFailure : capToolResult(call.toolName, afterFailure, ctx,
        { maxInlineTokens: plan.options.maxInlineTokens, toolResultsDir: plan.scope.toolResultsDir, persistence });
    }
    return seal({ planHash: plan.sha256, invocation: i, order, previous, stage, raw, normalized,
      ...(stage === 'exception' ? { transientNetworkError: exceptionProof } : {}),
      policyResult, capped, before, after: { inline: data(ledger(ctx)), failure: guard.checkpoint() }, canonical: canonical(capped) });
  };
  for (const [index, t] of chain.entries()) {
    verifySeal(t); findCall(t.invocation);
    if (t.planHash !== plan.sha256 || t.order !== index + 1 || t.previous !== hashes[index]
      || !isDeepStrictEqual(t.before, states[index]) || seen.has(key(t.invocation))) fail('chain gap/order/duplicate/foreign policy');
    if (t.stage === 'exception' && typeof t.transientNetworkError !== 'boolean') throw new CompletionPolicyError('unsupported', 'missing SDK exception proof');
    const computed = apply(t.invocation, t.raw, t.stage, states[index], index + 1, hashes[index], 'verify-existing', t.transientNetworkError);
    if (!isDeepStrictEqual(computed, t)) throw new CompletionPolicyError('conflict', 'captured canonical/policy transition mismatch');
    seen.add(key(t.invocation)); states.push(data(t.after)); hashes.push(t.sha256);
  }
  const head = { order: chain.length, hash: hashes.at(-1)!, state: states.at(-1)! };
  if (!isDeepStrictEqual(head, expected.head)) fail('chain does not reach known host checkpoint');
  const admitted = new Set<string>();
  for (const capture of captures) {
    findCall(capture.invocation);
    if (!isDeepStrictEqual(capture.plan, plan) || admitted.has(key(capture.invocation))
      || !Number.isSafeInteger(capture.priorOrder) || capture.priorOrder < 0 || capture.priorOrder > chain.length
      || capture.priorHash !== hashes[capture.priorOrder] || !isDeepStrictEqual(capture.before, states[capture.priorOrder])) fail('missing/conflicting admission checkpoint');
    admitted.add(key(capture.invocation));
    // Admission must precede its completion, rather than being forged from a
    // later sibling checkpoint in an otherwise valid chain.
    const completeIndex = chain.findIndex(t => key(t.invocation) === key(capture.invocation));
    if (completeIndex >= 0 && capture.priorOrder > completeIndex) fail('admission after completion');
  }
  if (admitted.size !== calls.length) fail('missing sibling capture');
  const prior = chain.find(t => key(t.invocation) === key(invocation));
  if (prior) {
    if (!isDeepStrictEqual(prior.raw, outcome.raw) || prior.stage !== outcome.stage
      || existingCanonical !== undefined && !isDeepStrictEqual(prior.canonical, existingCanonical)) {
      throw new CompletionPolicyError('conflict', 'existing canonical result always wins');
    }
    await validateScope();
    return data({ status: prior.stage === 'unknown' ? 'diagnostic_unknown' : 'already_canonical',
      receipt: { invocation, result: prior.canonical }, transition: prior });
  }
  if (existingCanonical !== undefined) throw new CompletionPolicyError('conflict', 'canonical result without its original transition');
  if (!outcome || !['returned','unknown'].includes(outcome.stage)) throw new CompletionPolicyError('unsupported', 'pending outcome requires actual producer return or machine unknown proof');
  plainProducer(outcome.raw);
  // All chain/admission/identity/options checks are finished before this await
  // and new output write. Host keeps its existing lock around validation AND
  // the returned transition's durable commit; this function adds no store.
  await validateScope();
  const transition = apply(invocation, outcome.raw, outcome.stage, head.state, head.order + 1, head.hash, 'required');
  return data({ status: transition.stage === 'unknown' ? 'diagnostic_unknown' : 'completed',
    receipt: { invocation, result: transition.canonical }, transition });
}
