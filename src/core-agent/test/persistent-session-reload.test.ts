import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PersistentSession } from '../src/agent/persistent-session.js';
import type { Message, ToolResultContent } from '../src/shared/types.js';

function diskMessages(file: string): Message[] {
  return fs.readFileSync(file, 'utf8').trim().split('\n').filter(Boolean).map(line => { const { ts: _timestamp, ...message } = JSON.parse(line); return message; });
}

function results(messages: Message[]): ToolResultContent[] {
  return messages.flatMap(message => message.content.filter((content): content is ToolResultContent => content.type === 'tool_result'));
}

function longTurn(file: string): PersistentSession {
  const session = new PersistentSession({ sessionFile: file });
  session.beginUserTurn([{ type: 'text', text: 'Keep every checkpoint of this long task.' }]);
  for (let i = 0; i < 55; i++) {
    session.addAssistantMessage([{ type: 'tool_use', id: `read-${i}`, name: 'read_file', input: { path: `part-${i}.txt` } }]);
    session.addToolResult(`read-${i}`, `original delivered source ${i}`, undefined, false);
  }
  return session;
}

describe('PersistentSession long-log recovery', () => {
  let root: string;
  let file: string;
  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'core-session-reload-'));
    file = path.join(root, 'session.jsonl');
  });
  afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

  it('normalizes parallel results against the whole durable log and is idempotent on the next restart', () => {
    const session = longTurn(file);
    session.addAssistantMessage([
      { type: 'tool_use', id: 'last-a', name: 'read_file', input: { path: 'a.txt' } },
      { type: 'tool_use', id: 'last-b', name: 'read_file', input: { path: 'b.txt' } },
    ]);
    session.addToolResult('last-a', 'last delivered a', undefined, false);
    session.addToolResult('last-b', 'last delivered b', undefined, false);
    session.addAssistantMessage([{ type: 'text', text: 'All checkpoints accounted for.' }]);
    session.completeActiveTurn();
    const before = diskMessages(file);
    const beforeResults = results(before);
    expect(beforeResults).toHaveLength(57);

    const restored = new PersistentSession({ sessionFile: file });
    expect(results(diskMessages(file))).toEqual(beforeResults);
    expect(diskMessages(file)[0]).toMatchObject(before[0]);
    expect(restored.getLastToolProtocolRepairReport()).toMatchObject({
      changed: true, synthesizedOrphanResults: 0, droppedUnmatchedResults: 0, mergedParallelResultMessages: 1,
    });
    expect(restored.getSerializedContextState()?.completedTurns).toHaveLength(1);
    const model = JSON.stringify(restored.getMessagesForModel());
    expect(model).toContain('Keep every checkpoint');
    expect(model).toContain('All checkpoints accounted for.');
    expect(model).not.toContain('original delivered source');

    const normalizedBytes = fs.readFileSync(file, 'utf8');
    const repeated = new PersistentSession({ sessionFile: file });
    expect(repeated.getLastToolProtocolRepairReport().changed).toBe(false);
    expect(fs.readFileSync(file, 'utf8')).toBe(normalizedBytes);
    repeated.beginUserTurn([{ type: 'text', text: 'Continue after restart.' }]);
    expect(results(diskMessages(file))).toEqual(beforeResults);
  });

  it('restores a long active turn without trimming its first tool steps or rewriting an already valid log', () => {
    const session = longTurn(file);
    session.recordCompletedWork({
      toolCallId: 'read-0', tool: 'read_file', inputDigest: 'source-0', inputSummary: 'part-0.txt',
      status: 'succeeded', resultSummary: 'original delivered source 0', checkpointEpoch: 0,
    });
    const raw = fs.readFileSync(file, 'utf8');
    const state = session.getSerializedContextState();
    const restored = new PersistentSession({ sessionFile: file });
    expect(fs.readFileSync(file, 'utf8')).toBe(raw);
    expect(results(restored.getMessages())).toEqual(results(diskMessages(file)));
    expect(restored.getSerializedContextState()).toEqual(state);
    expect(JSON.stringify(restored.getMessagesForModel())).toContain('original delivered source 0');
    expect(restored.getCompletedWorkLedger()).toEqual(session.getCompletedWorkLedger());
  });

  it('repairs a legacy long log before applying its bounded memory window and preserves the repaired prefix on disk', () => {
    const rows: Message[] = [];
    for (let i = 0; i < 55; i++) {
      rows.push({ role: 'user', content: [{ type: 'text', text: `legacy request ${i}` }] });
      rows.push({ role: 'assistant', content: [{ type: 'text', text: `legacy response ${i}` }] });
    }
    rows.push({ role: 'assistant', content: [{ type: 'tool_use', id: 'interrupted-last', name: 'read_file', input: { path: 'last.txt' } }] });
    fs.writeFileSync(file, rows.map(row => JSON.stringify(row)).join('\n') + '\n');
    const restored = new PersistentSession({ sessionFile: file });
    const repaired = diskMessages(file);
    expect(repaired.slice(0, rows.length)).toEqual(rows);
    expect(results(repaired)).toEqual([expect.objectContaining({ toolUseId: 'interrupted-last', isError: true })]);
    expect(restored.length).toBeLessThanOrEqual(100);
    const normalizedBytes = fs.readFileSync(file, 'utf8');
    const repeated = new PersistentSession({ sessionFile: file });
    expect(fs.readFileSync(file, 'utf8')).toBe(normalizedBytes);
    expect(repeated.length).toBeLessThanOrEqual(100);
    repeated.addUserMessage('A later request must append without removing earlier records.');
    expect(diskMessages(file).slice(0, rows.length)).toEqual(rows);
  });

  it.each([false, true])('remaps an active checkpoint after parallel normalization without omitting calls (split=%s)', split => {
    const session = longTurn(file);
    session.addAssistantMessage([
      { type: 'tool_use', id: 'parallel-a', name: 'read_file', input: { path: 'a.txt' } },
      { type: 'tool_use', id: 'parallel-b', name: 'read_file', input: { path: 'b.txt' } },
    ]);
    session.addToolResult('parallel-a', 'summarized a');
    session.addToolResult('parallel-b', 'summarized b');
    session.applyActiveCheckpointSummary('Earlier source reads are accounted for.', session.length - (split ? 2 : 1));
    session.addAssistantMessage([{ type: 'tool_use', id: 'after-checkpoint', name: 'read_file', input: { path: 'next.txt' } }]);
    session.addToolResult('after-checkpoint', 'must remain paired after restart', undefined, true, {
      outcome: 'unknown', reasonCode: 'runtime_tool_timeout',
    });
    const originalResults = results(diskMessages(file));

    for (let restart = 0; restart < 2; restart++) {
      const restored = new PersistentSession({ sessionFile: file });
      const model = restored.getMessagesForModel();
      expect(model.flatMap(message => message.content.filter(block => block.type === 'tool_use')))
        .toEqual((split ? ['parallel-a', 'parallel-b', 'after-checkpoint'] : ['after-checkpoint'])
          .map(id => expect.objectContaining({ id })));
      expect(results(model)).toEqual((split ? ['parallel-a', 'parallel-b', 'after-checkpoint'] : ['after-checkpoint'])
        .map(toolUseId => expect.objectContaining({ toolUseId })));
      expect(restored.getSerializedContextState()?.activeTurn).toMatchObject({
        id: 1, checkpointThroughMessageIndex: split ? 110 : 112,
        checkpointSummary: 'Earlier source reads are accounted for.',
      });
      expect(results(diskMessages(file))).toEqual(originalResults);
      expect(results(restored.getMessages()).at(-1)?.execution).toEqual({
        outcome: 'unknown', reasonCode: 'runtime_tool_timeout',
      });
    }
  });

  it('relocates an active checkpoint from a trimmed window before normalizing its full durable log', () => {
    const session = new PersistentSession({ sessionFile: file, maxHistoryTurns: 1 });
    const first = session.beginUserTurn([{ type: 'text', text: 'Earlier request' }]);
    session.addAssistantMessage([{ type: 'text', text: 'Earlier response' }]);
    session.completeActiveTurn();
    session.applyHistorySummary('Earlier request archived.', [first]);
    const activeId = session.beginUserTurn([{ type: 'text', text: 'Active request' }]);
    session.addAssistantMessage([
      { type: 'tool_use', id: 'a', name: 'read_file', input: { path: 'a.txt' } },
      { type: 'tool_use', id: 'b', name: 'read_file', input: { path: 'b.txt' } },
    ]);
    session.addToolResult('a', 'first source');
    session.addToolResult('b', 'second source');
    expect(session.getSerializedContextState()?.activeTurn?.userMessageIndex).toBe(0);
    session.applyActiveCheckpointSummary('Both sources summarized.', session.length - 1);
    session.addAssistantMessage([{ type: 'tool_use', id: 'tail', name: 'read_file', input: { path: 'tail.txt' } }]);
    session.addToolResult('tail', 'unsummarized source');

    for (let restart = 0; restart < 2; restart++) {
      const restored = new PersistentSession({ sessionFile: file, maxHistoryTurns: 1 });
      expect(restored.getSerializedContextState()?.activeTurn).toMatchObject({
        id: activeId, userMessageIndex: 0, checkpointThroughMessageIndex: 2,
        checkpointSummary: 'Both sources summarized.',
      });
      const model = restored.getMessagesForModel();
      expect(model.flatMap(message => message.content.filter(block => block.type === 'tool_use')))
        .toEqual([expect.objectContaining({ id: 'tail' })]);
      expect(results(model)).toEqual([expect.objectContaining({ toolUseId: 'tail', content: 'unsummarized source' })]);
      expect(results(diskMessages(file))).toHaveLength(3);
    }
  });

  it('keeps an incomplete-turn outcome when a window-relative sidecar is restored against the full log', () => {
    const session = new PersistentSession({ sessionFile: file, maxHistoryTurns: 1 });
    const first = session.beginUserTurn([{ type: 'text', text: 'Earlier completed request' }]);
    session.addAssistantMessage([{ type: 'text', text: 'Earlier final answer' }]);
    session.completeActiveTurn();
    session.applyHistorySummary('Earlier request archived.', [first]);
    const second = session.beginUserTurn([{ type: 'text', text: 'Cancelled request' }]);
    session.addAssistantMessage([{ type: 'text', text: 'Only partial work.' }]);
    session.completeActiveTurn('User cancelled; this task is incomplete.');
    expect(session.getSerializedContextState()?.completedTurns.at(-1)?.userMessageIndex).toBe(0);
    const bytes = fs.readFileSync(file, 'utf8');

    for (let restart = 0; restart < 2; restart++) {
      const restored = new PersistentSession({ sessionFile: file, maxHistoryTurns: 1 });
      expect(restored.getSerializedContextState()?.completedTurns.find(turn => turn.id === second)?.outcome)
        .toBe('User cancelled; this task is incomplete.');
      expect(JSON.stringify(restored.getMessagesForModel())).toContain('User cancelled; this task is incomplete.');
      expect(JSON.stringify(restored.getMessagesForModel())).toContain('Earlier request archived.');
      expect(fs.readFileSync(file, 'utf8')).toBe(bytes);
      expect(restored.length).toBe(2);
    }
  });

  it('retains a turn cancelled before any assistant response when a later turn needs protocol healing', () => {
    const session = new PersistentSession({ sessionFile: file });
    const cancelledId = session.beginUserTurn([{ type: 'text', text: 'Cancelled before dispatch' }]);
    session.completeActiveTurn('User cancelled before execution started.');
    const activeId = session.beginUserTurn([{ type: 'text', text: 'A separate current request' }]);
    session.addAssistantMessage([
      { type: 'tool_use', id: 'later-a', name: 'read_file', input: { path: 'a.txt' } },
      { type: 'tool_use', id: 'later-b', name: 'read_file', input: { path: 'b.txt' } },
    ]);
    session.addToolResult('later-a', 'a');
    session.addToolResult('later-b', 'b');

    for (let restart = 0; restart < 2; restart++) {
      const restored = new PersistentSession({ sessionFile: file });
      expect(restored.getSerializedContextState()?.completedTurns).toEqual([
        expect.objectContaining({ id: cancelledId, outcome: 'User cancelled before execution started.' }),
      ]);
      expect(restored.getSerializedContextState()?.activeTurn?.id).toBe(activeId);
      const model = JSON.stringify(restored.getMessagesForModel());
      expect(model).toContain('Cancelled before dispatch');
      expect(model).toContain('User cancelled before execution started.');
      expect(model).toContain('A separate current request');
      expect(results(diskMessages(file))).toHaveLength(2);
    }
  });

  it.each([
    { missing: 'starter', damage: 'corrupt JSON' },
    { missing: 'starter', damage: 'invalid content' },
    { missing: 'middle', damage: 'corrupt JSON' },
    { missing: 'middle', damage: 'invalid role' },
  ])('discards an unprovable checkpoint after skipping $missing ($damage)', ({ missing, damage }) => {
    const session = new PersistentSession({ sessionFile: file });
    const earlierId = session.beginUserTurn([{ type: 'text', text: 'Earlier request' }]);
    session.addAssistantMessage([{ type: 'tool_use', id: 'earlier', name: 'read_file', input: { path: 'earlier.txt' } }]);
    session.addToolResult('earlier', 'earlier source');
    session.addAssistantMessage([{ type: 'text', text: 'Earlier answer' }]);
    session.completeActiveTurn();
    session.applyHistorySummary('Earlier request archived.', [earlierId]);
    const activeId = session.beginUserTurn([{ type: 'text', text: 'Current request' }]);
    if (missing === 'middle') {
      session.addAssistantMessage([{ type: 'text', text: 'Progress before the checkpoint.' }]);
    }
    session.addAssistantMessage([{ type: 'tool_use', id: 'current', name: 'read_file', input: { path: 'current.txt' } }]);
    session.addToolResult('current', 'current source');
    session.applyActiveCheckpointSummary('Current source summarized.', session.length - 1);
    // Real interrupt steer shape: a user text row inheriting the active turnId.
    // With the starter missing, this must not become proof of the old anchor.
    // In the middle-row case omit the steer so a one-row shift swallows tail's call.
    if (missing === 'starter') {
      session.addMessage('user', [{ type: 'text', text: 'Continue and retain the next result.' }]);
    }
    session.addAssistantMessage([{ type: 'tool_use', id: 'tail', name: 'read_file', input: { path: 'tail.txt' } }]);
    session.addToolResult('tail', 'unsummarized tail', undefined, true, {
      outcome: 'unknown', reasonCode: 'runtime_tool_timeout',
    });
    session.recordCompletedWork({
      toolCallId: 'tail', tool: 'read_file', inputDigest: 'tail-source', inputSummary: 'tail.txt',
      status: 'unknown', resultSummary: 'unsummarized tail', checkpointEpoch: 1,
    });
    session.addHistoryResource({ kind: 'explicit', path: 'tail.txt', sourceTurnId: activeId });
    session.updateExecutionPlan({ steps: [{ step: 'Resolve the unknown tail outcome', status: 'in_progress' }] });
    const context = session.getSerializedContextState()!;
    const originalMessages = diskMessages(file);
    const skippedIndex = missing === 'starter' ? 4 : 5;
    const validMessages = originalMessages.filter((_, index) => index !== skippedIndex);
    const lines = fs.readFileSync(file, 'utf8').trim().split('\n');
    const damagedRow = { ...originalMessages[skippedIndex] };
    lines[skippedIndex] = damage === 'corrupt JSON' ? '{"role":"user","content":'
      : JSON.stringify(damage === 'invalid content'
        ? { ...damagedRow, content: 'not a content array' }
        : { ...damagedRow, role: 'invalid' });
    fs.writeFileSync(file, lines.join('\n') + '\n');
    const bytes = fs.readFileSync(file, 'utf8');

    for (let restart = 0; restart < 2; restart++) {
      const restored = new PersistentSession({ sessionFile: file });
      const model = restored.getMessagesForModel();
      expect(model.flatMap(message => message.content.filter(block => block.type === 'tool_use')))
        .toContainEqual(expect.objectContaining({ id: 'tail' }));
      expect(results(model)).toContainEqual(expect.objectContaining({
        toolUseId: 'tail', content: 'unsummarized tail', isError: true,
      }));
      const state = restored.getSerializedContextState()!;
      expect(state.activeTurn?.checkpointSummary).toBeUndefined();
      expect(state.activeTurn?.checkpointThroughMessageIndex).toBeUndefined();
      expect(restored.getMessages()).toEqual(validMessages);
      expect(results(restored.getMessages()).at(-1)?.execution).toEqual({
        outcome: 'unknown', reasonCode: 'runtime_tool_timeout',
      });
      expect(state).toMatchObject({
        historySummary: context.historySummary, summaryVersion: context.summaryVersion,
        summaryThroughTurnId: context.summaryThroughTurnId, resources: context.resources,
        completedWork: context.completedWork, nextWorkLedgerId: context.nextWorkLedgerId,
        executionPlan: context.executionPlan, executionPlanAudit: context.executionPlanAudit,
      });
      expect(JSON.stringify(model)).toContain('Earlier request archived.');
      expect(restored.getLastToolProtocolRepairReport().changed).toBe(false);
      expect(fs.readFileSync(file, 'utf8')).toBe(bytes);
      const persisted = JSON.parse(fs.readFileSync(`${file}.context.json`, 'utf8'));
      expect(persisted.activeTurn?.checkpointSummary).toBeUndefined();
      expect(persisted.activeTurn?.checkpointThroughMessageIndex).toBeUndefined();
    }
  });

  it('does not apply a checkpoint to another turn when its user row is corrupt', () => {
    const session = new PersistentSession({ sessionFile: file });
    session.beginUserTurn([{ type: 'text', text: 'Earlier request' }]);
    session.addAssistantMessage([{ type: 'tool_use', id: 'earlier', name: 'read_file', input: { path: 'earlier.txt' } }]);
    session.addToolResult('earlier', 'earlier source');
    session.addAssistantMessage([{ type: 'text', text: 'Earlier answer' }]);
    session.completeActiveTurn();
    const activeId = session.beginUserTurn([{ type: 'text', text: 'Current request' }]);
    session.addAssistantMessage([{ type: 'tool_use', id: 'current', name: 'read_file', input: { path: 'current.txt' } }]);
    session.addToolResult('current', 'current source', undefined, true, {
      outcome: 'unknown', reasonCode: 'runtime_tool_timeout',
    });
    session.applyActiveCheckpointSummary('Only the current request was summarized.', session.length - 1);
    session.addAssistantMessage([{ type: 'tool_use', id: 'tail', name: 'read_file', input: { path: 'tail.txt' } }]);
    session.addToolResult('tail', 'unsummarized tail');

    // The loader promises to skip corrupt JSONL rows and recover valid ones.
    // The remaining tail no longer has the sidecar's active-turn starter.
    const expectedResults = results(diskMessages(file));
    const lines = fs.readFileSync(file, 'utf8').trim().split('\n');
    const starter = lines.findIndex(line => {
      const row = JSON.parse(line) as Message;
      return row.role === 'user' && row.turnId === activeId;
    });
    expect(starter).toBeGreaterThan(0);
    lines[starter] = '{"role":"user","content":';
    fs.writeFileSync(file, lines.join('\n') + '\n');
    const bytes = fs.readFileSync(file, 'utf8');

    for (let restart = 0; restart < 2; restart++) {
      const restored = new PersistentSession({ sessionFile: file });
      expect(restored.getSerializedContextState()?.activeTurn?.checkpointSummary).toBeUndefined();
      // Execution metadata is durable host evidence, stripped from model input.
      expect(results(restored.getMessagesForModel()))
        .toEqual(expectedResults.map(({ execution: _execution, ...block }) => block));
      expect(results(restored.getMessages())).toEqual(expectedResults);
      expect(fs.readFileSync(file, 'utf8')).toBe(bytes);
    }
  });
});
