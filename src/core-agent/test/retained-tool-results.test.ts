import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PersistentSession, type RetainedToolResult } from '../src/agent/persistent-session.js';
import type { Message, ToolResultContent } from '../src/shared/types.js';

let root: string;
let file: string;
const retained = (overrides: Partial<RetainedToolResult> = {}): RetainedToolResult => ({
  toolUseId: 'actual', toolName: 'action', turnId: 1,
  result: { content: 'canonical retained receipt' }, ...overrides,
});
const disk = (): Message[] => fs.readFileSync(file, 'utf8').trim().split('\n').filter(Boolean).map(line => {
  const { ts: _ts, ...message } = JSON.parse(line); return message;
});
const results = (messages: Message[]): ToolResultContent[] => messages.flatMap(m =>
  m.content.filter((c): c is ToolResultContent => c.type === 'tool_result'));
function pending() {
  const session = new PersistentSession({ sessionFile: file });
  session.beginUserTurn([{ type: 'text', text: 'requested action' }]);
  session.addAssistantMessage([{ type: 'tool_use', id: 'actual', name: 'action', input: { target: 'report' } }]);
  return session;
}
const bytes = () => [file, `${file}.context.json`].map(f => fs.existsSync(f) ? fs.readFileSync(f, 'utf8') : null);
const load = (entries: readonly RetainedToolResult[] = [retained()]) => new PersistentSession({ sessionFile: file, retainedToolResults: entries });

beforeEach(() => { root = fs.mkdtempSync(path.join(os.tmpdir(), 'retained-results-')); file = path.join(root, 'session.jsonl'); });
afterEach(() => { vi.restoreAllMocks(); fs.rmSync(root, { recursive: true, force: true }); });

describe('host-prevalidated retained results', () => {
  it('inserts the real result before orphan repair, preserves the disk prefix, and reloads identically', () => {
    const session = pending();
    const context = session.getSerializedContextState();
    const before = bytes();
    const restored = load();
    expect(results(restored.getMessages())).toEqual([{ type: 'tool_result', toolUseId: 'actual', content: 'canonical retained receipt' }]);
    expect(restored.getLastToolProtocolRepairReport().synthesizedOrphanResults).toBe(0);
    expect(fs.readFileSync(file, 'utf8').startsWith(before[0]!)).toBe(true);
    expect(restored.getSerializedContextState()).toEqual(context);
    expect(restored.getRetainedToolResultReconciliationReceipt()).toMatchObject({ applied: 1, alreadyPresent: 0, transcriptSha256: expect.stringMatching(/^[a-f0-9]{64}$/) });
    const after = bytes();
    const again = load();
    expect(bytes()).toEqual(after);
    expect(again.getRetainedToolResultReconciliationReceipt()).toMatchObject({ applied: 0, alreadyPresent: 1 });
    expect(new PersistentSession({ sessionFile: file }).getMessages()).toEqual(again.getMessages());
  });

  it.each([
    ['wrong name', { toolName: 'action-lookalike' }],
    ['wrong turn', { turnId: 2 }],
    ['missing turn', { turnId: undefined }],
    ['unknown id', { toolUseId: 'actual-lookalike' }],
    ['conflicting input when supplied', { input: { target: 'different' } }],
    ['invalid result type', { result: { content: 42 } }],
  ])('rejects %s without modifying either durable file', (_label, override) => {
    pending(); const before = bytes();
    expect(() => load([retained(override as Partial<RetainedToolResult>)])).toThrow();
    expect(bytes()).toEqual(before);
  });

  it('rejects a missing tool_use even when prose contains the exact id/name/target', () => {
    const session = new PersistentSession({ sessionFile: file });
    session.beginUserTurn([{ type: 'text', text: 'actual action report canonical retained receipt' }]);
    session.addAssistantMessage([{ type: 'text', text: 'actual action report' }]);
    const before = bytes(); expect(() => load()).toThrow(); expect(bytes()).toEqual(before);
  });

  it('rejects missing transcript instead of creating a call', () => {
    expect(() => load()).toThrow(); expect(bytes()).toEqual([null, null]);
  });

  it('uses actual persisted turn identity to disambiguate ids repeated across turns', () => {
    const session = pending(); session.addToolResult('actual', 'old result'); session.completeActiveTurn();
    const turn = session.beginUserTurn([{ type: 'text', text: 'second action' }]);
    session.addAssistantMessage([{ type: 'tool_use', id: 'actual', name: 'action', input: {} }]);
    const restored = load([retained({ turnId: turn })]);
    expect(results(disk()).map(r => r.content)).toEqual(['old result', 'canonical retained receipt']);
    expect(restored.getRetainedToolResultReconciliationReceipt()?.applied).toBe(1);
  });

  it.each(['same row', 'separate row', 'different name'])('rejects ambiguous duplicate ids in one turn (%s)', shape => {
    const session = pending();
    const call = { type: 'tool_use' as const, id: 'actual', name: shape === 'different name' ? 'other' : 'action', input: {} };
    if (shape === 'same row') {
      const rows = disk(); rows[1].content.push(call); fs.writeFileSync(file, rows.map(m => JSON.stringify(m)).join('\n') + '\n');
    } else session.addAssistantMessage([call]);
    const before = bytes(); expect(() => load()).toThrow(); expect(bytes()).toEqual(before);
  });

  it('rejects duplicate ids elsewhere in the target parallel cluster before producing invalid results', () => {
    const session = pending(); const rows = disk();
    rows[1].content.push(...['duplicate', 'duplicate'].map(id => ({ type: 'tool_use' as const, id, name: 'read', input: {} })));
    fs.writeFileSync(file, rows.map(row => JSON.stringify(row)).join('\n') + '\n');
    const before = bytes(); expect(() => load()).toThrow(); expect(bytes()).toEqual(before);
  });

  it('does not infer a legacy untagged call turn from position or sidecar', () => {
    pending(); const rows = disk().map(({ turnId: _id, ...row }) => row);
    fs.writeFileSync(file, rows.map(row => JSON.stringify(row)).join('\n') + '\n');
    const before = bytes(); expect(() => load()).toThrow(); expect(bytes()).toEqual(before);
  });

  it.each(['real', 'synthetic', 'duplicate'])('rejects conflicting existing result (%s)', shape => {
    const session = pending();
    session.addToolResult('actual', shape === 'synthetic' ? '[interrupted: previous run aborted before this tool produced a result]' : shape === 'duplicate' ? 'canonical retained receipt' : 'different result', undefined, shape === 'synthetic' ? true : undefined);
    if (shape === 'duplicate') session.addToolResult('actual', 'different result');
    const before = bytes(); expect(() => load()).toThrow(); expect(bytes()).toEqual(before);
  });

  it('prevalidates a whole batch before insertion or context repair can write a valid subset', () => {
    pending();
    const ctxFile = `${file}.context.json`; const ctx = JSON.parse(fs.readFileSync(ctxFile, 'utf8'));
    ctx.activeTurn.userMessageIndex = 99; ctx.activeTurn.startIndex = 99;
    fs.writeFileSync(ctxFile, JSON.stringify(ctx));
    const before = bytes();
    expect(() => load([retained(), retained({ toolUseId: 'missing' })])).toThrow();
    expect(bytes()).toEqual(before);
  });

  it('rejects conflicting duplicate retained entries but deduplicates identical entries', () => {
    pending(); const before = bytes();
    expect(() => load([retained(), retained({ result: { content: 'conflict' } })])).toThrow();
    expect(bytes()).toEqual(before);
    expect(load([retained(), retained()]).getRetainedToolResultReconciliationReceipt()).toMatchObject({ applied: 1, alreadyPresent: 0 });
    expect(results(disk())).toHaveLength(1);
  });

  it('preserves long history, parallel result ordering, images, active checkpoint and work/plan/resource context', () => {
    const session = new PersistentSession({ sessionFile: file });
    for (let i = 0; i < 55; i++) {
      session.beginUserTurn([{ type: 'text', text: `request ${i}` }]);
      session.addAssistantMessage([{ type: 'text', text: `answer ${i}` }]); session.completeActiveTurn();
    }
    const active = session.beginUserTurn([{ type: 'text', text: 'active work' }]);
    session.addAssistantMessage([{ type: 'tool_use', id: 'checkpoint', name: 'read', input: {} }]);
    session.addToolResult('checkpoint', 'summarized source');
    session.applyActiveCheckpointSummary('keep checkpoint summary', session.length - 1);
    session.addAssistantMessage([
      { type: 'tool_use', id: 'a', name: 'action', input: {} },
      { type: 'tool_use', id: 'b', name: 'action', input: {} },
      { type: 'tool_use', id: 'c', name: 'action', input: {} },
    ]);
    session.addToolResult('a', 'existing a', [{ data: 'image', mediaType: 'image/png' }]);
    session.addToolResult('c', 'existing c');
    session.updateExecutionPlan({ steps: [{ step: 'finish', status: 'in_progress' }] });
    session.recordCompletedWork({ toolCallId: 'a', tool: 'action', inputDigest: 'digest', inputSummary: 'a', status: 'succeeded' });
    session.addHistoryResource({ kind: 'explicit', path: 'source.txt' });
    const beforeRows = disk(); const beforeRaw = fs.readFileSync(file, 'utf8');
    const beforeContext = session.getSerializedContextState()!;
    const restored = load([retained({ toolUseId: 'b', turnId: active })]);
    const rows = disk();
    expect(rows.slice(0, 110)).toEqual(beforeRows.slice(0, 110));
    expect(fs.readFileSync(file, 'utf8').startsWith(beforeRaw.split('\n').slice(0, 110).join('\n') + '\n')).toBe(true);
    expect(results(rows).slice(-3).map(r => r.toolUseId)).toEqual(['a', 'b', 'c']);
    const state = restored.getSerializedContextState()!;
    expect(state).toMatchObject({
      activeTurn: { id: active, checkpointSummary: 'keep checkpoint summary' },
      resources: beforeContext.resources, completedWork: beforeContext.completedWork,
      executionPlan: beforeContext.executionPlan, executionPlanAudit: beforeContext.executionPlanAudit,
    });
    expect(state.completedTurns.map(t => t.id)).toEqual(beforeContext.completedTurns!.map(t => t.id));
    const model = restored.getMessagesForModel();
    expect(results(model).slice(-3).map(r => r.toolUseId)).toEqual(['a', 'b', 'c']);
    expect(JSON.stringify(model)).toContain('keep checkpoint summary');
    expect(rows.flatMap(m => m.content.filter(c => c.type === 'image'))).toHaveLength(1);
    const after = bytes(); load([retained({ toolUseId: 'b', turnId: active })]); expect(bytes()).toEqual(after);
  });

  it('preserves exact earlier result-row bytes while normalizing a later parallel cluster', () => {
    const session = new PersistentSession({ sessionFile: file });
    session.beginUserTurn([{ type: 'text', text: 'earlier request' }]);
    session.addAssistantMessage([{ type: 'tool_use', id: 'earlier', name: 'read', input: {} }]);
    session.addToolResult('earlier', 'earlier durable source');
    session.addAssistantMessage([{ type: 'text', text: 'earlier answer' }]); session.completeActiveTurn();
    const prefix = fs.readFileSync(file, 'utf8');
    const turnId = session.beginUserTurn([{ type: 'text', text: 'new request' }]);
    session.addAssistantMessage([
      { type: 'tool_use', id: 'a', name: 'action', input: {} },
      { type: 'tool_use', id: 'b', name: 'action', input: {} },
    ]);
    session.addToolResult('a', 'existing a');
    load([retained({ toolUseId: 'b', turnId })]);
    expect(fs.readFileSync(file, 'utf8').startsWith(prefix)).toBe(true);
    expect(results(disk()).map(r => r.toolUseId)).toEqual(['earlier', 'a', 'b']);
  });

  it('inserts multiple retained results in declaration order before repairing another orphan', () => {
    const session = new PersistentSession({ sessionFile: file });
    session.beginUserTurn([{ type: 'text', text: 'parallel work' }]);
    session.addAssistantMessage(['a', 'b', 'c'].map(id => ({ type: 'tool_use', id, name: 'action', input: {} })));
    const restored = load([retained({ toolUseId: 'b' }), retained({ toolUseId: 'a' })]);
    expect(results(disk()).map(r => r.toolUseId)).toEqual(['a', 'b', 'c']);
    expect(results(disk()).slice(0, 2).map(r => r.content)).toEqual(['canonical retained receipt', 'canonical retained receipt']);
    expect(restored.getLastToolProtocolRepairReport().synthesizedOrphanResults).toBe(1);
    expect(restored.getRetainedToolResultReconciliationReceipt()).toMatchObject({ applied: 2, alreadyPresent: 0 });
  });

  it('leaves an identical original result byte-for-byte unchanged without creating a binding', () => {
    const session = pending(); session.addToolResult('actual', 'canonical retained receipt');
    const before = bytes(); const restored = load();
    expect(bytes()).toEqual(before);
    expect(restored.getRetainedToolResultReconciliationReceipt()).toMatchObject({ applied: 0, alreadyPresent: 1 });
  });

  it('supports a tagged log with no sidecar without inventing context or deleting files', () => {
    pending(); fs.unlinkSync(`${file}.context.json`);
    const restored = load(); expect(restored.getSerializedContextState()).toBeNull();
    expect(results(disk())[0].content).toBe('canonical retained receipt');
    expect(new PersistentSession({ sessionFile: file }).getSerializedContextState()).toBeNull();
    const before = bytes(); load(); expect(bytes()).toEqual(before);
  });

  it.each(['transcript', 'context'])('surfaces a %s readback failure after committing and retries idempotently', target => {
    pending(); const targetFile = target === 'transcript' ? file : `${file}.context.json`;
    const read = fs.readFileSync.bind(fs); let reads = 0;
    vi.spyOn(fs, 'readFileSync').mockImplementation(((...args: any[]) => {
      if (String(args[0]) === targetFile && ++reads === 2) throw new Error('readback failed');
      return (read as any)(...args);
    }) as any);
    expect(() => load()).toThrow('readback failed');
    vi.restoreAllMocks(); const before = bytes();
    expect(load().getRetainedToolResultReconciliationReceipt()).toMatchObject({ applied: 0, alreadyPresent: 1 });
    expect(bytes()).toEqual(before);
  });

  it('fails closed if a committed context binding no longer matches the transcript', () => {
    pending(); load(); fs.appendFileSync(file, JSON.stringify({ role: 'user', content: [{ type: 'text', text: 'external edit' }] }) + '\n');
    const before = bytes(); expect(() => load()).toThrow('does not match durable transcript'); expect(bytes()).toEqual(before);
  });

  it('remaps a later active checkpoint when inserting into an older completed turn', () => {
    const session = pending();
    session.completeActiveTurn('Prior action interrupted after dispatch.');
    const active = session.beginUserTurn([{ type: 'text', text: 'later active work' }]);
    session.addAssistantMessage([{ type: 'tool_use', id: 'later', name: 'read', input: {} }]);
    session.addToolResult('later', 'later checkpoint source');
    session.applyActiveCheckpointSummary('preserve later checkpoint', session.length - 1);
    session.addAssistantMessage([{ type: 'tool_use', id: 'tail', name: 'read', input: {} }]);
    session.addToolResult('tail', 'unsummarized tail');
    const before = session.getSerializedContextState()!;
    const restored = load();
    const state = restored.getSerializedContextState()!;
    expect(state.activeTurn).toEqual({
      ...before.activeTurn, id: active,
      userMessageIndex: before.activeTurn!.userMessageIndex + 1,
      startIndex: before.activeTurn!.startIndex + 1,
      checkpointThroughMessageIndex: before.activeTurn!.checkpointThroughMessageIndex! + 1,
    });
    expect(state.completedTurns?.[0]).toEqual({ ...before.completedTurns![0], endIndex: before.completedTurns![0].endIndex + 1 });
    expect(results(restored.getMessagesForModel()).map(r => r.toolUseId)).toContain('tail');
    const after = bytes(); load(); expect(bytes()).toEqual(after);
  });

  it('retries idempotently if the JSONL rename succeeded before the caller observed failure', () => {
    pending(); const rename = fs.renameSync.bind(fs);
    vi.spyOn(fs, 'renameSync').mockImplementation((source, target) => {
      rename(source, target);
      if (String(target) === file) throw new Error('interrupted after transcript commit');
    });
    expect(() => load()).toThrow('interrupted after transcript commit');
    vi.restoreAllMocks(); const after = bytes();
    expect(load().getRetainedToolResultReconciliationReceipt()).toMatchObject({ applied: 0, alreadyPresent: 1 });
    expect(bytes()).toEqual(after);
  });

  it('preserves checkpoint indices across a failed rename and retry of an older retained result', () => {
    const session = pending(); session.completeActiveTurn('old incomplete task');
    session.beginUserTurn([{ type: 'text', text: 'later task' }]);
    session.addAssistantMessage([{ type: 'tool_use', id: 'later', name: 'read', input: {} }]);
    session.addToolResult('later', 'later source');
    session.applyActiveCheckpointSummary('later checkpoint', session.length - 1);
    const before = session.getSerializedContextState()!;
    const rename = fs.renameSync.bind(fs);
    vi.spyOn(fs, 'renameSync').mockImplementation((source, target) => {
      if (String(target) === file) throw new Error('interrupted before transcript commit');
      rename(source, target);
    });
    expect(() => load()).toThrow('interrupted before transcript commit');
    vi.restoreAllMocks();
    const restored = load();
    expect(restored.getSerializedContextState()?.activeTurn).toEqual({
      ...before.activeTurn,
      userMessageIndex: before.activeTurn!.userMessageIndex + 1,
      startIndex: before.activeTurn!.startIndex + 1,
      checkpointThroughMessageIndex: before.activeTurn!.checkpointThroughMessageIndex! + 1,
    });
  });

  it.each(['transcript read', 'context read', 'transcript stage', 'context stage', 'context rename', 'transcript rename'])('surfaces %s failures and can retry safely', failure => {
    pending(); const before = bytes();
    const target = failure.startsWith('transcript') ? file : `${file}.context.json`;
    const method = failure.endsWith('read') ? 'readFileSync' : failure.endsWith('stage') ? 'writeFileSync' : 'renameSync';
    const original = fs[method].bind(fs) as (...args: any[]) => any;
    const spy = vi.spyOn(fs, method).mockImplementation(((...args: any[]) => {
      const usedPath = String(args[method === 'renameSync' ? 1 : 0]);
      if (usedPath === target || usedPath === `${target}.tmp`) throw new Error(`injected ${failure}`);
      return original(...args);
    }) as any);
    expect(() => load()).toThrow(`injected ${failure}`);
    spy.mockRestore();
    if (failure !== 'transcript rename') expect(bytes()).toEqual(before);
    expect(load().getRetainedToolResultReconciliationReceipt()?.applied).toBe(1);
    expect(results(disk())).toHaveLength(1);
  });

  it.each(['transcript', 'context'])('fails closed on malformed %s while default loading remains tolerant', which => {
    pending(); const target = which === 'transcript' ? file : `${file}.context.json`;
    fs.appendFileSync(target, '\n{broken'); const before = bytes();
    expect(() => load()).toThrow(); expect(bytes()).toEqual(before);
    expect(() => new PersistentSession({ sessionFile: file })).not.toThrow();
  });

  it('keeps no-option orphan healing unchanged and exposes no reconciliation receipt', () => {
    pending(); const session = new PersistentSession({ sessionFile: file });
    expect(results(disk())[0]).toMatchObject({ isError: true, content: expect.stringContaining('[interrupted:') });
    expect(session.getRetainedToolResultReconciliationReceipt()).toBeUndefined();
  });
});

describe('bound context continuation', () => {
  function richPending(active = true) {
    const session = pending();
    session.completeActiveTurn('earlier dispatched action');
    session.applyHistorySummary('durable history summary', [1]);
    session.beginUserTurn([{ type: 'text', text: 'active continuation work' }]);
    session.addAssistantMessage([{ type: 'tool_use', id: 'source', name: 'read', input: {} }]);
    session.addToolResult('source', 'checkpoint source');
    session.applyActiveCheckpointSummary('durable active checkpoint', session.length - 1);
    session.addAssistantMessage([{ type: 'tool_use', id: 'tail', name: 'read', input: {} }]);
    session.addToolResult('tail', 'unsummarized source');
    session.addHistoryResource({ kind: 'explicit', path: 'source.txt' });
    session.recordCompletedWork({ toolCallId: 'tail', tool: 'read', inputDigest: 'digest', inputSummary: 'source', status: 'succeeded' });
    session.updateExecutionPlan({ steps: [{ step: 'continue', status: 'in_progress' }] });
    if (!active) session.completeActiveTurn();
  }
  function bound(mode: 'strict' | 'default', active = true) {
    richPending(active);
    const strict = load();
    expect(JSON.parse(fs.readFileSync(`${file}.context.json`, 'utf8')).retainedToolResultCommit).toBeDefined();
    return mode === 'strict' ? strict : new PersistentSession({ sessionFile: file });
  }
  function assertContext(session: PersistentSession, prior: ReturnType<PersistentSession['getSerializedContextState']>) {
    const state = session.getSerializedContextState()!;
    expect(state).not.toBeNull();
    for (const key of ['historySummary', 'summaryVersion', 'summaryThroughTurnId', 'resources', 'completedWork', 'nextWorkLedgerId', 'executionPlan', 'executionPlanAudit'] as const) {
      expect(state[key], key).toEqual(prior![key]);
    }
    if (prior!.activeTurn) expect(state.activeTurn).toEqual(prior!.activeTurn);
    expect(results(session.getMessages()).find(r => r.toolUseId === 'actual')).toBeDefined();
  }

  for (const mode of ['strict', 'default'] as const) {
    for (const action of ['message', 'newturn'] as const) {
      it.each(['context write failure', 'stop gap'] as const)(`${mode} ${action} retains context after %s following append`, failure => {
        const session = bound(mode, action === 'message');
        const prior = session.getSerializedContextState(); const before = bytes();
        let appended = false; let gap: (string | null)[] | undefined;
        const append = fs.appendFileSync.bind(fs); const write = fs.writeFileSync.bind(fs);
        vi.spyOn(fs, 'appendFileSync').mockImplementation(((...args: any[]) => {
          (append as any)(...args);
          if (String(args[0]) === file) { appended = true; if (failure === 'stop gap') gap = bytes(); }
        }) as any);
        vi.spyOn(fs, 'writeFileSync').mockImplementation(((...args: any[]) => {
          if (appended && String(args[0]) === `${file}.context.json.tmp` && failure === 'context write failure') throw new Error('post-append context write failed');
          return (write as any)(...args);
        }) as any);
        const content = [{ type: 'text' as const, text: 'ordinary continuation after bound recovery' }];
        if (action === 'message') session.addMessage('user', content);
        else session.beginUserTurn(content);
        expect(appended).toBe(true);
        vi.restoreAllMocks();
        if (gap) {
          // Files captured synchronously at append return, before the next
          // context write: replay precisely the process-stop filesystem state.
          fs.writeFileSync(file, gap[0]!); fs.writeFileSync(`${file}.context.json`, gap[1]!);
        }
        expect(fs.readFileSync(file, 'utf8').startsWith(before[0]!)).toBe(true);
        const strictReload = new PersistentSession({ sessionFile: file, retainedToolResults: [] });
        assertContext(strictReload, prior);
        const ordinaryReload = new PersistentSession({ sessionFile: file });
        assertContext(ordinaryReload, prior);
        expect(disk().at(-1)?.content).toEqual(content);
        expect(disk().filter(row => JSON.stringify(row.content) === JSON.stringify(content))).toHaveLength(1);
        expect(session.getRetainedToolResultReconciliationReceipt()).toBeUndefined();
      });
    }
    it.each(['message', 'newturn', 'compact', 'clear'] as const)(`${mode} blocks %s before memory or transcript mutation if retirement cannot stage`, action => {
      const session = bound(mode, action !== 'newturn');
      const before = bytes(); const memory = session.getMessages();
      const write = fs.writeFileSync.bind(fs);
      vi.spyOn(fs, 'writeFileSync').mockImplementation(((...args: any[]) => {
        if (String(args[0]) === `${file}.context.json.tmp`) throw new Error('retirement stage failed');
        return (write as any)(...args);
      }) as any);
      const mutate = () => {
        if (action === 'message') session.addUserMessage('must not append');
        else if (action === 'newturn') session.beginUserTurn([{ type: 'text', text: 'must not start' }]);
        else if (action === 'compact') session.compact('must not compact');
        else session.clear();
      };
      expect(mutate).toThrow('retirement stage failed');
      expect(bytes()).toEqual(before); expect(session.getMessages()).toEqual(memory);
      expect(session.getRetainedToolResultReconciliationReceipt()).toBeUndefined();
    });
  }

  it.each(['read', 'rename', 'readback'] as const)('blocks append on retirement %s failure without a false receipt', failure => {
    const session = bound('strict'); const before = bytes(); const memory = session.getMessages();
    const read = fs.readFileSync.bind(fs); const rename = fs.renameSync.bind(fs); let reads = 0;
    vi.spyOn(fs, 'readFileSync').mockImplementation(((...args: any[]) => {
      if (String(args[0]) === `${file}.context.json` && ++reads === (failure === 'readback' ? 2 : 1) && failure !== 'rename') throw new Error('retirement I/O failed');
      return (read as any)(...args);
    }) as any);
    vi.spyOn(fs, 'renameSync').mockImplementation((from, to) => {
      if (failure === 'rename' && String(to) === `${file}.context.json`) throw new Error('retirement I/O failed');
      rename(from, to);
    });
    expect(() => session.addUserMessage('must not append')).toThrow('retirement I/O failed');
    vi.restoreAllMocks();
    expect(bytes()[0]).toBe(before[0]); expect(session.getMessages()).toEqual(memory);
    if (failure !== 'readback') expect(bytes()).toEqual(before);
    expect(session.getRetainedToolResultReconciliationReceipt()).toBeUndefined();
    assertContext(new PersistentSession({ sessionFile: file }), session.getSerializedContextState());
  });

  it('rejects a mismatched binding instead of appending or dropping its context', () => {
    const session = bound('strict');
    fs.appendFileSync(file, JSON.stringify({ role: 'user', content: [{ type: 'text', text: 'external change' }] }) + '\n');
    const before = bytes();
    expect(() => session.addUserMessage('must not append')).toThrow('does not match durable transcript');
    expect(bytes()).toEqual(before);
    expect(session.getRetainedToolResultReconciliationReceipt()).toBeUndefined();
  });

  function prepareBeforeGeneration() {
    richPending(); const rename = fs.renameSync.bind(fs);
    vi.spyOn(fs, 'renameSync').mockImplementation((from, to) => {
      if (String(to) === file) throw new Error('strict transcript not committed');
      rename(from, to);
    });
    expect(() => load()).toThrow('strict transcript not committed'); vi.restoreAllMocks();
  }
  it('retains the selected before-generation context if default healing stops after its transcript flush', () => {
    prepareBeforeGeneration(); const priorRows = disk(); const before = bytes();
    const context = JSON.parse(before[1]!).retainedToolResultCommit.before.context;
    const rename = fs.renameSync.bind(fs); let gap: (string | null)[] | undefined;
    vi.spyOn(fs, 'renameSync').mockImplementation((from, to) => {
      rename(from, to); if (String(to) === file) gap = bytes();
    });
    new PersistentSession({ sessionFile: file }); vi.restoreAllMocks();
    expect(gap).toBeDefined(); fs.writeFileSync(file, gap![0]!); fs.writeFileSync(`${file}.context.json`, gap![1]!);
    const restored = new PersistentSession({ sessionFile: file, retainedToolResults: [] });
    const state = restored.getSerializedContextState()!;
    for (const key of ['historySummary', 'resources', 'completedWork', 'executionPlan', 'executionPlanAudit'] as const) expect(state[key]).toEqual(context[key]);
    expect(state.activeTurn?.checkpointSummary).toBe(context.activeTurn.checkpointSummary);
    expect(disk().filter(row => row.role === 'assistant')).toEqual(priorRows.filter(row => row.role === 'assistant'));
    expect(results(disk()).find(r => r.toolUseId === 'actual')).toMatchObject({ isError: true });
  });
  it('blocks default load-time flush when a prepared binding cannot retire', () => {
    prepareBeforeGeneration(); const before = bytes(); const write = fs.writeFileSync.bind(fs);
    vi.spyOn(fs, 'writeFileSync').mockImplementation(((...args: any[]) => {
      if (String(args[0]) === `${file}.context.json.tmp`) throw new Error('load-time retirement failed');
      return (write as any)(...args);
    }) as any);
    expect(() => new PersistentSession({ sessionFile: file })).toThrow('load-time retirement failed');
    expect(bytes()).toEqual(before);
  });
});
