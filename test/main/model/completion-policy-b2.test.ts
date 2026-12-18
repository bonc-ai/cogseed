/** B2-P: real Main builder + observer + persistent SDK, fake transport only.
 * Temp account/session/result stores; no live model, bus or lifecycle activation. */
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import type { AgentTool } from '#core-agent';

vi.mock('electron', () => ({ app: { isPackaged: false }, BrowserWindow: vi.fn(), dialog: {}, shell: {} }));
const uid = 'b2-policy-fixture';
let root: string; let previousRoot: string | undefined; let serial = 0;
beforeAll(async () => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'b2-main-policy-'));
  previousRoot = process.env.COGSEED_WORKSPACE_ROOT; process.env.COGSEED_WORKSPACE_ROOT = root;
  (await import('../../../src/main/features/users')).activateUser(uid);
  vi.spyOn(await import('../../../src/main/features/auth'), 'pickChatEntryGroupForUser').mockResolvedValue([
    { entryId: 'fixture', profileId: 'fixture', provider: 'openai', model: 'gpt-4o', apiKey: 'synthetic-not-a-key' },
  ]);
  vi.stubGlobal('fetch', () => { throw new Error('network forbidden'); });
});
afterAll(async () => {
  (await import('../../../src/main/model/core-agent/session-store'))._evictAll();
  vi.restoreAllMocks(); vi.unstubAllGlobals();
  if (previousRoot === undefined) delete process.env.COGSEED_WORKSPACE_ROOT; else process.env.COGSEED_WORKSPACE_ROOT = previousRoot;
  fs.rmSync(root, { recursive: true, force: true });
});
function deferred() { let resolve!: () => void; const promise = new Promise<void>(r => { resolve = r; }); return { promise, resolve }; }
const clone = <T>(v: T): T => JSON.parse(JSON.stringify(v));
const hash = (text: string) => createHash('sha256').update(text).digest('hex');

type Mode = 'normal'|'capture-fail'|'completion-fail'|'unknown'|'exception'|'transient'|'serial-error'|'parallel-error'|'spill-fail'|'missing-callback'|'legacy'|'successive'|'unsupported-sibling'|'mutating-capture'|'capture-gate'|'completion-gate'|'account-switch'|'builtin'|'completion-empty-rejection'|'late-plan'|'late-skill';
async function fixture(mode: Mode = 'normal', contextWindow = 20_000, viaClient = false) {
  const { buildRunner } = await import('../../../src/main/model/core-agent/runner');
  const { createPostPolicyObserver } = await import('../../../src/main/model/core-agent/client');
  const store = await import('../../../src/main/model/core-agent/session-store');
  const sid = `gconv-b2-${++serial}`; const file = store.resolveSessionPath(uid, sid);
  const captures: any[] = [], completions: any[] = [], canonical: any[] = [], external: string[] = [], stages: string[] = [];
  const gate = deferred(); const callbackEntered = deferred(); const callbackRelease = deferred();
  const names = ['dispatch_fixture', mode === 'builtin' ? 'read_file' : mode === 'late-plan' ? 'manage_execution_plan' : mode === 'late-skill' ? 'skill_manage' : 'native_fixture'];
  const nativeFile = path.join(root, `native-source-${serial}.txt`);
  if (mode === 'builtin') fs.writeFileSync(nativeFile, 'native fixture source');
  const errorMode = mode === 'serial-error' || mode === 'parallel-error';
  const declarations: any[] = errorMode ? [0, 1, 2].map(i => ({ type: 'tool_use', id: `call-${i}`, name: names[0], input: {} }))
    : names.map((name, i) => ({ type: 'tool_use', id: `call-${i}`, name, input: mode === 'builtin' && i ? { path: nativeFile } : mode === 'late-plan' && i ? { action: 'update', plan: [{ step: 'Review the synthetic input', status: 'in_progress' }] } : mode === 'late-skill' && i ? { action: 'list' } : { shape: i ? 'native' : 'foreground' } }));
  if (mode === 'unsupported-sibling') declarations.push({ type: 'tool_use', id: 'unsupported', name: 'missing_fixture', input: {} });
  const tools: AgentTool[] = names.filter(n => !['read_file', 'manage_execution_plan', 'skill_manage'].includes(n)).map(name => ({ name, description: 'Synthetic production-boundary fixture', inputSchema: { type: 'object' },
    executionMode: mode === 'serial-error' ? 'sequential' : 'parallel',
    async execute(input, ctx) {
      external.push(ctx.invocation!.toolUseId); stages.push(`execute:${ctx.invocation!.toolUseId}`);
      if (mode !== 'legacy') expect(captures.some(c => c.invocation.toolUseId === ctx.invocation!.toolUseId)).toBe(true);
      if (mode === 'exception') throw new Error('Missing dependency: template not installed.');
      if (mode === 'transient') throw Object.assign(new Error('socket problem'), { cause: { code: 'ECONNRESET' } });
      if (errorMode) return { content: 'Missing dependency: template not installed.', isError: true };
      if (mode === 'unknown') return { content: 'untrusted producer prose', execution: { outcome: 'unknown', reasonCode: 'connector_dispatch_unconfirmed' } };
      if (name === names[0] && !['builtin', 'late-plan', 'late-skill'].includes(mode)) await gate.promise;
      else gate.resolve();
      return { content: (name === names[0] ? 'f' : 'n').repeat(mode === 'successive' ? 2_400 : 24_000) };
    },
  }));
  const options: any = { userId: uid, sessionId: sid, skillList: [], extraTools: tools, toolAllowlist: names };
  if (mode === 'builtin') options.extraRoots = [root];
  if (mode === 'late-skill') {
    const agent = await (await import('../../../src/main/features/agents')).createCustomAgentForUser(uid, { name: `Completion_fixture_${serial}`, description_en: 'Synthetic final-tool proof.', description_zh: '合成最终工具验证。', workflow: 'Only inspect synthetic local skill metadata.', skill_list: [] });
    if (!agent) throw new Error('synthetic agent not created');
    options.agentId = agent.agent_id;
  }
  if (mode !== 'legacy') options.completionPolicy = {
    async beforeInvocation(c: any) {
      expect(fs.readFileSync(file, 'utf8')).toContain(`"id":"${c.invocation.toolUseId}"`);
      stages.push(`capture:${c.invocation.toolUseId}`); captures.push(clone(c));
      if (mode === 'mutating-capture') { expect(Object.isFrozen(c.plan.initial.inline)).toBe(true); expect(() => { c.plan.initial.inline.remainingTokens = 999999; }).toThrow(); }
      if (mode === 'capture-gate') { callbackEntered.resolve(); await callbackRelease.promise; }
      if (mode === 'account-switch') {
        const users = await import('../../../src/main/features/users'); users.activateUser('b2-other-account'); store._evictAll(); users.activateUser(uid); store._evictAll();
      }
      if (mode === 'capture-fail') throw new Error('capture write failed');
    },
    async onCompletion(c: any) { stages.push(`complete:${c.invocation.toolUseId}`); completions.push(clone(c)); if (mode === 'completion-gate') { callbackEntered.resolve(); await callbackRelease.promise; } if (mode === 'completion-empty-rejection') return Promise.reject(undefined); if (mode === 'completion-fail') throw new Error('completion write failed'); },
  };
  if (mode === 'missing-callback') delete options.completionPolicy.beforeInvocation;
  let built: any;
  try { built = await buildRunner(options); } catch (error) { return { error, captures, completions, canonical, external, stages, file, raw: fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '', providerCalls: 0, toolDefs: [] as any[], plan: undefined }; }
  const runner = built.runner;
  const config = (runner as any).config;
  config.models.catalog[built.modelId] = { contextWindow, maxOutputTokens: 1_000 };
  let providerCalls = 0;
  vi.spyOn(runner.getProviders(), 'get').mockImplementation(() => ({ id: built.providerId, name: 'scripted', validateAuth: async () => true,
    complete: async () => { throw new Error('unexpected provider complete'); },
    async *stream() { const round = providerCalls++; const first = round === 0 || mode === 'successive' && round === 1;
      yield { type: 'message_end', model: built.modelId, stopReason: first ? 'tool_use' : 'end_turn', usage: {},
        content: first ? declarations.map(d => ({ ...d, id: round ? `${d.id}-batch2` : d.id })) : [{ type: 'text', text: 'finished' }] };
    },
  } as any));
  if (mode === 'spill-fail') {
    const dir = store.toolResultsDirForSession(uid, sid); fs.mkdirSync(path.dirname(dir), { recursive: true }); fs.writeFileSync(dir, 'blocked');
  }
  const observer = createPostPolicyObserver(sid, async c => { canonical.push(clone(c)); }, built.completionPolicy);
  let error: unknown;
  try {
    if (viaClient) {
      const mockBuild = vi.spyOn(await import('../../../src/main/model/core-agent/runner'), 'buildRunner').mockResolvedValue(built);
      try {
        for await (const event of (await import('../../../src/main/model/core-agent/client')).streamChatWithModel({ userId: uid, sessionId: sid, message: 'original request', completionPolicy: options.completionPolicy })) {
          if (event.type === 'error') error = new Error(event.text || 'client error');
        }
      } finally { mockBuild.mockRestore(); }
    } else {
      const drain = (async () => { for await (const _event of observer.events(runner.runStream({ message: 'original request', systemPrompt: 'fixture' }))) { /* raw commit barrier */ } })();
      if (mode === 'capture-gate' || mode === 'completion-gate') {
        let timer: ReturnType<typeof setTimeout> | undefined;
        try {
          await Promise.race([callbackEntered.promise, drain.then(() => { throw new Error('fixture ended before callback gate'); }),
            new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error('callback gate not reached')), 2_000); })]);
          expect(fs.readFileSync(file, 'utf8')).not.toContain('"type":"tool_result"');
          if (mode === 'capture-gate') expect(external).toEqual([]);
          else expect(completions).toHaveLength(1); // second callback must await first's durable order
        } finally { clearTimeout(timer); callbackRelease.resolve(); }
      }
      await drain;
    } }
  catch (e) { error = e; }
  return { error, captures, completions, canonical, external, stages, file, toolDefs: built.toolDefs, plan: runner.getSession().getExecutionPlan(), raw: fs.readFileSync(file, 'utf8'), providerCalls, scope: captures[0]?.plan.scope,
    activity: () => ({ providerCalls, executions: clone(external) }),
    changeCurrentContext() { config.agent.defaultModel = 'different-current-model'; config.models.catalog[built.modelId].contextWindow = 900_000; config.agent.systemPrompt = 'different rebuilt prompt '.repeat(500); },
  };
}

describe('B2-P Main durable completion policy prerequisites', () => {
  it('captures actual immutable invocation, durable cluster and computed allowance before execution; records exact parallel policy order', async () => {
    const r = await fixture(); expect(r.error).toBeUndefined();
    expect(r.captures).toHaveLength(2); expect(r.completions).toHaveLength(2); expect(r.canonical).toHaveLength(2);
    for (const c of r.captures) {
      expect(c.plan.cluster.calls).toHaveLength(2); expect(c.plan.initial.inline.initialTokens).toBeGreaterThanOrEqual(6_000); expect(c.plan.initial.inline.initialTokens).toBeLessThan(12_000);
      expect(c.plan.initial.inline.remainingTokens).toBe(c.plan.initial.inline.initialTokens);
      expect(c.invocation.sessionId).toContain('gconv-b2-'); expect(c.invocation.turnId).toBe(1);
      expect(c.plan.cluster.sha256).toMatch(/^[a-f0-9]{64}$/);
    }
    const [first, second] = r.completions;
    expect(first.after.inline.remainingTokens).toBe(first.before.inline.remainingTokens - 6_000);
    expect(second.after.inline).toEqual(second.before.inline);
    expect(second.capped.persistedOutput).toBeDefined();
    expect(first.order).toBe(1); expect(second.order).toBe(2); expect(second.before).toEqual(first.after);
    expect(second.previous).toBe(first.sha256); expect(first.raw.content).toHaveLength(24_000);
    expect(first.normalized.content).toHaveLength(24_000);
    expect(r.canonical.find(c => c.invocation.toolUseId === second.invocation.toolUseId)?.result).toEqual(second.canonical);
  });
  it('rejects an unavailable desktop skill_manage sibling before any call runs', async () => {
    const r = await fixture('late-skill', 200_000);
    expect(r.error).toMatchObject({ code: 'unsupported', message: expect.stringContaining('skill_manage') });
    expect(r.toolDefs.map((tool: AgentTool) => tool.name)).not.toContain('skill_manage');
    expect(r.external).toEqual([]);
    expect(r.canonical).toEqual([]);
    expect(r.raw).not.toContain('"type":"tool_result"');
  });
  it.each(['late-plan', 'late-skill'] as const)('captures the SDK-added %s in the real builder without replacing its implementation', async mode => {
    // Only the compatibility case opts the SDK into its built-in skill
    // tool. The actual builder, store, instrumentation and tool remain real.
    const sdk = await import('#core-agent');
    const createConfig = sdk.createConfig;
    const config = mode === 'late-skill' ? vi.spyOn(sdk, 'createConfig').mockImplementation(input =>
      createConfig({ ...input, evolution: { ...input?.evolution, enabled: true, skillsDir: path.join(root, 'sdk-skills') } })) : undefined;
    const r = await fixture(mode, 200_000).finally(() => config?.mockRestore());
    expect(r.error).toBeUndefined();
    const name = mode === 'late-plan' ? 'manage_execution_plan' : 'skill_manage';
    expect(r.captures.map(c => c.invocation.toolName).sort()).toEqual(['dispatch_fixture', name].sort());
    expect(r.completions).toHaveLength(2);
    const receipt = r.canonical.find(c => c.invocation.toolName === name);
    expect(receipt?.result.isError).not.toBe(true);
    expect(r.completions.find(c => c.invocation.toolName === name)?.stage).toBe('returned');
    expect(r.toolDefs?.map((tool: any) => tool.name)).toContain(name);
    if (mode === 'late-plan') expect(r.plan?.steps).toEqual([expect.objectContaining({ step: 'Review the synthetic input', status: 'in_progress' })]);
  });
  it.each(['capture-fail','completion-fail','missing-callback','spill-fail'] as Mode[])('surfaces %s without SDK commitment, false canonical or orphan heal', async mode => {
    const r = await fixture(mode); expect(r.error).toBeDefined();
    if (mode === 'capture-fail' || mode === 'missing-callback') expect(r.external).toHaveLength(0);
    expect(r.canonical).toEqual([]); expect(r.raw).not.toContain('"type":"tool_result"'); expect(r.raw).not.toContain('[interrupted:');
  });
});


async function replayInput(r: Awaited<ReturnType<typeof fixture>>, length = 1) {
  const chain = clone(r.completions.slice(0, length)); const plan = clone(r.captures[0].plan);
  const target = r.completions[length] ?? r.completions.at(-1);
  const head = chain.at(-1);
  return { plan, captures: clone(r.captures), chain, invocation: clone(target.invocation),
    outcome: { stage: target.stage, raw: clone(target.raw) },
    expected: { scope: clone(plan.scope), planHash: plan.sha256,
      head: { order: chain.length, hash: head?.sha256 ?? plan.sha256, state: clone(head?.after ?? plan.initial) } },
    validateScope: async () => {},
  };
}
async function complete(input: any) {
  const api: any = await import('../../../src/main/model/core-agent/completion-policy');
  expect(api.completeHistoricalToolResult, 'historical completion API is the missing prerequisite').toBeTypeOf('function');
  return api.completeHistoricalToolResult(input);
}

describe('B2-P historical chain completion through original Main policy', () => {
  it('replays inline/spill under captured headroom, with exact bytes and no model/tool rerun; identical canonical is a noop', async () => {
    for (const context of [20_000, 200_000]) {
      const r = await fixture('normal', context); expect(r.error).toBeUndefined();
      const input = await replayInput(r); const activity = r.activity!(); r.changeCurrentContext!();
      const output = await complete(input);
      expect(output.status).toBe('completed'); expect(output.transition).toEqual(r.completions[1]);
      expect(output.receipt).toEqual({ invocation: r.completions[1].invocation, result: r.completions[1].canonical });
      expect(r.activity!()).toEqual(activity);
      if (context === 20_000) {
        const stored = output.transition.capped.persistedOutput;
        expect(fs.readFileSync(stored.path, 'utf8')).toBe(r.completions[1].raw.content);
        expect(hash(fs.readFileSync(stored.path, 'utf8'))).toBe(stored.sourceVersion);
        const before = fs.statSync(stored.path).mtimeMs;
        const noop = await complete({ ...await replayInput(r, 2), existingCanonical: r.completions[1].canonical });
        expect(noop.status).toBe('already_canonical'); expect(fs.statSync(stored.path).mtimeMs).toBe(before);
      } else expect(output.transition.canonical.content).toHaveLength(24_000);
    }
  });
  it('rejects missing/gapped/duplicate/reordered/foreign/version/options/scope/failure proof before any write', async () => {
    const r = await fixture(); const input = await replayInput(r);
    const cases: Array<(x: any) => void> = [
      x => { x.chain = []; }, x => { x.chain[0].order = 2; }, x => { x.chain.push(clone(x.chain[0])); },
      x => { x.chain[0].after.inline.remainingTokens++; }, x => { x.plan.version = 'future'; },
      x => { x.plan.options.maxInlineTokens++; }, x => { x.expected.scope.accountId = 'foreign'; },
      x => { x.expected.scope.sessionId = 'foreign'; }, x => { x.expected.scope.toolResultsDir += '-foreign'; },
      x => { delete x.plan.initial.failure; }, x => { x.captures.pop(); },
      x => { x.invocation.toolUseId = 'foreign'; }, x => { x.chain[0].invocation.turnId++; },
      x => { x.chain[0].planHash = 'foreign'; }, x => { x.expected.head.hash = 'foreign'; },
      x => { x.captures[0].plan.cluster.messageIndex++; },
    ];
    const writes = vi.spyOn(fs, 'writeFileSync'); const renames = vi.spyOn(fs, 'renameSync');
    try { for (const change of cases) { const changed = { ...clone(input), validateScope: async () => {} }; change(changed); await expect(complete(changed)).rejects.toThrow(/proof|policy|scope|chain|canonical|capture/); }
      expect(writes).not.toHaveBeenCalled(); expect(renames).not.toHaveBeenCalled();
    } finally { writes.mockRestore(); renames.mockRestore(); }
  });
  it('rejects existing canonical conflicts, missing spill bytes, and actual replay write failure observably', async () => {
    const r = await fixture(); const input = await replayInput(r);
    await expect(complete({ ...input, existingCanonical: { content: 'wrong' } })).rejects.toThrow(/conflict/);
    const spill = r.completions[1].capped.persistedOutput.path;
    fs.rmSync(spill); fs.writeFileSync(spill, 'wrong bytes');
    await expect(complete({ ...await replayInput(r, 2) })).rejects.toThrow(/spill|bytes|conflict/);
    fs.rmSync(spill);
    fs.rmSync(path.dirname(spill), { recursive: true }); fs.writeFileSync(path.dirname(spill), 'blocked');
    await expect(complete(input)).rejects.toThrow();
  });
  it.each(['serial-error','parallel-error','transient','exception'] as Mode[])('preserves actual failure guard and SDK bypass policy for %s', async mode => {
    const r = await fixture(mode, 200_000); expect(r.error).toBeUndefined(); expect(r.completions.length).toBeGreaterThan(0);
    const input = await replayInput(r, r.completions.length); const output = await complete(input);
    expect(output.status).toBe('already_canonical'); expect(output.transition).toEqual(r.completions.at(-1));
    if (mode === 'serial-error') expect(output.transition.policyResult.endTurn).toBe(true);
    if (mode === 'parallel-error') expect(output.transition.policyResult.endTurn).toBeUndefined();
    if (mode === 'exception' || mode === 'transient') expect(output.transition.before.inline).toEqual(output.transition.after.inline);
    if (mode === 'transient') expect(output.transition.before.failure).toEqual(output.transition.after.failure);
  });
  it('keeps actual SDK unknown diagnostic only, zero budget/failure charge and no automatic continuation', async () => {
    const r = await fixture('unknown'); expect(r.error).toBeUndefined(); expect(r.providerCalls).toBe(1);
    const output = await complete(await replayInput(r));
    expect(output.status).toBe('diagnostic_unknown'); expect(output.transition.canonical).toEqual(r.completions[1].canonical);
    expect(output.transition.before).toEqual(output.transition.after);
    expect(output.receipt.result.content).not.toBe('untrusted producer prose');
  });
  it('distinguishes successive persisted batches within one SDK turn and rejects mixing their fresh budgets', async () => {
    const r = await fixture('successive', 200_000); expect(r.error).toBeUndefined();
    const plans = [...new Map(r.captures.map(c => [c.plan.sha256, c.plan])).values()];
    expect(plans).toHaveLength(2); expect(plans[0].cluster.turnId).toBe(plans[1].cluster.turnId);
    expect(plans[0].cluster.messageIndex).not.toBe(plans[1].cluster.messageIndex);
    expect(plans[0].cluster.sha256).not.toBe(plans[1].cluster.sha256);
    for (const plan of plans) {
      const own = { ...r, captures: r.captures.filter(c => c.plan.sha256 === plan.sha256), completions: r.completions.filter(c => c.planHash === plan.sha256) };
      expect(own.completions[0].before.inline).toEqual(plan.initial.inline);
      const input = await replayInput(own); expect((await complete(input)).transition).toEqual(own.completions[1]);
      input.chain[0] = clone(r.completions.find(c => c.planHash !== plan.sha256));
      await expect(complete(input)).rejects.toThrow(/policy|chain|proof/);
    }
  });
  it('fails closed on unsupported sibling before dispatch and provides frozen callback data', async () => {
    const unsupported = await fixture('unsupported-sibling'); expect(unsupported.error).toBeDefined(); expect(unsupported.external).toEqual([]);
    const stable = await fixture('mutating-capture'); expect(stable.error).toBeUndefined(); expect(stable.captures[0].plan.initial.inline.initialTokens).toBeLessThan(999999);
  });
  it('actual Main client suppresses SDK-normalized host write failure and default orphan repair', async () => {
    const r = await fixture('completion-fail', 20_000, true); expect(r.error).toBeDefined();
    expect(r.raw).not.toContain('"type":"tool_result"'); expect(r.raw).not.toContain('[interrupted:');
  });
  it('leaves generic callers without callbacks on the existing result policy path', async () => {
    const r = await fixture('legacy'); expect(r.error).toBeUndefined(); expect(r.external).toHaveLength(2);
    expect(r.captures).toEqual([]); expect(r.completions).toEqual([]); expect(r.raw).toContain('"type":"tool_result"');
  });
});


describe('B2-P durable gate and actual builtin support', () => {
  it.each(['capture-gate','completion-gate'] as Mode[])('holds actual %s barrier across a pending host write', async mode => {
    const r = await fixture(mode); expect(r.error).toBeUndefined(); expect(r.completions).toHaveLength(2); expect(r.canonical).toHaveLength(2);
  });
  it('rejects account switch-away/back during admission before any implementation', async () => {
    const r = await fixture('account-switch'); expect(r.error).toBeDefined(); expect(r.external).toEqual([]);
    expect(r.raw).not.toContain('"type":"tool_result"'); expect(r.raw).not.toContain('[interrupted:');
  });
  it('captures a real builder read_file sibling, with no extra-tool execute wrapper as identity authority', async () => {
    const r = await fixture('builtin', 200_000); expect(r.error).toBeUndefined();
    expect(r.captures.map(c => c.invocation.toolName).sort()).toEqual(['dispatch_fixture','read_file']);
    expect(r.canonical.find(c => c.invocation.toolName === 'read_file').result.content).toContain('native fixture source');
    expect(r.completions).toHaveLength(2);
  });
  it('returns typed unsupported for missing full historical failure proof and missing exception classification', async () => {
    const r = await fixture(); const input = await replayInput(r);
    // Trusted-but-incomplete historical records cannot be repaired by guessing
    // a fresh breaker. Re-seal to exercise schema, not just hash rejection.
    const seal = (v: any) => {
      const body = { ...v }; delete body.sha256;
      // preserve nested seals as data in the real canonical digest
      const sorted = (x: any): any => Array.isArray(x) ? x.map(sorted) : x && typeof x === 'object'
        ? Object.fromEntries(Object.keys(x).sort().filter(k => x[k] !== undefined).map(k => [k, sorted(x[k])])) : x;
      return { ...body, sha256: hash(JSON.stringify(sorted(body))) };
    };
    delete (input.plan.initial as any).failure;
    input.plan = seal(input.plan); input.expected.planHash = input.plan.sha256;
    await expect(complete(input)).rejects.toMatchObject({ code: 'unsupported' });
    const exception = await fixture('exception', 200_000); const proof = await replayInput(exception, exception.completions.length);
    delete proof.chain[0].transientNetworkError; proof.chain[0] = seal(proof.chain[0]);
    await expect(complete(proof)).rejects.toMatchObject({ code: 'unsupported' });
  });
});


describe('B2-P rejected host durability without Error object', () => {
  it('treats an empty rejection as fatal before canonical SDK commitment', async () => {
    const r = await fixture('completion-empty-rejection'); expect(r.error).toBeDefined(); expect(r.canonical).toEqual([]);
    expect(r.raw).not.toContain('"type":"tool_result"'); expect(r.raw).not.toContain('[interrupted:');
  });
});

/** Hooke P1: abort leaves the consumer before a pending durable callback
 * settles. Inspect the SAME cached PersistentSession as well as disk; loading
 * another session here would itself heal and invalidate the observation. */
async function abortWhileDurabilityPending(outcome: 'reject'|'resolve'|'legacy') {
  const main = await import('../../../src/main/model/core-agent/runner');
  const client = await import('../../../src/main/model/core-agent/client');
  const sessions = await import('../../../src/main/model/core-agent/session-store');
  const sid = `gconv-b2-abort-${++serial}`; const file = sessions.resolveSessionPath(uid, sid);
  const entered = deferred(); const callbackFinished = deferred(); const innerClosed = deferred();
  let release!: () => void; let reject!: (error: Error) => void;
  const decision = new Promise<void>((yes, no) => { release = yes; reject = no; });
  const captures: any[] = [], transitions: any[] = [], canonical: any[] = [], events: any[] = [];
  let executions = 0, providerCalls = 0, innerDidClose = false;
  const callbacks = {
    async beforeInvocation(value: any) { captures.push(clone(value)); },
    async onCompletion(value: any) {
      transitions.push(clone(value)); entered.resolve();
      try { await decision; } finally { callbackFinished.resolve(); }
    },
  };
  const built = await main.buildRunner({ userId: uid, sessionId: sid, skillList: [],
    toolAllowlist: ['abort_fixture'],
    ...(outcome !== 'legacy' ? { completionPolicy: callbacks } : {}),
    extraTools: [{ name: 'abort_fixture', description: 'Synthetic cancellation fixture', inputSchema: { type: 'object' },
      async execute() {
        executions++;
        if (outcome === 'legacy') { entered.resolve(); try { await decision; } finally { callbackFinished.resolve(); } }
        return { content: 'known producer result '.repeat(2_000) };
      },
    }],
  });
  const cached = await sessions.getSession(sid);
  expect(cached).toBe(built.runner.getSession());
  const heal = vi.spyOn(cached, 'healAndPersist');
  const originalRun = built.runner.runStream.bind(built.runner);
  const run = vi.spyOn(built.runner, 'runStream').mockImplementation(async function* (params) {
    try { yield* originalRun(params); } finally { innerDidClose = true; innerClosed.resolve(); }
  });
  vi.spyOn(built.runner.getProviders(), 'get').mockImplementation(() => ({ id: built.providerId, name: 'abort-scripted', validateAuth: async () => true,
    complete: async () => { throw new Error('unexpected provider complete'); },
    async *stream() {
      if (providerCalls++ > 0) throw new Error('unexpected post-abort inference');
      yield { type: 'message_end', model: built.modelId, stopReason: 'tool_use', usage: {},
        content: [{ type: 'tool_use', id: 'abort-call', name: 'abort_fixture', input: {} }] };
    },
  } as any));
  const mockBuild = vi.spyOn(main, 'buildRunner').mockResolvedValue(built);
  const stop = new AbortController();
  const lifecycle = { queued: vi.fn(), started: vi.fn(), event: vi.fn(), artifact: vi.fn(), terminal: vi.fn() };
  const consume = (async () => {
    for await (const event of client.streamChatWithModel({ userId: uid, sessionId: sid, message: 'original request', abortSignal: stop.signal,
      ...(outcome !== 'legacy' ? { completionPolicy: callbacks } : {}),
      onCanonicalToolResult: async value => { canonical.push(clone(value)); }, executionLifecycle: lifecycle,
    })) events.push(event);
  })();
  const within = async <T>(promise: Promise<T>, label: string): Promise<T> => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try { return await Promise.race([promise, new Promise<never>((_, no) => { timer = setTimeout(() => no(new Error(`${label} exceeded two seconds`)), 2_000); })]); }
    finally { clearTimeout(timer); }
  };
  try {
    await within(Promise.race([entered.promise, consume.then(() => { throw new Error('stream ended before held callback'); })]), 'callback entry');
    // Cap has already produced its real spill/receipt before the host write.
    if (outcome !== 'legacy') {
      expect(captures).toHaveLength(1); expect(transitions).toHaveLength(1);
      expect(transitions[0].capped.persistedOutput).toBeDefined();
    }
    const healsBeforeAbort = heal.mock.calls.length;
    const diskWhilePending = fs.readFileSync(file, 'utf8');
    expect(diskWhilePending).not.toContain('"type":"tool_result"');
    stop.abort();
    // The top-level stream must cancel promptly without awaiting the host write.
    await within(consume, 'outer abort');
    const cachedBeforeSettlement = clone(cached.getMessages());
    const diskBeforeSettlement = fs.readFileSync(file, 'utf8');
    const healsAfterAbort = heal.mock.calls.length;
    if (outcome !== 'legacy') expect(innerDidClose).toBe(false);
    if (outcome === 'reject') reject(new Error('held host write rejected after outer abort'));
    else release();
    await within(callbackFinished.promise, 'callback settlement');
    await within(innerClosed.promise, 'underlying iterator close');
    return { cachedBeforeSettlement, diskWhilePending, diskBeforeSettlement,
      cachedAfterSettlement: clone(cached.getMessages()), diskAfterSettlement: fs.readFileSync(file, 'utf8'),
      healsBeforeAbort, healsAfterAbort, captures, transitions, canonical, events, lifecycle, executions, providerCalls };
  } finally {
    stop.abort(); release();
    await within(consume, 'outer cleanup');
    await within(innerClosed.promise, 'inner cleanup');
    mockBuild.mockRestore(); run.mockRestore(); heal.mockRestore();
  }
}

describe('Hooke P1 pending policy durability cancellation', () => {
  it.each(['reject','resolve'] as const)('preserves original cached cluster across abort then late callback %s', async outcome => {
    const r = await abortWhileDurabilityPending(outcome);
    expect(r.healsAfterAbort).toBe(r.healsBeforeAbort);
    expect(JSON.stringify(r.cachedBeforeSettlement)).not.toContain('[interrupted:');
    expect(JSON.stringify(r.cachedAfterSettlement)).not.toContain('[interrupted:');
    expect(r.diskBeforeSettlement).toBe(r.diskWhilePending); // no immediate disk-corruption claim
    expect(r.diskAfterSettlement).not.toContain('[interrupted:');
    expect(r.executions).toBe(1); expect(r.providerCalls).toBe(1);
    expect(r.events.some(event => event.type === 'error' && event.aborted)).toBe(true);
    expect(r.events.some(event => event.type === 'final')).toBe(false);
    expect(r.lifecycle.terminal).toHaveBeenCalledExactlyOnceWith({ status: 'cancelled', sessionId: r.captures[0].invocation.sessionId });
    for (const receipt of r.canonical) expect(receipt.result).toEqual(r.transitions[0].canonical);
  });
  it('retains ordinary no-policy abort cleanup behavior', async () => {
    const r = await abortWhileDurabilityPending('legacy');
    expect(r.healsAfterAbort).toBe(r.healsBeforeAbort + 1);
    expect(r.providerCalls).toBe(1); expect(r.events.some(event => event.type === 'final')).toBe(false);
    expect(r.lifecycle.terminal).toHaveBeenCalledWith(expect.objectContaining({ status: 'cancelled' }));
  });
});
