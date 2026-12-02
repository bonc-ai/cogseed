import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

let root: string;
let previousRoot: string | undefined;
const userId = 'ontology-task-query-semantic-user';
const semantic = vi.hoisted(() => ({ rank: vi.fn() }));

vi.mock('../../../../src/main/features/cognition/ontology/semantic-candidates', () => ({
  rankOntologyRuleCandidates: (...args: unknown[]) => semantic.rank(...args),
}));

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'cogseed-ontology-task-query-semantic-'));
  previousRoot = process.env.COGSEED_WORKSPACE_ROOT;
  process.env.COGSEED_WORKSPACE_ROOT = root;
  vi.resetModules();
  semantic.rank.mockReset();
  vi.doMock('../../../../src/main/features/cognition/ontology/source-admission', () => ({
    assessOntologySources: async () => new Map([['m', 'allowed'], ['target', 'allowed'], ['other', 'allowed']]),
    ontologyWithAdmittedSources: <T>(doc: T) => doc,
  }));
});

afterEach(() => {
  vi.doUnmock('../../../../src/main/features/cognition/ontology/source-admission');
  vi.doUnmock('../../../../src/main/features/cognition/ontology/semantic-candidates');
  vi.restoreAllMocks();
  if (previousRoot === undefined) delete process.env.COGSEED_WORKSPACE_ROOT;
  else process.env.COGSEED_WORKSPACE_ROOT = previousRoot;
  fs.rmSync(root, { recursive: true, force: true });
});

async function seed(): Promise<void> {
  const { commitOntologyCommand } = await import('../../../../src/main/features/cognition/ontology/service');
  const action = (recordId: string, record: Record<string, unknown>) => ({ intent: 'create', recordId, record, sourceLabel: '用户确认' });
  await commitOntologyCommand(userId, {
    commandId: 'semantic-seed',
    expectedRevision: 0,
    actions: [
      action('m', { kind: 'module', name: '个人模块', description: '', scope: { kind: 'personal' } }),
      action('target', { kind: 'rule', moduleId: 'm', name: '收口规则', requirement: '任何任务的收口都应给出可定位的证据', strength: 'required', condition: null, effect: { kind: 'note' }, exception: '' }),
      action('other', { kind: 'rule', moduleId: 'm', name: '周报规则', requirement: '周报发给负责人', strength: 'default', condition: null, effect: { kind: 'note' }, exception: '' }),
    ],
  });
}

describe('runOntologyTaskQuery semantic fallback', () => {
  it('returns only semantic candidate rules, marked unconfirmed, when lexical search is empty', async () => {
    await seed();
    semantic.rank.mockImplementation(async (_userId: string, _query: string, rules: any[]) => ({
      candidates: rules.filter((rule) => rule.id === 'target').map((rule) => ({ rule, score: 0.6 })),
      degraded: false,
    }));
    const { runOntologyTaskQuery } = await import('../../../../src/main/features/cognition/ontology/task-query');
    const result = await runOntologyTaskQuery({ userId, query: '完全无关的问法', at: '2026-11-18' });
    expect(result.modules.map((module) => module.id)).toEqual(['m']);
    expect(result.rules).toHaveLength(1);
    expect(result.rules[0]).toMatchObject({
      name: '收口规则',
      match: 'unknown',
      retrieval: 'semantic',
      semanticScore: 0.6,
      citation: '[[ontology:m/target@1]]',
    });
    expect(result.rules.some((rule) => rule.name === '周报规则')).toBe(false);
    expect(result.readRefs).toContainEqual(expect.objectContaining({ moduleId: 'm', recordId: 'target', recordVersion: 1, kind: 'rule' }));
    expect(semantic.rank).toHaveBeenCalledTimes(1);
  });

  it('does not call the semantic ranker when lexical search already hits', async () => {
    await seed();
    const { runOntologyTaskQuery } = await import('../../../../src/main/features/cognition/ontology/task-query');
    const result = await runOntologyTaskQuery({ userId, query: '收口', at: '2026-11-18' });
    expect(result.rules.some((rule) => rule.name === '收口规则')).toBe(true);
    expect(result.rules.every((rule) => rule.retrieval === undefined)).toBe(true);
    expect(semantic.rank).not.toHaveBeenCalled();
  });
});