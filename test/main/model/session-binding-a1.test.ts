import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';

const account = vi.hoisted(() => ({ uid: 'a1-user' }));
vi.mock('../../../src/main/features/users', async importOriginal => ({
  ...await importOriginal<typeof import('../../../src/main/features/users')>(),
  getActiveUserId: () => account.uid,
}));
import * as store from '../../../src/main/model/core-agent/session-store';
import { PersistentSession } from '../../../src/core-agent/src/agent/persistent-session';

const sid = 'gconv-a1-parent';
const identity = { sessionId: sid, toolUseId: 'provider-call-parent', toolName: 'dispatch_to', turnId: 7 };
const retained = [{ toolUseId: identity.toolUseId, toolName: identity.toolName, turnId: 7,
  result: { content: 'host-prevalidated result' } }];
let file: string;
let dir: string;
function write(rows: unknown[]) { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, rows.map(r => JSON.stringify(r)).join('\n') + '\n'); }
function call(turnId: number | undefined = 7, name = 'dispatch_to') {
  return { role: 'assistant', ...(turnId !== undefined ? { turnId } : {}), content: [{ type: 'tool_use', id: identity.toolUseId, name, input: { to: 'child' } }] };
}
const bytes = () => [file, `${file}.context.json`].map(p => fs.existsSync(p) ? fs.readFileSync(p, 'utf8') : null);
beforeEach(() => {
  account.uid = 'a1-user'; store._evictAll(); file = store.resolveSessionPath(account.uid, sid);
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'a1-sidecar-'));
  write([{ role: 'user', turnId: 7, content: [{ type: 'text', text: 'actual user' }] }, call()]);
  fs.writeFileSync(`${file}.context.json`, '{"intentionally":"not needed for raw identity"}');
});
afterEach(() => { store._evictAll(); fs.rmSync(path.dirname(file), { recursive: true, force: true }); fs.rmSync(dir, { recursive: true, force: true }); });

describe('A1 read-only canonical parent verification', () => {
  it('verifies tagged real call without constructing/healing or touching the sidecar', () => {
    const before = bytes(); const spy = vi.spyOn(PersistentSession.prototype, 'getSessionId');
    expect(() => store.verifyStoredToolInvocation(account.uid, identity)).not.toThrow();
    expect(bytes()).toEqual(before); expect(spy).not.toHaveBeenCalled(); spy.mockRestore();
  });
  it.each(['missing', 'wrong-name', 'wrong-turn', 'same-turn-duplicate', 'untagged', 'malformed-json', 'cluster-duplicate'])('fails closed with unchanged files: %s', shape => {
    if (shape === 'missing') write([{ role: 'user', content: [] }]);
    if (shape === 'wrong-name') write([call(7, 'hand_off_to')]);
    if (shape === 'wrong-turn') write([call(8)]);
    if (shape === 'same-turn-duplicate') write([call(), call()]);
    if (shape === 'untagged') { const row = call(); delete row.turnId; write([row, call(8)]); }
    if (shape === 'malformed-json') fs.appendFileSync(file, '{broken\n');
    if (shape === 'cluster-duplicate') { const row = call(); row.content.push({ type: 'tool_use', id: 'other', name: 'read', input: { to: 'x' } }, { type: 'tool_use', id: 'other', name: 'read', input: { to: 'y' } }); write([row]); }
    const before = bytes(); expect(() => store.verifyStoredToolInvocation(account.uid, identity)).toThrow(); expect(bytes()).toEqual(before);
  });
  it('distinguishes the same provider id in different explicitly tagged turns', () => {
    write([call(6), call(7)]); expect(() => store.verifyStoredToolInvocation(account.uid, identity)).not.toThrow();
  });
  it('keeps strict session paths inside the captured user ceiling, including symlinked transcripts/sidecars', async () => {
    const outside = path.join(dir, 'outside.jsonl'); fs.copyFileSync(file, outside);
    fs.unlinkSync(file); fs.symlinkSync(outside, file);
    expect(() => store.verifyStoredToolInvocation(account.uid, identity)).toThrow(/path|ceiling|sandbox/);
    await expect(store.getSession(sid, { userId: account.uid, retainedToolResults: [] })).rejects.toThrow(/path|ceiling|sandbox/);
    fs.unlinkSync(file); fs.copyFileSync(outside, file);
    const sidecar = `${file}.context.json`; fs.unlinkSync(sidecar); fs.writeFileSync(path.join(dir, 'outside-context'), '{}'); fs.symlinkSync(path.join(dir, 'outside-context'), sidecar);
    // Raw verification only needs JSONL and must not consult/heal a sidecar.
    expect(() => store.verifyStoredToolInvocation(account.uid, identity)).not.toThrow();
    await expect(store.getSession(sid, { userId: account.uid, retainedToolResults: [] })).rejects.toThrow(/path|ceiling|sandbox/);
  });
  it('rejects missing durable file and invalid path/account without creating files', () => {
    fs.unlinkSync(file);
    expect(() => store.verifyStoredToolInvocation(account.uid, identity)).toThrow();
    expect(() => store.verifyStoredToolInvocation('other-account', identity)).toThrow(/account/);
    for (const sessionId of ['gconv-../../escape', 'gconv-foo/bar', 'gconv-foo\\bar', 'unrecognised']) {
      expect(() => store.verifyStoredToolInvocation(account.uid, { ...identity, sessionId })).toThrow();
    }
    expect(fs.existsSync(file)).toBe(false);
  });
});

describe('A1 generic initial-load retained results', () => {
  function validContext() { fs.unlinkSync(`${file}.context.json`); }
  it('passes retained results to the real INITIAL constructor before default heal; returns disk receipt', async () => {
    validContext(); const session = await store.getSession(sid, { userId: account.uid, retainedToolResults: retained });
    expect(session.getRetainedToolResultReconciliationReceipt()).toMatchObject({ applied: 1, alreadyPresent: 0, transcriptSha256: expect.stringMatching(/^[a-f0-9]{64}$/) });
    const raw = fs.readFileSync(file, 'utf8'); expect(raw).toContain('host-prevalidated result'); expect(raw).not.toContain('[interrupted:');
  });
  it('rejects a cached session (even empty retained options), without healing or rewriting its trimmed view', async () => {
    validContext(); await store.getSession(sid); const before = bytes();
    await expect(store.getSession(sid, { userId: account.uid, retainedToolResults: [] })).rejects.toThrow(/cached|loaded/);
    expect(bytes()).toEqual(before);
  });
  it('rejects concurrent strict load while first load owns the initial constructor', async () => {
    validContext(); const first = store.getSession(sid, { userId: account.uid, retainedToolResults: retained });
    await expect(store.getSession(sid, { userId: account.uid, retainedToolResults: retained })).rejects.toThrow(/loading|loaded|cached/);
    await first;
  });
  it('propagates constructor validation errors and does not cache failed construction', async () => {
    validContext(); const before = bytes();
    await expect(store.getSession(sid, { userId: account.uid, retainedToolResults: [{ ...retained[0], toolName: 'wrong' }] })).rejects.toThrow();
    expect(store._cacheSize()).toBe(0); expect(bytes()).toEqual(before);
    expect((await store.getSession(sid, { userId: account.uid, retainedToolResults: retained })).getRetainedToolResultReconciliationReceipt()?.applied).toBe(1);
  });
  it('rejects wrong active account before loading and account change across constructor await', async () => {
    validContext(); const before = bytes();
    await expect(store.getSession(sid, { userId: 'wrong-user', retainedToolResults: retained })).rejects.toThrow(/account/);
    const first = store.getSession(sid, { userId: account.uid, retainedToolResults: retained }); account.uid = 'switched-user';
    await expect(first).rejects.toThrow(/account/); expect(bytes()).toEqual(before); expect(store._cacheSize()).toBe(0);
  });
  it('rejects malformed strict options even on cached sessions; missing strict file is never created', async () => {
    validContext(); const before = bytes();
    for (const options of [{ retainedToolResults: retained }, { userId: account.uid, retainedToolResults: null }, { userId: account.uid, retainedToolResults: [], unknown: 1 }]) {
      await expect(store.getSession(sid, options as any)).rejects.toThrow();
    }
    expect(bytes()).toEqual(before); fs.unlinkSync(file);
    await expect(store.getSession(sid, { userId: account.uid, retainedToolResults: [] })).rejects.toThrow(); expect(fs.existsSync(file)).toBe(false);
  });
  it('keeps default orphan repair and cached reuse when options are absent', async () => {
    validContext(); const session = await store.getSession(sid); expect(await store.getSession(sid)).toBe(session);
    expect(fs.readFileSync(file, 'utf8')).toContain('[interrupted:');
  });
});
