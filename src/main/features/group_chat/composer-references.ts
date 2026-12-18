// Composer references belong to one pinned submission. They never mutate
// conversation.task_references or inherit the rest of the source message.
import * as path from 'node:path';
import { lstatSync } from 'node:fs';
import { composerReferencesSchema, type ComposerReference } from '../../../shared/personal-bot-thread-contract';
import { readJsonl, safeId } from '../../storage';
import { conversationMessageReadFile } from '../../util/project-layout';
import { MD_RECORD_REF_RE } from '../cognition/ontology-md/ref-id';
import type { ChatMessageReference, GroupMessage } from './visibility';

export type { ComposerReference };
export const INVALID_BATCH = 'E_COMPOSER_REFERENCE_INVALID';

export function parseComposerReferences(value: unknown): ComposerReference[] {
  const result = composerReferencesSchema.safeParse(value);
  if (!result.success) throw new Error(INVALID_BATCH);
  const seen = new Set<string>();
  for (const item of result.data) {
    const key = JSON.stringify(item);
    const valid = item.kind === 'asset'
      ? safeId(item.source) || MD_RECORD_REF_RE.test(item.source)
      : safeId(item.source) && !/[\/\\\u0000-\u001f\u007f]/u.test(item.name)
        && !['.', '..'].includes(item.name) && !!item.name.trim();
    if (!valid || seen.has(key)) throw new Error(INVALID_BATCH);
    seen.add(key);
  }
  return result.data;
}

function captureFile(file: string) {
  const stat = lstatSync(file);
  if (!stat.isFile()) throw new Error(INVALID_BATCH);
  return () => {
    const now = lstatSync(file);
    if (!now.isFile() || now.ino !== stat.ino || now.size !== stat.size || now.mtimeMs !== stat.mtimeMs
      || now.ctimeMs !== stat.ctimeMs) throw new Error(INVALID_BATCH);
  };
}

export async function prepareComposerBatch(userId: string, input: {
  cid: string; runId: string; messageId: string; requestId: string; items: ComposerReference[]; isCurrent: () => boolean;
}) {
  const { captureConversationSourceScopeGuard, readConversationSourceSync } = await import('../chats');
  const target = readConversationSourceSync(userId, input.cid);
  if (!target?.personal_bot_agent_id) throw new Error(INVALID_BATCH);
  const guards = [captureConversationSourceScopeGuard(userId, target)];
  const assetIds: string[] = [];
  const sources = new Map<string, GroupMessage[]>();
  const references = new Map<string, ChatMessageReference>();
  let remainingChars = 40_000;
  for (const item of parseComposerReferences(input.items)) {
    if (item.kind === 'asset') {
      assetIds.push(item.source);
      continue;
    }
    const { source: cid, name } = item;
    const source = readConversationSourceSync(userId, cid);
    if (!target.space_id || source?.space_id !== target.space_id
      || source.personal_bot_agent_id !== target.personal_bot_agent_id) throw new Error(INVALID_BATCH);
    if (!sources.has(cid)) {
      guards.push(captureConversationSourceScopeGuard(userId, source));
      const file = conversationMessageReadFile(userId, cid);
      guards.push(captureFile(file));
      sources.set(cid, (await readJsonl<GroupMessage>(file, 100_000)).reverse());
    }
    const row = sources.get(cid)!.find(m => safeId(m.id) && !m.deleted_at && !m.dispatch
      && (m.attachments?.includes(name) || m.produced?.some(p => typeof p === 'string' && path.basename(p) === name)
        || m.artifacts?.some(a => (a.title || a.id) === name && !a.source_cid)));
    if (!row) throw new Error(INVALID_BATCH);
    const key = cid + ':' + row.id;
    let ref = references.get(key);
    if (!ref) {
      const text = (row.text || '').slice(0, Math.min(12_000, remainingChars));
      remainingChars -= text.length;
      ref = { source_cid: cid, source_title: source.title || cid, source_msg_id: row.id,
        from_actor: row.from, source_ts: row.ts, text };
      references.set(key, ref);
    }
    if (row.attachments?.includes(name)) {
      const { resolveAttachmentAbsPath } = await import('../chat_attachments');
      const file = resolveAttachmentAbsPath(userId, cid, name);
      if (!file.ok || file.kind === 'folder') throw new Error(INVALID_BATCH);
      guards.push(captureFile(file.absPath));
      (ref.attachments ??= []).push({ name, kind: file.kind });
    } else {
      const artifact = row.artifacts?.find(a => (a.title || a.id) === name && !a.source_cid);
      let file: string;
      if (artifact) {
        const { inspectArtifactIndex, resolveArtifactFilePath } = await import('../chat_artifacts');
        const check = inspectArtifactIndex(userId, cid, artifact.id);
        const index = resolveArtifactFilePath(userId, cid, artifact.id, 'index.html');
        if (!check.ok || check.status !== 'ok' || !index.ok) throw new Error(INVALID_BATCH);
        file = index.absPath;
      } else {
        const { listSpaceArtifacts } = await import('../spaces_artifacts');
        const entry = (await listSpaceArtifacts(userId, target.space_id, guard => guards.push(guard))).find(a =>
          a.sourceSessionId === cid && a.source === 'produced' && a.name === name);
        if (!entry?.path || !row.produced?.includes(entry.path)) throw new Error(INVALID_BATCH);
        file = entry.path;
      }
      guards.push(captureFile(file));
      (ref.produced ??= []).push(file);
    }
  }
  const projection = assetIds.length ? await (await import('../recall/context-projection')).prepareComposerProjection(
    userId, { ...input, agentId: target.personal_bot_agent_id, assetIds }) : undefined;
  const check = () => {
    if (!input.isCurrent()) throw new Error(INVALID_BATCH);
    for (const guard of guards) guard();
    return true;
  };
  check();
  return {
    references: [...references.values()],
    receipt: projection?.receipt,
    async authorize() {
      check();
      await projection?.stage(check);
      return check;
    },
  };
}
