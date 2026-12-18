/** Native Runtime host-call identity. Only persisted claim/task/session inputs
 * grant scope; model fields and traceId never do. The existing outbox holds the
 * wire and per-call binding. This helper neither schedules nor settles tasks.
 *
 * Native calls deliberately use nested:true, no gateway parentInvocation and
 * their REAL cogseed-exec id. Existing flat/SDK gateway consumers must reject
 * them: asynchronous native continuation is unsupported and stays parked.
 */
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { captureSessionAccountGuard } from '../session-account';
import { createReadInputProof } from '../../util/read-input-proof';
import { readCogSeedTask } from './task-store';
import { readCogSeedSession } from './session-store';
import { resolveRuntimeCapabilities } from './messaging-capability-policy';
import { cogseedBackendLocalRoot, cogseedRequestClaimFile, cogseedSessionFile, cogseedTaskFile } from './paths';
import type { P3394HostExecutionBinding } from '../p3394_bridge/outbound-outbox';

export interface RuntimeP3394Invocation {
  requestId: string;
  runtimeSessionId: string;
  callId: string;
}

export async function captureRuntimeP3394Binding(userId: string, invocation: RuntimeP3394Invocation) {
  const account = captureSessionAccountGuard(userId);
  const { requestId, runtimeSessionId, callId } = invocation;
  if (typeof callId !== 'string' || !callId.trim() || callId !== callId.trim()
    || callId.length > 256 || /[\x00-\x1f]/.test(callId)) throw new Error('p3394_host_scope_invalid');
  // Stable call index/lock across replacement executions and Runtime sessions.
  const callKey = 'native-host-' + createHash('sha256').update(JSON.stringify([requestId, callId])).digest('hex');
  // The actual Runtime session is also bound. A replacement cannot reuse a
  // foreground result even if it kept the task's execution id unchanged.
  const turnKey = 'native-host-' + createHash('sha256').update(JSON.stringify([requestId, runtimeSessionId, callId])).digest('hex');
  const read = async (forCancellation = false) => {
    account();
    const proof = createReadInputProof();
    const claimFile = cogseedRequestClaimFile(userId, requestId);
    proof.file(claimFile);
    // Require the claim itself. The general task reader's orphan scan is not
    // authority for an externally visible operation or a resumed old request.
    const claim = JSON.parse(await fs.readFile(claimFile, 'utf8'));
    account();
    if (!claim || claim.schemaVersion !== 1 || claim.ownerId !== userId || claim.requestId !== requestId
      || typeof claim.taskId !== 'string') throw new Error('p3394_host_claim_invalid');
    proof.file(cogseedTaskFile(userId, claim.taskId));
    const task = await readCogSeedTask(userId, claim.taskId);
    account();
    if (!task || task.ownerId !== userId || task.archivedAt || !forCancellation && task.status !== 'running'
      || task.runtimeSessionId !== runtimeSessionId || !task.executionId
      || task.executionKind && task.executionKind !== 'cogseed-native'
      || (task.lastResumeRequestId || task.requestId) !== requestId) throw new Error('p3394_host_task_invalid');
    const fingerprint = requestId === task.requestId ? task.requestFingerprint : task.lastResumeRequestFingerprint;
    if (claim.requestFingerprint !== undefined && (!/^[a-f0-9]{64}$/.test(claim.requestFingerprint)
      || claim.requestFingerprint !== fingerprint)) throw new Error('p3394_host_claim_invalid');
    proof.file(cogseedSessionFile(userId, task.sessionId));
    const session = await readCogSeedSession(userId, task.sessionId);
    account();
    if (!session || session.ownerId !== userId || !forCancellation && session.lifecycleState !== 'active'
      || session.runtimeSessionId !== runtimeSessionId || !forCancellation && session.activeTaskId !== task.taskId
      || !session.actorId || !task.conversationId || session.conversationId !== task.conversationId
      || task.agentId && task.agentId !== session.actorId) throw new Error('p3394_host_session_invalid');
    let root = task;
    const seen = new Set<string>([task.taskId]);
    while (root.parentTaskId) {
      if (seen.size >= 32 || seen.has(root.parentTaskId)) throw new Error('p3394_host_lineage_invalid');
      seen.add(root.parentTaskId);
      proof.file(cogseedTaskFile(userId, root.parentTaskId));
      const parent = await readCogSeedTask(userId, root.parentTaskId);
      account();
      if (!parent || parent.ownerId !== userId || parent.conversationId !== task.conversationId
        || parent.archivedAt || !forCancellation && ['completed', 'failed', 'cancelled'].includes(parent.status)) throw new Error('p3394_host_lineage_invalid');
      root = parent;
    }
    if (!forCancellation && !(await resolveRuntimeCapabilities(userId, requestId, runtimeSessionId)).includes('p3394.interop'))
      throw new Error('p3394_host_capability_invalid');
    const assertCurrent = () => { account(); proof.assertCurrent(); };
    assertCurrent();
    const binding: P3394HostExecutionBinding = {
      uid: userId, cid: task.conversationId, actorId: session.actorId,
      turnId: turnKey, executionId: task.executionId, rootTaskId: root.taskId, observedTaskId: task.taskId,
      nested: true, outputDelivery: 'process',
    };
    return { binding, assertCurrent };
  };
  const initial = await read();
  const authorize = async () => {
    const latest = await read();
    if (!isDeepStrictEqual(latest.binding, initial.binding)) throw new Error('p3394_host_scope_changed');
    return latest.assertCurrent;
  };
  return {
    binding: Object.freeze(initial.binding), authorize,
    authorizeCancellation: async () => {
      const latest = await read(true);
      if (!isDeepStrictEqual(latest.binding, initial.binding)) throw new Error('p3394_host_scope_changed');
      return latest.assertCurrent;
    },
    scopeKey: JSON.stringify(['runtime', userId, initial.binding.cid]),
    // Canonical tuple preserves the real request+call without delimiter aliases.
    // It is a correlation key, never remote identity/authorization evidence.
    sourceKey: JSON.stringify([requestId, callId]),
    // A mutex key only, no second durable ledger and no lock wait timeout.
    lockKey: path.join(cogseedBackendLocalRoot(userId), 'p3394-host-calls', callKey),
  };
}
