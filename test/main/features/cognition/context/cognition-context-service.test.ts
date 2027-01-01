import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('../../../../../src/main/model/core-agent/ask-materials', () => ({
  askMaterials: vi.fn(),
  formatEvidence: vi.fn(),
}));

vi.mock('../../../../../src/main/features/cognition/ontology-md/task-query', () => ({
  runOntologyTaskQuery: vi.fn(),
}));

vi.mock('../../../../../src/main/features/cognition/asset-service', () => ({
  listAbilityAssets: vi.fn(),
}));

import { askMaterials } from '../../../../../src/main/model/core-agent/ask-materials';
import { runOntologyTaskQuery } from '../../../../../src/main/features/cognition/ontology-md/task-query';
import { listAbilityAssets } from '../../../../../src/main/features/cognition/asset-service';
import {
  buildCognitionKBContext,
  buildCognitionCitations,
  formatCognitionContextPrompt,
  verifyCognitionAnswer,
  KB_AGENT_TOOL_ALLOWLIST,
  KB_AGENT_TOOL_DENYLIST,
} from '../../../../../src/main/features/cognition/context/CognitionKBContextService';

const askMaterialsMock = vi.mocked(askMaterials);
const ontologyQueryMock = vi.mocked(runOntologyTaskQuery);
const listAssetsMock = vi.mocked(listAbilityAssets);
const readKstarExperienceMock = vi.fn();
const retrieveGraphMock = vi.fn();
const recordTraceMock = vi.fn();

const MATH_GRAPH = {
  graphId: 'math-graph:u1:math-calculus',
  userId: 'u1',
  domain: 'math-calculus',
  status: 'candidate',
  nodes: [{
    nodeId: 'node-critical',
    userId: 'u1',
    domain: 'math-calculus',
    name: '驻点',
    normalizedName: '驻点',
    aliases: [],
    nodeType: 'concept',
    confidence: 0.9,
    status: 'candidate',
    source: 'manual',
    sourceChunkIds: ['calculus/ch3.pdf#chunk 34'],
    evidenceRefs: ['lightrag:calculus/ch3.pdf#chunk 34'],
    createdAt: '2026-11-23T00:00:00Z',
    updatedAt: '2026-11-23T00:00:00Z',
  }],
  edges: [],
  evidence: [],
  traversal: [],
  citations: ['mathgraph:node:node-critical'],
  degradationReason: undefined,
  tokenEstimate: 24,
};

const KB_HIT = {
  source: 'library' as const,
  scope: 'global' as const,
  path: 'calculus/ch3.pdf',
  chunkIdx: 34,
  title: '导数应用',
  snippet: '闭区间最值需要比较驻点和端点',
  score: 0.021,
};

const RULE_ROW = {
  name: '闭区间最值方法',
  requirement: '必须比较驻点和端点',
  strength: 'required' as const,
  match: 'matched' as const,
  exception: '',
  effect: { kind: 'note' as const },
  module: { id: 'math', name: '高等数学' },
  citation: '[[ontology:math/rule-1@2]]',
  source: { recordId: 'rule-1', version: 2, label: 'rule', kind: 'user' as const },
};

function asset(overrides: Record<string, unknown> = {}) {
  return {
    id: 'asset-endpoint',
    candidateId: 'candidate-1',
    reviewDecisionId: 'review-1',
    type: 'skill_method',
    title: '闭区间最值步骤',
    statement: '闭区间最值必须比较驻点和端点',
    evidenceRefs: [{ kind: 'asset', id: 'task-1', taxonomyVersion: 2 }],
    tags: ['导数'],
    scope: 'global',
    status: 'active',
    lifecycleStatus: 'user_confirmed_unverified',
    maturity: 'bud',
    version: '3',
    createdAt: '2026-01-01T00:00:00Z',
    updatedAt: '2026-01-02T00:00:00Z',
    ...overrides,
  } as any;
}

beforeEach(() => {
  vi.clearAllMocks();
  askMaterialsMock.mockResolvedValue({
    hasEvidence: true,
    hits: [KB_HIT],
    query: '闭区间最值',
    summary: ['evidence ready'],
  });
  ontologyQueryMock.mockResolvedValue({
    query: '闭区间最值',
    at: '2026-11-20',
    modules: [{ id: 'math', name: '高等数学', scope: { kind: 'personal' } }],
    revision: 8,
    records: {},
    facts: [],
    uncertainFacts: [],
    rules: [RULE_ROW],
    conflicts: [],
    conflictsComplete: true,
    searchTruncated: false,
    truncated: { facts: 0, uncertainFacts: 0, rules: 0, modules: 0, records: 0 },
    scopeExcluded: {
      ownerOnly: { modules: 0, records: 0 },
      otherScope: { modules: 0, records: 0 },
    },
    queryScope: 'task_topic_search_not_owner_inventory',
    sourceCoverage: { complete: true },
    useBoundary: 'test',
    readRefs: [],
  } as any);
  listAssetsMock.mockResolvedValue([asset()]);
  retrieveGraphMock.mockResolvedValue(MATH_GRAPH);
  recordTraceMock.mockReset();
  readKstarExperienceMock.mockReset().mockResolvedValue({ relatedPastTasks: [], forecasts: [] });
});

describe('CognitionKBContextService', () => {
  it('keeps strict mode on the KB-only boundary', async () => {
    const packet = await buildCognitionKBContext({
      userId: 'u1',
      query: '闭区间最值',
      mode: 'strict_kb',
      spaceId: null,
      dir: 'calculus',
    });
    expect(packet.kb.chunks).toHaveLength(1);
    expect(packet.kb.chunks[0].citation).toBe('calculus/ch3.pdf#chunk 34');
    expect(packet.ontology.records).toHaveLength(0);
    expect(packet.ontology.degradationReason).toBe('disabled_by_mode');
    expect(packet.kstar.degradationReason).toBe('disabled_by_mode');
    expect(packet.schemaVersion).toBe(2);
    expect(packet.mathGraph).toBeUndefined();
    expect(ontologyQueryMock).not.toHaveBeenCalled();
    expect(listAssetsMock).not.toHaveBeenCalled();
  });

  it('merges ontology and admitted KSTAR assets in agent mode', async () => {
    const packet = await buildCognitionKBContext({
      userId: 'u1',
      query: '闭区间最值',
      mode: 'kb_agent',
      spaceId: 'space1',
      taskRunId: 'kbqa-test',
    }, {
      retrieveMathGraph: retrieveGraphMock,
      readKstarExperience: readKstarExperienceMock,
      recordTrace: recordTraceMock,
    });
    expect(recordTraceMock).toHaveBeenCalledTimes(1);
    expect(recordTraceMock.mock.calls[0][0]).toMatchObject({
      userId: 'u1',
      traceId: packet.traceId,
      taskRunId: 'kbqa-test',
      eventType: 'context_built',
    });
    expect(recordTraceMock.mock.calls[0][0].packet.mathGraph?.nodes.map(node => node.name))
      .toContain('驻点');
    expect(packet.ontology.records).toHaveLength(1);
    expect(packet.ontology.records[0]).toMatchObject({
      recordId: 'rule-1',
      moduleId: 'math',
      recordType: 'method',
      domainKind: 'method',
      citation: '[[ontology:math/rule-1@2]]',
    });
    expect(readKstarExperienceMock.mock.calls[0][0].semantic).toBe(true);
    expect(packet.kstar.applicableAssets).toHaveLength(1);
    expect(packet.kstar.applicableAssets[0]).toMatchObject({
      assetId: 'asset-endpoint',
      version: '3',
      citation: 'kstar:asset-endpoint@3',
      status: 'active',
    });
    expect(packet.citations.ontology).toContain('[[ontology:math/rule-1@2]]');
    expect(packet.citations.kstar).toContain('kstar:asset-endpoint@3');
    expect(packet.schemaVersion).toBe(2);
    expect(packet.mathGraph?.nodes.map(node => node.name)).toContain('驻点');
    expect(packet.citations.mathGraph).toContain('mathgraph:node:node-critical');
    expect(formatCognitionContextPrompt(packet)).toContain('[[ontology:math/rule-1@2]]');
    expect(formatCognitionContextPrompt(packet)).toContain('Ontology/method');
    expect(formatCognitionContextPrompt(packet)).toContain('Math knowledge graph');
  });

  it('marks inferred KSTAR assets as candidates and reports an empty source', async () => {
    listAssetsMock.mockResolvedValue([
      asset({ id: 'asset-inferred', lifecycleStatus: 'automatically_extracted_unverified' }),
    ]);
    const packet = await buildCognitionKBContext({
      userId: 'u1',
      query: '导数 学习方法',
      mode: 'kb_agent',
    }, { retrieveMathGraph: retrieveGraphMock, readKstarExperience: readKstarExperienceMock });
    expect(packet.kstar.applicableAssets[0]?.status).toBe('candidate');
    expect(formatCognitionContextPrompt(packet)).toContain('KSTAR/candidate');
  });

  it('injects related KSTAR tasks and forecasts with citations and evidence', async () => {
    listAssetsMock.mockResolvedValue([]);
    readKstarExperienceMock.mockResolvedValue({
      relatedPastTasks: [{
        taskId: 'task-past',
        requirementId: 'req-past',
        title: '端点比较练习',
        summary: '上次遗漏了端点比较，之后已修正。',
        outcome: 'failure',
        similarity: 0.8,
        problemType: 'closed-interval-extrema',
        citation: 'kstar:requirement/req-past',
        evidenceRefs: ['task:task-past'],
      }],
      forecasts: [{
        forecastId: 'forecast-past',
        requirementId: 'req-past',
        risk: '容易忘记比较端点',
        recommendedAction: '先求驻点，再比较端点和驻点值。',
        status: 'active',
        confidence: 0.8,
        evidenceRefs: ['forecast:forecast-past'],
        citation: 'kstar:forecast/forecast-past',
      }],
    });
    const packet = await buildCognitionKBContext({
      userId: 'u1',
      query: '求闭区间最大值和最小值',
      mode: 'kb_agent',
      cid: 'conversation-now',
    }, {
      retrieveMathGraph: retrieveGraphMock,
      readKstarExperience: readKstarExperienceMock,
    });

    expect(readKstarExperienceMock).toHaveBeenCalledWith(expect.objectContaining({
      userId: 'u1',
      cid: 'conversation-now',
      problemType: 'closed-interval-extrema',
      concepts: expect.arrayContaining(['闭区间', '最值', '端点']),
    }));
    expect(packet.kstar.relatedPastTasks[0]).toMatchObject({
      taskId: 'task-past',
      outcome: 'failure',
      citation: 'kstar:requirement/req-past',
    });
    expect(packet.kstar.forecasts[0]).toMatchObject({
      forecastId: 'forecast-past',
      status: 'active',
      citation: 'kstar:forecast/forecast-past',
    });
    expect(packet.kstar.evidenceRefs).toEqual(expect.arrayContaining([
      'task:task-past',
      'forecast:forecast-past',
    ]));
    expect(packet.citations.kstar).toEqual(expect.arrayContaining([
      'kstar:requirement/req-past',
      'kstar:forecast/forecast-past',
    ]));
    expect(packet.receipts.injectionReceiptIds).toEqual(expect.arrayContaining([
      'kstar-inject:kstar:requirement/req-past',
      'kstar-inject:kstar:forecast/forecast-past',
    ]));
    const prompt = formatCognitionContextPrompt(packet);
    expect(prompt).toContain('KSTAR past/failure');
    expect(prompt).toContain('KSTAR forecast/active');
    expect(prompt).toContain('kstar:forecast/forecast-past');
  });

  it('propagates an honest KSTAR no-related-task degradation', async () => {
    listAssetsMock.mockResolvedValue([]);
    readKstarExperienceMock.mockResolvedValue({
      relatedPastTasks: [],
      forecasts: [],
      degradationReason: 'no_related_task',
    });
    const packet = await buildCognitionKBContext({
      userId: 'u1',
      query: '求导数',
      mode: 'kb_agent',
    }, {
      retrieveMathGraph: retrieveGraphMock,
      readKstarExperience: readKstarExperienceMock,
    });
    expect(packet.kstar.degradationReason).toBe('no_related_task');
  });

  it('degrades honestly when ontology and KSTAR have no usable rows', async () => {
    ontologyQueryMock.mockResolvedValue({
      query: 'x',
      at: '2026-11-20',
      modules: [],
      revision: 1,
      records: {},
      facts: [],
      uncertainFacts: [],
      rules: [],
      conflicts: [],
      conflictsComplete: true,
      searchTruncated: false,
      truncated: { facts: 0, uncertainFacts: 0, rules: 0, modules: 0, records: 0 },
      scopeExcluded: { ownerOnly: { modules: 0, records: 2 }, otherScope: { modules: 0, records: 0 } },
      queryScope: 'task_topic_search_not_owner_inventory',
      sourceCoverage: { complete: true },
      useBoundary: 'test',
      readRefs: [],
    } as any);
    listAssetsMock.mockResolvedValue([]);
    retrieveGraphMock.mockResolvedValue({
      graphId: 'empty', userId: 'u1', domain: 'math-calculus', status: 'empty',
      nodes: [], edges: [], evidence: [], traversal: [], citations: [],
      degradationReason: 'graph_empty', tokenEstimate: 0,
    });
    const packet = await buildCognitionKBContext({
      userId: 'u1',
      query: 'x',
      mode: 'kb_agent',
    }, { retrieveMathGraph: retrieveGraphMock });
    expect(packet.degradation).toMatchObject({
      ontology: 'permission_filtered',
      kstar: 'kstar_empty',
      mathGraph: 'graph_empty',
    });
  });

  it('rejects hallucinated unified citations', async () => {
    const packet = await buildCognitionKBContext({
      userId: 'u1',
      query: '闭区间最值',
      mode: 'kb_agent',
      spaceId: 'space1',
    }, { retrieveMathGraph: retrieveGraphMock });
    const bad = verifyCognitionAnswer(
      '结论 [ontology:math/missing@9]、a.pdf#chunk 999 和 mathgraph:node:missing。',
      packet,
    );
    expect(bad.status).toBe('strip-citations');
    expect(bad.hallucinatedCitations).toContain('a.pdf#chunk 999');
    expect(bad.hallucinatedCitations).toContain('ontology:math/missing@9');
    expect(bad.hallucinatedCitations).toContain('mathgraph:node:missing');
    const good = verifyCognitionAnswer(
      '候选知识图谱结论 [ontology:math/rule-1@2]、calculus/ch3.pdf#chunk 34 和 mathgraph:node:node-critical。',
      packet,
    );
    expect(good.status).toBe('pass');
    expect(good.candidateCitations).toContain('mathgraph:node:node-critical');
    expect(good.issues).toEqual([]);
    const citations = buildCognitionCitations(packet, good);
    expect(citations.counts).toMatchObject({ kb: 1, ontology: 1, mathGraph: 1 });
    expect(citations.sources).toEqual(expect.arrayContaining([
      expect.objectContaining({
        source: 'kb',
        citation: 'calculus/ch3.pdf#chunk 34',
        path: 'calculus/ch3.pdf',
        chunkIdx: 34,
      }),
      expect.objectContaining({
        source: 'ontology',
        citation: '[[ontology:math/rule-1@2]]',
        moduleId: 'math',
        targetId: 'rule-1',
        version: 2,
      }),
      expect.objectContaining({
        source: 'mathGraph',
        citation: 'mathgraph:node:node-critical',
        status: 'candidate',
      }),
    ]));
    expect(citations.conflicts).toEqual([]);
  });

  it('requires candidate experience to be disclosed and supports math eval oracles', async () => {
    const packet = await buildCognitionKBContext({
      userId: 'u1',
      query: '闭区间最值',
      mode: 'kb_agent',
    }, {
      retrieveMathGraph: retrieveGraphMock,
      listAbilityAssets: async () => [asset({
        id: 'asset-candidate',
        lifecycleStatus: 'automatically_extracted_unverified',
      })],
      readKstarExperience: readKstarExperienceMock,
    });
    const citation = 'kstar:asset-candidate@3';
    expect(packet.kstar.applicableAssets[0]).toMatchObject({ citation, status: 'candidate' });
    const undisclosed = verifyCognitionAnswer(`结论 ${citation}`, packet);
    expect(undisclosed.candidateCitations).toContain(citation);
    expect(undisclosed.status).toBe('rewrite');
    expect(undisclosed.issues).toContain('candidate_citation_not_disclosed');

    const disclosed = verifyCognitionAnswer(`候选经验 ${citation}`, packet);
    expect(disclosed.status).toBe('pass');

    const oracleFailure = verifyCognitionAnswer(`候选经验 ${citation}`, packet, {
      mathOracle: {
        expectedCitations: ['calculus/ch3.pdf#chunk 34'],
        requiredTerms: ['端点'],
        forbiddenTerms: ['不需要比较端点'],
      },
    });
    expect(oracleFailure.status).toBe('rewrite');
    expect(oracleFailure.issues).toEqual(expect.arrayContaining([
      'missing_expected_citations:calculus/ch3.pdf#chunk 34',
      'missing_required_terms:端点',
    ]));
  });

  it('distinguishes an honest no-answer from low-confidence evidence', () => {
    const emptyPacket = {
      citations: { kb: [], ontology: [], kstar: [], mathGraph: [] },
    };
    expect(verifyCognitionAnswer('资料未说明，无法回答。', emptyPacket)).toMatchObject({
      status: 'no-answer',
      candidateCitations: [],
      issues: [],
    });
    expect(verifyCognitionAnswer('这是一个未经引用的结论。', emptyPacket).status).toBe('low-confidence');
  });

  it('keeps the knowledge profile closed to high-risk tools', () => {
    for (const tool of ['bash', 'write_file', 'edit_file', 'delete_file', 'call_connector_tool', 'p3394_send']) {
      expect(KB_AGENT_TOOL_ALLOWLIST).not.toContain(tool);
      expect(KB_AGENT_TOOL_DENYLIST).toContain(tool);
    }
    expect(KB_AGENT_TOOL_ALLOWLIST).toContain('kb_context');
    expect(KB_AGENT_TOOL_ALLOWLIST).toContain('create_artifact');
  });
});
