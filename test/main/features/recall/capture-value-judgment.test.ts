import { describe, expect, it } from 'vitest';
import { captureValueJudgmentInput, captureValueRepairInstruction,
  parseCaptureValueJudgment } from '../../../../src/main/features/recall/capture-value-judgment';
import type { CaptureContextSummary } from '../../../../src/main/features/recall/capture-context-summary';

const messages = [
  { id: 'u1', sourceId: 'source-u1', role: 'user', text: '以后写报告时保留关键决策的原始来源。' },
  { id: 'a1', sourceId: 'source-a1', role: 'assistant', text: '以后写报告时保留关键决策的原始来源。' },
];
describe('independent capture value decision', () => {
  it('never manufactures a source newline by joining separated excerpts', () => {
    const source = '以后解释复杂问题，先结论。这里是另一个临时话题。必要证据不能省略。';
    const summary = { topics: [{ evidence: [{ messageId: 'u1', role: 'user', quote: '先结论。' },
      { messageId: 'u1', role: 'user', quote: '必要证据不能省略。' }] }] } as CaptureContextSummary;
    const input = captureValueJudgmentInput(summary, [{ id: 'u1', role: 'user', text: source }]);
    expect(input.messages[0].excerpts).toEqual(['先结论。', '必要证据不能省略。']);
    expect(input.messages[0]).not.toHaveProperty('text');
    expect(() => parseCaptureValueJudgment(JSON.stringify({ eligible: true, reason: '长期解释偏好',
      evidence: [{ messageId: 'u1', quote: input.messages[0].excerpts.join('\n') }] }), [{ id: 'u1', sourceId: 'source-u1', role: 'user', text: source }])).toThrow('unsupported');
  });
  it('accepts a quote covered by adjacent summary passages but rejects joined gaps or assistant evidence', () => {
    const source = messages[0];
    const quote = source.text;
    const result = JSON.stringify({ eligible: true, reason: '明确的以后报告来源规则', evidence: [{ messageId: 'u1', quote }] });
    const parts = (ranges: Array<[number, number]>, role = 'user') => ({ topics: [{ evidence: ranges.map(([start, end]) => ({ messageId: 'u1', role, start, end, quote: quote.slice(start, end) })) }] }) as CaptureContextSummary;
    expect(parseCaptureValueJudgment(result, messages, parts([[0, 8], [8, quote.length]]))).toMatchObject({ eligible: true });
    expect(() => parseCaptureValueJudgment(result, messages, parts([[0, 8], [9, quote.length]]))).toThrow('unsupported');
    expect(() => parseCaptureValueJudgment(result, messages, parts([[0, quote.length]], 'assistant'))).toThrow('unsupported');
  });
  it('requires literal user evidence and derives the source ID from the input', () => {
    expect(parseCaptureValueJudgment(JSON.stringify({ eligible: true, reason: '跨任务可复用的来源规则',
      evidence: [{ messageId: 'u1', quote: '保留关键决策的原始来源' }] }), messages))
      .toMatchObject({ eligible: true, evidence: [{ messageId: 'u1', sourceId: 'source-u1', quote: '保留关键决策的原始来源' }] });
  });
  it.each([
    { eligible: true, reason: 'reusable', evidence: [] },
    { eligible: true, reason: 'reusable', evidence: [{ messageId: 'invented', quote: '保留关键决策的原始来源' }] },
    { eligible: true, reason: 'reusable', evidence: [{ messageId: 'a1', quote: '保留关键决策的原始来源' }] },
    { eligible: true, reason: 'reusable', evidence: [{ messageId: 'u1', quote: '伪造的长期记忆来源' }] },
    { eligible: true, reason: 'reusable', evidence: [{ messageId: 'u1', quote: '   ' }] },
    { eligible: true, reason: 'reusable', evidence: [], candidates: [] },
    { candidates: [{ judgment: 'assets are not a value decision' }] },
    { eligible: 'true', reason: 'reusable', evidence: [] },
  ])('rejects extraction-shaped, fabricated, or assistant-only evidence: %j', result => {
    expect(() => parseCaptureValueJudgment(JSON.stringify(result), messages)).toThrow();
  });
  it('only repairs output-contract errors once, never transport or unsafe content', () => {
    const repair = captureValueRepairInstruction(new SyntaxError(
      "Expected ',' or ']' after array element in JSON at position 194 (line 1 column 195)"));
    expect(repair).toContain('one JSON object');
    expect(repair).toContain('separate array elements with commas');
    for (const message of ['invalid capture value judgment', 'invalid value evidence',
      'unsupported capture value evidence', 'positive value judgment requires user evidence'])
      expect(captureValueRepairInstruction(new Error(message))).toBe(repair);
    for (const message of ['capture analysis did not complete', 'forbidden to persist',
      'summary required before value decision', 'unexpected response from provider',
      'Expected 200 but received 502', 'position unavailable'])
      expect(captureValueRepairInstruction(new Error(message))).toBeUndefined();
    expect(captureValueRepairInstruction(undefined)).toBeUndefined();
  });

  it('accepts a negative decision without requiring invented evidence', () => {
    expect(parseCaptureValueJudgment('```json\n{"eligible":false,"reason":"一次临时操作","evidence":[]}\n```', messages))
      .toMatchObject({ eligible: false, reason: '一次临时操作', evidence: [] });
  });
  it('allows short explicit preferences but cannot turn earlier context into new evidence', () => {
    const source = { id: 'u2', sourceId: 'source-u2', role: 'user', text: '默认中文' };
    const result = JSON.stringify({ eligible: true, reason: '明确的后续沟通偏好', evidence: [{ messageId: 'u2', quote: '默认中文' }] });
    expect(parseCaptureValueJudgment(result, [source])).toMatchObject({ eligible: true });
    expect(() => parseCaptureValueJudgment(result, [{ ...source, discovery: false }])).toThrow('unsupported');
  });
});


describe('PR327 assistant evidence draft boundary', () => {
  const source = { id: 'assistant-origin', sourceId: 'host-assistant-source', role: 'assistant',
    text: 'For each reconciliation, add the rows and independently check original equals allowed plus excluded.' };
  const response = JSON.stringify({ eligible: true, reason: 'A bounded reusable explanation, not an adopted user preference.',
    evidence: [{ messageId: source.id, quote: source.text, role: 'user', sourceId: 'model-forged-source' }] });
  const summary = (ranges: Array<[number, number]>) => ({ topics: [{ title: 'Reconciliation explanation', content: source.text,
    attribution: 'assistant_proposal', conditions: [], unresolved: [], evidence: ranges.map(([start, end]) => ({
      messageId: source.id, role: 'assistant', start, end, quote: source.text.slice(start, end),
    })) }] }) as CaptureContextSummary;
  const parseTurn = (...args: unknown[]) => (parseCaptureValueJudgment as (...values: any[]) => any)(...args);

  it('PR327 value: accepts literal assistant evidence only with turn opt-in and preserves its host-authored role', () => {
    const result = parseTurn(response, [source], summary([[0, source.text.length]]), { allowAssistantEvidence: true });
    expect(result).toMatchObject({ eligible: true, evidence: [{ messageId: source.id,
      sourceId: source.sourceId, quote: source.text, role: 'assistant' }] });
    // The model's user-role/sourceId annotations never establish authorship.
    expect(result.evidence[0].sourceId).not.toBe('model-forged-source');
  });

  it('PR327 value: retains the nightly user-only and discovery boundaries under assistant opt-in', () => {
    expect(() => parseCaptureValueJudgment(response, [source], summary([[0, source.text.length]]))).toThrow('unsupported');
    expect(() => parseTurn(response, [{ ...source, discovery: false }], summary([[0, source.text.length]]),
      { allowAssistantEvidence: true })).toThrow('unsupported');
  });

  it('PR327 value: refuses unsupported summary gaps even when the whole assistant quote exists in the source', () => {
    expect(() => parseTurn(response, [source], summary([[0, 15], [16, source.text.length]]),
      { allowAssistantEvidence: true })).toThrow('unsupported');
  });
});
