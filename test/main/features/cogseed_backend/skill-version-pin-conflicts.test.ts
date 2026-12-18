/**
 * B exact-version admission only. Real version-store -> task-store -> immutable
 * snapshot owners; no models, scripts, scanners, proposal/receipt or owner mocks.
 * This does not establish sourceContract authority or successful skill execution.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import type { CogSeedTaskSkillVersionPin } from '../../../../src/main/features/cogseed_backend/types';
import type { SkillVersionRecord } from '../../../../src/main/features/skills/version-store';

const UID = 'b-pin-conflict-user';
const SKILL_ID = 'b-exact-version-skill';
let root: string;
let previousRoot: string | undefined;

beforeEach(() => {
  previousRoot = process.env.COGSEED_WORKSPACE_ROOT;
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'cogseed-b-pin-conflicts-'));
  process.env.COGSEED_WORKSPACE_ROOT = root;
  vi.resetModules();
});

afterEach(() => {
  if (previousRoot === undefined) delete process.env.COGSEED_WORKSPACE_ROOT;
  else process.env.COGSEED_WORKSPACE_ROOT = previousRoot;
  fs.rmSync(root, { recursive: true, force: true });
});

function pinFor(record: SkillVersionRecord): CogSeedTaskSkillVersionPin {
  expect(record.manifestHash).toMatch(/^[a-f0-9]{64}$/);
  if (!record.manifestHash) throw new Error('fixture version has no complete manifest');
  return { skillId: SKILL_ID, version: record.version, manifestHash: record.manifestHash, revisionId: record.revisionId };
}

async function fixtureWithProvenHistoricalPin() {
  const versions = await import('../../../../src/main/features/skills/version-store');
  const historicalBody = '---\nname: Exact version fixture\ndescription: Verify immutable binding.\n---\nUse the historical procedure.\n';
  const append = (body: string) => versions.appendFullSkillVersion(UID, SKILL_ID, {
    operation: 'manual_edit',
    files: [{ path: 'SKILL.md', content: body }],
    source: { kind: 'manual_edit' },
    // This identity fixture claims no successful scan or automatic approval.
    security: { outcome: 'unknown', findingCount: 0 },
  });
  const historical = await append(historicalBody);
  const current = await append(historicalBody.replace('historical', 'newer'));
  const historicalPin = pinFor(historical);
  const currentPin = pinFor(current);
  expect(current.revisionId).not.toBe(historical.revisionId);
  expect(current.version).not.toBe(historical.version);
  expect(current.manifestHash).not.toBe(historical.manifestHash);
  expect((await versions.listSkillVersions(UID, SKILL_ID)).map(record => record.revisionId))
    .toEqual([current.revisionId, historical.revisionId]);

  const store = await import('../../../../src/main/features/cogseed_backend/task-store');
  const create = (requestId: string, pin: CogSeedTaskSkillVersionPin) => store.createCogSeedTask(UID, {
    requestId,
    task: 'Bind the exact requested Skill package without executing it.',
    allowedSkillIds: [SKILL_ID],
    skillVersionPins: [pin],
  });
  // Every negative starts with successful real owner admission of this exact
  // historical tuple while a different newer revision exists. Setup errors fail.
  const valid = await create('req-b-pin-valid', historicalPin);
  expect(valid.created).toBe(true);
  expect(valid.task.skillVersionPinStatus).toBe('pinned');
  expect(valid.task.skillVersionPins).toEqual([historicalPin]);
  expect((await store.readCogSeedTask(UID, valid.task.taskId))?.skillVersionPins).toEqual([historicalPin]);
  const snapshots = await import('../../../../src/main/features/skills/runtime-snapshot-service');
  const snapshotDir = await snapshots.verifySkillRuntimeSnapshot(UID, SKILL_ID, historical.revisionId, historicalPin.manifestHash);
  expect(snapshotDir).toBe(snapshots.skillRuntimeSnapshotDir(UID, SKILL_ID, historical.revisionId));
  if (!snapshotDir) throw new Error('fixture historical snapshot was not admitted');
  expect(fs.readFileSync(path.join(snapshotDir, 'SKILL.md'), 'utf8')).toBe(historicalBody);

  const rejectConflictingPin = async (requestId: string, conflicting: CogSeedTaskSkillVersionPin) => {
    // Fresh admission uses default preserveSkillVersionPins=false. An orphan
    // session is permitted by the original owner; an accepted Task is not.
    const beforeIds = (await store.listCogSeedTasks(UID)).map(task => task.taskId).sort();
    await expect(create(requestId, conflicting)).rejects.toThrow(/skill version pin is stale/i);
    expect((await store.listCogSeedTasks(UID)).map(task => task.taskId).sort()).toEqual(beforeIds);
  };
  return { create, rejectConflictingPin, store, historicalPin, currentPin };
}

describe('B exact-version Skill pin admission', () => {
  it('keeps a valid complete historical tuple after a newer version exists', async () => {
    await fixtureWithProvenHistoricalPin();
  });

  it('retains the legacy version-plus-hash selector when revisionId is absent', async () => {
    const { create, store, historicalPin } = await fixtureWithProvenHistoricalPin();
    const versionAndHash = { skillId: SKILL_ID, version: historicalPin.version, manifestHash: historicalPin.manifestHash };
    expect(versionAndHash).not.toHaveProperty('revisionId');
    const accepted = await create('req-b-pin-legacy-selector', versionAndHash);
    expect(accepted.task.skillVersionPins).toEqual([historicalPin]);
    expect((await store.readCogSeedTask(UID, accepted.task.taskId))?.skillVersionPins).toEqual([historicalPin]);
  });

  it('rejects a different version even when revisionId and manifestHash name a real historical record', async () => {
    const { rejectConflictingPin, historicalPin, currentPin } = await fixtureWithProvenHistoricalPin();
    await rejectConflictingPin('req-b-pin-wrong-version', { ...historicalPin, version: currentPin.version });
  });

  it('rejects an unknown explicit revisionId instead of rewriting it from a valid version-plus-hash selector', async () => {
    const { rejectConflictingPin, historicalPin, currentPin } = await fixtureWithProvenHistoricalPin();
    const missingRevision = 'b-pin-unrecorded-revision';
    expect([historicalPin.revisionId, currentPin.revisionId]).not.toContain(missingRevision);
    await rejectConflictingPin('req-b-pin-unknown-revision', { ...historicalPin, revisionId: missingRevision });
  });

  it('rejects two real records mixed into one tuple instead of preferring the newer version-plus-hash match', async () => {
    const { rejectConflictingPin, historicalPin, currentPin } = await fixtureWithProvenHistoricalPin();
    await rejectConflictingPin('req-b-pin-mixed-records', { ...currentPin, revisionId: historicalPin.revisionId });
  });

  it('rejects a different manifestHash even when revisionId and version match a real record', async () => {
    const { rejectConflictingPin, historicalPin, currentPin } = await fixtureWithProvenHistoricalPin();
    await rejectConflictingPin('req-b-pin-wrong-hash', { ...historicalPin, manifestHash: currentPin.manifestHash });
  });
});
