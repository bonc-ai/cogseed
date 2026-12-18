import { vi } from 'vitest';

// The desktop host disables skill_manage. Exercise its retained SDK adapters
// only in compatibility tests, with the real guards, store and metadata owner.
export function useSdkEvolutionFixture(skillsDir: string) {
  vi.doMock('#core-agent', async importOriginal => {
    const sdk = await importOriginal<typeof import('#core-agent')>();
    return {
      ...sdk,
      createConfig(input: Parameters<typeof sdk.createConfig>[0]) {
        return sdk.createConfig({ ...input, evolution: { ...input?.evolution, enabled: true, skillsDir } });
      },
    };
  });
}
