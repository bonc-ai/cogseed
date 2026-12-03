import { describe, expect, it } from 'vitest';
import { composeDshOverlay, splitPatchRows } from '../../../../src/main/features/local_agents/dsh_route_overlay';

// Shape mirrors a real `$DSH_HOME/profiles/desktop/cordis.patch.yml`: desktop
// UI rows, the model route the GUI actually uses (an internal OpenAI-compatible
// gateway keyed by `apiKeyEnv`), a top-level `insert:` block of MCP servers
// (whose own `- id:` entries are indented and must NOT be read as rows), and an
// agent-default-model selection.
const DESKTOP_PATCH = `# Your patch layer for this dsh profile
- id: ui-chat
  name: "@deepseek-ai/dsh-client-ui-chat"
  config:
    transcriptView: standard
- id: llm-deepseek
  name: "@deepseek-ai/dsh-llm-deepseek-api-key"
  config:
    baseURL: http://10.1.12.1:3103
    apiKeyEnv: DEEPSEEK_API_KEY
    models:
      - id: deepseek-v4-pro
        name: DeepSeek-V4-Pro
- id: llm-pi-ai
  name: "@deepseek-ai/dsh-llm-pi-ai"
  config:
    providers:
      deepseek-vip:
        baseURL: http://10.1.12.1:3103/v1
        apiKeyEnv: DEEPSEEK_VIP_API_KEY
        models:
          - id: deepseek-v4.1-flash
            reasoningEfforts:
              off:
              low: low
- id: agent-default-model
  name: "@deepseek-ai/dsh-agent-default-model"
  config:
    provider: deepseek-vip
    model: deepseek-v4.1-flash
    reasoningEffort: max
- insert:
    - id: mcp-agent-mail
      name: "@deepseek-ai/dsh-mcp-client"
      config:
        transport: streamable-http
`;

describe('local_agents/dsh_route_overlay › splitPatchRows', () => {
  it('keeps only top-level `- id:` blocks and preserves their text', () => {
    const rows = splitPatchRows(DESKTOP_PATCH);
    expect([...rows.keys()]).toEqual(['ui-chat', 'llm-deepseek', 'llm-pi-ai', 'agent-default-model']);
    expect(rows.get('agent-default-model')).toContain('provider: deepseek-vip');
    expect(rows.get('llm-pi-ai')).toContain('DEEPSEEK_VIP_API_KEY');
    // Indented rows inside `- insert:` are not rows of their own.
    expect(rows.has('mcp-agent-mail')).toBe(false);
  });

  it('ignores a trailing row that never got an id', () => {
    expect(splitPatchRows('# only comments\n').size).toBe(0);
  });
});

describe('local_agents/dsh_route_overlay › composeDshOverlay', () => {
  it('always restores the credential store the headless bundle disables', () => {
    const out = composeDshOverlay(null);
    expect(out.reason).toBe('no_desktop_patch');
    expect(out.inheritedRows).toEqual([]);
    for (const id of ['credentials', 'authorization', 'deepseek-account']) {
      expect(out.yaml).toContain(`- id: ${id}\n  disabled: false`);
    }
  });

  it('re-applies the GUI model route so headless stops using the base API-key route', () => {
    const out = composeDshOverlay(DESKTOP_PATCH);
    expect(out.reason).toBeUndefined();
    expect(out.inheritedRows).toEqual(['llm-deepseek', 'llm-pi-ai', 'agent-default-model']);
    expect(out.yaml).toContain('provider: deepseek-vip');
    expect(out.yaml).toContain('baseURL: http://10.1.12.1:3103/v1');
    // Desktop-only surfaces must never leak into a headless composition.
    expect(out.yaml).not.toContain('ui-chat');
    expect(out.yaml).not.toContain('mcp-agent-mail');
  });

  it('treats apiKeyEnv as a reference, not a secret', () => {
    const out = composeDshOverlay(DESKTOP_PATCH);
    expect(out.yaml).toContain('apiKeyEnv: DEEPSEEK_VIP_API_KEY');
  });

  it('refuses to inherit a row carrying a literal secret', () => {
    const withLiteral = DESKTOP_PATCH.replace(
      '        apiKeyEnv: DEEPSEEK_VIP_API_KEY',
      '        apiKeyEnv: DEEPSEEK_VIP_API_KEY\n        apiKey: "sk-literal-value"',
    );
    const out = composeDshOverlay(withLiteral);
    expect(out.reason).toBe('literal_secret_refused');
    expect(out.inheritedRows).toEqual([]);
    expect(out.yaml).not.toContain('sk-literal-value');
    // The credential rows still ship; the run degrades instead of failing hard.
    expect(out.yaml).toContain('- id: credentials');
  });

  it('reports no_route_rows when the GUI profile has no model route at all', () => {
    const out = composeDshOverlay('- id: ui-theme\n  config:\n    preference: light\n');
    expect(out.reason).toBe('no_route_rows');
    expect(out.inheritedRows).toEqual([]);
    expect(out.yaml).not.toContain('ui-theme');
  });
});
