import { describe, expect, it } from 'vitest';
import { createCognitionEditTools } from '../../../../src/main/model/core-agent/cognition-edit-tools';

describe('edit_cognition tool contract', () => {
  it('exposes only the ONTOLOGY.md schema fields without legacy 6-table params', () => {
    const [tool] = createCognitionEditTools({ userId: 'u1' });
    const schema = tool.inputSchema as {
      properties?: Record<string, unknown>;
      required?: string[];
      additionalProperties?: boolean;
    };
    expect(Object.keys(schema.properties || {}).sort()).toEqual(['mode', 'ontologyMd', 'reason']);
    expect(schema.required).toEqual(['ontologyMd', 'reason']);
    expect(schema.additionalProperties).toBe(false);
  });

  it('rejects calls that omit ontologyMd (e.g. retired legacy 6-table params)', async () => {
    const [tool] = createCognitionEditTools({ userId: 'u1' });
    const result = await tool.execute({
      operation: 'organize',
      moduleId: 'mod-personal',
      reason: 'legacy cleanup',
    });
    expect(result.isError).toBe(true);
    expect(String(result.content)).toContain('ontologyMd');
  });
});
