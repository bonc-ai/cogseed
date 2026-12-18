/**
 * Archive a completed run's scoped outputs and referenced attachments.
 * Retain account, conversation and space authority to the exclusive publish.
 * Library owners index only new versions. The completed root owns the
 * archive receipt independently of the original task's delivery status.
 */
import { createHash } from 'node:crypto';
import { archiveWithReceipt, type ArchiveBatch, type MissingArchiveSource } from './kb_task_archive_receipts';
import { streamFileSha256 } from '../util/sha256';
import * as fs from 'node:fs';
import * as path from 'node:path';

import { createLogger } from '../logger';
import { maskId } from '../util/log-redact';
import type { TaskTerminalEvent, TaskTerminalListener } from './group_chat/bus';
import { subscribeTaskTerminals } from './group_chat/bus';
import { spaceMetaFile } from '../paths';
import { createReadInputProof } from '../util/read-input-proof';
import { isPathAllowed } from '../util/path-sandbox';
import { captureSessionAccountGuard } from './session-account';
import { getSpace } from './spaces';
import { getConversationWorkspaceReadRoots } from './group_chat/conv_workspace';
import { isPublishedOutputSnapshot } from './cogseed_backend/published-output-snapshots';
import type { GroupMessage } from './group_chat/visibility';
import * as chats from './chats';
import * as contexts from './contexts';
import * as attachments from './chat_attachments';
import * as spaceFiles from './project_files';

const log = createLogger('kb-task-auto-archive');

/** 归档目录在个人库/空间库 contexts 下的根目录。 */
export const ARCHIVE_ROOT = 'from-tasks';
/** 子目录 slug 最大长度（保留余量给文件与扩展名）。 */
const MAX_SLUG_LEN = 40;
/** produced 消息读取上限。 */
const READ_LIMIT = 500;

/** kb_indexer.kindFor 可索引的扩展名集合（个人/空间 contexts 均支持）。
 *  与其保持同源语义：TEXT + pdf/docx/xlsx/pptx + image。html 属 text 会索引，
 *  但整站多文件网页不作为"任务产物"自动收（避免源码噪音）。 */
const INDEXABLE_EXTS = new Set<string>([
  '.md', '.markdown', '.txt', '.csv', '.tsv', '.json', '.yaml', '.yml', '.log',
  '.html', '.htm', '.xml', '.toml', '.ini', '.conf',
  '.py', '.pyi', '.ts', '.tsx', '.js', '.jsx', '.mjs', '.cjs',
  '.sh', '.bash', '.zsh', '.ps1', '.cmd', '.bat', '.rb', '.go', '.rs', '.java', '.kt',
  '.c', '.cpp', '.cc', '.h', '.hpp', '.css', '.scss', '.less',
  '.sql', '.graphql', '.gql',
  '.pdf', '.docx', '.docm', '.xlsx', '.xlsm', '.pptx', '.pptm',
  '.png', '.jpg', '.jpeg', '.webp', '.gif',
]);

export interface TaskAutoArchiveResult {
  /** 归档目录相对路径（个人库 relPath 或空间库 relPath）。 */
  dir: string;
  spaceId?: string;
  archived: string[];
  skipped: string[];
  failed: Array<{ name: string; error: string }>;
}

export interface ArchiveSource {
  /** 绝对源文件路径。 */
  absPath: string;
  expectedSha256?: string;
  /** 建议文件名（basename）。 */
  name: string;
  /** produced 或 attachment。 */
  source: 'produced' | 'attachment';
}

/**
 * 从消息 produced[] 收集"应归档"的候选文件（去重、过滤）。
 * 只返回仍存在、非 process 临时文件、扩展名可被 kb 索引的条目。
 */
export function collectProducedSources(
  messages: GroupMessage[], options?: { assertSource: (absPath: string) => void },
): ArchiveSource[] {
  const seen = new Set<string>();
  const out: ArchiveSource[] = [];
  for (const msg of messages || []) {
    if (options && msg.produced !== undefined && !Array.isArray(msg.produced)) throw new Error('invalid produced files');
    for (const produced of Array.isArray(msg.produced) ? msg.produced : []) {
      if (typeof produced !== 'string' || !path.isAbsolute(produced)) {
        if (options) throw new Error('invalid produced path');
        continue;
      }
      const absPath = path.resolve(produced);
      const name = path.basename(absPath);
      if (!name || name.startsWith('.') || name === '_INDEX.md') continue;
      const ext = path.extname(name).toLowerCase();
      if (!INDEXABLE_EXTS.has(ext)) continue;
      if (seen.has(absPath)) continue;
      options?.assertSource(absPath);
      const st = fs.lstatSync(absPath, { throwIfNoEntry: false });
      if (!st?.isFile() || st.size === 0) {
        if (options) throw new Error('produced file unavailable');
        continue;
      }
      seen.add(absPath);
      out.push({ absPath, name, source: 'produced' });
    }
  }
  return out;
}

/** 由 userId/cid 解析会话附件为可归档候选（含过滤）。 */
export function resolveAttachmentSources(
  userId: string,
  cid: string,
  attachmentsInfo: Pick<attachments.AttachmentInfo, 'name'>[],
): ArchiveSource[] {
  const out: ArchiveSource[] = [];
  for (const info of attachmentsInfo || []) {
    const name = info.name;
    if (!name || name.startsWith('.') || name === '_INDEX.md') continue;
    const ext = path.extname(name).toLowerCase();
    if (!INDEXABLE_EXTS.has(ext)) continue;
    const res = attachments.resolveAttachmentAbsPath(userId, cid, name);
    if (!res.ok) throw new Error('archive attachment unavailable');
    out.push({ absPath: res.absPath, name: info.name, source: 'attachment' });
  }
  return out;
}

/** 生成安全子目录名：基于会话标题或回退 cid。 */
export function slugForConversation(title: string | undefined, cid: string): string {
  const raw = (title && title.trim()) || `task-${cid}`;
  // eslint-disable-next-line no-control-regex
  const cleaned = raw
    .replace(/[\\/:*?"<>|\u0000-\u001f]/g, '-')
    .replace(/\s+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^[.\-]+/, '')
    .slice(0, MAX_SLUG_LEN)
    .replace(/[.\-]+$/, '');
  return cleaned || `task-${cid}`;
}

async function captureArchiveTarget(userId: string, cid: string) {
  // Capture synchronously, including A -> B -> A while the index is loading.
  const account = captureSessionAccountGuard(userId);
  const source = await chats.getConversationSourceSnapshot(userId, cid);
  if (!source || source.conversation.conversation_id !== cid) throw new Error('conversation unavailable');
  const spaceId = source.conversation.space_id;
  const proof = createReadInputProof();
  if (spaceId) {
    proof.file(spaceMetaFile(userId, spaceId));
    if ((await getSpace(userId, spaceId))?.space_id !== spaceId) throw new Error('space unavailable');
  }
  const assertCurrent = () => { account(); source.assertCurrent(); proof.assertCurrent(); };
  assertCurrent();
  return { conversation: source.conversation, assertCurrent };
}

function archiveFailure(dir: string, error: string): TaskAutoArchiveResult {
  return { dir, archived: [], skipped: [], failed: [{ name: dir, error }] };
}

function validSegment(name: string): boolean {
  return !!name && !name.startsWith('.') && !/[\\/:\0]/.test(name) && name === name.trim();
}

async function publishSources(
  userId: string, spaceId: string | undefined, slug: string,
  sources: ArchiveSource[], assertCurrent: () => void,
): Promise<TaskAutoArchiveResult> {
  const dir = `${ARCHIVE_ROOT}/${slug}`;
  if (!validSegment(slug)) return archiveFailure(dir, 'invalid_archive_directory');
  const result: TaskAutoArchiveResult = { dir, spaceId, archived: [], skipped: [], failed: [] };
  for (const src of sources) {
    if (!validSegment(src.name) || src.name === '_INDEX.md' || !INDEXABLE_EXTS.has(path.extname(src.name).toLowerCase())) {
      result.failed.push({ name: src.name, error: 'invalid_archive_name' });
      continue;
    }
    try {
      assertCurrent();
      const rel = `${dir}/${src.name}`;
      const receipt = spaceId
        ? await spaceFiles.archiveSpaceFile(userId, spaceId, src.absPath, rel, assertCurrent, { expectedSha256: src.expectedSha256 })
        : await contexts.archiveContextFileForUser(userId, src.absPath, rel, assertCurrent, src.expectedSha256);
      if (!receipt?.path || typeof receipt.skipped !== 'boolean') throw new Error('missing receipt');
      (receipt.skipped ? result.skipped : result.archived).push(receipt.path);
    } catch (cause) {
      // A failed source can be independent, but a revoked batch cannot continue.
      try { assertCurrent(); }
      catch {
        result.failed.push({ name: src.name, error: 'archive_scope_changed' });
        break;
      }
      result.failed.push({ name: src.name, error: (cause as NodeJS.ErrnoException)?.code === 'E_ARCHIVE_TARGET'
        ? 'archive_target_unavailable' : 'archive_write_unconfirmed' });
    }
  }
  return result;
}

/** Trusted internal callers may already have resolved their source files. */
export async function archiveSourcesToLibrary(
  userId: string, cid: string, slug: string, sources: ArchiveSource[],
): Promise<TaskAutoArchiveResult> {
  try {
    const target = await captureArchiveTarget(userId, cid);
    return await publishSources(userId, target.conversation.space_id, slug, sources, target.assertCurrent);
  } catch {
    return archiveFailure(`${ARCHIVE_ROOT}/${slug}`, 'archive_scope_unavailable');
  }
}

export interface TaskAutoArchiveInput {
  userId: string;
  conversationId: string;
  runId: string;
  taskId?: string;
  anchorMessageId?: string;
  finishedMessageId?: string;
  status: TaskTerminalEvent['status'];
}

/** The terminal aggregate and the collaboration ledger have distinct ids
 * for ordinary chats. Only the exact persisted user anchor can join them.
 * Restrict even a resumed ledger to this submission's terminal boundaries. */
function archiveRunMessages(history: GroupMessage[], input: TaskAutoArchiveInput): GroupMessage[] {
  const locate = (id: string) => {
    const index = history.findIndex(msg => msg.id === id);
    if (index < 0 || history[index].deleted_at || history.some((msg, i) => i !== index && msg.id === id)) {
      throw new Error('archive message boundary unavailable');
    }
    return index;
  };
  const start = input.anchorMessageId ? locate(input.anchorMessageId) : 0;
  const end = input.finishedMessageId ? locate(input.finishedMessageId) : history.length - 1;
  const anchor = input.anchorMessageId ? history[start] : undefined;
  if ((anchor && anchor.from !== 'user') || end < start) throw new Error('invalid archive boundaries');
  const ledger = anchor?.run_id ?? input.runId;
  if (!ledger || typeof ledger !== 'string') throw new Error('archive run unavailable');
  return history.slice(start, end + 1).filter(msg => !msg.deleted_at && (msg === anchor || msg.run_id === ledger));
}

/** Never promote historical outputs or unsubmitted attachments to the
 * conversation's current space. Only host records for this run are eligible. */
export async function archiveTaskConversationArtifacts(
  input: TaskAutoArchiveInput,
): Promise<TaskAutoArchiveResult | null> {
  if (input.status !== 'completed') return null;
  try {
    if (input.taskId) return await archiveWithReceipt(input.userId, input.taskId, input, prepareBatch);
    const batch = await prepareBatch(input);
    if (!batch) return null;
    if ('unavailable' in batch) throw new Error('archive source unavailable');
    return await batch.publish(batch.assertCurrent);
  } catch (error) {
    return archiveFailure(ARCHIVE_ROOT, error instanceof Error && error.message === 'archive_run_scope_unavailable'
      ? error.message : 'archive_source_unavailable');
  }
}

export async function retryTaskArchive(userId: string, taskId: string, revision: number) {
  return archiveWithReceipt(userId, taskId, { revision }, prepareBatch);
}

async function prepareBatch(input: TaskAutoArchiveInput, savedSlug?: string): Promise<ArchiveBatch | MissingArchiveSource | null> {
  const { userId, conversationId: cid, runId } = input;
  const target = await captureArchiveTarget(userId, cid);
  const conv = target.conversation;
  const messages = await chats.getConversationMessageSourceSnapshot(userId, cid, conv.project_id ?? null);
  const page = await messages.page(READ_LIMIT);
  const history = page.history;
  // A later turn may have pushed this terminal out of the newest page.
  let before = page.nextCursor;
  while (savedSlug && input.anchorMessageId && !history.some(row => row.id === input.anchorMessageId) && before !== null) {
    const older = await messages.page(READ_LIMIT, before);
    history.unshift(...older.history);
    before = older.nextCursor;
  }
  const current = archiveRunMessages(history, input);
  const outputs = current.filter(msg => msg.from !== 'user'
    && (msg.turn_end || msg.produced !== undefined));
  if (!runId || !outputs.length || outputs.some(msg => {
    const scope = msg.source_scope;
    return scope?.version !== 1 || !scope.assistant_id || scope.assistant_id !== msg.from
      || scope.workspace_id !== (conv.space_id ?? null)
      || (scope.project_id ?? null) !== (conv.project_id ?? null);
  })) throw new Error('archive_run_scope_unavailable');

  const names = new Set(current.filter(msg => msg.from === 'user').flatMap(msg => msg.attachments ?? []));
  const roots = outputs.some(msg => msg.produced !== undefined)
    ? await getConversationWorkspaceReadRoots(userId, cid, conv) : [];
  const assertSource = (file: string) => {
    if (!isPathAllowed(file, roots) && !isPublishedOutputSnapshot(userId, cid, file)) {
      throw new Error('archive source outside conversation');
    }
  };
  const ledger = current.find(message => message.id === input.anchorMessageId)?.run_id ?? runId;
  let produced: ArchiveSource[];
  try {
    produced = collectProducedSources(outputs, { assertSource });
  } catch (error) {
    if (!outputs.some(message => Array.isArray(message.produced) && message.produced.length)) throw error;
    return { ledger, unavailable: true, assertCurrent() { target.assertCurrent(); messages.assertUnchanged(); } };
  }
  const sources = [
    ...produced,
    ...resolveAttachmentSources(userId, cid, [...names].map(name => ({ name }))),
  ];
  const assertCurrent = () => {
    target.assertCurrent();
    messages.assertUnchanged();
    for (const src of produced) assertSource(src.absPath);
  };
  assertCurrent();
  if (!sources.length) return null;
  const slug = savedSlug ?? slugForConversation(conv.title, cid);
  for (const source of sources) {
    // Published versions already carry their digest. The owner checks the
    // staged bytes before its exclusive link, including on a manual retry.
    source.expectedSha256 = isPublishedOutputSnapshot(userId, cid, source.absPath)
      ? path.basename(path.dirname(source.absPath)) : await streamFileSha256(source.absPath);
  }
  const fingerprint = createHash('sha256').update(JSON.stringify([
    userId, cid, runId, ledger, input.anchorMessageId, input.finishedMessageId, slug,
    conv.space_id, conv.project_id, conv.personal_bot_agent_id, conv.personal_bot_default_scope,
    outputs.map(message => [message.id, message.from, message.produced]), sources,
  ])).digest('hex');
  assertCurrent();
  return { ledger, slug, fingerprint, assertCurrent,
    publish: guard => publishSources(userId, conv.space_id, slug, sources, guard) };
}

type TerminalSubscribe = (listener: TaskTerminalListener) => () => void;

export interface TaskAutoArchiveRuntime {
  subscribe?: TerminalSubscribe;
  archive?: (input: TaskAutoArchiveInput) => Promise<TaskAutoArchiveResult | null>;
}

/** A missing receipt may follow a successful disk write. Never schedule an
 * automatic retry or log success for an unconfirmed result. */
export function startTaskAutoArchiveOrchestrator(
  runtime: TaskAutoArchiveRuntime = {},
): () => void {
  const subscribe = runtime.subscribe || subscribeTaskTerminals;
  const archive = runtime.archive || archiveTaskConversationArtifacts;
  const seen = new Set<string>();
  const listener: TaskTerminalListener = (event) => {
    if (event.status !== 'completed') return;
    const key = JSON.stringify([event.user_id, event.conversation_id, event.run_id]);
    if (seen.has(key)) return;
    seen.add(key);
    const runArchive = async (): Promise<void> => {
      const ids = { user: maskId(event.user_id), conversationId: event.conversation_id, runId: event.run_id };
      try {
        const result = await archive({
          userId: event.user_id,
          conversationId: event.conversation_id,
          runId: event.run_id,
          taskId: event.cogseed_task_id,
          anchorMessageId: event.anchor_message_id,
          finishedMessageId: event.finished_message_id,
          status: event.status,
        });
        if (result === null) return;
        const counts = { ...ids, archived: result.archived.length, skipped: result.skipped.length, failed: result.failed.length };
        if (counts.failed) log.warn('task auto archive failed', { ...counts, errorCode: result.failed[0].error });
        else if (counts.archived) log.info('task auto archive', counts);
      } catch {
        log.warn('task auto archive failed', { ...ids, errorCode: 'task_auto_archive_unconfirmed' });
      }
    };
    void runArchive();
  };

  const unsubscribe = subscribe(listener);
  return () => {
    unsubscribe();
    seen.clear();
  };
}
