/** Isolated formation host. The fake receiver records acceptance before crash. */
import * as fs from 'node:fs';
import * as path from 'node:path';
import { formationDispatchOwner } from './formation-dispatch-owner';
const [root, mode] = process.argv.slice(2);
process.env.COGSEED_WORKSPACE_ROOT = root;
globalThis.fetch = async () => { throw new Error('network forbidden'); };
async function main() {
  const formation = await import('../../../../../src/main/features/kstar/formation-adapter');
  const { readCurrentAuthorization } = await import('../../../../../src/main/features/kstar/authorization-adapter');
  const userId = 'submission-user';
  if (mode === 'hold-reaper') {
    const store = await import('../../../../../src/main/features/kstar/formation-submission-store');
    const file = store.formationSubmissionLeasePath(userId, 'fref:instance-1');
    const deadOwner = JSON.parse(fs.readFileSync(file, 'utf8'));
    fs.writeFileSync(`${file}.reaped-${deadOwner.token}`, JSON.stringify({ token: 'e'.repeat(32), pid: process.pid }));
    process.stdout.write('FORMATION_READY\n');
    await new Promise<void>(() => { setInterval(() => undefined, 1000); });
    return;
  }

  const authorizationDeps = {
    readSettings: async () => ({ enabled: true, autoApproval: true, executionPolicy: 'nightly' as const,
      autoApprovalEpoch: 'epoch-1', autoApprovalEnabledAt: '2026-11-11T00:00:00Z', autoApprovalPolicyVersion: 1 }),
    readStoredSettings: async () => ({ id: 'settings' }), kstarSourceAdmitted: () => true,
  };
  const reference = await formation.buildFormationReference(userId, { instance: {
    schemaVersion: 1, traceId: 'trace-1', taskId: 'task-1', runId: 'run-1', instanceId: 'instance-1', taskRevision: 'rev-1',
    binding: { kind: 'ordinary' }, knowledgeRefs: [], situationRef: 'situation-1', taskSpecRef: 'spec-1', policyVersion: 'policy-1',
    budgetRef: 'budget-1', acceptance: [], plan: { version: '1', actionsRef: 'actions-1' },
    forecast: { id: 'forecast-1', assertions: [], horizon: { kind: 'task', ref: 'task-1' }, frozenAtSequence: 0 },
  }, observations: [], recordedAt: '2026-11-11T00:00:00Z' });
  const authorization = await readCurrentAuthorization(userId, { source: 'kstar_formation', ...authorizationDeps });
  const owner = formationDispatchOwner(authorization);
  const result = await formation.submitFormationDraft(userId, { referenceId: reference.referenceId, authorization }, {
    authorizationDeps, kstarSourceAdmitted: () => true, backgroundBudget: { limit: 5, used: 0 },
    readDispatchState: owner.readDispatchState,
    enqueueDraftAtomically: owner.capability(async input => {
      fs.appendFileSync(path.join(root, 'enqueue.log'), JSON.stringify(input) + '\n');
      fs.writeFileSync(path.join(root, 'receiver.json'), JSON.stringify({ ...input, ownerId: userId, draftId: 'remote-draft' }));
      if (mode === 'hold') {
        process.stdout.write('FORMATION_READY\n');
        await new Promise<void>(() => { setInterval(() => undefined, 1000); });
      }
      return { draftId: 'duplicate-if-contender' };
    }),
    ...(mode === 'recover' ? { findDraftByIdempotencyKey: async () => JSON.parse(fs.readFileSync(path.join(root, 'receiver.json'), 'utf8')) } : {}),
  });
  fs.writeFileSync(path.join(root, `${mode}.json`), JSON.stringify(result));
}
main().catch(error => { process.stderr.write(String(error?.stack || error)); process.exitCode = 1; });
