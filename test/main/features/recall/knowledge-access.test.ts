import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

let root: string;
let previous: string | undefined;
const uid = 'knowledge-access-user';

beforeEach(() => {
  vi.resetModules();
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'cogseed-knowledge-access-'));
  previous = process.env.COGSEED_WORKSPACE_ROOT;
  process.env.COGSEED_WORKSPACE_ROOT = root;
});

afterEach(() => {
  if (previous === undefined) delete process.env.COGSEED_WORKSPACE_ROOT;
  else process.env.COGSEED_WORKSPACE_ROOT = previous;
  fs.rmSync(root, { recursive: true, force: true });
});

describe('owner_only knowledge runtime boundary', () => {
  it('blocks owner_only records from explicit and automatic task reads', async () => {
    const store = await import('../../../../src/main/features/cognition/ontology-md/store');
    await store.createOntologyMd(uid, { id: 'mod', title: 'Private', access: 'owner_only' });
    const doc = await store.mutateOntologyMd(uid, 'mod', { kind: 'upsertRule', title: 'Private rule', body: 'PRIVATE_MARKER' });
    const { readKnowledgeRecord, listKnowledgeRecords } = await import('../../../../src/main/features/cognition/knowledge-service');
    const { evaluateAssetRuntimeEligibility } = await import('../../../../src/main/features/cognition/runtime-eligibility');
    const { filterRecallAssetsForAgentRead } = await import('../../../../src/main/features/recall/prompt-injection');
    const { safeMdReadRefId } = await import('../../../../src/main/features/cognition/ontology-md/ref-id');
    const rule = doc.parsed.rules[0];
    const row = await readKnowledgeRecord(uid, safeMdReadRefId('rule', doc.id, rule.title, rule.anchorId));
    expect(row.statement).toBe('PRIVATE_MARKER');
    expect(row.access).toBe('owner_only');
    const explicit = evaluateAssetRuntimeEligibility(row, { operation: 'explicit_use' });
    expect(explicit.accessAllowed).toBe(false);
    expect(explicit.reasons).toContain('owner_only');
    expect(await filterRecallAssetsForAgentRead(uid, [row], {})).toEqual([]);
    const taskRead = () => listKnowledgeRecords(uid, { includeSkills: false,
      taskScope: { allowedSkillIds: [], resolvedWorkspaceId: null } });
    expect(await taskRead()).toEqual([]);
    await store.mutateOntologyMd(uid, 'mod', { kind: 'updateMeta', access: 'task' });
    expect(await taskRead()).toEqual([expect.objectContaining({ id: row.id, statement: 'PRIVATE_MARKER' })]);
    await store.mutateOntologyMd(uid, 'mod', { kind: 'updateMeta', access: 'owner_only' });
    expect(await taskRead()).toEqual([]);
    expect(await readKnowledgeRecord(uid, row.id)).toMatchObject({ access: 'owner_only', statement: 'PRIVATE_MARKER' });
  });
});
