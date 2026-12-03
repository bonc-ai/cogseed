import { describe, expect, it } from 'vitest';
import {
  decideFirstRoundKstarContext,
  decideTurnRecallPrefetch,
  isKnowledgeQueryTool,
  isLightweightTurnText,
  looksMultiStep,
  shouldRunLearningModel,
  validateRouteProposal,
} from '../../../../src/main/features/kstar/task-route';

describe('lightweight turn detection', () => {
  it('recognizes greetings, acknowledgements and thanks', () => {
    for (const text of ['你好', '您好！', 'hi', 'Hello!', '谢谢', 'thanks!', '好的', '收到 👌', '嗯嗯', '再见', '在吗？']) {
      expect(isLightweightTurnText(text)).toBe(true);
    }
  });

  it('refuses to call a real request lightweight', () => {
    for (const text of [
      '你好，帮我查一下这周的库存出入库记录',
      '把上个月的报表导出来',
      'this is a task about inventory',
      '谢谢，另外请把差异列出',
      '',
    ]) {
      expect(isLightweightTurnText(text)).toBe(false);
    }
  });

  it('detects multi-step requests', () => {
    expect(looksMultiStep('1. 查库存\n2. 生成报表')).toBe(true);
    expect(looksMultiStep('先查库存，然后生成报表')).toBe(true);
    expect(looksMultiStep('查一下库存')).toBe(false);
  });
});

describe('route proposal validation', () => {
  it('honours a task proposal', () => {
    expect(validateRouteProposal({
      proposal: { kind: 'task' }, entry: 'commander_text', userText: '你好',
    })).toEqual({ kind: 'task', corrected: false, reason: 'model_proposal_accepted' });
  });

  it('upgrades a lightweight proposal when a tool call actually happened', () => {
    expect(validateRouteProposal({
      proposal: { kind: 'lightweight' },
      entry: 'commander_text',
      userText: '你好',
      toolCalls: ['ontology_task_query'],
    })).toEqual({ kind: 'task', corrected: true, reason: 'tool_call_requires_task' });
  });

  it('upgrades for a non-chat entry, attachments and multi-step text', () => {
    expect(validateRouteProposal({
      proposal: { kind: 'lightweight' }, entry: 'worker', userText: '你好',
    }).reason).toBe('entry_requires_task');
    expect(validateRouteProposal({
      proposal: { kind: 'lightweight' }, entry: 'commander_text', userText: '你好', attachmentKinds: ['pdf'],
    }).reason).toBe('attachment_requires_task');
    expect(validateRouteProposal({
      proposal: { kind: 'lightweight' }, entry: 'commander_text', userText: '1. 查\n2. 改',
    }).reason).toBe('multi_step_text_requires_task');
  });

  it('accepts a lightweight proposal only for a genuinely light turn', () => {
    expect(validateRouteProposal({
      proposal: { kind: 'lightweight' }, entry: 'commander_text', userText: '谢谢',
    })).toEqual({ kind: 'lightweight', corrected: false, reason: 'model_proposal_accepted' });
    expect(validateRouteProposal({
      proposal: { kind: 'lightweight' }, entry: 'commander_text', userText: '帮我改库存',
    })).toEqual({ kind: 'task', corrected: true, reason: 'invalid_proposal_requires_task' });
  });

  it('falls back to a host decision when the proposal is missing or invalid', () => {
    expect(validateRouteProposal({
      entry: 'commander_text', userText: '你好',
    })).toEqual({ kind: 'lightweight', corrected: false, reason: 'missing_proposal_lightweight' });
    expect(validateRouteProposal({
      entry: 'commander_text', userText: '帮我改库存',
    })).toEqual({ kind: 'task', corrected: false, reason: 'missing_proposal_task' });
    expect(validateRouteProposal({
      proposal: { kind: 'magic' as never }, entry: 'commander_text', userText: '你好',
    }).reason).toBe('invalid_proposal_requires_task');
  });

  it('never lets a lightweight decision hide a knowledge query tool', () => {
    for (const tool of ['ontology_task_query', 'search_ability_assets', 'search_mate_kb', 'read_mate_kb']) {
      expect(isKnowledgeQueryTool(tool)).toBe(true);
      expect(validateRouteProposal({
        proposal: { kind: 'lightweight' }, entry: 'commander_text', userText: '谢谢', toolCalls: [tool],
      }).kind).toBe('task');
    }
  });
});

describe('first-round KSTAR context', () => {
  it('keeps the legacy route exactly as it is today', () => {
    for (const turn of ['lightweight', 'task'] as const) {
      expect(decideFirstRoundKstarContext({
        executionRoute: 'legacy', turn, hasValidBinding: true,
      })).toEqual({ prefetch: true, queryBeforeFirstDispatch: true, reason: 'legacy_route_prefetch' });
    }
  });

  it('never blocks the first dispatch on new retrieval for joint-v1 tasks', () => {
    expect(decideFirstRoundKstarContext({
      executionRoute: 'joint-v1', turn: 'task', hasValidBinding: false,
    })).toEqual({
      prefetch: false, queryBeforeFirstDispatch: false, reason: 'joint_v1_deferred_retrieval',
    });
  });

  it('reuses an existing binding instead of re-querying it', () => {
    expect(decideFirstRoundKstarContext({
      executionRoute: 'joint-v1', turn: 'task', hasValidBinding: true,
    }).reason).toBe('reuse_existing_binding');
  });

  it('skips retrieval and the learning model for a lightweight exchange', () => {
    expect(decideFirstRoundKstarContext({
      executionRoute: 'joint-v1', turn: 'lightweight', hasValidBinding: false,
    })).toEqual({ prefetch: false, queryBeforeFirstDispatch: false, reason: 'lightweight_turn' });
    expect(shouldRunLearningModel('lightweight')).toBe(false);
    expect(shouldRunLearningModel('task')).toBe(true);
  });
});

describe('Commander turn recall prefetch', () => {
  it('keeps the prefetch for a legacy task turn', () => {
    expect(decideTurnRecallPrefetch({
      executionRoute: 'legacy', entry: 'commander_text', userText: '核对库存差异',
    })).toMatchObject({ prefetch: true, turn: 'task' });
  });

  it('skips the prefetch for a greeting on every route', () => {
    for (const executionRoute of ['legacy', 'joint-v1'] as const) {
      const decision = decideTurnRecallPrefetch({
        executionRoute, entry: 'commander_text', userText: '你好！',
      });
      expect(decision.prefetch).toBe(false);
      expect(decision.turn).toBe('lightweight');
    }
  });

  it('never treats a request with an attachment or a multi-step text as lightweight', () => {
    expect(decideTurnRecallPrefetch({
      executionRoute: 'legacy', entry: 'commander_text', userText: '谢谢', attachmentKinds: ['pdf'],
    }).prefetch).toBe(true);
    expect(decideTurnRecallPrefetch({
      executionRoute: 'legacy', entry: 'commander_text', userText: '1. 查库存\n2. 生成报表',
    }).prefetch).toBe(true);
  });

  it('defers the prefetch for every joint-v1 turn', () => {
    const decision = decideTurnRecallPrefetch({
      executionRoute: 'joint-v1', entry: 'commander_text', userText: '核对库存差异',
    });
    expect(decision).toMatchObject({
      prefetch: false, turn: 'task', reason: 'joint_v1_deferred_retrieval',
    });
  });
});
