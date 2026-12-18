import { describe, it, expect, beforeEach } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import vm from 'node:vm';

const source = readFileSync(resolve(__dirname, '../../src/renderer/modules/assistant-management.js'), 'utf8');

interface Calls { invoke: Array<{ channel: string; payload: any }>; reloaded: number; prepared: any[] }

function harness(options: { result: any; throwOnInvoke?: boolean; current?: string | null }) {
  const calls: Calls = { invoke: [], reloaded: 0, prepared: [] };
  const sandbox: Record<string, any> = {
    cogseed: {
      async invoke(channel: string, payload: any) {
        calls.invoke.push({ channel, payload });
        if (options.throwOnInvoke) throw new Error('bridge down');
        return options.result;
      },
    },
    async loadPersonalBotDirectory() { calls.reloaded += 1; },
    getNewTaskAssistant: () => (options.current ? { agent_id: options.current } : null),
    prepareTaskConversation: (...args: any[]) => { calls.prepared.push(args); return true; },
  };
  sandbox.window = sandbox;
  sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(source, sandbox, { filename: 'assistant-management.js' });
  return { api: sandbox.window.assistantManagement, calls };
}

describe('DS-02 助手常用管理（导航投影）', () => {
  it('hides only after the persisted write succeeds and falls back to default for the current assistant', async () => {
    const { api, calls } = harness({ result: { ok: true, hidden: true }, current: 'bot-a' });
    await expect(api.setHidden('bot-a', true)).resolves.toBe(true);
    expect(calls.invoke).toEqual([{ channel: 'personal_bot.set_shelf_visibility', payload: { agentId: 'bot-a', hidden: true } }]);
    expect(calls.reloaded).toBe(1);
    expect(calls.prepared).toEqual([[null, null]]);
  });

  it('keeps the old state on failure and allows a retry (no success, no reload, no default switch)', async () => {
    const failing = harness({ result: { ok: false, error: 'locked' }, current: 'bot-a' });
    await expect(failing.api.setHidden('bot-a', true)).resolves.toBe(false);
    expect(failing.calls.reloaded).toBe(0);
    expect(failing.calls.prepared).toEqual([]);
    const throwing = harness({ result: null, throwOnInvoke: true });
    await expect(throwing.api.setHidden('bot-a', true)).resolves.toBe(false);
    expect(throwing.calls.reloaded).toBe(0);
  });

  it('does not switch the draft when another assistant is current', async () => {
    const { api, calls } = harness({ result: { ok: true, hidden: true }, current: 'bot-b' });
    await expect(api.setHidden('bot-a', true)).resolves.toBe(true);
    expect(calls.prepared).toEqual([]);
  });

  it('explicit add goes through the owning add_to_shelf and clears hidden there', async () => {
    const { api, calls } = harness({ result: { ok: true, bot: { agent_id: 'bot-a' } } });
    await expect(api.addToShelf('bot-a')).resolves.toBe(true);
    expect(calls.invoke).toEqual([{ channel: 'personal_bot.add_to_shelf', payload: { agentId: 'bot-a' } }]);
    expect(calls.reloaded).toBe(1);
    const failing = harness({ result: { ok: false } });
    await expect(failing.api.addToShelf('bot-a')).resolves.toBe(false);
    expect(failing.calls.reloaded).toBe(0);
  });

  it('rejects malformed identities and flags without touching the bridge', async () => {
    const { api, calls } = harness({ result: { ok: true } });
    await expect(api.setHidden('', true)).resolves.toBe(false);
    await expect(api.setHidden('bot-a', 'true')).resolves.toBe(false);
    await expect(api.addToShelf(null)).resolves.toBe(false);
    expect(calls.invoke).toEqual([]);
  });
});
