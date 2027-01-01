/**
 * File-backed Markdown-first Ontology storage with atomic writes, version snapshots,
 * non-destructive rollback, search, and derived graph projection.
 *
 * Layout: `<userCloudRoot>/ontology/<id>/{ONTOLOGY.md, history/vN.md, history/index.json}`
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import { randomBytes } from 'node:crypto';
import { isWindowsDeviceName, userOntologyDir, WS_ROOT } from '../../../paths';
import { safeId, writeTextAtomicSync } from '../../../storage';
import { fileEditLock } from '../../../util/locks';
import { beginCognitionCommit } from '../../cognition_kernel/store';
import { notifyCognitionWrite } from '../store-events';
import { recordCognitionWriteDiagnostic } from '../write-diagnostics';
import {
  createDefaultOntologyMdTemplate,
  ensureOntologyMdAnchors,
  parseOntologyMd,
  removeRuleInMarkdown,
  summarizeOntologyMd,
  toggleIssueInMarkdown,
  updateMetaInMarkdown,
  upsertConceptInMarkdown,
  upsertEntityInMarkdown,
  upsertRuleInMarkdown,
  type OntologyMdAccess,
  type OntologyMdDocument,
  type OntologyMdMeta,
  type OntologyMdScope,
  type OntologyMdStatus,
  type OntologyMdSummary,
  type OntologyMdVersionEntry,
} from './model';

const MAX_HISTORY_ENTRIES = 200;
const MAX_MARKDOWN_BYTES = 512 * 1024;

export class OntologyMdError extends Error {
  constructor(public readonly code: string, message: string) {
    super(message);
    this.name = 'OntologyMdError';
  }
}

function assertValidOntologyId(id: string): string {
  const clean = String(id || '').trim();
  if (!safeId(clean) || clean.length > 120 || isWindowsDeviceName(clean)) {
    throw new OntologyMdError('invalid_id', 'Invalid ontology id');
  }
  return clean;
}

function assertOntologyPath(file: string, kind: 'directory' | 'file' = 'directory'): string {
  const relative = path.relative(WS_ROOT, file);
  if (!relative || relative === '..' || relative.startsWith('..' + path.sep) || path.isAbsolute(relative)) {
    throw new OntologyMdError('invalid_path', 'Ontology storage is unavailable');
  }
  const parts = relative.split(path.sep);
  let current = WS_ROOT;
  for (let index = 0; index < parts.length; index++) {
    current = path.join(current, parts[index]);
    const stat = fs.lstatSync(current, { throwIfNoEntry: false });
    if (!stat) break;
    const isFile = index === parts.length - 1 && kind === 'file';
    if (stat.isSymbolicLink() || (isFile ? !stat.isFile() : !stat.isDirectory())) {
      throw new OntologyMdError('invalid_path', 'Ontology storage is unavailable');
    }
  }
  return file;
}

export function ontologyItemDir(userId: string, id: string): string {
  const root = path.resolve(userOntologyDir(userId));
  const cleanId = assertValidOntologyId(id);
  const resolved = path.resolve(root, cleanId);
  if (!resolved.startsWith(root + path.sep)) {
    throw new OntologyMdError('invalid_id', 'Ontology path escapes root');
  }
  return assertOntologyPath(resolved);
}

export function ontologyMdFile(userId: string, id: string): string {
  return assertOntologyPath(path.join(ontologyItemDir(userId, id), 'ONTOLOGY.md'), 'file');
}

function historyDir(userId: string, id: string): string {
  return assertOntologyPath(path.join(ontologyItemDir(userId, id), 'history'));
}

function historyIndexFile(userId: string, id: string): string {
  return assertOntologyPath(path.join(historyDir(userId, id), 'index.json'), 'file');
}

function historyVersionFile(userId: string, id: string, version: number): string {
  return assertOntologyPath(path.join(historyDir(userId, id), `v${version}.md`), 'file');
}

function writeAtomic(filePath: string, content: string): void {
  writeTextAtomicSync(assertOntologyPath(filePath, 'file'), content);
}

function readMarkdown(file: string): string {
  if (fs.statSync(file).size > MAX_MARKDOWN_BYTES) throw new OntologyMdError('too_large', 'Ontology markdown exceeds 512KB limit');
  return fs.readFileSync(file, 'utf8');
}

function readHistoryIndex(userId: string, id: string): OntologyMdVersionEntry[] {
  const indexPath = historyIndexFile(userId, id);
  if (!fs.existsSync(indexPath)) return [];
  try {
    const parsed = JSON.parse(fs.readFileSync(indexPath, 'utf8'));
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

function writeVersionSnapshot(
  userId: string,
  id: string,
  version: number,
  markdown: string,
  entry: Omit<OntologyMdVersionEntry, 'version'>,
): OntologyMdVersionEntry[] {
  writeAtomic(historyVersionFile(userId, id, version), markdown);
  const existing = readHistoryIndex(userId, id).filter((row) => row.version !== version);
  const history = [{ version, ...entry }, ...existing];
  const next = history.slice(0, MAX_HISTORY_ENTRIES);
  const origin = history.find(row => row.version === 1 && row.actor === 'migration' && row.sourceRef?.startsWith('legacy-module:'));
  if (origin && !next.includes(origin)) next[next.length - 1] = origin;
  writeAtomic(historyIndexFile(userId, id), `${JSON.stringify(next, null, 2)}\n`);
  return next;
}

export function slugifyOntologyId(title: string): string {
  const ascii = String(title || '')
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 48);
  const suffix = randomBytes(3).toString('hex');
  return ascii ? `${ascii}-${suffix}` : `ont-${suffix}`;
}

export function hasAnyOntologyMd(userId: string): boolean {
  const root = assertOntologyPath(userOntologyDir(userId));
  if (!fs.existsSync(root)) return false;
  try {
    for (const entry of fs.readdirSync(root, { withFileTypes: true })) {
      if (!entry.isDirectory() || !safeId(entry.name)) continue;
      if (fs.existsSync(ontologyMdFile(userId, entry.name))) return true;
    }
  } catch {
    return false;
  }
  return false;
}

export function listOntologiesMd(
  userId: string,
  options: { includeArchived?: boolean } = {},
): OntologyMdSummary[] {
  const root = assertOntologyPath(userOntologyDir(userId));
  if (!fs.existsSync(root)) return [];
  const summaries: OntologyMdSummary[] = [];
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(root, { withFileTypes: true });
  } catch {
    return [];
  }

  for (const entry of entries) {
    if (!entry.isDirectory() || !safeId(entry.name)) continue;
    try {
      const mdPath = ontologyMdFile(userId, entry.name);
      if (!fs.existsSync(mdPath)) continue;
      const raw = readMarkdown(mdPath);
      const parsed = parseOntologyMd(raw, entry.name);
      if (!options.includeArchived && parsed.meta.status === 'archived') continue;
      summaries.push({ ...summarizeOntologyMd(parsed), id: entry.name });
    } catch {
      // Ignore unreadable single entry rather than breaking directory listing.
    }
  }

  return summaries.sort((a, b) => {
    if (a.id === 'personal' && b.id !== 'personal') return -1;
    if (b.id === 'personal' && a.id !== 'personal') return 1;
    if (a.status !== b.status) return a.status === 'active' ? -1 : 1;
    return b.updatedAt.localeCompare(a.updatedAt) || a.title.localeCompare(b.title, 'zh-Hans-CN');
  });
}

export function readOntologyMd(userId: string, id: string): OntologyMdDocument | null {
  const cleanId = assertValidOntologyId(id);
  const mdPath = ontologyMdFile(userId, cleanId);
  if (!fs.existsSync(mdPath)) return null;
  const raw = readMarkdown(mdPath);
  const parsed = parseOntologyMd(raw, cleanId);
  parsed.meta.id = cleanId;
  const versions = readHistoryIndex(userId, cleanId);
  return { id: cleanId, raw, parsed, versions };
}

export function readOntologyMdVersion(userId: string, id: string, version: number): string | null {
  const cleanId = assertValidOntologyId(id);
  if (!Number.isInteger(version) || version < 1) throw new OntologyMdError('invalid_input', 'Invalid version');
  const vPath = historyVersionFile(userId, cleanId, version);
  if (!fs.existsSync(vPath)) return null;
  return readMarkdown(vPath);
}

export interface OntologyMdWriteOptions {
  expectedVersion?: number;
  expectedRaw?: string;
  actor?: 'user' | 'system' | 'migration';
  summary?: string;
  sourceRef?: string;
  commandId?: string;
  assertCurrent?: () => void | Promise<void>;
  preserveAuthority?: boolean;
  preserveStatus?: boolean;
}

function sameAuthority(a: OntologyMdMeta, b: OntologyMdMeta): boolean {
  return a.scope === b.scope && a.scopeId === b.scopeId && a.access === b.access && a.status === b.status;
}

export async function createOntologyMd(
  userId: string,
  input: {
    id?: string;
    title: string;
    description?: string;
    scope?: OntologyMdScope;
    scopeId?: string;
    access?: OntologyMdAccess;
    status?: OntologyMdStatus;
    markdown?: string;
    actor?: 'user' | 'system' | 'migration';
    summary?: string;
    sourceRef?: string;
    assertCurrent?: OntologyMdWriteOptions['assertCurrent'];
  },
): Promise<OntologyMdDocument> {
  const title = String(input.title || '').trim();
  if (!title || title.length > 200) throw new OntologyMdError('invalid_input', 'Title is required');
  const id = input.id ? assertValidOntologyId(input.id) : slugifyOntologyId(title);
  const mdPath = ontologyMdFile(userId, id);

  return fileEditLock(mdPath).runExclusive(async () => {
    if (fs.existsSync(mdPath)) {
      throw new OntologyMdError('already_exists', `Ontology "${id}" already exists`);
    }
    const now = new Date().toISOString();
    const meta: OntologyMdMeta = {
      id,
      title,
      description: String(input.description || '').trim(),
      scope: input.scope || 'personal',
      ...(input.scopeId ? { scopeId: input.scopeId } : {}),
      access: input.access || 'task',
      status: input.status === 'archived' ? 'archived' : 'active',
      version: 1,
      createdAt: now,
      updatedAt: now,
      links: [],
    };
    const baseRaw = input.markdown
      ? updateMetaInMarkdown(input.markdown, meta, id)
      : createDefaultOntologyMdTemplate(meta);
    const raw = ensureOntologyMdAnchors(baseRaw);
    if (Buffer.byteLength(raw, 'utf8') > MAX_MARKDOWN_BYTES) {
      throw new OntologyMdError('too_large', 'Ontology markdown exceeds 512KB limit');
    }
    await input.assertCurrent?.();
    if (fs.existsSync(assertOntologyPath(mdPath, 'file'))) throw new OntologyMdError('already_exists', `Ontology "${id}" already exists`);
    historyVersionFile(userId, id, 1);
    historyIndexFile(userId, id);
    beginCognitionCommit(userId);
    writeAtomic(mdPath, raw);
    const versions = writeVersionSnapshot(userId, id, 1, raw, {
      at: now,
      actor: input.actor || 'user',
      summary: input.summary || '创建本体',
      ...(input.sourceRef ? { sourceRef: input.sourceRef } : {}),
    });
    notifyCognitionWrite(userId, 'ontology', 'write', id);
    return { id, raw, parsed: parseOntologyMd(raw, id), versions };
  });
}

export async function saveOntologyMd(
  userId: string,
  id: string,
  markdown: string,
  options: OntologyMdWriteOptions = {},
): Promise<OntologyMdDocument> {
  const cleanId = assertValidOntologyId(id);
  const mdPath = ontologyMdFile(userId, cleanId);
  if (typeof markdown !== 'string' || !markdown.trim()) {
    throw new OntologyMdError('invalid_input', 'Markdown content cannot be empty');
  }
  if (Buffer.byteLength(markdown, 'utf8') > MAX_MARKDOWN_BYTES) {
    throw new OntologyMdError('too_large', 'Ontology markdown exceeds 512KB limit');
  }

  return fileEditLock(mdPath).runExclusive(async () => {
    if (!fs.existsSync(mdPath)) {
      throw new OntologyMdError('not_found', `Ontology "${cleanId}" not found`);
    }
    const existingRaw = readMarkdown(assertOntologyPath(mdPath, 'file'));
    const existingParsed = parseOntologyMd(existingRaw, cleanId);
    if ((options.expectedVersion !== undefined && existingParsed.meta.version !== options.expectedVersion)
      || (options.expectedRaw !== undefined && options.expectedRaw !== existingRaw)) {
      recordCognitionWriteDiagnostic(userId, { kind: 'version_conflict', source: 'ontology_md_store', ontologyId: cleanId, code: 'version_conflict' });
      throw new OntologyMdError('version_conflict', 'Ontology was modified elsewhere; reload and retry');
    }

    const now = new Date().toISOString();
    const nextVersion = existingParsed.meta.version + 1;
    // Preserve immutable id & createdAt while taking user's edited title/description/scope/access/links.
    const editedParsed = parseOntologyMd(markdown, cleanId);
    if (options.preserveAuthority && !sameAuthority(existingParsed.meta, editedParsed.meta)) {
      throw new OntologyMdError('scope_changed', 'The ontology assignment or visibility changed');
    }
    const nextScope = editedParsed.meta.scope;
    const nextScopeId = nextScope === 'personal' ? undefined : editedParsed.meta.scopeId?.trim() || undefined;
    if (!options.preserveAuthority && nextScope !== 'personal') {
      if (!nextScopeId || !safeId(nextScopeId) || nextScopeId.length > 160) {
        throw new OntologyMdError('invalid_input', 'scope id is required');
      }
    }
    const stampedBase = updateMetaInMarkdown(markdown, {
      ...editedParsed.meta,
      id: cleanId,
      scopeId: nextScopeId,
      ...(options.preserveStatus ? { status: existingParsed.meta.status } : {}),
      createdAt: existingParsed.meta.createdAt,
      version: nextVersion,
      updatedAt: now,
    }, cleanId);
    const stamped = ensureOntologyMdAnchors(stampedBase, existingRaw);
    await options.assertCurrent?.();
    if (readMarkdown(assertOntologyPath(mdPath, 'file')) !== existingRaw) {
      recordCognitionWriteDiagnostic(userId, { kind: 'version_conflict', source: 'ontology_md_store', ontologyId: cleanId, code: 'concurrent_edit' });
      throw new OntologyMdError('version_conflict', 'Ontology was modified elsewhere; reload and retry');
    }

    // Ensure baseline v{current} snapshot exists before overwriting (in case user edited file externally).
    const prevSnapshotPath = historyVersionFile(userId, cleanId, existingParsed.meta.version);
    historyVersionFile(userId, cleanId, nextVersion);
    historyIndexFile(userId, cleanId);
    beginCognitionCommit(userId);
    if (!fs.existsSync(prevSnapshotPath)) {
      writeVersionSnapshot(userId, cleanId, existingParsed.meta.version, existingRaw, {
        at: existingParsed.meta.updatedAt || now,
        actor: 'user',
        summary: '外部编辑前快照',
      });
    }

    writeAtomic(mdPath, stamped);
    const versions = writeVersionSnapshot(userId, cleanId, nextVersion, stamped, {
      at: now,
      actor: options.actor || 'user',
      summary: options.summary || '编辑本体文档',
      ...(options.sourceRef ? { sourceRef: options.sourceRef } : {}),
      ...(options.commandId ? { commandId: options.commandId } : {}),
    });
    notifyCognitionWrite(userId, 'ontology', 'update', cleanId);
    return { id: cleanId, raw: stamped, parsed: parseOntologyMd(stamped, cleanId), versions };
  });
}

export type OntologyMdMutation =
  | { kind: 'upsertRule'; title: string; body: string; condition?: string; exception?: string; previousTitle?: string; sources?: string[] }
  | { kind: 'deleteRule'; ruleTitle: string }
  | {
    kind: 'upsertEntity';
    name: string;
    entityType?: string;
    summary?: string;
    relations?: Array<{ predicate: string; target: string; targetKind?: 'entity' | 'ontology' | 'skill'; status?: string; note?: string; sources?: string[] }>;
    facts?: Array<{ key: string; value: string; status?: string; sources?: string[] }>;
    previousName?: string;
  }
  | { kind: 'upsertConcept'; name: string; description: string; boundary?: string; previousName?: string }
  | { kind: 'toggleIssue'; text: string; resolved: boolean }
  | { kind: 'updateMeta'; title?: string; description?: string; scope?: OntologyMdScope; scopeId?: string; access?: OntologyMdAccess };

export function prepareOntologyMdMutation(current: OntologyMdDocument, mutation: OntologyMdMutation) {
  const cleanId = current.id;
  let nextRaw = current.raw;
  let summary = '更新本体';
  switch (mutation.kind) {
    case 'upsertRule':
      nextRaw = upsertRuleInMarkdown(current.raw, mutation, cleanId);
      summary = mutation.previousTitle ? `修改规则：${mutation.title}` : `添加规则：${mutation.title}`;
      break;
    case 'deleteRule': {
      const removed = removeRuleInMarkdown(current.raw, mutation.ruleTitle, cleanId);
      if (removed.removedBlock === null) {
        throw new OntologyMdError('not_found', `Rule "${mutation.ruleTitle}" not found in ontology "${cleanId}"`);
      }
      nextRaw = removed.markdown;
      summary = `删除规则：${mutation.ruleTitle}`;
      break;
    }
    case 'upsertEntity':
      nextRaw = upsertEntityInMarkdown(current.raw, mutation, cleanId);
      summary = mutation.previousName ? `更新实体：${mutation.name}` : `添加实体：${mutation.name}`;
      break;
    case 'upsertConcept':
      nextRaw = upsertConceptInMarkdown(current.raw, mutation, cleanId);
      summary = `更新概念：${mutation.name}`;
      break;
    case 'toggleIssue':
      nextRaw = toggleIssueInMarkdown(current.raw, mutation.text, mutation.resolved, cleanId);
      summary = mutation.resolved ? '标记待核对项已解决' : '重新打开待核对项';
      break;
    case 'updateMeta': {
      const nextScope = mutation.scope ?? current.parsed.meta.scope;
      const nextScopeId = nextScope === 'personal'
        ? undefined
        : (mutation.scopeId !== undefined ? (mutation.scopeId.trim() || undefined) : current.parsed.meta.scopeId);
      nextRaw = updateMetaInMarkdown(current.raw, {
        ...(mutation.title !== undefined ? { title: mutation.title.trim() } : {}),
        ...(mutation.description !== undefined ? { description: mutation.description.trim() } : {}),
        ...(mutation.scope !== undefined ? { scope: mutation.scope } : {}),
        scopeId: nextScopeId,
        ...(mutation.access !== undefined ? { access: mutation.access } : {}),
      }, cleanId);
      summary = '更新本体信息与权限';
      break;
    }
  }

  return { nextRaw, summary };
}

export async function mutateOntologyMd(
  userId: string,
  id: string,
  mutation: OntologyMdMutation,
  options: OntologyMdWriteOptions = {},
): Promise<OntologyMdDocument> {
  const cleanId = assertValidOntologyId(id);
  const current = readOntologyMd(userId, cleanId);
  if (!current) throw new OntologyMdError('not_found', `Ontology "${cleanId}" not found`);
  const { nextRaw, summary } = prepareOntologyMdMutation(current, mutation);
  return saveOntologyMd(userId, cleanId, nextRaw, {
    ...options,
    expectedVersion: options.expectedVersion ?? current.parsed.meta.version,
    expectedRaw: options.expectedRaw ?? current.raw,
    actor: options.actor || 'user',
    summary: options.summary || summary,
    sourceRef: options.sourceRef,
    commandId: options.commandId,
  });
}

export async function rollbackOntologyMd(
  userId: string,
  id: string,
  targetVersion: number,
  options: OntologyMdWriteOptions = {},
): Promise<OntologyMdDocument> {
  const cleanId = assertValidOntologyId(id);
  const snapshot = readOntologyMdVersion(userId, cleanId, targetVersion);
  if (snapshot === null) {
    throw new OntologyMdError('not_found', `Version v${targetVersion} not found`);
  }
  return saveOntologyMd(userId, cleanId, snapshot, {
    ...options,
    ...(!options.preserveAuthority ? { preserveStatus: options.preserveStatus ?? true } : {}),
    actor: options.actor || 'user',
    summary: options.summary || `回退到 v${targetVersion}`,
  });
}

export async function setOntologyMdStatus(
  userId: string,
  id: string,
  status: OntologyMdStatus,
  actor: 'user' | 'system' = 'user',
  options: Pick<OntologyMdWriteOptions, 'expectedVersion' | 'expectedRaw' | 'assertCurrent'> = {},
): Promise<OntologyMdDocument> {
  const cleanId = assertValidOntologyId(id);
  const current = readOntologyMd(userId, cleanId);
  if (!current) throw new OntologyMdError('not_found', `Ontology "${cleanId}" not found`);
  const nextRaw = updateMetaInMarkdown(current.raw, { status }, cleanId);
  return saveOntologyMd(userId, cleanId, nextRaw, {
    ...options,
    expectedVersion: options.expectedVersion ?? current.parsed.meta.version,
    expectedRaw: options.expectedRaw ?? current.raw,
    actor,
    summary: status === 'archived' ? '停用本体' : '恢复本体',
  });
}

export async function deleteOntologyMd(
  userId: string,
  id: string,
  options: OntologyMdWriteOptions = {},
): Promise<void> {
  const cleanId = assertValidOntologyId(id);
  const dir = ontologyItemDir(userId, cleanId);
  const mdPath = ontologyMdFile(userId, cleanId);
  await fileEditLock(mdPath).runExclusive(async () => {
    assertOntologyPath(dir);
    if (!fs.existsSync(mdPath)) {
      if (options.expectedVersion !== undefined || options.expectedRaw !== undefined) {
        throw new OntologyMdError('not_found', `Ontology "${cleanId}" not found`);
      }
      if (!fs.existsSync(dir)) return;
      await options.assertCurrent?.();
      beginCognitionCommit(userId);
      fs.rmSync(assertOntologyPath(dir), { recursive: true, force: true });
      notifyCognitionWrite(userId, 'ontology', 'remove', cleanId);
      return;
    }
    const existingRaw = readMarkdown(assertOntologyPath(mdPath, 'file'));
    const existingParsed = parseOntologyMd(existingRaw, cleanId);
    if ((options.expectedVersion !== undefined && existingParsed.meta.version !== options.expectedVersion)
      || (options.expectedRaw !== undefined && options.expectedRaw !== existingRaw)) {
      recordCognitionWriteDiagnostic(userId, { kind: 'version_conflict', source: 'ontology_md_store', ontologyId: cleanId, code: 'version_conflict' });
      throw new OntologyMdError('version_conflict', 'Ontology was modified elsewhere; reload and retry');
    }
    await options.assertCurrent?.();
    if (readMarkdown(assertOntologyPath(mdPath, 'file')) !== existingRaw) {
      recordCognitionWriteDiagnostic(userId, { kind: 'version_conflict', source: 'ontology_md_store', ontologyId: cleanId, code: 'concurrent_edit' });
      throw new OntologyMdError('version_conflict', 'Ontology was modified elsewhere; reload and retry');
    }
    beginCognitionCommit(userId);
    fs.rmSync(assertOntologyPath(dir), { recursive: true, force: true });
    notifyCognitionWrite(userId, 'ontology', 'remove', cleanId);
  });
}

export interface OntologyMdSearchHit {
  ontologyId: string;
  ontologyTitle: string;
  section: 'ontology' | 'concept' | 'entity' | 'rule' | 'issue';
  title: string;
  snippet: string;
  matchField?: 'title' | 'condition' | 'body' | 'entity' | 'concept' | 'issue';
  anchorId?: string;
}

export function searchOntologiesMd(
  userId: string,
  query: string,
  options: { includeArchived?: boolean; ontologyId?: string; limit?: number } = {},
): OntologyMdSearchHit[] {
  const rawQuery = String(query || '').trim();
  if (!rawQuery) return [];
  const condPrefix = /^(?:适用(?:条件|范围|场景)?|condition)\s*[：:]\s*(.+)$/i.exec(rawQuery);
  const conditionOnly = Boolean(condPrefix);
  const q = (condPrefix ? condPrefix[1] : rawQuery).trim().toLowerCase();
  if (!q) return [];
  const limit = Math.max(1, Math.min(options.limit ?? 50, 200));
  const list = options.ontologyId
    ? (() => {
      const single = readOntologyMd(userId, options.ontologyId!);
      return single ? [summarizeOntologyMd(single.parsed)] : [];
    })()
    : listOntologiesMd(userId, { includeArchived: options.includeArchived });

  const hits: OntologyMdSearchHit[] = [];
  for (const item of list) {
    if (hits.length >= limit) break;
    const doc = readOntologyMd(userId, item.id);
    if (!doc) continue;
    const { parsed } = doc;
    const push = (hit: OntologyMdSearchHit) => {
      if (hits.length < limit) hits.push(hit);
    };

    if (!conditionOnly && `${parsed.meta.title} ${parsed.meta.description}`.toLowerCase().includes(q)) {
      push({
        ontologyId: item.id,
        ontologyTitle: parsed.meta.title,
        section: 'ontology',
        title: parsed.meta.title,
        snippet: (parsed.meta.description || parsed.meta.title).slice(0, 160),
        matchField: 'title',
      });
    }
    if (!conditionOnly) {
      for (const c of parsed.concepts) {
        if (`${c.name} ${c.description} ${c.boundary}`.toLowerCase().includes(q)) {
          push({
            ontologyId: item.id,
            ontologyTitle: parsed.meta.title,
            section: 'concept',
            title: c.name,
            snippet: [c.description, c.boundary].filter(Boolean).join(' · ').slice(0, 160),
            matchField: 'concept',
            ...(c.anchorId ? { anchorId: c.anchorId } : {}),
          });
        }
      }
      for (const e of parsed.entities) {
        const blob = [
          e.name,
          e.entityType,
          e.summary,
          ...e.relations.map((r) => `${r.predicate} ${r.target} ${r.note || ''}`),
          ...e.facts.map((f) => `${f.key} ${f.value}`),
        ].join(' ');
        if (blob.toLowerCase().includes(q)) {
          push({
            ontologyId: item.id,
            ontologyTitle: parsed.meta.title,
            section: 'entity',
            title: e.name,
            snippet: (e.summary || e.facts.map((f) => `${f.key}: ${f.value}`).join(' · ') || e.relations.map((r) => `${r.predicate} → ${r.target}`).join(' · ')).slice(0, 160),
            matchField: 'entity',
            ...(e.anchorId ? { anchorId: e.anchorId } : {}),
          });
        }
      }
    }
    for (const r of parsed.rules) {
      const condLower = r.condition.toLowerCase();
      const titleLower = r.title.toLowerCase();
      const bodyLower = `${r.body} ${r.exception}`.toLowerCase();
      let matchField: OntologyMdSearchHit['matchField'] | null = null;
      if (conditionOnly) {
        if (condLower.includes(q)) matchField = 'condition';
      } else if (titleLower.includes(q)) {
        matchField = 'title';
      } else if (condLower.includes(q)) {
        matchField = 'condition';
      } else if (bodyLower.includes(q)) {
        matchField = 'body';
      } else if (`${titleLower} ${condLower} ${bodyLower}`.includes(q)) {
        matchField = 'body';
      }
      if (matchField) {
        push({
          ontologyId: item.id,
          ontologyTitle: parsed.meta.title,
          section: 'rule',
          title: r.title,
          snippet: (r.condition ? `适用：${r.condition} · ${r.body}` : r.body).slice(0, 160),
          matchField,
          ...(r.anchorId ? { anchorId: r.anchorId } : {}),
        });
      }
    }
    if (!conditionOnly) {
      for (const issue of parsed.openIssues) {
        if (issue.text.toLowerCase().includes(q)) {
          push({
            ontologyId: item.id,
            ontologyTitle: parsed.meta.title,
            section: 'issue',
            title: issue.text.slice(0, 60),
            snippet: issue.text.slice(0, 160),
            matchField: 'issue',
          });
        }
      }
    }
  }
  return hits;
}

export interface OntologyMdGraphNode {
  id: string;
  label: string;
  kind: 'ontology' | 'concept' | 'entity' | 'rule' | 'skill';
  subLabel?: string;
  ontologyId?: string;
}

export interface OntologyMdGraphEdge {
  source: string;
  target: string;
  label: string;
  status?: string;
}

export interface OntologyMdGraph {
  nodes: OntologyMdGraphNode[];
  edges: OntologyMdGraphEdge[];
}

export function buildOntologyMdGraph(userId: string, ontologyId?: string): OntologyMdGraph {
  const nodes = new Map<string, OntologyMdGraphNode>();
  const edges: OntologyMdGraphEdge[] = [];
  const edgeKeys = new Set<string>();

  const addNode = (node: OntologyMdGraphNode) => {
    if (!nodes.has(node.id)) nodes.set(node.id, node);
  };
  const addEdge = (source: string, target: string, label: string, status?: string) => {
    if (source === target) return;
    const key = `${source}|${label}|${target}`;
    if (edgeKeys.has(key)) return;
    edgeKeys.add(key);
    edges.push({ source, target, label, ...(status ? { status } : {}) });
  };

  const docs: OntologyMdDocument[] = ontologyId
    ? (() => {
      const single = readOntologyMd(userId, ontologyId);
      return single ? [single] : [];
    })()
    : listOntologiesMd(userId, { includeArchived: false })
      .map((s) => readOntologyMd(userId, s.id))
      .filter((d): d is OntologyMdDocument => d !== null);

  for (const doc of docs) {
    const { parsed } = doc;
    const ontNodeId = `ontology:${doc.id}`;
    if (!ontologyId) {
      addNode({ id: ontNodeId, label: parsed.meta.title, kind: 'ontology', subLabel: parsed.meta.scope, ontologyId: doc.id });
    }
    const entityIdFor = (name: string) => `entity:${name}`;

    for (const entity of parsed.entities) {
      const eid = entityIdFor(entity.name);
      addNode({ id: eid, label: entity.name, kind: 'entity', subLabel: entity.entityType || undefined, ontologyId: doc.id });
      if (!ontologyId) addEdge(ontNodeId, eid, '包含');
      for (const rel of entity.relations) {
        const targetId = rel.targetKind === 'skill'
          ? `skill:${rel.target}`
          : rel.targetKind === 'ontology'
            ? `ontology:${rel.target}`
            : entityIdFor(rel.target);
        addNode({
          id: targetId,
          label: rel.target,
          kind: rel.targetKind === 'skill' ? 'skill' : rel.targetKind === 'ontology' ? 'ontology' : 'entity',
          ontologyId: rel.targetKind === 'entity' ? doc.id : undefined,
        });
        addEdge(eid, targetId, rel.predicate, rel.status);
      }
    }

    for (const rule of parsed.rules) {
      const rid = `rule:${doc.id}:${rule.title}`;
      addNode({
        id: rid,
        label: rule.title,
        kind: 'rule',
        subLabel: rule.unconditional ? '通用' : (rule.condition || '按场景'),
        ontologyId: doc.id,
      });
      if (!ontologyId) addEdge(ontNodeId, rid, '规则');
      for (const rawLink of rule.links) {
        const isSkill = /^skill:/i.test(rawLink);
        const isOnt = /^ontology:/i.test(rawLink);
        const cleanTarget = isSkill ? rawLink.slice(6).trim() : isOnt ? rawLink.slice(9).trim() : rawLink.trim();
        const targetId = isSkill ? `skill:${cleanTarget}` : isOnt ? `ontology:${cleanTarget}` : entityIdFor(cleanTarget);
        addNode({
          id: targetId,
          label: cleanTarget,
          kind: isSkill ? 'skill' : isOnt ? 'ontology' : 'entity',
          ontologyId: !isSkill && !isOnt ? doc.id : undefined,
        });
        addEdge(rid, targetId, isSkill ? '关联技能' : '涉及');
      }
    }

    for (const link of parsed.meta.links) {
      const isSkill = /^skill:/i.test(link.target);
      const isOnt = /^ontology:/i.test(link.target);
      const cleanTarget = isSkill ? link.target.slice(6).trim() : isOnt ? link.target.slice(9).trim() : link.target.trim();
      const targetId = isSkill ? `skill:${cleanTarget}` : isOnt ? `ontology:${cleanTarget}` : entityIdFor(cleanTarget);
      addNode({ id: ontNodeId, label: parsed.meta.title, kind: 'ontology', subLabel: parsed.meta.scope, ontologyId: doc.id });
      addNode({ id: targetId, label: cleanTarget, kind: isSkill ? 'skill' : isOnt ? 'ontology' : 'entity' });
      addEdge(ontNodeId, targetId, link.relation || '关联');
    }
  }

  return { nodes: [...nodes.values()], edges };
}
