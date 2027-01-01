import { afterEach, describe, expect, it, vi } from 'vitest';
import { readBotCollaborators } from '../../src/renderer-next/src/api/botWorkspaces';

describe('assistant navigation and collaborator scope', () => {
  afterEach(() => vi.unstubAllGlobals());

  const candidate = {
    agentId: 'reviewer', name: 'Reviewer', kind: 'native', selectable: true, reasons: [],
    capability: { connection: 'not_required', permission: 'granted' },
  };

  it.each([
    { ownerAgentId: 'other', spaceId: 'finance' },
    { ownerAgentId: 'owner', spaceId: 'research' },
    { ownerAgentId: 'owner', spaceId: null },
    { spaceId: 'finance' },
  ])('rejects selectable members from a mismatched reply %j', async reply => {
    const invoke = vi.fn(async () => ({ ...reply, candidates: [candidate] }));
    vi.stubGlobal('window', { cogseed: { invoke } });
    await expect(readBotCollaborators('owner', 'finance')).rejects.toThrow('collaboration scope mismatch');
    expect(invoke).toHaveBeenCalledExactlyOnceWith('personal_bot.collaboration_availability', {
      ownerAgentId: 'owner', spaceId: 'finance',
    });
  });

  it('keeps the host restriction when switching from an allowed space to the default scope', async () => {
    const denied = {
      ...candidate, selectable: false, reasons: ['outside_space'], action: 'manage_space',
      capability: { connection: 'not_required', permission: 'denied' },
    };
    const invoke = vi.fn()
      .mockResolvedValueOnce({ ownerAgentId: 'owner', spaceId: 'finance', candidates: [candidate] })
      .mockResolvedValueOnce({ ownerAgentId: 'owner', spaceId: null, candidates: [denied] });
    vi.stubGlobal('window', { cogseed: { invoke } });
    await expect(readBotCollaborators('owner', 'finance')).resolves.toEqual([candidate]);
    await expect(readBotCollaborators('owner', null)).resolves.toEqual([denied]);
    expect(invoke).toHaveBeenLastCalledWith('personal_bot.collaboration_availability', { ownerAgentId: 'owner' });
  });
});
