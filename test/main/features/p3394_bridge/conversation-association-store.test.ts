import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import * as fs from 'node:fs/promises';
import * as fsSync from 'node:fs';
import { fileEditLock } from '../../../../src/main/util/locks';
import * as os from 'node:os';
import * as path from 'node:path';
import { P3394ConversationAssociationStore, conversationAssociationFile } from '../../../../src/main/features/p3394_bridge/conversation-association-store';
import { userLocalRoot } from '../../../../src/main/paths';

let root: string;
let store: P3394ConversationAssociationStore;
const fileFor = (uid: string) => path.join(root, uid, 'associations.json');
beforeEach(async () => { root = await fs.mkdtemp(path.join(os.tmpdir(), 'bot09-store-'));
  store = new P3394ConversationAssociationStore({ fileFor }); });
afterEach(async () => { await fs.rm(root, { recursive: true, force: true }); });

describe('user-local exact conversation association durability', () => {
  it('uses userLocalRoot without uid in session identity and rejects path segments', async () => {
    expect(conversationAssociationFile('opaque-user')).toBe(path.join(userLocalRoot('opaque-user'), 'p3394', 'conversation-associations.json'));
    for (const uid of ['', '..', '.', '../escape', 'a/b', 'a\\b']) await expect(store.read(uid)).rejects.toThrow('p3394_invalid_user');
  });
  it('serializes concurrent writers across store instances without losing records', async () => {
    const other = new P3394ConversationAssociationStore({ fileFor });
    await Promise.all(Array.from({ length: 12 }, (_, i) => (i % 2 ? store : other).update('owner', ledger => {
      ledger.sessions.push({ protocolSessionId: 'session-' + i, cid: 'conversation-' + i, direction: 'inbound' });
    })));
    expect((await store.read('owner')).sessions).toHaveLength(12);
    expect((await store.read('another-owner')).sessions).toHaveLength(0);
  });
  it.each(['{torn', '{}', 'null', '{"schema_version":999}', '{"schema_version":1,"userId":"another-owner","sessions":[],"requests":[]}'])('does not reinterpret or overwrite malformed/foreign bytes: %s', async raw => {
    await fs.mkdir(path.dirname(fileFor('owner')), { recursive: true });
    await fs.writeFile(fileFor('owner'), raw);
    await expect(store.update('owner', ledger => { ledger.sessions.length = 0; })).rejects.toThrow();
    expect(await fs.readFile(fileFor('owner'), 'utf8')).toBe(raw);
  });
  it('rejects duplicate persisted task/session/host identities without damaging bytes', async () => {
    await store.update('owner', ledger => { ledger.sessions.push({ protocolSessionId: 'one', cid: 'cid', direction: 'inbound' }); });
    const before = await fs.readFile(fileFor('owner'), 'utf8');
    await expect(store.update('owner', ledger => { ledger.sessions.push({ protocolSessionId: 'one', cid: 'other', direction: 'outbound' }); })).rejects.toThrow();
    expect(await fs.readFile(fileFor('owner'), 'utf8')).toBe(before);
  });
  it('retains legacy associations without generating absent dispatch/message identities', async () => {
    await store.update('owner', ledger => {
      ledger.sessions.push({ protocolSessionId: 'legacy', cid: 'old-cid', direction: 'inbound', peerId: 'peer' });
      ledger.requests.push({ userId: 'owner', cid: 'old-cid', peerId: 'peer', protocolSessionId: 'legacy',
        protocolTaskId: 'old-task', protocolMessageId: 'old-msg', requestDigest: 'old-digest',
        expectedActorId: 'commander', state: 'unknown' });
    });
    const restarted = new P3394ConversationAssociationStore({ fileFor });
    const request = (await restarted.read('owner')).requests[0];
    expect(request.dispatchTurnId).toBeUndefined();
    expect(request.messageId).toBeUndefined();
    expect(request.state).toBe('unknown');
  });
  it('does not replay inconsistent persisted terminal events as a valid unknown task', async () => {
    await store.update('owner', ledger => {
      ledger.sessions.push({ protocolSessionId: 'session', cid: 'cid', direction: 'inbound', peerId: 'peer' });
      ledger.requests.push({ userId: 'owner', cid: 'cid', peerId: 'peer', protocolSessionId: 'session', protocolTaskId: 'task',
        protocolMessageId: 'message', requestDigest: 'digest', messageId: 'native-message', dispatchTurnId: 'native-turn',
        expectedActorId: 'commander', state: 'unknown' });
    });
    const ledger = JSON.parse(await fs.readFile(fileFor('owner'), 'utf8'));
    ledger.requests[0].events[1] = { task_id: 'task', sequence: 2, kind: 'completed' };
    const badBytes = JSON.stringify(ledger);
    await fs.writeFile(fileFor('owner'), badBytes);
    await expect(store.read('owner')).rejects.toThrow('p3394_association_store_invalid');
    await expect(store.update('owner', () => {})).rejects.toThrow();
    expect(await fs.readFile(fileFor('owner'), 'utf8')).toBe(badBytes);
  });

  it('revokes an old generation after a real file-lock wait even when uid returns unchanged', async () => {
    let generation = 1;
    const captured = generation;
    const guarded = new P3394ConversationAssociationStore({ fileFor, assertCurrent: uid => {
      expect(uid).toBe('owner'); if (generation !== captured) throw new Error('generation revoked');
    } });
    await guarded.update('owner', () => {});
    const before = await fs.readFile(fileFor('owner'), 'utf8');
    const release = await fileEditLock(fileFor('owner')).acquire();
    let changed = false;
    const pending = guarded.update('owner', () => { changed = true; });
    generation += 2; // switch away then back to the exact same uid
    release();
    await expect(pending).rejects.toThrow('generation revoked');
    expect(changed).toBe(false);
    expect(await fs.readFile(fileFor('owner'), 'utf8')).toBe(before);
  });

  it('checks generation again at actual atomic commit after the temporary bytes were written', async () => {
    let generation = 1, revokeAtCommit = false, sawTemporaryBytes = false;
    const guarded = new P3394ConversationAssociationStore({ fileFor, assertCurrent: () => {
      if (revokeAtCommit && fsSync.readdirSync(path.dirname(fileFor('owner'))).some(name => name.endsWith('.tmp'))) {
        sawTemporaryBytes = true; generation += 2;
      }
      if (generation !== 1) throw new Error('generation revoked');
    } });
    await guarded.update('owner', () => {});
    const before = await fs.readFile(fileFor('owner'), 'utf8');
    revokeAtCommit = true;
    await expect(guarded.update('owner', ledger => { ledger.sessions.push({ protocolSessionId: 'stale', cid: 'stale', direction: 'inbound' }); }))
      .rejects.toThrow('generation revoked');
    expect(sawTemporaryBytes).toBe(true);
    expect(await fs.readFile(fileFor('owner'), 'utf8')).toBe(before);
  });

});
