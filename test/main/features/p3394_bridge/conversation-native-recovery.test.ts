import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import type { ConversationRequestAssociation } from '../../../../src/main/features/p3394_bridge/conversation-association-store';

let scratch: string, previousRoot: string | undefined;
const uid = 'native-owner', cid = 'native-conversation', turn = 'native-turn', sourceId = 'native-source';
const requestId = 'req-groupchat-turn-' + turn;
const association: ConversationRequestAssociation = { userId: uid, cid, peerId: 'peer', protocolSessionId: 'protocol-session',
  protocolTaskId: 'protocol-task', protocolMessageId: 'protocol-message', requestDigest: 'digest',
  messageId: sourceId, dispatchTurnId: turn, expectedActorId: 'commander', state: 'unknown' };
beforeEach(async () => {
  scratch = await fs.mkdtemp(path.join(os.tmpdir(), 'bot09-native-'));
  previousRoot = process.env.COGSEED_WORKSPACE_ROOT;
  process.env.COGSEED_WORKSPACE_ROOT = scratch; vi.resetModules();
});
afterEach(async () => {
  if (previousRoot === undefined) delete process.env.COGSEED_WORKSPACE_ROOT;
  else process.env.COGSEED_WORKSPACE_ROOT = previousRoot;
  await fs.rm(scratch, { recursive: true, force: true });
});
async function fixture(status = 'completed') {
  const store = await import('../../../../src/main/features/cogseed_backend/task-store');
  const paths = await import('../../../../src/main/features/cogseed_backend/paths');
  const layout = await import('../../../../src/main/util/project-layout');
  const { task } = await store.createCogSeedTask(uid, { requestId, task: 'Native turn', conversationId: cid,
    executionKind: 'group-chat', groupChatRunId: 'native-run', groupChatTurnId: turn,
    groupChatSourceMessageId: sourceId, groupChatActorKind: 'commander' });
  const taskFile = paths.cogseedTaskFile(uid, task.taskId), claimFile = paths.cogseedRequestClaimFile(uid, requestId);
  const native = { ...task, status, groupChatMessageId: 'real-receipt' };
  await fs.writeFile(taskFile, JSON.stringify(native));
  const file = layout.conversationMessageFile(uid, cid);
  await fs.mkdir(path.dirname(file), { recursive: true });
  const source = { id: sourceId, from: 'p3394_peer', to: ['commander'], text: 'question', ts: '2026-12-02T00:00:00' };
  const reply = { id: 'real-receipt', from: 'commander', to: ['p3394_peer'], text: 'native answer',
    turn_id: turn, turn_end: true, run_id: 'native-run', ts: '2026-12-02T00:00:01' };
  const writeRows = async (rows: unknown[]) => fs.writeFile(file, rows.map(row => JSON.stringify(row)).join('\n') + '\n');
  await writeRows([source, reply]);
  const { recoverP3394ConversationRequest: recover } = await import('../../../../src/main/features/p3394_bridge/conversation-native-recovery');
  return { recover, file, native, taskFile, claimFile, source, reply, writeRows };
}

describe('production native conversation recovery (strict claim + original JSONL)', () => {
  it('reads an actual persisted task claim and rebuilds source only from the verified native task', async () => {
    const f = await fixture();
    const before = await fs.readFile(f.file, 'utf8');
    expect(await f.recover(uid, association)).toEqual({ state: 'completed', event: {
      type: 'message', cid, turn_id: turn, source_msg_id: sourceId, turn_end: true, msg: f.reply,
    } });
    expect(await fs.readFile(f.file, 'utf8')).toBe(before);
  });
  it.each(['ownerId', 'conversationId', 'groupChatTurnId', 'groupChatSourceMessageId', 'groupChatActorKind', 'executionKind', 'agentId'])
    ('parks a real task whose %s disagrees with the association', async field => {
      const f = await fixture();
      await fs.writeFile(f.taskFile, JSON.stringify({ ...f.native, [field]: field === 'groupChatActorKind' ? 'agent' : 'wrong' }));
      expect(await f.recover(uid, association)).toEqual({ state: 'unknown' });
    });
  it('never fills a missing native source from the association or a matching visible message', async () => {
    const f = await fixture();
    delete f.native.groupChatSourceMessageId;
    await fs.writeFile(f.taskFile, JSON.stringify(f.native));
    expect(await f.recover(uid, association)).toEqual({ state: 'unknown' });
    expect(await f.recover('other-owner', association)).toEqual({ state: 'unknown' });
  });
  it('never scans or repairs a missing strict claim and rejects changed fingerprints', async () => {
    const f = await fixture();
    const claim = await fs.readFile(f.claimFile, 'utf8');
    await fs.unlink(f.claimFile);
    expect(await f.recover(uid, association)).toEqual({ state: 'unknown' });
    await expect(fs.access(f.claimFile)).rejects.toThrow();
    await fs.writeFile(f.claimFile, JSON.stringify({ ...JSON.parse(claim), requestFingerprint: 'f'.repeat(64) }));
    expect(await f.recover(uid, association)).toEqual({ state: 'unknown' });
  });
  it.each(['from', 'turn_id', 'turn_end', 'deleted_at', 'id'])('rejects a terminal look-alike with wrong %s', async field => {
    const f = await fixture();
    const replacement = field === 'turn_end' ? false : 'wrong';
    await f.writeRows([f.source, { ...f.reply, [field]: replacement }]);
    expect(await f.recover(uid, association)).toEqual({ state: 'unknown' });
  });
  it('does not confuse child/old results, accept duplicate root receipts, or ignore torn source bytes', async () => {
    const f = await fixture();
    await f.writeRows([f.source, { ...f.reply, id: 'child-receipt', from: 'child' }, { ...f.reply, id: 'old', turn_id: 'old' }, f.reply]);
    expect((await f.recover(uid, association)).state).toBe('completed');
    await f.writeRows([f.source, f.reply, f.reply]);
    expect(await f.recover(uid, association)).toEqual({ state: 'unknown' });
    await f.writeRows([f.source, f.reply]); await fs.appendFile(f.file, '{torn');
    expect(await f.recover(uid, association)).toEqual({ state: 'unknown' });
  });
  it('requires a unique real source row; never substitutes the task id for source evidence', async () => {
    const f = await fixture();
    await f.writeRows([f.reply]); expect(await f.recover(uid, association)).toEqual({ state: 'unknown' });
    await f.writeRows([f.source, f.source, f.reply]); expect(await f.recover(uid, association)).toEqual({ state: 'unknown' });
  });
  it.each([['waiting_user', 'waiting'], ['cancelled', 'stopped'], ['running', 'unknown'], ['recoverable', 'unknown']])
    ('retains native %s as %s even with a visible old reply', async (status, state) => {
      const f = await fixture(status); expect(await f.recover(uid, association)).toEqual({ state });
    });
  it('read failure remains unknown and changes no task or claim bytes', async () => {
    const f = await fixture();
    const taskBytes = await fs.readFile(f.taskFile, 'utf8'), claimBytes = await fs.readFile(f.claimFile, 'utf8');
    await fs.unlink(f.file);
    expect(await f.recover(uid, association)).toEqual({ state: 'unknown' });
    expect(await fs.readFile(f.taskFile, 'utf8')).toBe(taskBytes); expect(await fs.readFile(f.claimFile, 'utf8')).toBe(claimBytes);
  });
  it('replays a native failed receipt as failure through the production adapter, never success', async () => {
    const f = await fixture('failed');
    await f.writeRows([f.source, { ...f.reply, terminal_status: 'failed' }]);
    const { P3394ConversationAssociationStore } = await import('../../../../src/main/features/p3394_bridge/conversation-association-store');
    const { P3394ConversationRuntimeAdapter } = await import('../../../../src/main/features/p3394_bridge/conversation-runtime');
    const ledger = new P3394ConversationAssociationStore();
    await ledger.update(uid, data => {
      data.sessions.push({ protocolSessionId: association.protocolSessionId, cid, direction: 'inbound', peerId: association.peerId });
      data.requests.push({ ...association });
    });
    const adapter = new P3394ConversationRuntimeAdapter({ userId: () => uid, associationStore: ledger, recoverRequest: f.recover,
      bus: { enqueue: async () => { throw new Error('recovery must not enqueue'); }, subscribe: () => () => {} } });
    await adapter.resume(association.protocolSessionId);
    const kinds = [];
    for await (const event of adapter.stream(association.protocolTaskId)) kinds.push(event.kind);
    expect(kinds).toContain('failed'); expect(kinds).not.toContain('completed');
  });

  it.each(['waiting_input', 'form', 'unrecognized'])('recovers past an original %s receipt only when a real later terminal exists', async kind => {
    const f = await fixture();
    const wait = kind === 'form' ? { ...f.reply, form: { form_id: 'input', agent_id: 'commander', fields: [] } }
      : { ...f.reply, terminal_status: kind };
    await f.writeRows([f.source, wait]);
    expect(await f.recover(uid, association)).toEqual({ state: kind === 'unrecognized' ? 'unknown' : 'waiting' });
    const final = { ...f.reply, id: 'actual-terminal', terminal_status: 'completed' };
    await fs.writeFile(f.taskFile, JSON.stringify({ ...f.native, groupChatMessageId: final.id }));
    await f.writeRows([f.source, wait, final]);
    expect(await f.recover(uid, association)).toMatchObject({ state: 'completed', event: { msg: final, source_msg_id: sourceId } });
  });

});
