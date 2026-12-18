import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import AdmZip from 'adm-zip';
import { captureSessionAccountGuard } from '../model/core-agent/session-store';
import { safeId } from '../storage';
import { createReadInputProof } from '../util/read-input-proof';
import { warmConversationSpace, mediaMimeFor, resolveLocalMediaPath, resolveLocalPreviewPath } from './chat_attachments';
import { inspectArtifactIndex, MAX_ARTIFACT_FILES, MAX_BYTES_PER_FILE, MAX_BYTES_TOTAL, resolveArtifactDir, resolveArtifactFilePath } from './chat_artifacts';
import { getConversationMessageSourceSnapshot, getConversationSourceSnapshot, listPersonalBotConversationSources } from './chats';
import { resolvePersonalBotAgent, validatePersonalBotSpace } from './personal_bot';
import { capturePersonalBotFileScope } from './personal_bot_file_scope';
import type { MessageRecord } from './chats';
import { readRun, runFileOf } from './group_chat/run_store';
import { verifyDelegationProjection } from './personal_bot_delegation';
import { verifyPeerOutputs, verifyPeerSnapshot } from './p3394_bridge/peer-outputs';
import { gatewayExecutorName } from './p3394_bridge/team-projection';
import { isPublishedOutputSnapshot } from './cogseed_backend/published-output-snapshots';
import { isProducedExt } from './produced-file-extensions';

const MAX_RESULTS = 100;
const IMAGE_EXTENSIONS = new Set(['.png', '.jpeg', '.jpg', '.webp', '.gif', '.svg', '.bmp', '.ico']);
const OFFICE_EXTENSIONS = new Set(['.docx', '.xlsx', '.pptx']);
const TEXT_EXTENSIONS = new Set(['.md', '.markdown', '.txt', '.csv', '.tsv', '.json', '.yaml', '.yml', '.log', '.xml']);

interface ArtifactScope {
  assistantId: string;
  spaceId?: string | null;
}

type PreviewKind = 'text' | 'office' | 'image' | 'frame';

type Output = {
  id: string;
  cid: string;
  name: string;
  timestamp: string;
  executor?: string;
  producer?: string;
} & ({ kind: 'file'; path: string; previewKind?: PreviewKind }
  | { kind: 'web'; path: string; artifactId: string; previewKind: 'frame' });

function missingFile(error: unknown): boolean {
  return (error as NodeJS.ErrnoException)?.code === 'ENOENT';
}

function unreadableSpace(error: unknown): boolean {
  const code = (error as { code?: string })?.code;
  return code === 'space_unavailable' || code === 'agent_outside_space';
}

function previewKind(file: string): PreviewKind | undefined {
  const ext = path.extname(file).toLowerCase();
  if (IMAGE_EXTENSIONS.has(ext)) return 'image';
  if (OFFICE_EXTENSIONS.has(ext)) return 'office';
  if (TEXT_EXTENSIONS.has(ext)) return 'text';
  if (ext === '.pdf' || ext === '.html' || ext === '.htm') return 'frame';
}

async function captureScope(userId: string, input: ArtifactScope) {
  const account = captureSessionAccountGuard(userId);
  const proof = createReadInputProof();
  if (input?.spaceId !== undefined && input.spaceId !== null && !safeId(input.spaceId)) throw new Error('invalid space');
  const { agent_id: assistantId } = await resolvePersonalBotAgent(userId, input?.assistantId, { proof });
  if (input.spaceId !== undefined) await validatePersonalBotSpace(userId, input.spaceId, assistantId, proof, 'read');
  const assertCurrent = () => { account(); proof.assertCurrent(); };
  assertCurrent();
  return { assistantId, spaceId: input.spaceId, assertCurrent };
}

function outputId(cid: string, kind: string, identity: string): string {
  return crypto.createHash('sha256').update(JSON.stringify([cid, kind, identity])).digest('hex');
}

// An @ execution carries its own actor scope. The frozen roster and the
// exact parent invocation authorize only the settled, digest-verified files.
async function memberOutputs(
  userId: string, cid: string, projectId: string | null, assistantId: string,
  message: MessageRecord, proof: ReturnType<typeof createReadInputProof>, taskId?: string,
) {
  const { run_id: runId, turn_id: turnId, from } = message;
  if (!runId || !safeId(runId) || !safeId(turnId) || !message.turn_end || !message.exec_meta?.cli
    || message.source_scope?.assistant_id !== from || !message.produced?.length) return;
  proof.file(runFileOf(userId, cid, runId, projectId));
  const run = await readRun(userId, cid, runId, projectId);
  const input = run?.input_snapshot;
  if (!input?.personal_bot_root || input.personal_bot_owner_id !== assistantId
    || !input.member_agent_ids.includes(assistantId) || !input.member_agent_ids.includes(from)
    || !input.external_agent_ids?.includes(from)) return;
  const matches = run?.execution_ledger?.executions.filter(({ kind, owner }) => kind === 'external'
    && owner.uid === userId && owner.cid === cid && owner.runId === runId && owner.turnId === turnId
    && owner.actorId === from && owner.parentInvocation.actorId === assistantId
    && owner.parentInvocation.runId === runId && owner.parentInvocation.rootTaskId === owner.rootTaskId
    && (!taskId || taskId === owner.rootTaskId));
  if (matches?.length !== 1) return;
  const { settlement, retainedOutcome: retained } = matches[0];
  if (settlement?.terminal !== 'done' || settlement.messageId !== message.id
    || retained?.producer.status !== 'completed' || retained.source.kind !== 'foreground') return;
  const { envelope } = retained.source.wire;
  if (envelope.sender.agent_id !== message.exec_meta.cli) return;
  try {
    const verified = await verifyPeerOutputs(userId, cid, envelope.payload.parts, proof.assertCurrent, proof);
    return new Set(verified.filter(file => settlement.artifacts.includes(file) && retained.producer.produced?.includes(file)));
  } catch { proof.assertCurrent(); return; }
}

async function captureOutputs(userId: string, scope: Awaited<ReturnType<typeof captureScope>>, cid: string, wanted?: string, task?: { taskId: string; groupChatRunId?: string }, publications?: ReadonlySet<string>) {
  const source = await getConversationSourceSnapshot(userId, cid);
  const conversation = source?.conversation;
  if (!conversation || conversation.kind !== 'normal' || conversation.personal_bot_agent_id !== scope.assistantId
    || scope.spaceId !== undefined && (conversation.space_id ?? null) !== scope.spaceId) return null;
  const fileScope = await capturePersonalBotFileScope(userId, cid);
  if (fileScope.roots === null) return null;
  let messages: Awaited<ReturnType<typeof getConversationMessageSourceSnapshot>>;
  try { messages = await getConversationMessageSourceSnapshot(userId, cid, conversation.project_id ?? null); }
  catch (error) { if (missingFile(error)) return null; throw error; }

  const proof = createReadInputProof();
  const outputs = new Map<string, Output>();
  const seenMessages = new Set<string>();
  let before: number | null = null;
  let warmed = false;
  do {
    const page = await messages.page(100, before);
    before = page.nextCursor;
    for (const message of page.history.reverse()) {
      if (message.id && seenMessages.has(message.id)) continue;
      if (message.id) seenMessages.add(message.id);
      if (message.deleted_at || message.from === 'user') continue;
      if (task && message.delegation_task_id !== task.taskId
        && (!task.groupChatRunId || message.run_id !== task.groupChatRunId)) continue;
      if (message.source_scope && (message.source_scope.workspace_id !== (conversation.space_id ?? null)
        || (message.source_scope.project_id ?? null) !== (conversation.project_id ?? null))) continue;
      if (publications && !message.produced?.some(file => publications.has(file))) continue;
      const member = message.source_scope && message.source_scope.assistant_id !== scope.assistantId;
      const allowed = member ? await memberOutputs(userId, cid, conversation.project_id ?? null,
        scope.assistantId, message, proof, task?.taskId) : undefined;
      if (member && !allowed?.size) continue;
      const delegation = message.delegation_task_id !== undefined || message.id?.startsWith('peer-')
        || !member && !!message.exec_meta?.cli;
      if (delegation) {
        try {
          if (member || !await verifyDelegationProjection(userId, conversation, message, proof)) continue;
        } catch { proof.assertCurrent(); continue; }
      }
      const timestamp = typeof message.ts === 'string' ? message.ts : '';
      for (const raw of Array.isArray(message.produced) ? message.produced : []) {
        if (typeof raw !== 'string' || !path.isAbsolute(raw) || !isProducedExt(path.extname(raw).toLowerCase())) continue;
        if (allowed && !allowed.has(raw) || publications && !publications.has(raw)) continue;
        const file = path.resolve(raw);
        if (delegation) {
          try { if (!await verifyPeerSnapshot(userId, cid, file, proof)) continue; }
          catch { proof.assertCurrent(); continue; }
        }
        const peer = message.exec_meta?.cli;
        const executor = peer && isPublishedOutputSnapshot(userId, cid, file) ? gatewayExecutorName(peer) : undefined;
        const id = outputId(cid, 'file', executor
          ? JSON.stringify([message.delegation_task_id, message.run_id, peer, file]) : file);
        if (wanted && id !== wanted || outputs.has(id) || !fileScope.allowsPath(file) || !fs.statSync(file, { throwIfNoEntry: false })?.isFile()) continue;
        outputs.set(id, { id, cid, name: path.basename(file), kind: 'file', path: file, timestamp, producer: message.from,
          ...(executor ? { executor } : {}), previewKind: previewKind(file) });
      }
      if (publications || member || delegation) continue;
      for (const attachment of Array.isArray(message.artifacts) ? message.artifacts : []) {
        if (!attachment || !safeId(attachment.id)) continue;
        const artifactId = attachment.id;
        const id = outputId(cid, 'web', artifactId);
        if (wanted && id !== wanted || outputs.has(id)) continue;
        if (!warmed) { await warmConversationSpace(userId, cid); warmed = true; }
        const file = resolveArtifactFilePath(userId, cid, artifactId, 'index.html');
        if (!file.ok) continue;
        const name = typeof attachment.title === 'string' && attachment.title.trim() ? attachment.title : artifactId;
        outputs.set(id, { id, cid, name, kind: 'web', path: file.absPath, artifactId, previewKind: 'frame', timestamp });
      }
    }
  } while (before !== null && (publications || outputs.size < (wanted ? 1 : MAX_RESULTS)));

  const assertCurrent = () => {
    scope.assertCurrent();
    proof.assertCurrent();
    source!.assertCurrent();
    messages.assertUnchanged();
    fileScope.assertCurrent();
  };
  await messages.assertCurrent();
  assertCurrent();
  return { outputs, assertCurrent };
}

// Share the inspector's original-message, owner, account, ledger and byte
// checks with workspace discovery. A cached name is never a publication.
export async function captureSpacePublications(userId: string, spaceId: string, cid: string, files: ReadonlySet<string>) {
  if (!safeId(cid)) return;
  const source = await getConversationSourceSnapshot(userId, cid);
  if (!source || source.conversation.space_id !== spaceId) return;
  const assistantId = source.conversation.personal_bot_agent_id;
  if (!assistantId) return { assertCurrent: source.assertCurrent,
    allows: (file: string) => isPublishedOutputSnapshot(userId, cid, file) };
  const scope = await captureScope(userId, { assistantId, spaceId });
  const captured = await captureOutputs(userId, scope, cid, undefined, undefined, files);
  if (!captured) return;
  const outputs = [...captured.outputs.values()];
  return {
    assertCurrent: () => { source.assertCurrent(); captured.assertCurrent(); },
    allows: (file: string, actor?: string) => outputs.some(item => item.path === file && item.producer === actor),
  };
}

export async function listPersonalBotArtifacts(userId: string, input: ArtifactScope & { taskId?: string }) {
  const scope = await captureScope(userId, input);
  if (input.taskId !== undefined && !safeId(input.taskId)) throw new Error('invalid task');
  const task = input.taskId ? await (await import('./cogseed_backend/task-store')).readCogSeedTask(userId, input.taskId) : undefined;
  if (input.taskId && (!task || task.ownerId !== userId || task.taskId !== input.taskId || !task.conversationId
    || task.parentTaskId || task.archivedAt || task.agentId && task.agentId !== scope.assistantId)) throw new Error('task unavailable');
  const directory = await listPersonalBotConversationSources(userId, scope.assistantId);
  const records: Output[] = [];
  const guards: Array<() => void> = [];
  for (const row of directory.conversations) {
    if (task && (task.conversationId !== row.conversation_id || task.spaceId !== undefined && task.spaceId !== (row.space_id ?? null))) continue;
    if (row.kind !== 'normal' || (scope.spaceId !== undefined && (row.space_id ?? null) !== scope.spaceId)) continue;
    try {
      if (scope.spaceId === undefined) await validatePersonalBotSpace(userId, row.space_id ?? null, scope.assistantId, undefined, 'read');
      const captured = await captureOutputs(userId, scope, row.conversation_id, undefined, task ?? undefined);
      if (captured) {
        guards.push(captured.assertCurrent);
        records.push(...captured.outputs.values());
      }
    } catch (error) { if (!unreadableSpace(error)) throw error; }
  }
  directory.assertCurrent();
  scope.assertCurrent();
  guards.forEach(assertCurrent => assertCurrent());
  return records.sort((a, b) => b.timestamp.localeCompare(a.timestamp) || a.id.localeCompare(b.id)).slice(0, MAX_RESULTS)
    .map(({ id, cid, name, kind, previewKind: format, executor }) => ({ id, cid, name, kind, previewable: format !== undefined, ...(executor ? { executor } : {}) }));
}

export async function resolvePersonalBotArtifact(userId: string, input: ArtifactScope & { cid: string; id: string }) {
  if (!safeId(input?.cid) || typeof input.id !== 'string' || !/^[0-9a-f]{64}$/.test(input.id)) throw new Error('invalid output reference');
  const scope = await captureScope(userId, input);
  const captured = await captureOutputs(userId, scope, input.cid, input.id);
  const output = captured?.outputs.get(input.id);
  if (!captured || !output) throw new Error('output is unavailable');
  const assertCurrent = () => {
    captured.assertCurrent();
    if (output.kind === 'web') {
      const resolved = resolveArtifactFilePath(userId, output.cid, output.artifactId, 'index.html');
      if (!resolved.ok || resolved.absPath !== output.path) throw new Error('output is unavailable');
    }
  };
  assertCurrent();
  if (output.kind === 'web') {
    const inspected = inspectArtifactIndex(userId, output.cid, output.artifactId);
    if (!inspected.ok || inspected.status !== 'ok') throw new Error('output is unavailable');
  }
  return { output, assertCurrent };
}

export function personalBotArtifactPreviewUrl(output: Output): string {
  return output.kind === 'web'
    ? `chat-app://cid/${encodeURIComponent(output.cid)}/${encodeURIComponent(output.artifactId)}/index.html`
    : `chat-media://output/${encodeURIComponent(output.cid)}/${output.id}`;
}

// URLs are locators, never authority. Re-read the source on every request,
// including range reads. Never expose the general local-file host to the UI.
export async function resolvePersonalBotPreviewMedia(userId: string, url: string) {
  const ids = /^chat-media:\/\/output\/([A-Za-z0-9_-]+)\/([a-f0-9]{64})$/.exec(url);
  if (!ids) throw new Error('invalid preview URL');
  const [, cid, id] = ids;
  const source = await getConversationSourceSnapshot(userId, cid);
  const assistantId = source?.conversation.personal_bot_agent_id;
  if (!source || !assistantId) throw new Error('unavailable preview');
  const { output, assertCurrent } = await resolvePersonalBotArtifact(userId, {
    assistantId, spaceId: source.conversation.space_id ?? null, cid, id,
  });
  if (output.kind !== 'file' || (output.previewKind !== 'image' && output.previewKind !== 'frame')) {
    throw new Error('unavailable preview');
  }
  const resolved = output.previewKind === 'image' ? resolveLocalMediaPath(output.path) : resolveLocalPreviewPath(output.path);
  if (!resolved.ok || resolved.absPath !== output.path) throw new Error('unavailable preview');
  source.assertCurrent();
  assertCurrent();
  return { path: resolved.absPath, mime: mediaMimeFor(resolved.absPath), size: fs.statSync(resolved.absPath).size,
    assertCurrent: () => { source.assertCurrent(); assertCurrent(); } };
}

/** Download the exact web bundle rather than an HTML file that loses its
 * dependencies. Every archived member has to pass the existing app resolver. */
export async function exportPersonalBotArtifact(userId: string, output: Output, target: string): Promise<void> {
  if (output.kind === 'file') { await fs.promises.copyFile(output.path, target); return; }
  const resolved = resolveArtifactDir(userId, output.cid, output.artifactId);
  if (!resolved.ok) throw new Error('output is unavailable');
  const { dirPath } = resolved;
  const { cid, artifactId } = output;
  const archive = new AdmZip();
  let files = 0;
  let total = 0;
  function walk(directory: string) {
    for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
      if (entry.name.startsWith('.') || entry.name.startsWith('__cogseed')) continue;
      const absolute = path.join(directory, entry.name);
      if (entry.isDirectory()) { walk(absolute); continue; }
      if (!entry.isFile()) continue;
      const relative = path.relative(dirPath, absolute).split(path.sep).join('/');
      const member = resolveArtifactFilePath(userId, cid, artifactId, relative);
      if (!member.ok) continue;
      const metadata = fs.statSync(member.absPath);
      files++;
      total += metadata.size;
      if (files > MAX_ARTIFACT_FILES || metadata.size > MAX_BYTES_PER_FILE || total > MAX_BYTES_TOTAL) {
        throw new Error('output bundle exceeds the download limit');
      }
      archive.addFile(relative, fs.readFileSync(member.absPath));
    }
  }
  walk(dirPath);
  archive.writeZip(target);
}
