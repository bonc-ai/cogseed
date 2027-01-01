import { describe, it, expect, vi, beforeEach } from 'vitest';
import { createElement } from '../../src/renderer-next/node_modules/react';
import { renderToStaticMarkup } from '../../src/renderer-next/node_modules/react-dom/server';
import { askAgentLibrary, listKbQaModels, type KbQaAttachment } from '../../src/renderer-next/src/api/kbQaAgent';
import { KnowledgeQaModelPicker } from '../../src/renderer-next/src/components/KnowledgeQaModelPicker';
import { KnowledgeQaPanel } from '../../src/renderer-next/src/components/KnowledgeQaPanel';
import type { KbAccountGeneration } from '../../src/renderer-next/src/api/kbCommon';

const personal = { kind: 'personal' as const, spaceId: null, dir: 'notes' };
const events: any[] = [];
let cancel: (() => void) | null = null;

function bridge() {
  (globalThis as any).window = {
    cogseed: {
      invoke: vi.fn(async (channel: string) => {
        if (channel === 'auth.listEntries') return { entries: [
          { provider: 'p', model: 'm', modelName: 'Model', modelAvailable: true },
          { provider: 'p', model: 'm', modelName: 'Model', modelAvailable: false },
        ] };
        return { files: [{ name: 'a.pdf', path: '/tmp/a.pdf', size: 1 }, { name: 'b', path: '/b', size: 2 }] };
      }),
      stream: vi.fn((_channel: string, payload: Record<string, any>, onEvent: (event: unknown) => void) => {
        cancel = () => onEvent({ type: 'cancelled' });
        onEvent({ type: 'event', event: { stream: 'cognition_context', data: { kb_chunks: 3, ontology_records: 2, kstar_assets: 1 } } });
        onEvent({ type: 'event', event: { stream: 'answer_citations', data: {
          counts: { kb: 2 },
          sources: [
            { source: 'kb', citation: 'notes/a.md#chunk 1', title: 'A', statement: 's', kind: 'kb', path: 'notes/a.md', chunkIdx: 1, scope: 'global' },
            { source: 'kb', citation: 'other.md#chunk 1', title: 'B', statement: 's', kind: 'kb', path: 'other.md', chunkIdx: 1, scope: 'global' },
            { source: 'ontology', citation: 'rule', title: 'rule', statement: 's', kind: 'rule' },
          ],
        } } });
        onEvent({ type: 'delta', text: 'partial' });
        onEvent({ type: 'final', text: 'answer notes/a.md#chunk 1 other.md#chunk 1' });
        return { promise: Promise.resolve(), cancel: () => cancel?.() };
      }),
    },
  };
}

beforeEach(() => {
  events.length = 0;
  cancel = null;
  bridge();
});

describe('KB agent bridge', () => {
  it('routes agent stream with model and attachment limits and renders only verified in-scope citations', async () => {
    const attachments: KbQaAttachment[] = [{ name: 'a.pdf', path: '/tmp/a.pdf', size: 1 }];
    const handle = askAgentLibrary(personal, { question: 'Q', attachments, model: { provider: 'p', model: 'm' } }, event => events.push(event));
    await handle.promise;
    expect((window.cogseed as any).stream.mock.calls[0][1]).toMatchObject({
      dir: 'notes', space_id: null, question: 'Q', model: { provider: 'p', model: 'm' }, attach_paths: ['/tmp/a.pdf'],
    });
    expect(events[0]).toEqual({ type: 'context', kb: 3, ontology: 2, kstar: 1 });
    const final = events.at(-1);
    expect(final.verified).toBe(true);
    expect(final.citations.map((item: any) => item.path)).toEqual(['notes/a.md']);
  });

  it('suppresses the answer when Main emits no citation projection', async () => {
    (window.cogseed as any).stream = vi.fn((_c: string, _p: unknown, onEvent: (event: unknown) => void) => {
      onEvent({ type: 'final', text: 'unverified prose' });
      return { promise: Promise.resolve(), cancel() {} };
    });
    const handle = askAgentLibrary(personal, { question: 'Q' }, event => events.push(event));
    await handle.promise;
    expect(events).toEqual([{ type: 'final', text: '', citations: [], verified: false }]);
  });

  it('isolates model preferences by account and rejects unavailable restored models', async () => {
    const { kbQaModelPreferenceKey, readKbQaModelPreference } = await import(
      '../../src/renderer-next/src/components/KnowledgeQaModelPicker');
    const storage = new Map<string, string>();
    const localStorageStub = {
      getItem: (key: string) => storage.get(key) ?? null,
      setItem: (key: string, value: string) => { storage.set(key, value); },
    };
    (globalThis as any).window = { localStorage: localStorageStub };
    (globalThis as any).localStorage = localStorageStub;
    const a = { provider: 'p', model: 'm' };
    expect(kbQaModelPreferenceKey('user-a')).not.toBe(kbQaModelPreferenceKey('user-b'));
    localStorage.setItem(kbQaModelPreferenceKey('user-a'), JSON.stringify(a));
    expect(readKbQaModelPreference('user-a')).toEqual(a);
    expect(readKbQaModelPreference('user-b')).toBeNull();

    const source = await import('node:fs').then(fs => fs.readFileSync(
      'src/renderer-next/src/components/KnowledgeQaModelPicker.tsx', 'utf8'));
    expect(source).toContain('readKbQaModelPreference(accountKey)');
    expect(source).toMatch(/rows\.some\(item => item\.available &&/);
    expect(source).toContain('onChange(null)');
    const panel = await import('node:fs').then(fs => fs.readFileSync(
      'src/renderer-next/src/components/KnowledgeQaPanel.tsx', 'utf8'));
    expect(panel).toContain('accountKey: string');
    expect(panel).toMatch(/useEffect\(\(\) => \{ setModel\(readKbQaModelPreference\(accountKey\)\); \}, \[accountKey\]\);/);
  });

  it('cancels the stream and exposes authorized model choices', async () => {
    const handle = askAgentLibrary(personal, { question: 'Q' }, () => {});
    handle.cancel();
    expect(cancel).toBeTypeOf('function');
    expect(await listKbQaModels()).toEqual([{ provider: 'p', model: 'm', label: 'Model', available: true }]);
  });
});


const generation: KbAccountGeneration = { current: 1 };
const personalScope = { kind: 'personal' as const, spaceId: null, dir: 'notes' };
const uiT = (key: string, fallback?: string) => fallback || key;
const pickerProps = { t: uiT, accountKey: 'account-a', value: null, onChange: () => {} };
const panelProps = {
  t: uiT, scope: personalScope, accountGeneration: generation, accountKey: 'account-a',
  onSource: () => {}, checkSource: async () => 'ready' as const,
};

describe('KB QA dock surface', () => {
  it('restores date, session controls, model button, composer and grounding notice', () => {
    const html = renderToStaticMarkup(createElement(KnowledgeQaPanel, panelProps));
    expect(html).toContain('data-kb-qa-date');
    expect(html).toContain('data-kb-qa-new');
    expect(html).toContain('data-kb-qa-history-toggle');
    expect(html).toContain('aria-expanded="false"');
    expect(html).toContain('data-kb-qa-sessions');
    expect(html).toContain('会话历史');
    expect(html).toContain('清空当前对话');
    expect(html).toContain('aria-haspopup="menu"');
    expect(html).not.toContain('<select');
    expect(html).toContain('data-kb-workflow-question');
    expect(html).toContain('data-kb-qa-composer');
    expect(html).toContain('data-kb-qa-empty');
    expect(html).toContain('基于知识库问答');
    expect(html).toContain('aria-label="发送"');
    expect(html).toContain('内容由 AI 生成仅供参考 · 引用均已核验锚点');
  });

  it('renders the model picker as a shared menu button rather than a native select', () => {
    const html = renderToStaticMarkup(createElement(KnowledgeQaModelPicker, pickerProps));
    expect(html).toContain('aria-haspopup="menu"');
    expect(html).not.toContain('<select');
  });

  it('refreshes history and invalidates the active session when scope changes', async () => {
    const fs = await import('node:fs');
    const source = fs.readFileSync('src/renderer-next/src/components/KnowledgeQaPanel.tsx', 'utf8');
    const effect = source.slice(source.indexOf('useEffect(() => {\n    const token = ++listGeneration.current;'), source.indexOf('const openSession'));
    expect(effect).toContain('setSessions([])');
    expect(effect).toContain('setActive(null)');
    expect(effect).toMatch(/\[scope\.kind, scope\.spaceId, scope\.dir, account\]/);
  });
});
