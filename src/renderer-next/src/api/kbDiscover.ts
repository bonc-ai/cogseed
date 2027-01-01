import { z } from 'zod';
import { invokeContract } from './bridge';
import type { KbNode, KbStatusFile } from './kb';

const catalogItem = z.object({
  id: z.string(),
  origin: z.enum(['official', 'published']).optional().default('official'),
  title: z.string(),
  description: z.string().catch(''),
  publisher: z.string().catch(''),
  category: z.string().catch(''),
  tags: z.array(z.string()).default([]),
  sourceCount: z.number().default(0),
  updatedAt: z.string().optional(),
  version: z.string().optional(),
  saved: z.boolean().default(false),
  imported: z.boolean().default(false),
  updateAvailable: z.boolean().optional(),
  importable: z.boolean().default(false),
  url: z.string().optional(),
}).transform(item => ({ ...item, origin: item.origin === 'published' ? 'published' as const : 'official' as const }));

const feishuDocument = z.object({
  title: z.string(),
  path: z.string(),
  importedAt: z.string().optional().default(''),
}).passthrough();

const sourceItem = z.object({
  id: z.string(),
  provider: z.enum(['official', 'feishu', 'team_space']).catch('official'),
  title: z.string(),
  description: z.string().default(''),
  scopeLabel: z.string().default(''),
  ownerLabel: z.string().default(''),
  authorization: z.enum(['active', 'not_connected', 'expired', 'error']).catch('not_connected'),
  syncState: z.enum(['ready', 'idle', 'error']).catch('idle'),
  sourceCount: z.number().default(0),
  updatedAt: z.string().optional(),
  error: z.string().optional(),
  configured: z.boolean().optional(),
  documents: z.array(feishuDocument).default([]),
}).passthrough();

const discoverView = z.object({
  featured: z.array(catalogItem).default([]),
  public: z.array(catalogItem).default([]),
  sources: z.array(sourceItem).default([]),
}).passthrough();

export type DiscoverCatalogItem = z.output<typeof catalogItem>;
export type DiscoverSourceItem = z.output<typeof sourceItem>;
export type FeishuDiscoverDocument = z.output<typeof feishuDocument>;
export type DiscoverView = z.output<typeof discoverView>;
export type DiscoverTab = 'featured' | 'public' | 'sources';

function discoverMatches(text: string, query: string): boolean {
  const normalized = query.trim().toLocaleLowerCase();
  return !normalized || text.toLocaleLowerCase().includes(normalized);
}

/** Select only the active tab so stale featured/public arrays can never co-render. */
export function selectDiscoverRows(
  view: Pick<DiscoverView, 'featured' | 'public' | 'sources'>,
  tab: DiscoverTab,
  query: string,
): DiscoverCatalogItem[] | DiscoverSourceItem[] {
  if (tab === 'sources') {
    return view.sources.filter(source => discoverMatches([
      source.title, source.description, source.scopeLabel, source.ownerLabel,
      ...source.documents.map(document => `${document.title} ${document.path}`),
    ].join(' '), query));
  }
  const rows = tab === 'featured' ? view.featured : view.public;
  return rows.filter(item => discoverMatches([
    item.title, item.description, item.publisher, item.category, ...item.tags,
  ].join(' '), query));
}

export type DiscoverTopicFile = {
  path: string;
  status: string;
  bytes: number;
  mtime: number;
};

export type DiscoverTopic = {
  name: string;
  files: DiscoverTopicFile[];
  sourceCount: number;
  readyCount: number;
  bytes: number;
  newest: number;
};

function flattenKbFiles(nodes: KbNode[], output: DiscoverTopicFile[]): void {
  for (const node of Array.isArray(nodes) ? nodes : []) {
    if (node.type === 'file' && node.path) {
      output.push({
        path: node.path,
        status: 'unindexed',
        bytes: Number(node.bytes) || 0,
        mtime: Number(node.mtime) || 0,
      });
    }
    if (node.type === 'dir' && node.children) flattenKbFiles(node.children, output);
  }
}

/** Build the legacy personal-topic view from the personal library's real files. */
export function buildDiscoverTopics(tree: KbNode[], statusFiles: KbStatusFile[]): DiscoverTopic[] {
  const files: DiscoverTopicFile[] = [];
  flattenKbFiles(tree, files);
  const statusByPath = new Map((Array.isArray(statusFiles) ? statusFiles : [])
    .filter(file => Boolean(file.path)).map(file => [file.path, file]));
  for (const file of files) {
    const status = statusByPath.get(file.path);
    if (!status) continue;
    file.status = status.status || file.status;
    file.bytes = Number(status.bytes) || file.bytes;
    file.mtime = Number(status.mtime) || file.mtime;
  }
  const groups = new Map<string, DiscoverTopic>();
  for (const file of files) {
    const name = file.path.split('/').filter(Boolean)[0] || '';
    const topic = groups.get(name) || { name, files: [], sourceCount: 0, readyCount: 0, bytes: 0, newest: 0 };
    topic.files.push(file);
    topic.sourceCount += 1;
    topic.readyCount += file.status === 'ready' ? 1 : 0;
    topic.bytes += file.bytes;
    topic.newest = Math.max(topic.newest, file.mtime);
    groups.set(name, topic);
  }
  return [...groups.values()]
    .map(topic => ({ ...topic, files: [...topic.files].sort((a, b) => b.mtime - a.mtime || a.path.localeCompare(b.path)) }))
    .sort((a, b) => b.newest - a.newest || a.name.localeCompare(b.name));
}

export function selectDiscoverTopics(topics: DiscoverTopic[], query: string): DiscoverTopic[] {
  const normalized = query.trim().toLocaleLowerCase();
  if (!normalized) return topics;
  return topics.filter(topic => [
    topic.name, ...topic.files.map(file => file.path),
  ].join(' ').toLocaleLowerCase().includes(normalized));
}

/** Refresh is meaningful only when discover has at least one real, countable item. */
export function hasDiscoverData(
  view: Pick<DiscoverView, 'featured' | 'public'> | null,
  topics: DiscoverTopic[],
): boolean {
  return Boolean(topics.length) || Boolean(view && (view.featured.length || view.public.length));
}

export type DiscoverImportReceipt = {
  ok?: boolean; imported?: number; updated?: number; skipped?: number; error?: string;
};
export type FeishuImportReceipt = DiscoverImportReceipt & {
  alreadyImported?: number; empty?: number;
};

export async function listDiscover(): Promise<DiscoverView> {
  return invokeContract({
    channel: 'kb.discover.list',
    result: discoverView,
  }, {});
}

export async function openDiscoverSourceUrl(url: string): Promise<{ ok: true }> {
  return invokeContract({
    channel: 'auth.openExternal',
    result: z.object({ ok: z.literal(true) }).passthrough(),
  }, { url });
}

export async function setDiscoverSubscription(itemId: string, saved: boolean): Promise<{ saved: boolean }> {
  return invokeContract({
    channel: 'kb.discover.subscription.set',
    result: z.object({ ok: z.boolean().catch(true), saved: z.boolean() }).passthrough(),
  }, { itemId, saved });
}

export async function importDiscoverPackage(packageId: string): Promise<DiscoverImportReceipt> {
  return invokeContract({
    channel: 'kb.discover.package.import',
    result: z.object({
  ok: z.boolean().optional().default(false),
  imported: z.number().optional().default(0),
  updated: z.number().optional().default(0),
  skipped: z.number().optional().default(0),
      error: z.string().optional(),
    }).passthrough(),
  }, { packageId });
}

export async function configureFeishuDiscover(input: { appId: string; appSecret: string }): Promise<{ ok: true }> {
  return invokeContract({
    channel: 'kb.discover.feishu.config.set',
    result: z.object({ ok: z.literal(true) }).passthrough(),
  }, input);
}

export async function authorizeFeishuDiscover(): Promise<{ redirectUri?: string; status?: string }> {
  return invokeContract({
    channel: 'kb.discover.feishu.authorize',
    result: z.object({
      ok: z.boolean().catch(true),
      redirectUri: z.string().optional(),
      status: z.string().optional(),
    }).passthrough(),
  }, {});
}

export async function listFeishuDocuments(): Promise<FeishuDiscoverDocument[]> {
  return invokeContract({
    channel: 'kb.discover.feishu.documents.list',
    result: z.object({ ok: z.boolean().catch(true), items: z.array(feishuDocument) }).passthrough(),
  }, {}).then(result => result.items);
}

export async function importFeishuDocuments(documentIds: string[]): Promise<FeishuImportReceipt> {
  return invokeContract({
    channel: 'kb.discover.feishu.documents.import',
    result: z.object({
      ok: z.boolean().optional().default(false), imported: z.number().optional().default(0), skipped: z.number().optional().default(0),
      alreadyImported: z.number().catch(0), empty: z.number().catch(0), error: z.string().optional(),
      items: z.array(z.record(z.unknown())).catch([]),
    }).passthrough(),
  }, { documentIds });
}

export async function syncFeishuDocuments(): Promise<{ imported: number; updated: number; skipped: number; removed?: number }> {
  return invokeContract({
    channel: 'kb.discover.feishu.documents.sync',
    result: z.object({
      imported: z.number().catch(0), updated: z.number().catch(0),
      skipped: z.number().catch(0), removed: z.number().optional(),
    }).passthrough(),
  }, {});
}

export async function disconnectFeishuDiscover(): Promise<{ ok: true }> {
  return invokeContract({
    channel: 'kb.discover.feishu.disconnect',
    result: z.object({ ok: z.literal(true) }).passthrough(),
  }, {});
}

export async function removeFeishuDiscover(): Promise<{ ok: true }> {
  return invokeContract({
    channel: 'kb.discover.feishu.remove',
    result: z.object({ ok: z.literal(true) }).passthrough(),
  }, {});
}

export function feishuStatusLabel(source: DiscoverSourceItem): 'configured' | 'active' | 'needsAuth' | 'error' | 'notConnected' {
  if (source.authorization === 'active') return 'active';
  if (source.authorization === 'error' || source.authorization === 'expired') return 'error';
  if (source.configured) return 'configured';
  return 'notConnected';
}
