import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

let tmpDir: string;
let prevWs: string | undefined;

beforeEach(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cogseed-context-trace-'));
  prevWs = process.env.COGSEED_WORKSPACE_ROOT;
  process.env.COGSEED_WORKSPACE_ROOT = tmpDir;
  vi.resetModules();
});

afterEach(() => {
  process.env.COGSEED_WORKSPACE_ROOT = prevWs;
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

describe('cognition context trace receipts', () => {
  it('writes and lists bounded trace receipts', async () => {
    const receipts = await import('../../../../../src/main/features/cognition/context/receipts');
    const packet = {
      schemaVersion: 2 as const,
      userId: 'user-1',
      traceId: 'trace-1',
      mode: 'kb_agent' as const,
      query: '闭区间最值',
      kb: { query: '闭区间最值', scope: { userId: 'user-1' }, chunks: [] },
      ontology: { query: '闭区间最值', modules: [], records: [] },
      kstar: {
        query: '闭区间最值', applicableRules: [], applicableAssets: [],
        relatedPastTasks: [], forecasts: [], evidenceRefs: [],
      },
      citations: {
        kb: ['calculus.pdf#chunk 1'],
        ontology: ['ontology:math/rule-1@1'],
        kstar: ['kstar:asset-endpoint@1'],
        mathGraph: ['mathgraph:node:node-1'],
      },
      receipts: {
        readReceiptIds: ['kb-read:1'],
        injectionReceiptIds: ['kstar-inject:1'],
        graphReadReceiptIds: ['graph-read:1'],
      },
      degradation: {},
      tokenBudget: { kb: 1, ontology: 1, kstar: 1, mathGraph: 1, total: 4 },
    } as any;
    await receipts.recordCognitionContextTrace('user-1', {
      userId: 'user-1',
      traceId: 'trace-1',
      taskRunId: 'kbqa-test',
      entry: 'kbqa_agent',
      mode: 'kb_agent',
      eventType: 'context_built',
      query: '闭区间最值',
      packet,
      latencyMs: 18.4,
      tokenCost: 41.6,
    });
    const rows = await receipts.listCognitionContextTraces('user-1', 'kbqa-test');
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      traceId: 'trace-1',
      taskRunId: 'kbqa-test',
      eventType: 'context_built',
      latencyMs: 18,
      tokenCost: 42,
    });
    expect(rows[0].contextRefs.kstar).toContain('kstar:asset-endpoint@1');
    expect(JSON.stringify(rows[0])).not.toContain('闭区间最值');
    expect(await receipts.listCognitionContextTraces('user-1', 'other')).toHaveLength(0);
  });
});
