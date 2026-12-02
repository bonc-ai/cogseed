import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const uid = 'ontology-observation-owner';
let root: string;
let previousRoot: string | undefined;

beforeEach(() => {
  vi.resetModules();
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'cogseed-ontology-observation-'));
  previousRoot = process.env.COGSEED_WORKSPACE_ROOT;
  process.env.COGSEED_WORKSPACE_ROOT = root;
});

afterEach(() => {
  if (previousRoot === undefined) delete process.env.COGSEED_WORKSPACE_ROOT;
  else process.env.COGSEED_WORKSPACE_ROOT = previousRoot;
  fs.rmSync(root, { recursive: true, force: true });
});

async function setup() {
  const bridge = await import('../../../../src/main/features/cognition_bridge');
  await bridge.replaceCognitionSources(uid, {
    mode: 'unified', revision: 1, records: { 'ability-assets': {}, candidates: {} },
    po: { groups: [], trash: [] }, pendingProjection: false, migratedAt: '2026-11-12T00:00:00Z',
  });
  const ontology = await import('../../../../src/main/features/cognition/ontology/service');
  await ontology.commitOntologyCommand(uid, {
    commandId: 'obs-create', expectedRevision: 0,
    actions: [{
      intent: 'create', recordId: 'module-obs', sourceLabel: 'observation fixture',
      record: { kind: 'module', name: '观察模块', description: 'v1', scope: { kind: 'personal' }, access: 'task' },
    }],
  });
  await ontology.commitOntologyCommand(uid, {
    commandId: 'obs-update', expectedRevision: 1,
    actions: [{
      intent: 'update', recordId: 'module-obs', expectedVersion: 1,
      patch: { description: 'v2' }, sourceLabel: 'observation fixture update',
    }],
  });
  return ontology;
}

describe('ontology observation rollback', () => {
  it('reverts a committed forward command through the history pre-image', async () => {
    const ontology = await setup();
    expect(ontology.readOntologyDocument(uid).records['module-obs'].description).toBe('v2');
    const result = await ontology.revertOntologyCommand(uid, {
      commandId: 'obs-update', recordIds: ['module-obs'],
    });
    expect(result.blocked).toEqual([]);
    expect(result.rolledBack).toEqual(['module-obs']);
    const record = ontology.readOntologyDocument(uid).records['module-obs'];
    expect(record.description).toBe('v1');
    expect(record.version).toBe(3);
  });

  it('blocks rollback after a later edit changed the same record', async () => {
    const ontology = await setup();
    const doc = ontology.readOntologyDocument(uid);
    await ontology.commitOntologyCommand(uid, {
      commandId: 'obs-later', expectedRevision: doc.revision,
      actions: [{
        intent: 'update', recordId: 'module-obs', expectedVersion: doc.records['module-obs'].version,
        patch: { description: 'v3' }, sourceLabel: 'later edit',
      }],
    });
    const result = await ontology.revertOntologyCommand(uid, {
      commandId: 'obs-update', recordIds: ['module-obs'],
    });
    expect(result.rolledBack).toEqual([]);
    expect(result.blocked[0]).toMatchObject({ recordId: 'module-obs', code: 'baseline_changed' });
  });

  it('rolls back only on two worse confirmed outcomes with none better', async () => {
    const { shouldRollbackObservation } = await import('../../../../src/main/features/kstar/evolution-ontology-observation');
    expect(shouldRollbackObservation({ worse: 2, better: 0 })).toBe(true);
    expect(shouldRollbackObservation({ worse: 1, better: 0 })).toBe(false);
    expect(shouldRollbackObservation({ worse: 2, better: 1 })).toBe(false);
  });

  it('closes an observation early only after enough clean uses', async () => {
    const { shouldCloseObservationHealthy } = await import('../../../../src/main/features/kstar/evolution-ontology-observation');
    expect(shouldCloseObservationHealthy({ worse: 0, uses: 3 })).toBe(true);
    expect(shouldCloseObservationHealthy({ worse: 0, uses: 2 })).toBe(false);
    expect(shouldCloseObservationHealthy({ worse: 1, uses: 5 })).toBe(false);
  });
});
