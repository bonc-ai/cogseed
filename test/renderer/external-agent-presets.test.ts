import { afterEach, describe, expect, it, vi } from 'vitest';
import { readExternalAgents, startExternalAgent } from '../../src/renderer-next/src/api/externalAgents';
import { buildExternalAgentCards, EXTERNAL_AGENT_CLI_TYPES, externalAgentDefaultName } from '../../src/renderer-next/src/components/externalAgentPresets';

const entry = (type: string, available: boolean, version?: string) => ({ type, available, version });

describe('external CLI six-type preset contract', () => {
  it('keeps the classic order and all six cards even when a CLI is absent', () => {
    expect(EXTERNAL_AGENT_CLI_TYPES).toEqual(['claude', 'codex', 'openclaw', 'opencode', 'hermes', 'workbuddy']);
    const cards = buildExternalAgentCards({ entries: [entry('workbuddy', true, '2.0'), entry('codex', true, '1.0')], gateways: [], peers: [] });
    expect(cards.map(card => card.type)).toEqual([...EXTERNAL_AGENT_CLI_TYPES]);
    expect(cards.find(card => card.type === 'codex')).toMatchObject({ available: true, version: '1.0', boundNames: [] });
    expect(cards.find(card => card.type === 'claude')).toMatchObject({ available: false, version: null, boundNames: [] });
  });

  it('marks bound CLIs read-only and passes classic default names for projection', () => {
    const cards = buildExternalAgentCards({ entries: [entry('codex', true)], gateways: [], peers: [], bound: { codex: ['Codex'] } });
    expect(cards.find(card => card.type === 'codex')?.boundNames).toEqual(['Codex']);
    expect(externalAgentDefaultName('claude')).toBe('ClaudeCode');
    expect(externalAgentDefaultName('codex')).toBe('Codex');
    expect(externalAgentDefaultName('workbuddy')).toBe('WorkBuddy');
    expect(externalAgentDefaultName('unknown')).toBe('unknown');
  });
});


afterEach(() => vi.unstubAllGlobals());

describe('external agent gateway alias and binding contract', () => {
  it('passes the classic default alias to p3394.external.start', async () => {
    const calls: unknown[] = [];
    vi.stubGlobal('window', { cogseed: { invoke: async (channel: string, payload: unknown) => {
      calls.push([channel, payload]);
      return { ok: true, gateway: { cli: 'codex', agent_id: 'codex', running: true } };
    } } });
    await startExternalAgent('codex', externalAgentDefaultName('codex'));
    expect(calls).toEqual([['p3394.external.start', { cli: 'codex', alias: 'Codex' }]]);
  });

  it('keeps the main-side bound map when reading the external snapshot', async () => {
    vi.stubGlobal('window', { cogseed: { invoke: async () => ({ ok: true, entries: [{ type: 'codex', available: true }], gateways: [], peers: [], bound: { codex: ['Codex'] } }) } });
    const snapshot = await readExternalAgents(true);
    expect(snapshot.bound).toEqual({ codex: ['Codex'] });
  });
});
