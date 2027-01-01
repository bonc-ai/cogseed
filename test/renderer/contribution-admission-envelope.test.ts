import { afterEach, describe, expect, it, vi } from 'vitest';
import { completeContribution } from '../../src/renderer-next/src/api/contribution';

afterEach(() => vi.unstubAllGlobals());

describe('contribution completion IPC envelope', () => {
  it('accepts the real main-process pass projection whose admission reason is null', async () => {
    // 2026-12-25 real Hub run: renderableAdmission() always emits `reason`,
    // with null when admission passes. Rejecting that caused the UI to show
    // "contribution.complete returned an invalid envelope" after the backend
    // had already produced the preview.
    const invoke = vi.fn(async (channel: string) => {
      expect(channel).toBe('contribution.complete');
      return {
        ok: true,
        admission: {
          outcome: 'pass', reason: null, issues: [],
          components: { ruleset: 'v1', sentry: 'ok', declaration: 'ok', ontologyVersion: '1' },
          scan: null, declaration: null,
        },
        completion: { present: { name: 'My Custom Skill', version: '1.0.0' }, missing: [], conflicts: [] },
        preview: {
          files: [{ path: 'SKILL.md', size: 123, sha256: 'a'.repeat(64) }],
          totalBytes: 123, digest: 'f'.repeat(64), limits: { ok: true },
        },
      };
    });
    vi.stubGlobal('window', { cogseed: { invoke } });

    const result = await completeContribution('token-1', {
      version: '1.0.0',
      security_declaration: {
        network_access: 'none', network_allowlist: '',
        file_access: 'none', command_access: 'none', external_tools: '',
        sensitive_data: 'none',
      },
    });

    expect(invoke).toHaveBeenCalledTimes(1);
    expect(result.admission?.outcome).toBe('pass');
    expect(result.admission?.reason).toBeUndefined();
    expect(result.preview?.files).toHaveLength(1);
  });
});
