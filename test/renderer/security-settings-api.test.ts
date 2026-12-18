import { afterEach, describe, expect, it, vi } from 'vitest';
import { listSkills } from '../../src/renderer-next/src/api/connections';
import { securitySettings } from '../../src/renderer-next/src/api/desktopSettings';

afterEach(() => vi.unstubAllGlobals());

describe('renderer security settings contract', () => {
  it('re-checks one skill with an explicit forced scan', async () => {
    const invoke = vi.fn(async (channel: string, payload: unknown) => {
      expect(channel).toBe('skills.trust.reverify');
      expect(payload).toEqual({ skillId: 'skill-a', force: true });
      return { result: { skillId: 'skill-a', decision: 'blocked', rescanned: true } };
    });
    vi.stubGlobal('window', { cogseed: { invoke } });

    await expect(securitySettings.reverify('skill-a')).resolves.toMatchObject({ skillId: 'skill-a' });
  });

  it('keeps the resolved verdict on receipts and skills', async () => {
    const verdict = {
      key: 'blocked_overridden', rule: 'no_credential_path_read', level: 'EXTREME',
      overrideUntil: 1_900_000_000_000, loadable: true,
    };
    const invoke = vi.fn(async (channel: string) => {
      if (channel === 'skills.trust.list') {
        return { receipts: [{ skillId: 'skill-a', decision: 'blocked', securityNotable: true, verdict }] };
      }
      if (channel === 'skills.list') {
        return { skills: [{ id: 'skill-a', name: 'Skill A', source: 'marketplace', enabled: true,
          security: { status: 'risk', verdict } }] };
      }
      throw new Error('unexpected IPC ' + channel);
    });
    vi.stubGlobal('window', { cogseed: { invoke } });

    expect((await securitySettings.receipts())[0]?.verdict).toMatchObject({
      key: 'blocked_overridden', rule: 'no_credential_path_read', level: 'EXTREME',
    });
    expect((await listSkills())[0]?.security?.verdict?.key).toBe('blocked_overridden');
  });
});

describe('renderer security settings actions', () => {
  it('cancels an in-flight recheck through the host channel', async () => {
    const invoke = vi.fn(async (channel: string, payload: unknown) => {
      expect(channel).toBe('skills.trust.cancel');
      expect(payload).toEqual({ skillId: 'skill-a' });
      return { canceled: true };
    });
    vi.stubGlobal('window', { cogseed: { invoke } });
    await expect(securitySettings.cancelReverify('skill-a')).resolves.toEqual({ canceled: true });
  });

  it('returns failed verdict actions as data instead of throwing', async () => {
    const invoke = vi.fn(async (channel: string) => {
      if (channel === 'skills.security.accept') return { ok: false, error: 'severity_not_suppressible' };
      if (channel === 'skills.security.report') return { ok: false, reason: 'skill_not_found' };
      if (channel === 'skills.security.saveExport') return { ok: false };
      throw new Error('unexpected IPC ' + channel);
    });
    vi.stubGlobal('window', { cogseed: { invoke } });
    await expect(securitySettings.accept('skill-a', {
      fingerprint: 'abc12345', ruleId: 'r', file: 'SKILL.md', reason: 'why', days: 7, severity: 'high',
    })).resolves.toMatchObject({ ok: false, error: 'severity_not_suppressible' });
    await expect(securitySettings.report('skill-a')).resolves.toMatchObject({ ok: false, reason: 'skill_not_found' });
    await expect(securitySettings.saveExport({})).resolves.toMatchObject({ ok: false });
  });

  it('parses the composition report and waiver override result', async () => {
    const invoke = vi.fn(async (channel: string, payload: unknown) => {
      if (channel === 'skills.security.composition') {
        return {
          skills: [{ skillId: 'skill-a', capabilities: ['egress'] }],
          paths: [{ id: 'credential_exfil', severity: 'high', participants: ['skill-a', 'skill-b'], capabilities: ['read_credentials', 'egress'] }],
          coverage: { analyzedSkills: 2, resolvableSkills: 2, unresolvedSkills: 0, budgetLimited: false, cacheHits: 0 },
        };
      }
      if (channel === 'skills.security.grantOverride') {
        expect(payload).toEqual({ skillId: 'skill-a', reason: 'needed for audit', days: 7 });
        return { ok: true };
      }
      throw new Error('unexpected IPC ' + channel);
    });
    vi.stubGlobal('window', { cogseed: { invoke } });
    const composition = await securitySettings.composition();
    expect(composition.paths[0]?.participants).toEqual(['skill-a', 'skill-b']);
    expect(composition.coverage.analyzedSkills).toBe(2);
    await expect(securitySettings.grantOverride('skill-a', 'needed for audit', 7)).resolves.toMatchObject({ ok: true });
  });

  it('keeps the richer skill security state needed by the catalog', async () => {
    const invoke = vi.fn(async (channel: string) => {
      expect(channel).toBe('skills.list');
      return { skills: [{ id: 'skill-a', name: 'Skill A', source: 'marketplace', enabled: true,
        security: { status: 'withheld', reason: 'blocked_by_findings',
          verdict: { key: 'blocked', rule: 'no_credential_path_read', level: 'EXTREME', loadable: false },
          scannedAt: '2026-12-15T00:00:00.000Z', securityScore: 20, findingCount: 2, rulesDegraded: true,
          scanner: 'deep', rulesetVersion: '1.2.0' } }] };
    });
    vi.stubGlobal('window', { cogseed: { invoke } });
    const [skill] = await listSkills();
    expect(skill?.security).toMatchObject({
      status: 'withheld', reason: 'blocked_by_findings', securityScore: 20, rulesDegraded: true,
    });
    expect(skill?.security?.verdict?.key).toBe('blocked');
  });
});
