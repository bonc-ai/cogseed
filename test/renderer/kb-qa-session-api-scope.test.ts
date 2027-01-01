import { describe, it, expect, vi, beforeEach } from 'vitest';
import { createElement } from '../../src/renderer-next/node_modules/react';
import { renderToStaticMarkup } from '../../src/renderer-next/node_modules/react-dom/server';
import { KnowledgeQaPanel } from '../../src/renderer-next/src/components/KnowledgeQaPanel';
import type { KbAccountGeneration } from '../../src/renderer-next/src/api/kbCommon';

const calls: Array<Record<string, unknown>> = [];
vi.mock('../../src/renderer-next/src/api/bridge', () => ({
  invokeContract: vi.fn(async (_contract: unknown, payload: Record<string, unknown>) => {
    calls.push(payload);
    if (_contract && typeof _contract === 'object' && 'channel' in _contract) {
      const channel = (_contract as { channel: string }).channel;
      if (channel === 'kbqa.sessions.list') return { sessions: [] };
      if (channel === 'kbqa.sessions.get') return { session: null };
      if (channel === 'kbqa.sessions.appendExchange') return { session: null };
      if (channel === 'kbqa.sessions.create') return { session: null };
    }
    return {};
  }),
}));

import { appendKbQaExchange, createKbQaSession, getKbQaSession, listKbQaSessions } from '../../src/renderer-next/src/api/kbQaSessions';

const workspace = { kind: 'workspace' as const, spaceId: 'space-a', dir: '' };
const personal = { kind: 'personal' as const, spaceId: null, dir: 'notes' };

beforeEach(() => { calls.length = 0; });

describe('KB QA session API scope', () => {
  it('remembers the listed library scope and sends it on mutations without an explicit scope', async () => {
    await listKbQaSessions(workspace);
    await getKbQaSession('session-1');
    await appendKbQaExchange('session-1', { question: 'q', answer: 'a' });
    expect(calls.map(call => call.scope)).toEqual([
      { kind: 'workspace', spaceId: 'space-a', dir: null },
      { kind: 'workspace', spaceId: 'space-a', dir: null },
      { kind: 'workspace', spaceId: 'space-a', dir: null },
    ]);
  });

  it('allows an explicit scope to override the active scope', async () => {
    await listKbQaSessions(workspace);
    await getKbQaSession('session-1', personal);
    await createKbQaSession(personal, 'Personal');
    expect(calls.map(call => call.scope)).toEqual([
      { kind: 'workspace', spaceId: 'space-a', dir: null },
      { kind: 'personal', spaceId: null, dir: 'notes' },
      { kind: 'personal', spaceId: null, dir: 'notes' },
    ]);
  });

});


const generation: KbAccountGeneration = { current: 1 };
const uiT = (key: string, fallback?: string) => fallback || key;
const panelProps = {
  t: uiT, accountGeneration: generation, accountKey: 'account-a',
  onSource: () => {}, checkSource: async () => 'ready' as const,
};

describe('KB QA panel scope rendering', () => {
  beforeEach(() => { calls.length = 0; });

  it('renders session summaries only through the panel seam', () => {
    const workspace = { kind: 'workspace' as const, spaceId: 'space-a', dir: '' };
    const markup = renderToStaticMarkup(createElement(KnowledgeQaPanel, { ...panelProps, scope: workspace }));
    expect(markup).toContain('data-kb-qa-sessions');
    expect(markup).toContain('正在读取问答历史…');
  });
});
