import { describe, expect, it } from 'vitest';
import { summarizePromptRequest, diagnosePromptRequest, sanitizePromptRequestDiagnostic, PromptRequestDiagnosticStore } from '../../../src/main/util/prompt-request-diagnostic';

const wire = (overrides: Record<string, unknown> = {}) => ({
  model: 'model-a', route: 'https://PRIVATE_ROUTE/SECRET_KEY_SENTINEL',
  system: [{ type: 'text', text: 'PRIVATE_PROMPT_SENTINEL', cache_control: { type: 'ephemeral' } }],
  tools: [{ name: 'read', parameters: { type: 'object', properties: { a: {}, b: {} } } }],
  messages: [{ role: 'user', content: '你好🙂' }, { role: 'assistant', content: 'same' }],
  textChars: [4, 4], projection: { checkpointEpoch: 0, scopeDigest: 'scope-a', rendererVersion: 2 }, ...overrides,
});
const summary = (overrides: Record<string, unknown> = {}) => summarizePromptRequest(wire(overrides) as any);

describe('actual request diagnostic summaries', () => {
  it('counts UTF-16 text characters, compares exact roles, and retains no raw body', () => {
    const previous = summary();
    const next = summary({ messages: [{ role: 'user', content: '你好🙂' }, { role: 'user', content: 'same' }] });
    const diagnostic = diagnosePromptRequest(previous, next);
    expect(diagnostic.reasons).toContain('history_mismatch');
    expect(diagnostic.firstMismatchIndex).toBe(1);
    expect(diagnostic.matchedChars).toBe(4);
    expect(JSON.stringify(previous)).not.toContain('PRIVATE_PROMPT_SENTINEL');
    expect(JSON.stringify(previous)).not.toContain('SECRET_KEY_SENTINEL');
  });
  it('accepts identical retry and complete append without source reset', () => {
    const previous = summary();
    expect(diagnosePromptRequest(previous, previous)).toMatchObject({ matchedMessages: 2, matchedChars: 8, reasons: ['append'] });
    expect(diagnosePromptRequest(previous, summary({ messages: [...wire().messages, { role: 'user', content: 'next' }], textChars: [4, 4, 4] })).reasons).toEqual(['append']);
  });
  it.each([
    ['model', { model: 'model-b' }, 'model_changed'],
    ['route', { route: 'https://other' }, 'route_changed'],
    ['system cache representation', { system: [{ type: 'text', text: 'PRIVATE_PROMPT_SENTINEL' }] }, 'system_changed'],
    ['schema field order', { tools: [{ name: 'read', parameters: { properties: { b: {}, a: {} }, type: 'object' } }] }, 'tool_schema_changed'],
    ['empty wrapup', { tools: undefined }, 'tool_schema_changed'],
    ['scope', { projection: { checkpointEpoch: 1, scopeDigest: 'scope-b', rendererVersion: 2 } }, 'scope_changed'],
    ['renderer', { projection: { checkpointEpoch: 1, scopeDigest: 'scope-a', rendererVersion: 3 } }, 'renderer_changed'],
  ])('identifies %s independently of matched history', (_label, change, reason) => {
    expect(diagnosePromptRequest(summary(), summary(change as any))).toMatchObject({ matchedMessages: 2, reasons: [reason] });
  });
  it('reports verified projection reasons once at their epoch, never historical controls', () => {
    const reset = summary({ projection: { checkpointEpoch: 1, scopeDigest: 'scope-a', rendererVersion: 2, resetReasons: ['source_changed', 'checkpoint_compacted'] } });
    expect(diagnosePromptRequest(summary(), reset).reasons).toEqual(['source_changed', 'checkpoint_compacted']);
    expect(diagnosePromptRequest(reset, reset).reasons).toEqual(['append']);
  });
  it('B4 SPEC compares verified reset receipts against the last submitted epoch only', () => {
    const store = new PromptRequestDiagnosticStore();
    const projection = (checkpointEpoch: number, resetHistory: unknown[]) => summary({ projection: {
      checkpointEpoch, scopeDigest: 'scope-a', rendererVersion: 2, resetHistory,
    } });
    store.submitted('u', 's', projection(1, []));
    const history = [
      { checkpointEpoch: 1, reason: 'legacy_projection' },
      { checkpointEpoch: 2, reason: 'source_changed' },
      { checkpointEpoch: 3, reason: 'checkpoint_compacted' },
    ];
    expect(store.submitted('u', 's', projection(3, history)).reasons).toEqual(['source_changed', 'checkpoint_compacted']);
    expect(store.submitted('u', 's', projection(3, history)).reasons).toEqual(['append']);
    history.push({ checkpointEpoch: 4, reason: 'scope_changed' });
    expect(store.submitted('u', 's', projection(4, history)).reasons).toEqual(['scope_changed']);
  });
  it.each([1, 2])('B4 ANCESTRY uses the submitted control head when recovery reuses or passes epoch %s', checkpointEpoch => {
    const store = new PromptRequestDiagnosticStore();
    const oldHead = 'a'.repeat(64), recoveryHead = 'b'.repeat(64), nextHead = 'c'.repeat(64);
    const project = (epoch: number, head: string, resetHistory: unknown[]) => summary({ projection: {
      checkpointEpoch: epoch, scopeDigest: 'scope-a', rendererVersion: 2, controlHeadDigest: head, resetHistory,
    } });
    store.submitted('u', 's', project(1, oldHead, [{ checkpointEpoch: 1, reason: 'legacy_projection', controlDigest: oldHead }]));
    const recovery = [{ checkpointEpoch, reason: 'source_changed', controlDigest: recoveryHead }];
    expect(store.submitted('u', 's', project(checkpointEpoch, recoveryHead, recovery)).reasons).toEqual(['source_changed']);
    expect(store.submitted('u', 's', project(checkpointEpoch, recoveryHead, recovery)).reasons).toEqual(['append']);
    const next = [...recovery, { checkpointEpoch: checkpointEpoch + 1, reason: 'scope_changed', controlDigest: nextHead }];
    expect(store.submitted('u', 's', project(checkpointEpoch + 1, nextHead, next)).reasons).toEqual(['scope_changed']);
  });
  it('isolates owners, releases sessions, and bounds eviction as initial', () => {
    const store = new PromptRequestDiagnosticStore(2);
    expect(store.submitted('a', 's', summary()).reasons).toEqual(['initial']);
    expect(store.submitted('b', 's', summary()).reasons).toEqual(['initial']);
    expect(store.submitted('a', 's', summary()).reasons).toEqual(['append']);
    store.submitted('c', 's', summary());
    expect(store.submitted('b', 's', summary()).reasons).toEqual(['initial']);
    store.disposeSession('b', 's');
    expect(store.submitted('b', 's', summary()).reasons).toEqual(['initial']);
    store.dispose();
    expect(store.submitted('a', 's', summary()).reasons).toEqual(['initial']);
  });
  it('allowlists runtime input before persistence', () => {
    const persistedMetric = sanitizePromptRequestDiagnostic({ version: 1, checkpointEpoch: 0, matchedMessages: 1, matchedChars: 4,
      reasons: ['append', 'PRIVATE_PROMPT_SENTINEL'], body: 'PRIVATE_PROMPT_SENTINEL', apiKey: 'SECRET_KEY_SENTINEL' });
    expect(persistedMetric).toEqual({ version: 1, checkpointEpoch: 0, matchedMessages: 1, matchedChars: 4, reasons: ['append'] });
    expect(JSON.stringify(persistedMetric)).not.toContain('PRIVATE_PROMPT_SENTINEL');
    expect(JSON.stringify(persistedMetric)).not.toContain('SECRET_KEY_SENTINEL');
    expect(sanitizePromptRequestDiagnostic({ version: 1, matchedChars: -1 })).toBeUndefined();
  });
});
