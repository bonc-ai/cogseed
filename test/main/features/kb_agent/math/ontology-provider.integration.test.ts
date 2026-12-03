import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

let root: string;
let previousRoot: string | undefined;
const userId = 'math-ontology-provider-user';

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'cogseed-math-ontology-provider-'));
  previousRoot = process.env.COGSEED_WORKSPACE_ROOT;
  process.env.COGSEED_WORKSPACE_ROOT = root;
  vi.resetModules();
});

afterEach(() => {
  vi.restoreAllMocks();
  if (previousRoot === undefined) delete process.env.COGSEED_WORKSPACE_ROOT;
  else process.env.COGSEED_WORKSPACE_ROOT = previousRoot;
  fs.rmSync(root, { recursive: true, force: true });
});

describe('MathOntologyProvider integration', () => {
  it('loads the high-math seed and returns theorem, method, mistake-rule and prerequisites', async () => {
    const { seedMathOntology } = await import('../../../../helpers/math-ontology-seed');
    await seedMathOntology(userId);
    const { readMathOntology } = await import('../../../../../src/main/features/kb_agent/math/ontology-provider');

    const result = await readMathOntology({
      userId,
      query: '求闭区间最大值和最小值',
      at: '2026-11-23',
      maxRecords: 20,
    });

    expect(result.degradationReason).toBeUndefined();
    expect(result.records).toEqual(expect.arrayContaining([
      expect.objectContaining({ recordType: 'theorem', domainKind: 'theorem' }),
      expect.objectContaining({ recordType: 'method', domainKind: 'method' }),
      expect.objectContaining({ recordType: 'mistake-rule', domainKind: 'mistake-rule' }),
      expect.objectContaining({ recordId: 'concept-closed-extrema', recordType: 'entity' }),
    ]));
    expect(result.relations).toEqual(expect.arrayContaining([
      expect.objectContaining({
        fromRecordId: 'concept-derivative',
        relation: 'prerequisite',
        toRecordId: 'concept-stationary',
      }),
      expect.objectContaining({
        fromRecordId: 'method-closed-extrema',
        relation: 'applies-to',
        toRecordId: 'concept-closed-extrema',
      }),
    ]));
    for (const record of result.records) {
      expect(record.citation).toMatch(/^\[\[ontology:math\/[^@\]]+@\d+\]\]$/);
    }
  });

  it('returns a definition and prerequisite relation for a stationary-point concept query', async () => {
    const { seedMathOntology } = await import('../../../../helpers/math-ontology-seed');
    await seedMathOntology(userId);
    const { readMathOntology } = await import('../../../../../src/main/features/kb_agent/math/ontology-provider');

    const result = await readMathOntology({
      userId,
      query: '什么是驻点？',
      at: '2026-11-23',
      maxRecords: 20,
    });

    expect(result.records).toEqual(expect.arrayContaining([
      expect.objectContaining({ recordId: 'definition-stationary', recordType: 'definition' }),
    ]));
    expect(result.relations).toEqual(expect.arrayContaining([
      {
        fromRecordId: 'concept-derivative',
        relation: 'prerequisite',
        toRecordId: 'concept-stationary',
      },
    ]));
  });
});
