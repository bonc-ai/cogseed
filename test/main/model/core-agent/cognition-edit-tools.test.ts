import { describe, expect, it } from 'vitest';
import { normalizeCognitionEditToolInput } from '../../../../src/main/model/core-agent/cognition-edit-tools';

describe('cognition_edit tool input adapter', () => {
  it('maps the advertised organizeActions field to the service actions field', () => {
    const actions = [{ intent: 'archive', recordId: 'rule-a', expectedVersion: 1 }];
    expect(normalizeCognitionEditToolInput({ operation: 'organize', moduleId: 'module-a', organizeActions: actions }))
      .toEqual({ operation: 'organize', moduleId: 'module-a', actions });
  });

  it('keeps other operations and an explicit actions field untouched', () => {
    expect(normalizeCognitionEditToolInput({ operation: 'undo', commandId: 'organize-1' }))
      .toEqual({ operation: 'undo', commandId: 'organize-1' });
    const explicit = { operation: 'organize', actions: [] };
    expect(normalizeCognitionEditToolInput(explicit)).toBe(explicit);
  });
});
