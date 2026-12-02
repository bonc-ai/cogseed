import { describe, expect, it } from 'vitest';
import { promptPrefixDigest } from '../../../src/main/util/prompt-prefix';

const tool = {
  name: 'read_file',
  description: 'Read a visible file.',
  parameters: {
    type: 'object',
    properties: { path: { type: 'string' }, freshness: { enum: ['snapshot', 'verify'] } },
    required: ['path', 'freshness'],
    additionalProperties: false,
  } as Record<string, unknown>,
};
const prefix = { systemRules: 'Stable system rules.', toolCatalog: [tool], checkpointSummary: 'Saved checkpoint.' };

describe('system/tool prefix diagnostic identity', () => {
  it('is stable across identical independently constructed requests', () => {
    const digest = promptPrefixDigest(prefix);
    expect(digest).toMatch(/^[a-f0-9]{64}$/);
    expect(promptPrefixDigest(JSON.parse(JSON.stringify(prefix)))).toBe(digest);
  });

  it.each([
    ['name', { ...tool, name: 'stat_file' }],
    ['description', { ...tool, description: 'Inspect a visible file.' }],
    ['nested schema', { ...tool, parameters: { ...tool.parameters, properties: { path: { type: 'number' } } } }],
    ['schema constraint', { ...tool, parameters: { ...tool.parameters, additionalProperties: true } }],
    ['schema array order', { ...tool, parameters: { ...tool.parameters, required: ['freshness', 'path'] } }],
    ['schema property order', { ...tool, parameters: { ...tool.parameters, properties: { freshness: { enum: ['snapshot', 'verify'] }, path: { type: 'string' } } } }],
    ['schema structure order', { ...tool, parameters: { properties: tool.parameters.properties, type: 'object', required: ['path', 'freshness'], additionalProperties: false } }],
    ['definition structure order', { parameters: tool.parameters, description: tool.description, name: tool.name }],
  ])('distinguishes changes to transmitted %s', (_label, changedTool) => {
    expect(promptPrefixDigest({ ...prefix, toolCatalog: [changedTool] })).not.toBe(promptPrefixDigest(prefix));
  });

  it('retains the transmitted tool array order and distinguishes an empty set', () => {
    const other = { ...tool, name: 'stat_file' };
    const digest = promptPrefixDigest({ ...prefix, toolCatalog: [tool, other] });
    expect(promptPrefixDigest({ ...prefix, toolCatalog: [other, tool] })).not.toBe(digest);
    expect(promptPrefixDigest({ ...prefix, toolCatalog: [] })).not.toBe(digest);
  });

  it('preserves exact system text and the optional checkpoint contract', () => {
    expect(promptPrefixDigest({ ...prefix, systemRules: `${prefix.systemRules}\n` })).not.toBe(promptPrefixDigest(prefix));
    expect(promptPrefixDigest({ ...prefix, checkpointSummary: 'Other checkpoint.' })).not.toBe(promptPrefixDigest(prefix));
    expect(promptPrefixDigest({ ...prefix, checkpointSummary: undefined }))
      .toBe(promptPrefixDigest({ ...prefix, checkpointSummary: '' }));
  });

  it('does not confuse separators inside tool fields with field or tool boundaries', () => {
    const digest = (toolCatalog: typeof tool[]) => promptPrefixDigest({ ...prefix, toolCatalog });
    expect(digest([{ ...tool, name: 'a:b', description: 'c' }]))
      .not.toBe(digest([{ ...tool, name: 'a', description: 'b:c' }]));
    expect(digest([{ ...tool, name: 'a', description: 'b\nc:d' }]))
      .not.toBe(digest([{ ...tool, name: 'a', description: 'b' }, { ...tool, name: 'c', description: 'd' }]));
  });

  it('does not confuse nulls inside system/checkpoint text with prefix boundaries', () => {
    expect(promptPrefixDigest({ systemRules: 'system\0', toolCatalog: [], checkpointSummary: 'checkpoint' }))
      .not.toBe(promptPrefixDigest({ systemRules: 'system', toolCatalog: [], checkpointSummary: '\0checkpoint' }));
  });
});
