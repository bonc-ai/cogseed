/** Forks a BOT checkpoint into a separate conversation and workspace. The
 * preparing row is excluded from BOT selection until both stores are ready. */
import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { t } from '../../i18n';
import { captureSessionAccountGuard } from '../session-account';
import { DEFAULT_USER_WORKSPACE } from '../../paths';
import { safeId, writeTextAtomicSync } from '../../storage';
import { fileEditLock } from '../../util/locks';
import { canonicalizePath, isPathAllowed } from '../../util/path-sandbox';
import { conversationLayout } from '../../util/project-layout';
import {
  captureConversationSourceScopeGuard, createConversation, getConversationMessageSourceSnapshot,
  getConversationSourceSnapshot, updateConversationAtomic, type Conversation, type MessageRecord,
} from '../chats';
import { resolveReceptionWorkspaceReadOnly } from '../group_chat/conv_workspace';
import { setCodingProjectDir } from '../group_chat/state';
import { resolvePersonalBotAgent, validatePersonalBotSpace } from '../personal_bot';
import { materializeWorkspaceCheckpointFork, readWorkspaceCheckpoint, type WorkspaceCheckpoint } from './workspace-checkpoints';

const preparing = 'checkpoint-branch-preparing';
const ready = 'checkpoint-branch';
const historyByteLimit = 8 * 1024 * 1024;

function unavailable() {
  return Object.assign(new Error('Checkpoint branch or its workspace is unavailable'), { code: 'E_CHECKPOINT_BRANCH_UNAVAILABLE' });
}

function digest(parts: string[]): string {
  return createHash('sha256').update(JSON.stringify(parts)).digest('hex');
}

function workspacePath(userId: string, cid: string): string {
  return path.join(canonicalizePath(DEFAULT_USER_WORKSPACE), `checkpoint-${digest([userId, cid]).slice(0, 32)}`);
}

function realDirectory(directory: string): fs.Stats {
  const stat = fs.lstatSync(directory, { throwIfNoEntry: false });
  if (!stat?.isDirectory() || fs.realpathSync(directory) !== directory) throw unavailable();
  return stat;
}

export async function captureCheckpointBranchWorkspace(userId: string, conversation: Conversation): Promise<() => void> {
  if (conversation.kind !== ready) throw unavailable();
  const directory = workspacePath(userId, conversation.conversation_id);
  const resolved = await resolveReceptionWorkspaceReadOnly(userId, conversation.conversation_id, conversation, { includeLogicalRoot: true });
  if (resolved?.source !== 'explicit' || resolved.root !== directory || resolved.logicalRoot !== directory) throw unavailable();
  const stat = realDirectory(directory);
  const stateFile = conversationLayout(userId, conversation.conversation_id, conversation.project_id ?? null).stateFile;
  return () => {
    const live = realDirectory(directory);
    const state = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
    if (live.dev !== stat.dev || live.ino !== stat.ino || state.coding_project_dir_explicit !== true
      || state.coding_project_dir !== directory) throw unavailable();
  };
}

async function readHistory(userId: string, source: Conversation, checkpoint: WorkspaceCheckpoint) {
  const anchor = checkpoint.historyAnchor;
  if (!anchor) return { messages: [], assertCurrent: async () => {} };
  if (!anchor.frontier || anchor.frontier.bytes > historyByteLimit) throw unavailable();
  const snapshot = await getConversationMessageSourceSnapshot(userId, source.conversation_id, source.project_id ?? null, anchor.frontier);
  const pages: MessageRecord[][] = [];
  let cursor: number | null = snapshot.frontier.bytes;
  do {
    const page = await snapshot.page(200, cursor);
    pages.unshift(page.history);
    cursor = page.nextCursor;
  } while (cursor !== null);
  const rows = pages.flat();
  if (rows.at(-1)?.id !== anchor.messageId) throw unavailable();
  const seen = new Set<string>();
  const messages = rows.reverse().filter(row => {
    if (!safeId(row.id) || seen.has(row.id)) return false;
    seen.add(row.id);
    // The branch carries authored text only. Callbacks, delegation, tool
    // receipts and action cards remain bound to the original conversation.
    return !row.deleted_at && !row.system_kind && !row.task_learning_deny_refs && !row.task_learning_unresolved
      && (row.from === 'user' || row.to?.includes('user')) && typeof row.text === 'string' && row.text.trim();
  }).reverse();
  await snapshot.assertCurrent();
  return { messages, assertCurrent: snapshot.assertCurrent };
}

function seedHistory(file: string, messages: MessageRecord[]) {
  const body = messages.map(message => JSON.stringify(message) + '\n').join('');
  const current = fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '';
  if (current === body) return;
  if (current) throw unavailable();
  writeTextAtomicSync(file, body);
}

export async function forkWorkspaceCheckpoint(userId: string, sourceCid: string, checkpointId: string, requestId: string) {
  if (!safeId(sourceCid) || !safeId(checkpointId) || !safeId(requestId)) throw unavailable();
  const account = captureSessionAccountGuard(userId);
  const cid = `branch-${digest([userId, sourceCid, checkpointId, requestId]).slice(0, 32)}`;
  return fileEditLock(`workspace-checkpoint-branch:${cid}`).runExclusive(async () => {
    account();
    const original = await getConversationSourceSnapshot(userId, sourceCid);
    const source = original?.conversation;
    const assistantId = source?.personal_bot_agent_id;
    if (!source || !assistantId || source.kind === preparing) throw unavailable();
    const spaceId = source.space_id || null;
    const projectId = source.project_id ?? null;
    if (!spaceId && (source.personal_bot_default_scope !== true || projectId)) throw unavailable();
    const sourceCurrent = captureConversationSourceScopeGuard(userId, source);
    const current = () => { account(); sourceCurrent(); return true; };
    await resolvePersonalBotAgent(userId, assistantId, { submit: true });
    await validatePersonalBotSpace(userId, spaceId, assistantId, undefined, 'execute');
    current();
    const existing = (await getConversationSourceSnapshot(userId, cid))?.conversation;
    const checkDestination = (row: Conversation) => {
      if ((row.kind !== ready && row.kind !== preparing) || row.personal_bot_agent_id !== assistantId
        || (row.space_id || null) !== spaceId || (row.project_id ?? null) !== projectId) throw unavailable();
    };
    const result = (row: Conversation) => ({ cid, assistantId, spaceId, title: row.title, updatedAt: row.updated_at });
    if (existing?.kind === ready) {
      checkDestination(existing);
      (await captureCheckpointBranchWorkspace(userId, existing))();
      current();
      return result(existing);
    }
    const checkpoint = await readWorkspaceCheckpoint(userId, sourceCid, checkpointId);
    const history = await readHistory(userId, source, checkpoint);
    const directory = workspacePath(userId, cid);
    const sourceWorkspace = await resolveReceptionWorkspaceReadOnly(userId, sourceCid, source);
    if (!sourceWorkspace || isPathAllowed(directory, [sourceWorkspace.root]) || isPathAllowed(sourceWorkspace.root, [directory])) throw unavailable();
    current();
    const branch = await createConversation(userId, {
      conversationId: cid, kind: preparing, agentId: assistantId, personalBotAgentId: assistantId,
      ...(spaceId ? { spaceId } : { personalBotDefaultScope: true }),
      ...(projectId ? { projectId } : {}), title: t('checkpoint.branch_title', { title: source.title }), isCurrent: current,
    });
    current();
    checkDestination(branch);
    fs.mkdirSync(path.dirname(directory), { recursive: true });
    if (!fs.existsSync(directory)) fs.mkdirSync(directory, { mode: 0o700 });
    realDirectory(directory);
    if (!existing && fs.readdirSync(directory).length) throw unavailable();
    current();
    await setCodingProjectDir(userId, cid, directory, { explicit: true, isCurrent: current });
    current();
    await materializeWorkspaceCheckpointFork(userId, sourceCid, checkpointId, cid, { resume: !!existing });
    await history.assertCurrent();
    current();
    const layout = conversationLayout(userId, cid, projectId);
    const authored = history.messages.map((row): MessageRecord => ({
      id: `fork-${digest([cid, row.id]).slice(0, 32)}`, ts: row.ts, from: row.from,
      to: (row.to ?? []).filter(id => id === assistantId || id === 'user'), text: row.text,
    }));
    seedHistory(layout.messageFile, authored);
    seedHistory(layout.visibilityFile(assistantId), authored.filter(message => message.from === assistantId || message.to.includes(assistantId)));
    const published = await updateConversationAtomic(userId, cid, row => {
      checkDestination(row);
      return row.kind === preparing ? { kind: ready, title_manually_set: true } : null;
    }, projectId, current);
    if (!published) throw unavailable();
    return result(published);
  });
}
