import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

let root: string;
let previousRoot: string | undefined;
const userId = 'ontology-shared-body-binding-user';
const assetId = 'aa-deadbeefdeadbeefdeadbeef';

beforeEach(async () => {
  vi.resetModules();
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'cogseed-ontology-shared-body-'));
  previousRoot = process.env.COGSEED_WORKSPACE_ROOT;
  process.env.COGSEED_WORKSPACE_ROOT = root;
  const { activateUser } = await import('../../../../src/main/features/users');
  activateUser(userId);
});

afterEach(() => {
  vi.restoreAllMocks();
  if (previousRoot === undefined) delete process.env.COGSEED_WORKSPACE_ROOT;
  else process.env.COGSEED_WORKSPACE_ROOT = previousRoot;
  fs.rmSync(root, { recursive: true, force: true });
});

async function seedSharedRule(): Promise<void> {
  const { commitOntologyCommand, readOntologyDocument } = await import('../../../../src/main/features/cognition/ontology/service');
  await commitOntologyCommand(userId, {
    commandId: 'seed-module',
    expectedRevision: readOntologyDocument(userId).revision,
    actions: [{
      intent: 'create',
      recordId: 'mod-shared',
      record: { kind: 'module', name: '共享规则模块', description: '', scope: { kind: 'personal' } },
      sourceLabel: '测试',
    }],
  });
  await commitOntologyCommand(userId, {
    commandId: 'seed-rule',
    expectedRevision: readOntologyDocument(userId).revision,
    actions: [{
      intent: 'create',
      recordId: 'rule-shared',
      sourceRefs: [{ kind: 'asset', id: assetId }],
      record: {
        kind: 'rule',
        moduleId: 'mod-shared',
        name: '共享规则',
        requirement: '原文',
        strength: 'suggestion',
        condition: null,
        effect: { kind: 'note' },
        exception: '',
      },
      sourceLabel: '由旧认知资产整理',
    }],
  });
}

async function updateRequirement(): Promise<void> {
  const { commitOntologyCommand, readOntologyDocument } = await import('../../../../src/main/features/cognition/ontology/service');
  await commitOntologyCommand(userId, {
    commandId: 'update-rule',
    expectedRevision: readOntologyDocument(userId).revision,
    actions: [{
      intent: 'update',
      recordId: 'rule-shared',
      expectedVersion: 1,
      patch: { requirement: '新正文' },
      sourceLabel: '测试',
    }],
  });
}

describe('ontology shared body binding after asset retirement', () => {
  it('allows editing shared rule text when the referenced asset no longer exists', async () => {
    await seedSharedRule();
    await updateRequirement();
    const { readOntologyDocument } = await import('../../../../src/main/features/cognition/ontology/service');
    const record = readOntologyDocument(userId).records['rule-shared'];
    expect(record.requirement).toBe('新正文');
    expect(record.version).toBe(2);
  });

  it('still refuses shared rule text edits while the referenced asset exists', async () => {
    await seedSharedRule();
    const { editCognitionCompatibility } = await import('../../../../src/main/features/cognition_kernel/store');
    await editCognitionCompatibility(userId, (doc) => {
      doc.compatibility = {
        mode: 'mirror',
        revision: 1,
        records: { 'ability-assets': { [assetId]: { id: assetId, statement: '原文' } }, candidates: {} },
        po: { groups: [], trash: [] },
        pendingProjection: false,
        migratedAt: new Date().toISOString(),
      } as never;
    });
    await expect(updateRequirement()).rejects.toMatchObject({ code: 'shared_body_requires_cognition' });
    const { readOntologyDocument } = await import('../../../../src/main/features/cognition/ontology/service');
    expect(readOntologyDocument(userId).records['rule-shared'].version).toBe(1);
  });
});