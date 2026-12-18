import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
let priorKey: string | undefined;
let file: string;
let store: typeof import('../../../src/main/model/core-agent/session-store');
const uid = 'a1-runner-user'; const sid = 'gconv-a1-runner';
const retained = [{ toolUseId: 'real-sdk-call', toolName: 'dispatch_to', turnId: 3, result: { content: 'actual retained host result' } }];
beforeEach(async () => {
  vi.resetModules(); priorKey = process.env.ANTHROPIC_API_KEY; process.env.ANTHROPIC_API_KEY = 'sk-ant-test-placeholder';
  const users = await import('../../../src/main/features/users'); users.activateUser(uid);
  store = await import('../../../src/main/model/core-agent/session-store'); file = store.resolveSessionPath(uid, sid);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, [ { role: 'user', turnId: 3, content: [{ type: 'text', text: 'request' }] },
    { role: 'assistant', turnId: 3, content: [{ type: 'tool_use', id: 'real-sdk-call', name: 'dispatch_to', input: { to: 'child' } }] } ].map(r => JSON.stringify(r)).join('\n') + '\n');
});
afterEach(() => { if (priorKey === undefined) delete process.env.ANTHROPIC_API_KEY; else process.env.ANTHROPIC_API_KEY = priorKey; store._evictAll(); fs.rmSync(file, { force: true }); fs.rmSync(`${file}.context.json`, { force: true }); });
describe('A1 model runner generic retained session options', () => {
  it('buildRunner passes prevalidated entries into initial real PersistentSession and keeps receipt', async () => {
    const { buildRunner } = await import('../../../src/main/model/core-agent/runner');
    await buildRunner({ userId: uid, sessionId: sid, retainedToolResults: retained, disableTools: true } as any);
    const session = await store.getSession(sid);
    expect(session.getRetainedToolResultReconciliationReceipt()).toMatchObject({ applied: 1, alreadyPresent: 0 });
    expect(fs.readFileSync(file, 'utf8')).toContain('actual retained host result'); expect(fs.readFileSync(file, 'utf8')).not.toContain('[interrupted:');
  });
  it('captures strict session selection and entries before runner awaits; later mutable params cannot bypass persistence', async () => {
    const { buildRunner } = await import('../../../src/main/model/core-agent/runner');
    const options: any = { userId: uid, sessionId: sid, retainedToolResults: structuredClone(retained), disableTools: true };
    const build = buildRunner(options);
    options.ephemeralSession = true; options.sessionId = 'gconv-wrong-late'; options.retainedToolResults[0].result.content = 'wrong-late-result';
    await build;
    expect((await store.getSession(sid)).getRetainedToolResultReconciliationReceipt()).toMatchObject({ applied: 1 });
    expect(fs.readFileSync(file, 'utf8')).toContain('actual retained host result');
  });
  it.each(['cached', 'wrong-account', 'missing-user', 'ephemeral', 'reception'])('propagates failclosed %s instead of ignoring options/default heal', async shape => {
    const { buildRunner } = await import('../../../src/main/model/core-agent/runner');
    const options: any = { userId: uid, sessionId: sid, retainedToolResults: retained, disableTools: true };
    if (shape === 'cached') await store.getSession(sid);
    if (shape === 'wrong-account') options.userId = 'wrong-account';
    if (shape === 'missing-user') delete options.userId;
    if (shape === 'ephemeral') options.ephemeralSession = true;
    if (shape === 'reception') options.receptionScope = {};
    const before = fs.readFileSync(file, 'utf8');
    await expect(buildRunner(options)).rejects.toThrow(/retained|account|loaded|cached/i); expect(fs.readFileSync(file, 'utf8')).toBe(before);
  });
});
