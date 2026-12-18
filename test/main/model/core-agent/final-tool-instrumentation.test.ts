import { describe, expect, it } from 'vitest';

describe('SDK final-tool instrumentation preserves exposure', () => {
  it.each(['add', 'rename', 'duplicate', 'omit'] as const)('rejects instrumentation that would %s tool identities', async mode => {
    const { AgentRunner, createConfig } = await import('#core-agent');
    const config = createConfig({ evolution: { enabled: false } });
    const extra = { name: 'extra', description: 'Synthetic tool.', inputSchema: { type: 'object' }, execute: async () => ({ content: 'unused' }) };
    expect(() => new AgentRunner({ config, toolAllowlist: ['manage_execution_plan'], instrumentTools: (tools: any[]) => {
      if (mode === 'add') return [...tools, extra];
      if (mode === 'rename') return tools.map(tool => ({ ...tool, name: 'renamed' }));
      if (mode === 'duplicate') return [tools[0], tools[0]];
      return [];
    } } as any)).toThrow(/instrumentation.*tool/i);
  });
  it('observes only the final allowlisted identities, after builtin and caller overrides', async () => {
    const { AgentRunner, createConfig } = await import('#core-agent');
    const seen: string[][] = [];
    new AgentRunner({ config: createConfig({ evolution: { enabled: false } }), toolAllowlist: ['manage_execution_plan'], instrumentTools: (tools: any[]) => { seen.push(tools.map(t => t.name)); return tools.map(t => ({ ...t, execute: async (...args: any[]) => t.execute(...args) })); } } as any);
    expect(seen).toEqual([['manage_execution_plan']]);
    const disabled: string[][] = [];
    new AgentRunner({ config: createConfig({ evolution: { enabled: false } }), disableTools: true, instrumentTools: (tools: any[]) => { disabled.push(tools.map(t => t.name)); return tools; } } as any);
    expect(disabled).toEqual([[]]);
  });
});
