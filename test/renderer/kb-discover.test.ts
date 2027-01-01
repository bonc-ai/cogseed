import { describe, expect, it } from 'vitest';
import * as fs from 'node:fs';
import { buildDiscoverTopics, feishuStatusLabel, hasDiscoverData, selectDiscoverRows, selectDiscoverTopics, type DiscoverSourceItem, type DiscoverView } from '../../src/renderer-next/src/api/kbDiscover';
import { KB_DISCOVER_UI_ENABLED } from '../../src/renderer-next/src/components/knowledgeFeatureFlags';

const catalogItem = (id: string, overrides: Record<string, unknown> = {}) => ({
  id,
  origin: 'official' as const,
  title: id,
  description: `${id} description`,
  publisher: 'Fixture publisher',
  category: 'Fixture category',
  tags: [],
  sourceCount: 3,
  updatedAt: '2026-12-24T00:00:00.000Z',
  saved: false,
  imported: false,
  importable: true,
  ...overrides,
});

const sourceItem = (id: string, overrides: Record<string, unknown> = {}): DiscoverSourceItem => ({
  id,
  provider: id === 'feishu' ? 'feishu' : 'official',
  title: id,
  description: `${id} source`,
  scopeLabel: 'Fixture scope',
  ownerLabel: 'Fixture owner',
  authorization: 'active',
  syncState: 'ready',
  sourceCount: 2,
  documents: [],
  ...overrides,
});

const view: DiscoverView = {
  featured: [catalogItem('featured-only'), catalogItem('shared', { title: 'shared featured title' })],
  public: [catalogItem('public-only', { origin: 'published', url: 'https://example.invalid/private-library' })],
  sources: [sourceItem('official'), sourceItem('feishu')],
};

function readComponent() {
  return fs.readFileSync('src/renderer-next/src/components/KnowledgeDiscover.tsx', 'utf8');
}

describe('knowledge base discover tab isolation', () => {
  it('hides the discover tab and panel while preserving the underlying feature', () => {
    expect(KB_DISCOVER_UI_ENABLED).toBe(false);
    expect(fs.existsSync('src/renderer-next/src/components/KnowledgeDiscover.tsx')).toBe(true);
    const page = fs.readFileSync('src/renderer-next/src/components/KnowledgeBasePage.tsx', 'utf8');
    expect(page).toContain('...(KB_DISCOVER_UI_ENABLED ? [{');
    expect(page).toContain('{KB_DISCOVER_UI_ENABLED && <div id="kb-panel-discover"');
  });

  it('selects and searches only the active catalog tab', () => {
    expect(selectDiscoverRows(view, 'featured', 'shared').map(item => item.id)).toEqual(['shared']);
    expect(selectDiscoverRows(view, 'public', '').map(item => item.id)).toEqual(['public-only']);
    expect(selectDiscoverRows(view, 'public', 'private-library')).toEqual([]);
    expect(selectDiscoverRows(view, 'featured', 'public-only')).toEqual([]);
  });

  it('selects and searches source documents without leaking catalog rows', () => {
    const sources = selectDiscoverRows(view, 'sources', 'feishu');
    expect(sources).toHaveLength(1);
    expect(sources[0]).toMatchObject({ id: 'feishu' });
    expect(selectDiscoverRows(view, 'sources', 'featured-only')).toEqual([]);
    expect(selectDiscoverRows(view, 'featured', 'feishu')).toEqual([]);
  });

  it('unmounts the previous tab and clears its search when switching tabs', () => {
    const source = readComponent();
    expect(source).toMatch(/key=\{tab\}/);
    expect(source).toMatch(/onChange=\{next => \{\s*const nextTab = next as DiscoverTab;\s*tabRef\.current = nextTab;\s*setTab\(nextTab\);\s*setQuery\(''\);\s*\}\}/);
    expect(source).not.toMatch(/hidden=\{.*featured.*\}/);
    expect(source).not.toMatch(/hidden=\{.*public.*\}/);
    expect(source).not.toMatch(/hidden=\{.*sources.*\}/);
  });

  it('refreshes in place and ignores a late discover response', () => {
    const source = readComponent();
    expect(source).toMatch(/const loadSeq = useRef\(0\)/);
    expect(source).toMatch(/const seq = \+\+loadSeq\.current/);
    expect(source).toMatch(/const requestTab = tabRef\.current/);
    expect(source).toMatch(/tabRef\.current !== requestTab\) return/);
    expect(source).toMatch(/tabRef\.current = nextTab/);
    expect(source).toMatch(/if \(seq !== loadSeq\.current\) return;/);
    expect(source).toMatch(/setTab\(nextTab\)/);
    expect(source).not.toMatch(/setTab\('featured'\)/);
    expect(source).toMatch(/key=\{tab\}/);
  });

  it('keeps loading, error and active-tab empty states mutually exclusive', () => {
    const source = readComponent();
    const content = source.slice(source.indexOf('const tabContent ='), source.indexOf('return <div className="kb-discover">'));
    expect(content).toMatch(/if \(loading\) return/);
    expect(content).toMatch(/if \(statusError\) return/);
    expect(content).toMatch(/if \(!rows\.length\) return/);
    expect(content.match(/SharedEmptyState/g)).toHaveLength(3);
    expect(content.match(/t\('common\.retry'/g)).toHaveLength(1);
  });

  it('restores the featured ecosystem while public and source surfaces stay separate', () => {
    const source = readComponent();
    const featured = source.slice(source.indexOf('const featuredContent ='), source.indexOf('const tabContent ='));
    expect(featured).toContain('data-discover-summary="true"');
    expect(featured).toContain('data-discover-section="official"');
    expect(featured).toContain('data-discover-section="my-topics"');
    expect(source).toContain('data-discover-personal-topics="true"');
    expect(featured).toContain('kb.discover.discoverable_libraries');
    const personal = source.slice(source.indexOf('const personalTopics ='), source.indexOf('const sourceCard ='));
    expect(personal).toContain('data-discover-personal-empty="true"');
    expect(personal).toContain('kb.discover.no_topics_detail');
    expect(source).toMatch(/data-kb-discover-content=\{tab\}/);
  });

  it('keeps official package fields and actions together and opens the shared detail dialog', () => {
    const source = readComponent();
    const card = source.slice(source.indexOf('const catalogCard ='), source.indexOf('const personalTopics ='));
    expect(card).toContain('kb.discover.material_source');
    expect(card).toContain('kb.discover.category_label');
    expect(card).toContain('kb.discover.material_count_label');
    expect(card).toContain('kb.discover.updated_label');
    expect(card).toContain('data-discover-catalog-import');
    expect(card).toContain('data-discover-catalog-save');
    expect(card).toContain('data-discover-catalog-view');
    expect(source).toContain("dialog?.kind === 'catalogDetail'");
  });

  it('enables refresh only after real discover or personal data arrives', () => {
    const source = readComponent();
    expect(source).toContain('disabled={loading || !hasDiscoverData(view, topics)}');
    expect(hasDiscoverData(null, [])).toBe(false);
    expect(hasDiscoverData({ featured: view.featured, public: [] }, [])).toBe(true);
    expect(hasDiscoverData({ featured: [], public: [] }, [{
      name: 'notes', files: [], sourceCount: 1, readyCount: 1, bytes: 1, newest: 1,
    }])).toBe(true);
  });

  it('renders catalog and source cards without exposing a raw URL as card copy', () => {
    const source = readComponent();
    expect(source.match(/<article[^>]*className=\{`kb-discover-card is-/g)).toHaveLength(1);
    expect(source.match(/<article[^>]*className=\{`kb-discover-source-card is-/g)).toHaveLength(1);
    expect(source).not.toContain('className="kb-discover-url"');
    const publicCard = source.slice(source.indexOf('const catalogCard ='), source.indexOf('const sourceCard ='));
    expect(publicCard).toContain('data-discover-open-url');
    expect(publicCard).toContain('data-discover-copy-url');
    expect(publicCard).not.toMatch(/\{item\.url\}/);
    expect(publicCard).toMatch(/<h3[^>]*>\{item\.title\}<\/h3>/);
    expect(source).toMatch(/<h3[^>]*>\{sourceTitle\(source\)\}<\/h3>/);
  });

  it('keeps Feishu configuration, synchronization and destructive actions in card action zones', () => {
    const source = readComponent();
    const sourceCard = source.slice(source.indexOf('const sourceCard ='), source.indexOf('const tabContent ='));
    expect(sourceCard).toContain('kb-discover-source-body');
    expect(sourceCard).toContain('kb-discover-source-documents');
    expect(sourceCard).toContain('kb-discover-source-actions');
    expect(sourceCard).toMatch(/configure_feishu/);
    expect(sourceCard).toMatch(/'kb\.discover\.sync'/);
    expect(sourceCard).toMatch(/t\('kb\.discover\.disconnect'/);
    expect(sourceCard).toMatch(/removeFeishuDiscover/);
    expect(sourceCard).toMatch(/remove_title/);
    expect(sourceCard).toMatch(/feishu.*[\s\S]*?kb-discover-source-actions/);
  });
});

describe('knowledge base personal topics', () => {
  const tree = [
    { name: 'notes', path: 'notes', type: 'dir' as const, children: [
      { name: 'alpha.md', path: 'notes/alpha.md', type: 'file' as const, bytes: 1024, mtime: 20 },
      { name: 'beta.md', path: 'notes/beta.md', type: 'file' as const, bytes: 10, mtime: 30 },
    ] },
    { name: 'root.md', path: 'root.md', type: 'file' as const, bytes: 20, mtime: 40 },
  ];
  const status = [
    { path: 'notes/alpha.md', status: 'ready', bytes: 2048, mtime: 25 },
    { path: 'root.md', status: 'pending', bytes: 20, mtime: 40 },
  ];

  it('groups real personal files by folder and prefers the newest source', () => {
    const topics = buildDiscoverTopics(tree, status);
    expect(topics.map(topic => topic.name)).toEqual(['root.md', 'notes']);
    expect(topics[0]).toMatchObject({ sourceCount: 1, readyCount: 0, bytes: 20, newest: 40 });
    expect(topics[1]).toMatchObject({
      sourceCount: 2, readyCount: 1, bytes: 2058, newest: 30,
      files: [{ path: 'notes/beta.md' }, { path: 'notes/alpha.md' }],
    });
    expect(selectDiscoverTopics(topics, 'beta').map(topic => topic.name)).toEqual(['notes']);
    expect(selectDiscoverTopics(topics, '  ')).toHaveLength(2);
  });
});

describe('knowledge base discover source state', () => {
  it('maps authorization and configuration to a compact status', () => {
    const source = (authorization: DiscoverSourceItem['authorization'], configured?: boolean): DiscoverSourceItem => ({
      id: 'feishu',
      provider: 'feishu',
      title: 'Feishu Wiki',
      description: '',
      scopeLabel: '',
      ownerLabel: '',
      authorization,
      syncState: 'ready',
      sourceCount: 0,
      configured,
      documents: [],
    });
    expect(feishuStatusLabel(source('active', true))).toBe('active');
    expect(feishuStatusLabel(source('error', true))).toBe('error');
    expect(feishuStatusLabel(source('not_connected', true))).toBe('configured');
    expect(feishuStatusLabel(source('not_connected', false))).toBe('notConnected');
  });
});
