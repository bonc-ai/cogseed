import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const warn = vi.hoisted(() => vi.fn());
vi.mock('../../../../src/main/logger', () => ({ createLogger: () => ({ info: vi.fn(), warn, error: vi.fn(), debug: vi.fn() }) }));
const userId = 'query-recovery-user', cid = 'query-recovery-chat';
let root: string, previousRoot: string | undefined;

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'cogseed-query-recovery-'));
  previousRoot = process.env.COGSEED_WORKSPACE_ROOT;
  process.env.COGSEED_WORKSPACE_ROOT = root;
  vi.resetModules();
  warn.mockClear();
});

afterEach(() => {
  vi.restoreAllMocks();
  if (previousRoot === undefined) delete process.env.COGSEED_WORKSPACE_ROOT;
  else process.env.COGSEED_WORKSPACE_ROOT = previousRoot;
  fs.rmSync(root, { recursive: true, force: true });
});

async function setup() {
  const store = await import('../../../../src/main/features/cognition/ontology-md/store');
  const { OntologyError } = await import('../../../../src/main/features/cognition/ontology-primitives');
  const { createOntologyTools } = await import('../../../../src/main/model/core-agent/ontology-tools');
  const { createTranscriptMemoryTools } = await import('../../../../src/main/model/core-agent/transcript-memory-tools');
  const glossary = await import('../../../../src/main/features/transcript_glossary');

  await store.createOntologyMd(userId, { id: 'module-a', title: 'Synthetic Team', scope: 'project', scopeId: 'project-a', access: 'task' });
  const updatedA = await store.mutateOntologyMd(userId, 'module-a', {
    kind: 'upsertEntity',
    name: 'Example Member',
    entityType: 'Synthetic participant',
  });
  const memberAnchor = updatedA.parsed.entities[0]!.anchorId;
  await store.createOntologyMd(userId, { id: 'module-b', title: 'Other Synthetic Team', scope: 'project', scopeId: 'project-b', access: 'task' });
  await store.createOntologyMd(userId, { id: 'module-private', title: 'Synthetic Private Team', scope: 'personal', access: 'owner_only' });

  glossary.upsertEntry(userId, {
    wrong: 'Example Mamber',
    correct: 'Example Member',
    kind: 'people',
    scope: { global: false, docIds: [], scenarioTags: ['ontology:module-a'] },
  });
  glossary.upsertEntry(userId, {
    wrong: 'Example Topik',
    correct: 'Example Topic',
    kind: 'term',
    scope: { global: false, docIds: [`chat:${cid}`], scenarioTags: [] },
  });
  const options = { userId, cid, context: { projectId: 'project-a' } };
  return {
    store,
    OntologyError,
    memberId: `md-entity:module-a:${memberAnchor}`,
    query: createOntologyTools(options)[0],
    transcript: createTranscriptMemoryTools(options)[0],
  };
}

function failure(result: { content: string; isError?: boolean }, code: string) {
  expect(result.isError).toBe(true);
  const payload = JSON.parse(result.content);
  expect(payload).toMatchObject({ status: 'blocked', code, reason: expect.any(String), recoveryHint: expect.any(String) });
  expect(payload.recoveryHint).toContain('does not establish absence');
  expect(payload.recoveryHint).toContain('Do not use create_cognition to bypass');
  expect(payload).not.toHaveProperty('records');
  expect(payload).not.toHaveProperty('entries');
  return payload;
}

describe('cognition query recovery', () => {
  it('rejects names and wrong module ID types, then reads the real ID returned by a scoped name query', async () => {
    const { query, transcript, store, memberId } = await setup();
    for (const moduleId of ['Synthetic Team', 7, false, null, {}, [], 'prototype']) {
      const error = failure(await transcript.execute({ moduleId }), 'invalid_input');
      expect(error.error).toBe(error.reason);
      expect(error.reason).toContain('moduleId');
      expect(error.recoveryHint).toContain('query set to that name');
      failure(await query.execute({ query: 'Synthetic Team', moduleId }), 'invalid_input');
    }
    const result = await query.execute({ query: 'Synthetic Team' });
    expect(result.isError).toBeUndefined();
    const { modules } = JSON.parse(result.content);
    expect(modules.map((row: { id: string }) => row.id)).toEqual(['module-a']);
    const corrected = await transcript.execute({ moduleId: modules[0].id });
    expect(corrected.isError).toBeUndefined();
    expect(JSON.parse(corrected.content)).toMatchObject({
      entries: expect.arrayContaining([expect.objectContaining({ correct: 'Example Member' })]),
      canonicalNames: [expect.objectContaining({ id: memberId, name: 'Example Member' })],
    });
    expect(store.readOntologyMd(userId, 'module-a')?.parsed.meta.version).toBe(2);
    // These tool descriptions are provider-bound; keep the existing 480-character budget.
    for (const tool of [query, transcript]) expect(tool.description.replace(/\s+/g, ' ').trim().length).toBeLessThanOrEqual(480);
  });

  it('preserves conversation-only reads without a module selector, including the legacy empty selector', async () => {
    const { transcript } = await setup();
    for (const input of [{}, { moduleId: '' }]) {
      const result = await transcript.execute(input);
      expect(result.isError).toBeUndefined();
      const payload = JSON.parse(result.content);
      expect(payload.entries.map((row: { correct: string }) => row.correct)).toEqual(['Example Topic']);
      expect(payload.canonicalNames).toEqual([]);
      expect(payload).not.toHaveProperty('status');
    }
  });

  it('does not disclose whether an unavailable module is missing, private, or in another project', async () => {
    const { query, transcript } = await setup();
    const transcriptErrors = [], queryErrors = [];
    for (const moduleId of ['missing-module', 'module-private', 'module-b']) {
      transcriptErrors.push(failure(await transcript.execute({ moduleId }), 'not_authorized'));
      queryErrors.push(failure(await query.execute({ query: 'Synthetic Team', moduleId }), 'not_authorized'));
    }
    expect(new Set(transcriptErrors.map((row) => JSON.stringify(row))).size).toBe(1);
    expect(new Set(queryErrors.map((row) => JSON.stringify(row))).size).toBe(1);
    expect(transcriptErrors[0].error).toBe('module outside task scope');
    expect(queryErrors[0].recoveryHint).toContain('current permissions');
  });

  it('preserves task query validation and an ungated overview instead of turning errors into empty results', async () => {
    const { query } = await setup();
    for (const input of [{ query: 7 }, { query: {} }, { query: '' }, { query: '   ' }, { query: 'a'.repeat(201) }]) {
      failure(await query.execute(input), 'invalid_input');
    }
    failure(await query.execute({ contentCursor: 'invalid' }), 'invalid_cursor');
    const chunk = JSON.parse((await query.execute({ contentCursor: 0 })).content);
    expect(chunk).toMatchObject({ contentRange: { start: 0 }, contentComplete: true });
    expect(JSON.parse(chunk.content)).toMatchObject({ mode: 'inventory', source: 'ontology-md' });
    failure(await query.execute({ moduleId: 'module-1' }), 'not_found');
    const overview = await query.execute({ limit: 50 });
    expect(overview.isError).toBeUndefined();
    expect(JSON.parse(overview.content)).toMatchObject({ mode: 'inventory', source: 'ontology-md', ontologies: expect.any(Array) });
    const chunkedOverview = await query.execute({ contentCursor: 0 });
    expect(chunkedOverview.isError).toBeUndefined();
    const chunkPayload = JSON.parse(chunkedOverview.content);
    expect(chunkPayload).toMatchObject({ format: 'complete-management-contract-json', contentComplete: true, content: expect.any(String) });
    expect(JSON.parse(chunkPayload.content)).toMatchObject({ mode: 'inventory', source: 'ontology-md', ontologies: expect.any(Array) });
    const normal = await query.execute({ query: 'NonexistentXYZTopic' });
    expect(normal.isError).toBeUndefined();
    expect(JSON.parse(normal.content)).toMatchObject({ modules: [], concepts: [], entities: [], rules: [], emptyResult: true });
  });

  it('keeps version and source failure codes with their distinct recovery instructions', async () => {
    const { query, store, OntologyError } = await setup();
    const listSpy = vi.spyOn(store, 'listOntologiesMd');
    for (const [code, hint] of [
      ['baseline_changed', 'Restart the original read'],
      ['inventory_snapshot_changed', 'Restart the original read'],
      ['source_unavailable', 'Stop operations that depend on the unreadable content'],
      ['store_corrupt', 'Stop operations that depend on the unreadable content'],
      ['not_found', 'Recheck the exact target'],
    ]) {
      listSpy.mockImplementationOnce(() => { throw new OntologyError(code, 'Synthetic domain failure'); });
      const payload = failure(await query.execute({ query: 'Synthetic Team' }), code);
      expect(payload.reason).toBe('Synthetic domain failure');
      expect(payload.recoveryHint).toContain(hint);
    }
  });

  it('returns a stable unknown-failure contract without exposing raw exception details', async () => {
    const { query, transcript, store } = await setup();
    const detail = 'SYNTHETIC_PRIVATE_EXCEPTION';
    const message = `Unable to read ${path.join(root, 'synthetic-record.json')} token=${detail}`;
    vi.spyOn(store, 'listOntologiesMd').mockImplementation(() => { throw new Error(message); });
    for (const [tool, input] of [[query, { query: 'Synthetic Team' }], [transcript, {}]] as const) {
      const result = await tool.execute(input);
      const payload = failure(result, 'query_failed');
      expect(result.content).not.toContain(detail);
      expect(payload.recoveryHint).toContain('local diagnostic log');
    }
    expect(warn).toHaveBeenCalledTimes(2);
    expect(JSON.stringify(warn.mock.calls)).not.toContain(detail);
    expect(JSON.stringify(warn.mock.calls)).not.toContain(userId);
    expect(JSON.stringify(warn.mock.calls)).not.toContain('synthetic-record.json');
    expect(JSON.stringify(warn.mock.calls)).toContain('Unable to read');
  });
});
