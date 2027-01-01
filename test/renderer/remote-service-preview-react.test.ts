import { describe, expect, it } from 'vitest';
import { remoteServiceErrorKey, servicePreviewMatches } from '../../src/renderer-next/src/components/remoteServicePreview';

const pairing = { remoteNodeId: 'node-1', peerAccountId: 'acct-1', peerBotId: 'bot-1',
  applicationId: 'app-1', publicKey: 'pub-key' };
const grant = { pinId: 'pin-1', targetBotId: 'target-1', capability: 'workspace.summary.read.v1' as const,
  workspace: '/synthetic/ws', expiresAt: '2030-01-01T00:00:00Z' };

describe('service pairing and authorization preview invalidation', () => {
  it('accepts only a preview that matches every selected field and endpoint', () => {
    const pairPreview: any = { ...pairing, endpoint: 'https://peer.example', publicKeyFingerprint: 'fp', snapshot: 's1' };
    expect(servicePreviewMatches(pairPreview, pairing, { endpoint: 'https://peer.example' }, undefined, '/sync')).toBe(true);
    expect(servicePreviewMatches({ ...pairPreview, endpoint: 'https://other.example' }, pairing,
      { endpoint: 'https://peer.example' }, undefined, '/sync')).toBe(false);
    expect(servicePreviewMatches({ ...pairPreview, peerBotId: 'bot-2' }, pairing,
      { endpoint: 'https://peer.example' }, undefined, '/sync')).toBe(false);
  });

  it('requires the grant preview to belong to the chosen pin caller and workspace', () => {
    const grantPreview: any = { ...grant, callerAccountId: 'acct-1', callerBotId: 'bot-1', targetName: 'Target',
      workspaceRoot: '/synthetic/ws', scopeDigest: 'd1', snapshot: 'g1' };
    const pin = { accountId: 'acct-1', botId: 'bot-1' };
    expect(servicePreviewMatches(grantPreview, grant, { endpoint: '/x' }, pin, '/synthetic/ws')).toBe(true);
    expect(servicePreviewMatches(grantPreview, grant, { endpoint: '/x' }, { ...pin, botId: 'bot-2' }, '/synthetic/ws')).toBe(false);
    expect(servicePreviewMatches(grantPreview, grant, { endpoint: '/x' }, pin, '/synthetic/other')).toBe(false);
    expect(servicePreviewMatches({ ...grantPreview, expiresAt: '2031-01-01T00:00:00Z' }, grant,
      { endpoint: '/x' }, pin, '/synthetic/ws')).toBe(false);
  });

  it('keeps stale preview and account/workspace failures distinct for the dialog', () => {
    expect(remoteServiceErrorKey(new Error('service_execution_preview_changed'))).toBe('stale');
    expect(remoteServiceErrorKey(new Error('service_snapshot_conflict'))).toBe('stale');
    expect(remoteServiceErrorKey(new Error('service_account_required'))).toBe('account_required');
    expect(remoteServiceErrorKey(new Error('contact_required'))).toBe('contact_required');
    expect(remoteServiceErrorKey(new Error('workspace_invalid'))).toBe('workspace_error');
    expect(remoteServiceErrorKey(new Error('target_bot_invalid'))).toBe('target_error');
    expect(remoteServiceErrorKey(new Error('something_else'))).toBe('failed');
  });
});
