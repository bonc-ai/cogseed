import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

const userId = 'md-model-tool-owner';
let root: string;
let previous: string | undefined;

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'ontology-md-model-tools-'));
  previous = process.env.COGSEED_WORKSPACE_ROOT;
  process.env.COGSEED_WORKSPACE_ROOT = root;
  vi.resetModules();
});

afterEach(() => {
  if (previous === undefined) delete process.env.COGSEED_WORKSPACE_ROOT;
  else process.env.COGSEED_WORKSPACE_ROOT = previous;
  fs.rmSync(root, { recursive: true, force: true });
});

it('delivers a Markdown rule and records the actual visible version without guessing other workspaces', async () => {
  const { createOntologyMd, mutateOntologyMd } = await import('../../../../src/main/features/cognition/ontology-md/store');
  const { createOntologyTools } = await import('../../../../src/main/model/core-agent/ontology-tools');
  const { listOntologyQueryReadReceipts } = await import('../../../../src/main/features/cognition/ontology-shared/query-receipt');
  await createOntologyMd(userId, { id: 'reports', title: 'Reports', scope: 'workspace', scopeId: 'workspace-a' });
  await mutateOntologyMd(userId, 'reports', { kind: 'upsertRule', title: 'Reports signature', body: 'Check the signature.' });
  const tool = createOntologyTools({
    userId, turnId: 'md-read-turn', context: { workspaceId: 'workspace-a', resolvedWorkspaceId: 'workspace-a' },
  })[0];
  const visible = JSON.parse((await tool.execute({ recordId: 'md-rule:reports:Reports signature' })).content);
  expect(visible).toMatchObject({ source: 'ontology-md', body: 'Check the signature.', version: 2 });
  expect(visible.recordId).toMatch(/^md-rule:reports:/);
  expect((await listOntologyQueryReadReceipts(userId, 'md-read-turn')).flatMap(row => row.recordRefs))
    .toEqual([expect.objectContaining({ recordId: visible.recordId, recordVersion: 2 })]);
  const foreign = createOntologyTools({
    userId, turnId: 'md-hidden-turn', context: { workspaceId: 'workspace-a', resolvedWorkspaceId: 'workspace-b' },
  })[0];
  const denied = await foreign.execute({ recordId: 'md-rule:reports:Reports signature' });
  expect(denied.content).not.toContain('Check the signature.');
  expect(await listOntologyQueryReadReceipts(userId, 'md-hidden-turn')).toEqual([]);
});

it('does not give the model authority to create a Markdown ontology from a synthetic user turn', async () => {
  const { createCognitionCreateTools } = await import('../../../../src/main/model/core-agent/cognition-create-tools');
  const { readOntologyMd } = await import('../../../../src/main/features/cognition/ontology-md/store');
  const tool = createCognitionCreateTools({
    userId, cid: 'fake-cid', turnId: 'fake-turn', sourceMessageId: 'fake-message',
    sourceMessageFromUser: true, taskText: 'Create ontology Reports.',
  })[0];
  const reply = await tool.execute({
    target: 'ontology', reason: 'Reports', ontologyMd: { operation: 'create_ontology', title: 'Reports', ontologyId: 'reports' },
  });
  expect(reply.isError).toBe(true);
  expect(readOntologyMd(userId, 'reports')).toBeNull();
});
