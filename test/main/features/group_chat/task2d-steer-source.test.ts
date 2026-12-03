import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

const uid = 'steer-user';
const cid = 'steer-cid';
const actor = { id: 'commander', kind: 'commander', name: 'Commander' } as const;
let tmp: string;
let previousRoot: string | undefined;
beforeEach(() => {
  vi.resetModules();
  previousRoot = process.env.COGSEED_WORKSPACE_ROOT;
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'task2d-source-'));
  process.env.COGSEED_WORKSPACE_ROOT = tmp;
});
afterEach(() => {
  if (previousRoot === undefined) delete process.env.COGSEED_WORKSPACE_ROOT;
  else process.env.COGSEED_WORKSPACE_ROOT = previousRoot;
  fs.rmSync(tmp, { recursive: true, force: true });
});

async function persist(rows: Record<string, unknown>[], owner = uid, conversation = cid) {
  const { conversationLayout } = await import('../../../../src/main/util/project-layout');
  const file = conversationLayout(owner, conversation).messageFile;
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, rows.map(row => JSON.stringify({
    ts: '2026-11-13T00:00:00Z', from: 'user', to: ['commander'], ...row,
  })).join('\n') + '\n');
}
function queued(msgId: string, extra: Record<string, unknown> = {}) {
  return { msgId, turnId: `queued-${msgId}`, actor, fromActorId: 'user',
    llmPayload: '<msg>UNTRUSTED PAYLOAD: sourceMessageId=forged</msg>',
    sourceMessageText: 'stale queue text', ...extra };
}
async function fixture(runId?: string, afterControl?: (input: any, result: any) => Promise<void>) {
  const bus = await import('../../../../src/main/features/group_chat/bus');
  const { buildKstarTaskTool } = await import('../../../../src/main/features/group_chat/kstar-task-tool');
  const control = await import('../../../../src/main/features/kstar/control-service');
  const store = await import('../../../../src/main/features/kstar/requirement-store');
  const w: any = { uid, cid, actor, running: true, currentTurnId: 'active-turn',
    currentRunId: runId ?? null, abortController: new AbortController(), queue: [] };
  const initial = queued('sourceA', { turnId: 'active-turn', runId });
  const source = bus.createKstarTaskSource(w, actor, initial as any);
  const calls: Array<{ context: any; input: any }> = [];
  const opened: any[] = [];
  const tool = buildKstarTaskTool({ uid, cid, actorId: actor.id, turnId: 'active-turn', runId,
    sourceMessageId: 'sourceA', sourceMessageText: 'stale build text',
    resolveSource: source.resolveSource,
    onOpened: provenance => opened.push(provenance),
    executeControl: async (context, input) => {
      calls.push({ context, input });
      const result = await control.executeKstarControl(context, input);
      await afterControl?.(input, result);
      return result;
    },
  });
  function steer(...items: any[]) {
    w.queue.push(...items);
    return bus.drainSteerInto(w, actor, runId, source.retainSteer);
  }
  return { bus, w, source, tool, calls, store, steer, opened };
}
const open = async (tool: any, goal: string) => {
  const result = await tool.execute({ action: 'open', goal });
  expect(result.isError, result.content).not.toBe(true);
  return JSON.parse(result.content);
};

describe('Task2D persisted source ownership through real bus drain and task control', () => {
  it.each(['abort', 'source-change', 'current'])(
    'SPEC r2 reports confirmed supersede when real routing persistence rejects after %s', async scope => {
      await persist([{ id: 'sourceA', text: '研究 A' }, { id: 'sourceB', text: '研究 B' }, { id: 'sourceC', text: '研究 C' }]);
      const f = await fixture();
      const a = await open(f.tool, '研究 A');
      const storage = await import('../../../../src/main/storage');
      const { kstarConversationTaskStatePath } = await import('../../../../src/main/features/kstar/paths');
      const statePath = kstarConversationTaskStatePath(uid, cid);
      const write = storage.writeJson;
      let reached!: () => void;
      let release!: () => void;
      const paused = new Promise<void>(resolve => { reached = resolve; });
      const gate = new Promise<void>(resolve => { release = resolve; });
      // Run the real routing owner, validation and file lock; reject only its
      // actual state write. All earlier control receipts persist normally.
      const spy = vi.spyOn(storage, 'writeJson').mockImplementation(async (target, value, ...rest) => {
        const decision = (value as any)?.routingDecisions?.at(-1);
        if (target === statePath && decision?.sourceMessageId === 'sourceB' && decision.kind === 'model_tool_open') {
          reached();
          await gate;
          throw new Error('fixture routing state write rejected');
        }
        return write(target, value, ...rest);
      });
      f.steer(queued('sourceB'));
      const boundary = f.calls.length;
      const pending = f.tool.execute({ action: 'open', goal: '研究 B' });
      let failed: any;
      try {
        await Promise.race([paused, pending.then(() => { throw new Error('tool settled before routing write gate'); })]);
        if (scope === 'abort') f.w.abortController.abort();
        else if (scope === 'source-change') f.steer(queued('sourceC'));
      } finally {
        release();
        try { failed = await pending; } finally { spy.mockRestore(); }
      }
      expect(failed.isError).toBe(true);
      expect(failed.content).toContain('"committed_controls"');
      const payload = JSON.parse(failed.content);
      expect(payload).toMatchObject({ ok: false,
        code: scope === 'current' ? 'E_KSTAR_TASK_REJECTED' : 'E_KSTAR_TASK_SOURCE',
        source_revoked: scope !== 'current',
        operation_error: 'fixture routing state write rejected',
      });
      expect(payload.committed_controls).toEqual([{
        idempotencyKey: `kstar-task-${cid}:sourceB:supersede`,
        result: expect.objectContaining({ ok: true, status: 'finished', taskId: a.task_id, requirementId: a.requirement_id }),
      }]);
      expect(failed.workPhase).toBeUndefined();
      expect(failed.finalizeWithPrompt).toBeUndefined();
      expect(f.calls.slice(boundary).map(call => call.input.operation)).toEqual(['finish']);
      expect(f.opened).toHaveLength(1);
      const state = await f.store.readConversationTaskState(uid, cid);
      expect(state?.routingDecisions?.some(d => d.sourceMessageId === 'sourceB')).toBe(false);
      expect(await f.store.readKstarRequirement(uid, a.requirement_id)).toMatchObject({ completionEvidence: { finalStatus: 'cancelled' } });
      expect(await f.store.listKstarTasksForConversation(uid, cid)).toHaveLength(1);
    },
  );

  it.each(['open', 'finish'])(
    'SPEC r2 does not invent a receipt when the real %s control commits but its response throws', async action => {
      await persist([{ id: 'sourceA', text: '研究 A' }, { id: 'sourceB', text: '研究 B' }]);
      let unconfirmed: any;
      const f = await fixture(undefined, async (input, result) => {
        if (input.idempotencyKey === `kstar-task-${cid}:sourceB:${action}`) {
          unconfirmed = result;
          throw new Error('fixture unconfirmed control response');
        }
      });
      const a = await open(f.tool, '研究 A');
      f.steer(queued('sourceB'));
      const failed = await f.tool.execute(action === 'open'
        ? { action, goal: '研究 B' }
        : { action, reason: '本地研究完成', evidence: ['fixture evidence'] });
      expect(unconfirmed.ok).toBe(true); // real durable effects exist, response is unknown to the tool
      expect(failed.content).toContain('"committed_controls"');
      const payload = JSON.parse(failed.content);
      expect(payload).toMatchObject({ ok: false, source_revoked: false,
        operation_error: 'fixture unconfirmed control response' });
      if (action === 'open') {
        expect(failed.isError).toBe(true);
        expect(payload.code).toBe('E_KSTAR_TASK_REJECTED');
        expect(payload.committed_controls).toHaveLength(1);
        expect(payload.committed_controls[0]).toMatchObject({ idempotencyKey: `kstar-task-${cid}:sourceB:supersede` });
        expect(payload.committed_controls.some((receipt: any) => receipt.result.taskId === unconfirmed.taskId)).toBe(false);
        expect((await f.store.readKstarRequirement(uid, unconfirmed.requirementId))?.projectionIds).toEqual([]);
        expect(failed.finalizeWithPrompt).toBeUndefined();
      } else {
        expect(payload).toMatchObject({ code: 'finish_failed', task_state: 'unknown', committed_controls: [] });
        expect(failed.workPhase).toBe(false);
        expect(failed.finalizeWithPrompt).toContain('unknown');
        expect(failed.finalizeWithPrompt).not.toContain('task remains open');
        expect(await f.store.readKstarRequirement(uid, a.requirement_id)).toMatchObject({ completionEvidence: { finalStatus: 'completed' } });
        expect(f.calls.filter(call => call.input.operation === 'finish')).toHaveLength(1);
      }
    },
  );

  it('SPEC r2 preserves the confirmed supersede receipt on an explicit create rejection', async () => {
    await persist([{ id: 'sourceA', text: '研究 A' }, { id: 'sourceB', text: '研究 B' }]);
    const f = await fixture();
    const a = await open(f.tool, '研究 A');
    const control = await import('../../../../src/main/features/kstar/control-service');
    const execute = control.executeKstarControl;
    const spy = vi.spyOn(control, 'executeKstarControl').mockImplementation(async (ctx, proposal) => {
      if ((proposal as any).idempotencyKey === `kstar-task-${cid}:sourceB:open`) {
        return { ok: false, code: 'kstar_persistence_failed', message: 'fixture create rejected' };
      }
      return execute(ctx, proposal);
    });
    f.steer(queued('sourceB'));
    let failed: any;
    try { failed = await f.tool.execute({ action: 'open', goal: '研究 B' }); }
    finally { spy.mockRestore(); }
    expect(failed.content).toContain('"committed_controls"');
    expect(JSON.parse(failed.content)).toMatchObject({ code: 'E_KSTAR_TASK_REJECTED', source_revoked: false,
      committed_controls: [{ idempotencyKey: `kstar-task-${cid}:sourceB:supersede`,
        result: { ok: true, taskId: a.task_id, requirementId: a.requirement_id } }] });
    expect(failed.workPhase).toBe(false);
    expect(await f.store.listKstarTasksForConversation(uid, cid)).toHaveLength(1);
  });

  it.each([
    ['supersede', 'abort'], ['supersede', 'source-change'],
    ['open', 'abort'], ['open', 'source-change'], ['open-proj', 'abort'],
  ])('SPEC r1 stops %s continuation after %s during awaited control and retains durable receipts', async (stage, revoke) => {
    await persist([{ id: 'sourceA', text: '研究 A' }, { id: 'sourceB', text: '研究 B' }, { id: 'sourceC', text: '研究 C' }]);
    let reached!: () => void;
    let release!: () => void;
    const paused = new Promise<void>(resolve => { reached = resolve; });
    const gate = new Promise<void>(resolve => { release = resolve; });
    let durableResult: any;
    const f = await fixture(undefined, async (input, result) => {
      if (input.idempotencyKey === `kstar-task-${cid}:sourceB:${stage}`) {
        // Defer the response of a REAL persisted control, not the mutation.
        // Revocation must stop subsequent work without undoing this receipt.
        durableResult = result;
        reached();
        await gate;
      }
    });
    const a = await open(f.tool, '研究 A');
    f.steer(queued('sourceB'));
    const boundary = f.calls.length;
    const pending = f.tool.execute({ action: 'open', goal: '研究 B' });
    try {
      await paused;
      expect(durableResult.ok).toBe(true);
      if (revoke === 'abort') f.w.abortController.abort();
      else f.steer(queued('sourceC'));
    } finally {
      release();
    }
    const stopped = await pending;
    expect(stopped.isError).toBe(true);
    const payload = JSON.parse(stopped.content);
    expect(payload).toMatchObject({ ok: false, code: 'E_KSTAR_TASK_SOURCE' });
    expect(payload.committed_controls.at(-1)).toMatchObject({ result: durableResult });
    expect(stopped.workPhase).toBeUndefined(); // no fabricated open/closed claim
    expect(stopped.finalizeWithPrompt).toBeUndefined();
    const bCalls = f.calls.slice(boundary);
    expect(bCalls.map(call => call.input.idempotencyKey)).toEqual([
      `kstar-task-${cid}:sourceB:supersede`,
      ...(stage === 'supersede' ? [] : [`kstar-task-${cid}:sourceB:open`]),
      ...(stage === 'open-proj' ? [`kstar-task-${cid}:sourceB:open-proj`] : []),
    ]);
    expect(f.opened).toHaveLength(1); // no revoked B provenance callback
    const state = await f.store.readConversationTaskState(uid, cid);
    expect(state?.routingDecisions?.filter(d => d.sourceMessageId === 'sourceB')).toHaveLength(stage === 'supersede' ? 0 : 1);
    expect(state?.routingDecisions?.some(d => d.sourceMessageId === 'sourceC')).toBe(false);
    expect(await f.store.readKstarRequirement(uid, a.requirement_id)).toMatchObject({
      completionEvidence: { finalStatus: 'cancelled' },
    });
    const tasks = await f.store.listKstarTasksForConversation(uid, cid);
    expect(tasks).toHaveLength(stage === 'supersede' ? 1 : 2);
    if (stage !== 'supersede') {
      const requirement = await f.store.readKstarRequirement(uid, state!.currentRequirementId!);
      expect(requirement).toMatchObject({ status: 'open', userMessageIds: ['sourceB'] });
      if (stage === 'open') expect(requirement?.projectionIds).toEqual([]);
      else expect(requirement?.projectionId).toBe(durableResult.projectionId);
    }
  });

  it('SPEC r1 stops creation after source changes during an awaited durable routing audit', async () => {
    await persist([{ id: 'sourceA', text: '研究 A' }, { id: 'sourceB', text: '研究 B' }, { id: 'sourceC', text: '研究 C' }]);
    const f = await fixture();
    const a = await open(f.tool, '研究 A');
    f.steer(queued('sourceB'));
    let reached!: () => void;
    let release!: () => void;
    const paused = new Promise<void>(resolve => { reached = resolve; });
    const gate = new Promise<void>(resolve => { release = resolve; });
    const record = f.store.recordKstarRoutingDecision;
    const spy = vi.spyOn(f.store, 'recordKstarRoutingDecision').mockImplementation(async (...args) => {
      const result = await record(...args);
      reached();
      await gate;
      return result;
    });
    const boundary = f.calls.length;
    const pending = f.tool.execute({ action: 'open', goal: '研究 B' });
    try {
      await paused;
      f.steer(queued('sourceC'));
    } finally {
      release();
    }
    const stopped = await pending;
    spy.mockRestore();
    expect(stopped.isError).toBe(true);
    expect(JSON.parse(stopped.content)).toMatchObject({ code: 'E_KSTAR_TASK_SOURCE' });
    expect(f.calls.slice(boundary).map(call => call.input.operation)).toEqual(['finish']);
    // The audit was already durable when revoked; preserve it honestly.
    expect((await f.store.readConversationTaskState(uid, cid))?.routingDecisions?.filter(d => d.sourceMessageId === 'sourceB')).toHaveLength(1);
    expect(await f.store.listKstarTasksForConversation(uid, cid)).toHaveLength(1);
    expect(await f.store.readKstarRequirement(uid, a.requirement_id)).toMatchObject({ completionEvidence: { finalStatus: 'cancelled' } });
  });

  it('resolves host source at operation time instead of reusing the build source', async () => {
    await persist([{ id: 'sourceA', text: '研究 A' }, { id: 'sourceB', text: '研究 B' }]);
    const { buildKstarTaskTool } = await import('../../../../src/main/features/group_chat/kstar-task-tool');
    const store = await import('../../../../src/main/features/kstar/requirement-store');
    const messages = [{ messageId: 'sourceA', turnId: 'active-turn' }];
    const tool = buildKstarTaskTool({ uid, cid, actorId: actor.id, turnId: 'active-turn',
      sourceMessageId: 'sourceA', sourceMessageText: '研究 A',
      resolveSource: () => ({ uid, cid, actorId: actor.id, turnId: 'active-turn', messages: [...messages] }),
    } as any);
    const a = await open(tool, '研究 A');
    messages.push({ messageId: 'sourceB', turnId: 'queued-sourceB' });
    const b = await open(tool, '研究 B');
    expect(b.task_id).not.toBe(a.task_id);
    expect(await store.readKstarRequirement(uid, b.requirement_id)).toMatchObject({ userMessageIds: ['sourceB'] });
  });

  it('switches A to B once, replays B, and binds all operations and durable records to B', async () => {
    await persist([{ id: 'sourceA', text: '研究 A' }, { id: 'sourceB', text: '研究 B' }]);
    const f = await fixture(); // production also supports a turn without runId
    const a = await open(f.tool, '研究 A');
    expect(f.steer(queued('sourceB'))).toEqual([queued('sourceB').llmPayload]);
    const boundary = f.calls.length;
    const b = await open(f.tool, '研究 B');
    expect(b.task_id).not.toBe(a.task_id);
    const bCalls = f.calls.slice(boundary);
    expect(bCalls.map(call => call.input.operation)).toEqual(['finish', 'upsert_state', 'request_projection']);
    for (const call of bCalls) {
      expect(call.context).toMatchObject({ userId: uid, conversationId: cid,
        sourceMessageId: 'sourceB', sourceMessageText: '研究 B' });
      expect(call.input.idempotencyKey).toContain(':sourceB:');
    }
    expect(await open(f.tool, '研究 B')).toMatchObject({ task_id: b.task_id, requirement_id: b.requirement_id });
    expect(f.calls.filter(call => call.input.operation === 'finish')).toHaveLength(1);
    expect(await f.store.readKstarRequirement(uid, a.requirement_id)).toMatchObject({
      completionEvidence: { finalStatus: 'cancelled' }, userMessageIds: ['sourceA'],
    });
    expect(await f.store.readKstarRequirement(uid, b.requirement_id)).toMatchObject({ userMessageIds: ['sourceB'], goalText: '研究 B' });
    const state = await f.store.readConversationTaskState(uid, cid);
    expect(state?.routingDecisions?.filter(d => d.sourceMessageId === 'sourceB' && d.kind === 'model_tool_open')).toHaveLength(1);
    const { readContextProjection } = await import('../../../../src/main/features/recall/context-projection');
    expect(bCalls.at(-1)?.input.projection.taskText).toBe('研究 B');
    expect(await readContextProjection(uid, b.projection_id)).toMatchObject({ taskRunId: b.task_id, conversationId: cid });
  });

  it('keeps a same-task clarification on the existing task without duplicate requirements', async () => {
    await persist([{ id: 'sourceA', text: '研究 A' }, { id: 'sourceB', text: '补充：只看本地文件' }]);
    const f = await fixture('run-local');
    const a = await open(f.tool, '研究 A');
    f.steer(queued('sourceB', { runId: 'run-local' }));
    // Continuing work needs no lifecycle tool; finish uses the new clarification source.
    const finished = await f.tool.execute({ action: 'finish', reason: '本地研究完成', evidence: ['本地 fixture 通过'] });
    expect(finished.isError).not.toBe(true);
    expect(await f.store.listKstarTasksForConversation(uid, cid)).toHaveLength(1);
    expect(await f.store.listKstarRequirementsForTask(uid, a.task_id)).toHaveLength(1);
    expect(f.calls.at(-1)?.context.sourceMessageId).toBe('sourceB');
    expect((await f.store.readConversationTaskState(uid, cid))?.routingDecisions?.at(-1)).toMatchObject({ kind: 'model_tool_finish', sourceMessageId: 'sourceB' });
  });

  it('preserves explicit abandon and its audit with the latest actual source', async () => {
    await persist([{ id: 'sourceA', text: '研究 A' }, { id: 'sourceB', text: '放弃研究' }]);
    const f = await fixture();
    const a = await open(f.tool, '研究 A');
    f.steer(queued('sourceB'));
    const result = await f.tool.execute({ action: 'abandon', reason: '用户不再需要' });
    expect(JSON.parse(result.content)).toMatchObject({ action: 'abandon', close_reason: 'abandoned' });
    expect(result.finalizeWithPrompt).toContain('Do not claim it was completed');
    expect(await f.store.readKstarRequirement(uid, a.requirement_id)).toMatchObject({ status: 'abandoned' });
    expect((await f.store.readConversationTaskState(uid, cid))?.routingDecisions?.at(-1)).toMatchObject({ kind: 'model_tool_abandon', sourceMessageId: 'sourceB' });
  });

  it('retains multiple real FIFO sources and deterministically uses the latest source per operation', async () => {
    await persist([{ id: 'sourceA', text: '研究 A' }, { id: 'sourceB', text: '研究 B' }, { id: 'sourceC', text: '研究 C' }]);
    const f = await fixture();
    await open(f.tool, '研究 A');
    expect(f.steer(queued('sourceB'), queued('sourceC'))).toHaveLength(2);
    expect(f.source.resolveSource()?.messages.map(m => m.messageId)).toEqual(['sourceA', 'sourceB', 'sourceC']);
    const c = await open(f.tool, '研究 C');
    expect(await f.store.readKstarRequirement(uid, c.requirement_id)).toMatchObject({ userMessageIds: ['sourceC'] });
    expect(f.calls.at(-1)?.context).toMatchObject({ sourceMessageId: 'sourceC', sourceMessageText: '研究 C' });
    expect(f.w.queue).toHaveLength(0);
  });

  it.each(['missing', 'deleted', 'foreign-cid', 'foreign-uid', 'foreign-actor', 'assistant', 'dispatch'])('rejects %s saved source before superseding A', async kind => {
    await persist([{ id: 'sourceA', text: '研究 A' }]);
    const f = await fixture();
    const a = await open(f.tool, '研究 A');
    const b: Record<string, unknown> = { id: 'sourceB', text: '研究 B' };
    if (kind === 'deleted') b.deleted_at = '2026-11-13T01:00:00Z';
    if (kind === 'foreign-actor') b.to = ['agent-x'];
    if (kind === 'assistant') b.from = 'commander';
    if (kind === 'dispatch') b.dispatch = true;
    if (kind === 'foreign-cid') await persist([b], uid, 'other-cid');
    else if (kind === 'foreign-uid') await persist([b], 'other-user', cid);
    else if (kind !== 'missing') await persist([{ id: 'sourceA', text: '研究 A' }, b]);
    f.steer(queued('sourceB'));
    const before = f.calls.length;
    const rejected = await f.tool.execute({ action: 'open', goal: '研究 B', sourceMessageId: 'sourceA', sourceMessageText: 'forged' });
    expect(rejected.isError).toBe(true);
    expect(rejected.content).toContain('E_KSTAR_TASK_SOURCE');
    expect(f.calls).toHaveLength(before);
    expect(await f.store.readKstarRequirement(uid, a.requirement_id)).toMatchObject({ status: 'open' });
  });

  it('revalidates saved text/deletion at each operation and never accepts model source authority', async () => {
    await persist([{ id: 'sourceA', text: '研究 A' }]);
    const f = await fixture();
    const a = await open(f.tool, '研究 A');
    await persist([{ id: 'sourceA', text: '已编辑的真实文本' }]);
    await f.tool.execute({ action: 'finish', reason: '完成', sourceMessageId: 'forged', sourceMessageText: 'forged' });
    expect(f.calls.at(-1)?.context).toMatchObject({ sourceMessageId: 'sourceA', sourceMessageText: '已编辑的真实文本' });
    await persist([{ id: 'sourceA', text: '', deleted_at: '2026-11-13T01:00:00Z' }]);
    const before = f.calls.length;
    expect((await f.tool.execute({ action: 'open', goal: '研究 B' })).isError).toBe(true);
    expect(f.calls).toHaveLength(before);
    expect(await f.store.listKstarRequirementsForTask(uid, a.task_id)).toHaveLength(1);
  });

  it.each(['turn', 'actor', 'run', 'uid', 'cid', 'abort'])('rejects stale %s scope and leaves steer on the established FIFO', async kind => {
    await persist([{ id: 'sourceA', text: '研究 A' }, { id: 'sourceB', text: '研究 B' }]);
    const f = await fixture();
    const a = await open(f.tool, '研究 A');
    if (kind === 'turn') f.w.currentTurnId = 'next-turn';
    if (kind === 'actor') f.w.actor = { ...actor, id: 'other' };
    if (kind === 'run') f.w.currentRunId = 'other-run';
    if (kind === 'uid') f.w.uid = 'other-user';
    if (kind === 'cid') f.w.cid = 'other-cid';
    if (kind === 'abort') f.w.abortController.abort();
    expect(f.steer(queued('sourceB'))).toEqual([]);
    expect(f.w.queue).toHaveLength(1);
    expect((await f.tool.execute({ action: 'open', goal: '研究 B' })).isError).toBe(true);
    expect(await f.store.readKstarRequirement(uid, a.requirement_id)).toMatchObject({ status: 'open' });
  });

  it('leaves missing identity, internal control, nested, attached, foreign actor/run and non-user items queued', async () => {
    await persist([{ id: 'sourceA', text: '研究 A' }, { id: 'sourceB', text: '研究 B' }]);
    const f = await fixture();
    const items = [queued(''), queued('internal', { internalControl: true }), queued('nested', { nested: true }),
      queued('attachment', { attachments: ['x.pdf'] }), queued('actor', { actor: { ...actor, id: 'other' } }),
      queued('run', { runId: 'other-run' }), queued('assistant', { fromActorId: 'commander' })];
    expect(f.steer(...items, queued('sourceB'))).toEqual([queued('sourceB').llmPayload]);
    expect(f.w.queue).toEqual(items);
    const { createKstarTaskSource } = f.bus;
    const deferred = createKstarTaskSource(f.w, actor, queued('sourceB', { turnId: 'active-turn' }) as any);
    // The retained item is enough to create a genuine next turn with its own host binding.
    expect(deferred.resolveSource()?.messages.at(-1)?.messageId).toBe('sourceB');
  });
});
