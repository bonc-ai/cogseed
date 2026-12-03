import { describe, expect, it } from 'vitest';
import {
  createPredictionEnvelopeFilter,
  parsePredictionEnvelope,
  validateForecastEnvelope,
} from '../../../../src/main/features/kstar/prediction-envelope';

const BLOCK = [
  '<execution-forecast>',
  JSON.stringify({
    schemaVersion: 1,
    expectedActions: [{ ordinal: 0, toolName: 'read_file' }],
    assertions: [{
      id: 'input-present',
      source: 'tool_receipt',
      selector: 'input.exists',
      operator: 'equals',
      expected: { kind: 'exact', value: true },
    }],
    horizon: { kind: 'action', ref: 'ordinal:0' },
  }),
  '</execution-forecast>',
].join('');

describe('prediction envelope parsing', () => {
  it('is a byte-exact pass-through on the legacy route', () => {
    const text = `hello ${BLOCK} world`;
    const result = parsePredictionEnvelope(text, { enabled: false });
    expect(result.status).toBe('unsupported');
    const filter = createPredictionEnvelopeFilter({ enabled: false });
    expect(filter.push(text)).toBe(text);
    expect(filter.finish().visible).toBe('');
  });

  it('reports absence without changing the reply', () => {
    const result = parsePredictionEnvelope('普通回复，没有机器块。', { enabled: true });
    expect(result.status).toBe('absent');
    const filter = createPredictionEnvelopeFilter({ enabled: true });
    expect(filter.push('普通回复，没有机器块。')).toBe('普通回复，没有机器块。');
    expect(filter.finish()).toMatchObject({ status: 'absent', visible: '' });
  });

  it('accepts one complete block and strips it from the visible text', () => {
    const filter = createPredictionEnvelopeFilter({ enabled: true });
    const visible = filter.push(`先说一句。\n${BLOCK}\n最后一句。`);
    const result = filter.finish();
    expect(result.status).toBe('accepted');
    expect(result.forecast?.expectedActions).toEqual([{ ordinal: 0, toolName: 'read_file' }]);
    expect(result.forecast?.horizon).toEqual({ kind: 'action', ref: 'ordinal:0' });
    expect(`${visible}${result.visible}`).not.toContain('execution-forecast');
    expect(`${visible}${result.visible}`).toBe('先说一句。\n\n最后一句。');
  });

  it('survives a tag and body split across many chunks without leaking', () => {
    const filter = createPredictionEnvelopeFilter({ enabled: true });
    const full = `前文${BLOCK}后文`;
    let visible = '';
    for (let index = 0; index < full.length; index += 3) {
      visible += filter.push(full.slice(index, index + 3));
    }
    const result = filter.finish();
    expect(result.status).toBe('accepted');
    visible += result.visible;
    expect(visible).toBe('前文后文');
    expect(visible).not.toMatch(/execution|schemaVersion|ordinal/);
  });

  it('treats a tag inside a fenced code block as illustrative text', () => {
    const text = `示例：\n\`\`\`\n${BLOCK}\n\`\`\`\n结束`;
    const result = parsePredictionEnvelope(text, { enabled: true });
    expect(result.status).toBe('absent');
    const filter = createPredictionEnvelopeFilter({ enabled: true });
    const visible = filter.push(text) + filter.finish().visible;
    expect(visible).toBe(text);
  });

  it('rejects malformed JSON and strips the block anyway', () => {
    const filter = createPredictionEnvelopeFilter({ enabled: true });
    const visible = filter.push('前<execution-forecast>{not json}</execution-forecast>后');
    const result = filter.finish();
    expect(result.status).toBe('invalid');
    expect(result.code).toBe('malformed_json');
    expect(`${visible}${result.visible}`).toBe('前后');
  });

  it('rejects a model that self-reports host identities', () => {
    const body = JSON.stringify({
      schemaVersion: 1,
      taskId: 'task-9',
      expectedActions: [],
      assertions: [],
      horizon: { kind: 'task', ref: 'task' },
    });
    const result = parsePredictionEnvelope(`<execution-forecast>${body}</execution-forecast>`, { enabled: true });
    expect(result.status).toBe('invalid');
    expect(result.code).toBe('identity_self_report');
  });

  it('rejects duplicate blocks instead of silently choosing the last one', () => {
    const result = parsePredictionEnvelope(`${BLOCK}${BLOCK}`, { enabled: true });
    expect(result.status).toBe('invalid');
    expect(result.code).toBe('duplicate_block');
  });

  it('rejects an oversized block without leaking its body', () => {
    const huge = JSON.stringify({
      schemaVersion: 1,
      expectedActions: [],
      assertions: [],
      horizon: { kind: 'task', ref: 'x'.repeat(9 * 1024) },
    });
    const filter = createPredictionEnvelopeFilter({ enabled: true });
    const visible = filter.push(`前<execution-forecast>${huge}`);
    const result = filter.finish();
    expect(result.status).toBe('invalid');
    expect(result.code).toBe('block_too_large');
    expect(visible).toBe('前');
  });

  it('reports an unterminated block at EOF without leaking it', () => {
    const filter = createPredictionEnvelopeFilter({ enabled: true });
    const visible = filter.push('前<execution-forecast>{"schemaVersion":1');
    const result = filter.finish();
    expect(result.status).toBe('invalid');
    expect(result.code).toBe('unterminated_block');
    expect(visible).toBe('前');
    expect(result.visible).toBe('');
  });

  it('does not leak a partial open tag at EOF', () => {
    const filter = createPredictionEnvelopeFilter({ enabled: true });
    const visible = filter.push('回复 <execution-fo');
    const result = filter.finish();
    expect(result.status).toBe('invalid');
    expect(result.code).toBe('unterminated_block');
    expect(visible).toBe('回复 ');
  });

  it('keeps prose after an unterminated tail when the stream ends normally', () => {
    const filter = createPredictionEnvelopeFilter({ enabled: true });
    filter.push(`回答${BLOCK}`);
    expect(filter.push('。')).toBe('。');
    expect(filter.finish()).toMatchObject({ status: 'accepted' });
  });
});

describe('forecast block validation limits', () => {
  function body(overrides: Record<string, unknown> = {}) {
    return {
      schemaVersion: 1,
      expectedActions: [],
      assertions: [],
      horizon: { kind: 'task', ref: 'task' },
      ...overrides,
    };
  }

  it('accepts the documented shape', () => {
    expect(validateForecastEnvelope(body()).status).toBe('accepted');
  });

  it('rejects unknown top-level fields and unknown schema versions', () => {
    expect(validateForecastEnvelope(body({ acceptanceSignals: [] })).code).toBe('unknown_field');
    expect(validateForecastEnvelope(body({ schemaVersion: 2 })).code).toBe('unsupported_schema_version');
    expect(validateForecastEnvelope(null).code).toBe('not_an_object');
  });

  it('rejects more than 32 expected actions and out-of-order ordinals', () => {
    const many = Array.from({ length: 33 }, (_, ordinal) => ({ ordinal, toolName: 'read_file' }));
    expect(validateForecastEnvelope(body({ expectedActions: many })).code).toBe('too_many_expected_actions');
    expect(validateForecastEnvelope(body({
      expectedActions: [{ ordinal: 0, toolName: 'read_file' }, { ordinal: 0, toolName: 'stat_file' }],
    })).code).toBe('expected_actions_invalid');
  });

  it('rejects more than 16 assertions and assertion look-alikes', () => {
    const many = Array.from({ length: 17 }, (_, index) => ({
      id: `a-${index}`,
      source: 'artifact',
      selector: 'artifact.path',
      operator: 'exists',
      expected: { kind: 'exact', value: true },
    }));
    expect(validateForecastEnvelope(body({ assertions: many })).code).toBe('too_many_assertions');
    expect(validateForecastEnvelope(body({
      assertions: [{
        id: 'a', source: 'artifact', selector: 'process.exit(1)',
        operator: 'exists', expected: { kind: 'exact', value: true },
      }],
    })).code).toBe('assertions_invalid');
  });

  it('rejects a horizon that cannot be evaluated', () => {
    expect(validateForecastEnvelope(body({ horizon: { kind: 'someday', ref: 'x' } })).code).toBe('horizon_invalid');
    expect(validateForecastEnvelope(body({ horizon: { kind: 'action', ref: '' } })).code).toBe('horizon_invalid');
  });
});
