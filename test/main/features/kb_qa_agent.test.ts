import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('../../../src/main/model/client', () => ({
  streamChatWithModel: vi.fn(),
}));

vi.mock('../../../src/main/features/cognition/context/CognitionKBContextService', () => ({
  buildCognitionKBContext: vi.fn(),
  buildCognitionCitations: vi.fn((packet: any, verification: any) => ({
    traceId: packet.traceId,
    sources: [],
    counts: { kb: 0, ontology: 0, kstar: 0, mathGraph: 0 },
    conflicts: [],
    verification: {
      status: verification.status,
      candidateCitations: verification.candidateCitations || [],
      issues: verification.issues || [],
    },
    degradation: packet.degradation,
  })),
  formatCognitionContextPrompt: vi.fn(() => '## Unified cognition context\ntest'),
  verifyCognitionAnswer: vi.fn(() => ({
    status: 'pass',
    hallucinatedCitations: [],
    unsupportedSourceTypes: [],
    candidateCitations: [],
    issues: [],
    citedCitations: { kb: [], ontology: [], kstar: [], mathGraph: [] },
  })),
  KB_AGENT_TOOL_ALLOWLIST: ['kb_search', 'kb_context', 'create_artifact'],
  KB_AGENT_TOOL_DENYLIST: ['bash', 'write_file'],
}));

import { kbAgentStream } from '../../../src/main/features/kb_qa_agent';
import { streamChatWithModel } from '../../../src/main/model/client';
import { buildCognitionKBContext } from '../../../src/main/features/cognition/context/CognitionKBContextService';

const streamMock = vi.mocked(streamChatWithModel);
const contextMock = vi.mocked(buildCognitionKBContext);

const PACKET = {
  schemaVersion: 2,
  userId: 'u1',
  traceId: 'trace-1',
  mode: 'kb_agent',
  query: '生成复习计划',
  kb: { query: '生成复习计划', scope: { userId: 'u1' }, chunks: [{ path: 'a.pdf', chunkIndex: 1, citation: 'a.pdf#chunk 1' }] },
  ontology: { query: '生成复习计划', modules: [], records: [{ citation: 'ontology:x@1' }] },
  kstar: { query: '生成复习计划', applicableAssets: [{ citation: 'kstar:x@1' }], applicableRules: [], relatedPastTasks: [], forecasts: [], evidenceRefs: [] },
  mathGraph: {
    graphId: 'math-graph:u1:math-calculus', userId: 'u1', domain: 'math-calculus', status: 'candidate',
    nodes: [{ nodeId: 'node-1', name: '闭区间最值', nodeType: 'concept', status: 'candidate' }],
    edges: [], evidence: [], traversal: [], citations: ['mathgraph:node:node-1'], tokenEstimate: 8,
  },
  citations: { kb: ['a.pdf#chunk 1'], ontology: ['ontology:x@1'], kstar: ['kstar:x@1'], mathGraph: ['mathgraph:node:node-1'] },
  receipts: { readReceiptIds: [], injectionReceiptIds: [], graphReadReceiptIds: ['graph-read:1'] },
  degradation: {},
  tokenBudget: { kb: 1, ontology: 1, kstar: 1, mathGraph: 1, total: 4 },
} as any;

beforeEach(() => {
  vi.clearAllMocks();
  contextMock.mockResolvedValue(PACKET);
  streamMock.mockImplementation((() => (async function* () {
    yield { type: 'delta', text: '计划' };
    yield { type: 'final', text: '复习计划' };
  })()) as any);
});

function collect(generator: AsyncGenerator<any>) {
  return (async () => {
    const rows: any[] = [];
    for await (const row of generator) rows.push(row);
    return rows;
  })();
}

describe('kbqa agent stream', () => {
  it('rejects empty questions without starting the runtime', async () => {
    const events = await collect(kbAgentStream('u1', { query: ' ' }));
    expect(events).toEqual([{ type: 'error', text: 'empty question' }]);
    expect(contextMock).not.toHaveBeenCalled();
    expect(streamMock).not.toHaveBeenCalled();
  });

  it('starts the shared runtime with the knowledge profile boundary', async () => {
    const events = await collect(kbAgentStream('u1', {
      query: '生成复习计划',
      spaceId: 'space1',
      dir: 'calculus',
      history: [{ role: 'user', content: '第三章' }, { role: 'assistant', content: '导数应用' }],
    }));
    expect(events[0].type).toBe('event');
    expect(events[0].event.stream).toBe('cognition_context');
    expect(events[0].event.data).toMatchObject({
      trace_id: 'trace-1',
      mode: 'kb_agent',
      kb_chunks: 1,
      ontology_records: 1,
      kstar_assets: 1,
      math_graph_nodes: 1,
      math_graph_edges: 0,
    });
    expect(events[1]).toEqual({ type: 'delta', text: '计划' });
    expect(events[2]).toMatchObject({
      type: 'event',
      event: { stream: 'answer_citations', data: { traceId: 'trace-1', counts: { kb: 0, ontology: 0, kstar: 0, mathGraph: 0 } } },
    });
    expect(events[3]).toEqual({ type: 'final', text: '复习计划' });
    expect(streamMock).toHaveBeenCalledWith(expect.objectContaining({
      userId: 'u1',
      toolAllowlist: ['kb_search', 'kb_context', 'create_artifact'],
      toolDenylist: ['bash', 'write_file'],
      skillList: [],
      spaceId: 'space1',
    }));
    const options = streamMock.mock.calls[0][0] as any;
    expect(options.toolAccess).toBeUndefined();
    expect(options.sessionId).toContain('aside-kbqa-agent-u1-');
    expect(options.systemPrompt).toContain('第三章');
    expect(options.systemPrompt).toContain('导数应用');
  });

  it('keeps different knowledge scopes in different sessions', async () => {
    await collect(kbAgentStream('u1', { query: 'q', spaceId: 'a' }));
    await collect(kbAgentStream('u1', { query: 'q', spaceId: 'b' }));
    const first = (streamMock.mock.calls[0][0] as any).sessionId;
    const second = (streamMock.mock.calls[1][0] as any).sessionId;
    expect(first).not.toBe(second);
  });
});
