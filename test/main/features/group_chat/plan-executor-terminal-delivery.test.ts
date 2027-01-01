import { startReplay, segmentIdentity, prepareSegment, replayTail, visibleTurnOutcome } from '../../../../src/main/features/group_chat/turn-replay';
import { beforeEach, describe, expect, it } from 'vitest';
import { remainingTurnText, onTurnFinished, type TurnFinishedEvent } from '../../../../src/main/features/group_chat/plan_executor';
import { setCurrentUiLang } from '../../../../src/main/i18n';

beforeEach(() => {
  setCurrentUiLang('en');
});

function commanderEvent(overrides: Partial<TurnFinishedEvent> = {}): TurnFinishedEvent {
  return {
    actor: { id: 'commander', kind: 'commander' },
    finalText: '',
    errText: 'empty response',
    aborted: false,
    produced: [],
    activityEvents: 8,
    ...overrides,
  };
}

describe('group_chat plan executor terminal delivery', () => {
  it('keeps a successful hand_off_to empty tail silent', async () => {
    await expect(onTurnFinished('u1', 'c1', commanderEvent({ terminalDelivery: true })))
      .resolves.toEqual({ kind: 'silent' });
  });

  it('still persists an ordinary tool-only commander turn', async () => {
    await expect(onTurnFinished('u1', 'c1', commanderEvent()))
      .resolves.toEqual({ kind: 'persist', text: '' });
  });

  it('does not hide a user-facing side effect from a terminal-delivery turn', async () => {
    await expect(onTurnFinished('u1', 'c1', commanderEvent({
      terminalDelivery: true,
      errText: null,
      produced: ['/tmp/final.pdf'],
    }))).resolves.toEqual({
      kind: 'persist',
      text: '',
      produced: ['/tmp/final.pdf'],
    });
  });

  it.each(['', 'Partial reply'])('persists a plain interruption after %j with retry metadata intact', async finalText => {
    const outcome = await onTurnFinished('u1', 'c1', commanderEvent({
      finalText, errText: 'Error: Interrupted', failureKind: 'model', failureCode: 'model_stream_exception',
    }));
    expect(outcome).toMatchObject({
      kind: 'persist', failureKind: 'model', failureCode: 'model_stream_exception',
      text: [finalText, '⚠️ Model call failed: Interrupted'].filter(Boolean).join('\n\n'),
    });
  });

  it('preserves structured config failure metadata on the error bubble', async () => {
    const outcome = await onTurnFinished('u1', 'c1', commanderEvent({
      errText: 'No model configured',
      activityEvents: 0,
      failureKind: 'config',
      failureCode: 'model_preflight',
    }));

    expect(outcome).toMatchObject({
      kind: 'persist',
      failureKind: 'config',
      failureCode: 'model_preflight',
    });
    expect(outcome.kind === 'persist' ? outcome.text : '').toContain('No model configured');
  });

  it('renders an external CLI dependency error without a model-failure wrapper', async () => {
    const message = '⚠️ Agent “Hermes” cannot run: its version could not be identified.';
    const outcome = await onTurnFinished('u1', 'c1', commanderEvent({
      actor: { id: 'hermes', kind: 'agent' },
      errText: message,
      activityEvents: 0,
      failureKind: 'dependency',
      failureCode: 'version_unknown',
    }));

    expect(outcome).toMatchObject({
      kind: 'persist',
      failureKind: 'dependency',
      failureCode: 'version_unknown',
    });
    const text = outcome.kind === 'persist' ? outcome.text : '';
    expect(text).toBe(message);
    expect(text).not.toContain('Model call failed');
    expect(text.match(/⚠️/g)).toHaveLength(1);
  });

  it('labels a local agent runtime error as an agent run failure', async () => {
    const outcome = await onTurnFinished('u1', 'c1', commanderEvent({
      actor: { id: 'hermes', kind: 'agent' },
      errText: 'ACP handshake failed',
      activityEvents: 0,
      failureKind: 'runtime',
      failureCode: 'cli_failed',
    }));

    const text = outcome.kind === 'persist' ? outcome.text : '';
    expect(text).toContain('Agent run failed');
    expect(text).toContain('ACP handshake failed');
    expect(text).not.toContain('Model call failed');
  });

  it('preserves host validation metadata alongside partial assistant text', async () => {
    await expect(onTurnFinished('u1', 'c1', commanderEvent({
      finalText: 'Draft created.\n\n<span style="color:var(--danger)">Rejected invalid skill file.</span>',
      errText: null,
      failureKind: 'validation',
      failureCode: 'skill_mutation_rejected',
    }))).resolves.toMatchObject({
      kind: 'persist',
      failureKind: 'validation',
      failureCode: 'skill_mutation_rejected',
    });
  });
});

it('recovers a final-only frame after flush without repeating the durable prefix or its artifacts', async () => {
  expect(remainingTurnText('已查询', '', '已查询')).toBe('');
  expect(remainingTurnText('已查询', '', '已查询\n金额 120')).toBe('金额 120');
  expect(remainingTurnText('已查询', '', '结果中提到已查询')).toBe('结果中提到已查询');
  expect(remainingTurnText('已查询', '新的段落', '已查询')).toBe('新的段落');
  const result = await onTurnFinished('u1', 'c1', commanderEvent({
    aborted: true, produced: ['/a/report.md', '/b/report.md', '/a/report.md'],
  }));
  expect(result).toMatchObject({ kind: 'persist', produced: ['/a/report.md', '/b/report.md'] });
});

describe('turn segment replay', () => {
  it.each([
    ['已查询', '', '已查询\n金额为120', '金额为120'],
    ['已查询', '', '已查询到三笔记录', '已查询到三笔记录'],
    ['已查询', '已查询\n金额为120', '已查询\n金额为120', '金额为120'],
    ['已查询', '', '金额为120', '金额为120'],
    ['已查询', '已查询', '已查询\r\n金额为120', '金额为120'],
    ['已查询', '已查询\n金额为1', '已查询\n金额为120', '金额为120'],
    ['已查询', '已查询到三笔记录', '已查询', '已查询到三笔记录'],
    ['已查询', '已查', '已查询\n金额为120', '金额为120'],
    ['已查询', '已查', '已查询到三笔记录', '已查询到三笔记录'],
    ['已查询', '已查到新证据', '已查询\n金额为120', '已查到新证据'],
    ['已查询', '已查询到三笔记录', '已查询\n金额为120', '已查询到三笔记录'],
    ['已查询', '独立增量', '已查询\n金额为120', '独立增量'],
  ])('recovers %j with delta %j and final %j', (prefix, delta, final, expected) => {
    expect(remainingTurnText(prefix, delta, final)).toBe(expected);
  });

  it.each([
    ['\n金额为1', '已查询\n金额为120', '金额为120'],
    ['\r\n金额为1', '已查询\r\n金额为120', '金额为120'],
    [' 金额为1', '已查询\n    金额为120\n  备注  ', '    金额为120\n  备注  '],
    ['\t金额为1', '已查询\r\n\r\n  金额为120', '\r\n  金额为120'],
    ['\r\n   另一条结论  ', '已查询\n金额为120', '\r\n   另一条结论  '],
    ['\n金额为17', '已查询\n金额为120', '\n金额为17'],
  ])('compares leading whitespace only when matching %j against %j', (delta, final, expected) => {
    expect(remainingTurnText('已查询', delta, final)).toBe(expected);
  });

  it('keeps stable positions separate per task, actor, conversation and turn', () => {
    const scope = { cid: 'chat', runId: 'run', actorId: 'one', turnId: 't' };
    const identities = [{}, { cid: 'other' }, { runId: 'later' }, { actorId: 'two' }, { turnId: 'again' }]
      .map(change => segmentIdentity(startReplay({ ...scope, ...change })).messageId);
    const start = startReplay(scope);
    const first = prepareSegment(start, '已查询', 2)!;
    expect(first.messageId).toBe(identities[0]);
    const second = prepareSegment(first.next, '已查询金额为120', 4)!;
    expect(new Set([...identities, second.messageId]).size).toBe(6);
    expect(replayTail(second.next, '已查询金额为120', '已查询\n金额为120\n附表')).toBe('附表');
    expect(replayTail(second.next, '已查询金额为120已查询金额为120', '')).toBe('');
    expect(replayTail(second.next, '已查询金额为120已查询金', '已查询金额为120\n附表')).toBe('附表');
    expect(replayTail(second.next, '已查询金额为120已查询\n金', '已查询\n金额为120\n附表')).toBe('附表');
    expect(prepareSegment(start, '已查询', 2)).toEqual(first);
    expect(prepareSegment(first.next, '已查询已查询', 3)).toBeUndefined();
  });

  it('retains only the side effects that belong to an empty final segment', () => {
    const empty = { kind: 'persist' as const, text: '' };
    expect(visibleTurnOutcome(empty, true, false)).toEqual({ kind: 'silent' });
    expect(visibleTurnOutcome({ kind: 'silent' }, true, true)).toEqual(empty);
    const files = { ...empty, produced: ['a/report.md', 'b/report.md'] };
    expect(visibleTurnOutcome(files, true, false)).toEqual(files);
    expect(visibleTurnOutcome({ ...empty, failureKind: 'model' }, true, false)).toHaveProperty('failureKind');
  });
});
