import { captureSessionAccountGuard } from '../model/core-agent/session-store';
import { OntologyError } from '../features/cognition/ontology-primitives';
import {
  buildOntologyMdGraph,
  createOntologyMd,
  deleteOntologyMd,
  ensureOntologyMdMigrated,
  isKstarOntologyMdId,
  listOntologiesMd,
  mutateOntologyMd,
  OntologyMdError,
  parseOntologyMd,
  readOntologyMd,
  readOntologyMdVersion,
  rollbackOntologyMd,
  saveOntologyMd,
  searchOntologiesMd,
  setOntologyMdStatus,
  type OntologyMdAccess,
  type OntologyMdMutation,
  type OntologyMdScope,
} from '../features/cognition/ontology-md';
import { collectKstarObservabilitySummary } from '../features/kstar/observability-metrics';
import { safeId } from '../storage';

interface IpcContext {
  userId: string;
}

type Payload = Record<string, unknown>;

function positiveInteger(value: unknown, field: string, fallback: number): number {
  if (value === undefined || value === null || value === '') return fallback;
  const parsed = typeof value === 'number' ? value : Number(value);
  if (!Number.isSafeInteger(parsed) || parsed < 1) throw new Error(`invalid cognition ${field}`);
  return parsed;
}

const ONTOLOGY_ERROR_DETAIL_NUMBERS = ['limit', 'current', 'receipts', 'history', 'entries', 'submitted'] as const;
const ONTOLOGY_ERROR_REMEDIES = new Set(['archive_history', 'export_and_split']);

/** Only ontology capacity diagnostics may cross the IPC boundary, and only
 * fixed non-negative counts plus a known remedy token. No messages or paths. */
export function ontologyErrorDetails(channel: string, error: unknown): Record<string, unknown> | undefined {
  if (!channel.startsWith('cognition.ontology.') && !channel.startsWith('cognition.ontologyMd.')) return undefined;
  const details = (error as { details?: unknown })?.details;
  if (!details || typeof details !== 'object' || Array.isArray(details)) return undefined;
  const source = details as Record<string, unknown>;
  const bounded: Record<string, unknown> = {};
  for (const key of ONTOLOGY_ERROR_DETAIL_NUMBERS) {
    const value = source[key];
    if (Number.isSafeInteger(value) && Number(value) >= 0) bounded[key] = value;
  }
  if (typeof source.remedy === 'string' && ONTOLOGY_ERROR_REMEDIES.has(source.remedy)) bounded.remedy = source.remedy;
  return Object.keys(bounded).length ? bounded : undefined;
}

function ontologyId(value: unknown, field: string): string {
  if (!safeId(value) || typeof value !== 'string' || value.length > 160) throw new OntologyError('invalid_input', `invalid ${field}`);
  return value;
}
function ontologyText(value: unknown, field: string, max = 500): string {
  if (typeof value !== 'string' || value.trim().length > max) throw new OntologyError('invalid_input', `invalid ${field}`);
  return value.trim();
}
// 旧版 CognitionAsset 与旧 4 表 KSTAR (episode/review/trace) IPC 已全部退役；
// BOT 单轨 KSTAR 统一走 `kstar.envelope.*`，本体主读写统一走 `cognition.ontologyMd.*`。
export const invokeHandlers = {
  'kstar.envelope.read': async ({ envelopeId, cogseedTaskId, rootRunId, replyMessageId }: Payload, ctx: IpcContext) => {
    for (const [label, value] of [
      ['envelopeId', envelopeId],
      ['cogseedTaskId', cogseedTaskId],
      ['rootRunId', rootRunId],
      ['replyMessageId', replyMessageId],
    ] as const) {
      if (value !== undefined && (typeof value !== 'string' || !safeId(value))) {
        return { ok: false, error: `invalid kstar ${label}` };
      }
    }
    try {
      const account = captureSessionAccountGuard(ctx.userId);
      const { ensureKstarLegacyCutoverMigrated } = await import('../features/kstar/kstar-legacy-cutover-migrate');
      await ensureKstarLegacyCutoverMigrated(ctx.userId, () => { account(); return true; }).catch(() => undefined);
      const { findBotKstarEnvelopeByTaskOrRun } = await import('../features/kstar/envelope-store');
      const envelope = await findBotKstarEnvelopeByTaskOrRun(ctx.userId, {
        ...(typeof envelopeId === 'string' ? { envelopeId } : {}),
        ...(typeof cogseedTaskId === 'string' ? { cogseedTaskId } : {}),
        ...(typeof rootRunId === 'string' ? { rootRunId } : {}),
        ...(typeof replyMessageId === 'string' ? { replyMessageId } : {}),
      });
      account();
      return { ok: true, envelope };
    } catch (error) {
      return { ok: false, error: (error as Error).message };
    }
  },
  'kstar.envelope.list': async ({ botId, spaceId, conversationId, triggerKind, phase, limit }: Payload, ctx: IpcContext) => {
    for (const [label, value] of [['botId', botId], ['spaceId', spaceId], ['conversationId', conversationId]] as const) {
      if (value !== undefined && value !== '' && (typeof value !== 'string' || !safeId(value))) {
        return { ok: false, error: `invalid kstar ${label}` };
      }
    }
    if (triggerKind !== undefined && triggerKind !== '' && !['interactive', 'routine', 'delegated'].includes(String(triggerKind))) {
      return { ok: false, error: 'invalid kstar triggerKind' };
    }
    if (phase !== undefined && phase !== '' && !['open', 'executing', 'closed', 'abandoned'].includes(String(phase))) {
      return { ok: false, error: 'invalid kstar phase' };
    }
    try {
      const account = captureSessionAccountGuard(ctx.userId);
      const { ensureKstarLegacyCutoverMigrated } = await import('../features/kstar/kstar-legacy-cutover-migrate');
      await ensureKstarLegacyCutoverMigrated(ctx.userId, () => { account(); return true; }).catch(() => undefined);
      const { listBotKstarEnvelopes } = await import('../features/kstar/envelope-store');
      const boundedLimit = Math.min(200, positiveInteger(limit, 'envelope limit', 50));
      const envelopes = await listBotKstarEnvelopes(ctx.userId, {
        ...(typeof botId === 'string' && botId ? { botId } : {}),
        ...(typeof spaceId === 'string' && spaceId ? { spaceId } : {}),
        ...(typeof conversationId === 'string' && conversationId ? { conversationId } : {}),
        ...(typeof triggerKind === 'string' && triggerKind ? { triggerKind: triggerKind as 'interactive' | 'routine' | 'delegated' } : {}),
        ...(typeof phase === 'string' && phase ? { phase: phase as 'open' | 'executing' | 'closed' | 'abandoned' } : {}),
        limit: boundedLimit,
      });
      account();
      return { ok: true, envelopes };
    } catch (error) {
      return { ok: false, error: (error as Error).message };
    }
  },
  'kstar.envelope.confirm': async ({ envelopeId, verdict, note, conversationId, messageId }: Payload, ctx: IpcContext) => {
    if (typeof envelopeId !== 'string' || !safeId(envelopeId) || !['met', 'missed', 'skipped'].includes(String(verdict))) {
      return { ok: false, error: 'invalid kstar envelope confirmation input' };
    }
    if (note !== undefined && (typeof note !== 'string' || note.length > 1_500)) {
      return { ok: false, error: 'invalid kstar envelope confirmation note' };
    }
    if (conversationId !== undefined && (typeof conversationId !== 'string' || !safeId(conversationId))) {
      return { ok: false, error: 'invalid kstar conversation id' };
    }
    if (messageId !== undefined && (typeof messageId !== 'string' || !safeId(messageId))) {
      return { ok: false, error: 'invalid kstar message id' };
    }
    try {
      const account = captureSessionAccountGuard(ctx.userId);
      const { confirmBotEnvelopeReview } = await import('../features/kstar/bot-kstar-review');
      const envelope = await confirmBotEnvelopeReview(ctx.userId, {
        envelopeId,
        verdict: verdict as 'met' | 'missed' | 'skipped',
        ...(typeof note === 'string' && note.trim() ? { note: note.trim() } : {}),
        ...(typeof conversationId === 'string' ? { conversationId } : {}),
        ...(typeof messageId === 'string' ? { messageId } : {}),
      });
      account();
      return { ok: true, envelope };
    } catch (error) {
      return { ok: false, error: (error as Error).message };
    }
  },
  'kstar.envelope.review': async ({ envelopeId, manual }: Payload, ctx: IpcContext) => {
    if (typeof envelopeId !== 'string' || !safeId(envelopeId)) {
      return { ok: false, error: 'invalid kstar envelope id' };
    }
    try {
      const account = captureSessionAccountGuard(ctx.userId);
      const { runBotEnvelopeReview } = await import('../features/kstar/bot-kstar-review');
      const review = await runBotEnvelopeReview(ctx.userId, envelopeId, { manual: manual !== false });
      account();
      return { ok: true, review };
    } catch (error) {
      return { ok: false, error: (error as Error).message };
    }
  },
  // 本体页面主读写已全面走 ONTOLOGY.md（旧 6 表 snapshot 与 command.commit 已下线）。
  'cognition.knowledge.resolve': async (payload: Payload, ctx: IpcContext) => {
    const id = payload.assetId ?? payload.id;
    if (typeof id !== 'string') throw new OntologyError('invalid_input', 'invalid knowledge id');
    const account = captureSessionAccountGuard(ctx.userId);
    const { isOntologyMdRefId } = await import('../features/cognition/ontology-md/ref-id');
    const validSkillRef = id.startsWith('skill:') && safeId(id.slice(6));
    const markdown = isOntologyMdRefId(id);
    if (!markdown && !safeId(id) && !validSkillRef) {
      throw new OntologyError('invalid_input', 'invalid knowledge id');
    }
    const { resolveCognitionHarnessDeepLink } = await import('../features/cognition/harness/cognition-harness');
    if (markdown) {
      await ensureOntologyMdMigrated(ctx.userId, account);
      account();
      return { target: resolveCognitionHarnessDeepLink(ctx.userId, id) };
    }
    const { resolveKnowledgeTarget } = await import('../features/cognition/object-compat');
    account();
    return { target: resolveKnowledgeTarget(ctx.userId, id) ?? resolveCognitionHarnessDeepLink(ctx.userId, id) };
  },
  // ── Markdown-first 本体（ONTOLOGY.md）新内核接口 ──
  'cognition.ontologyMd.list': async (payload: Payload, ctx: IpcContext) => {
    const account = captureSessionAccountGuard(ctx.userId);
    const migration = await ensureOntologyMdMigrated(ctx.userId, account);
    account();
    const includeArchived = payload.includeArchived === true;
    const items = listOntologiesMd(ctx.userId, { includeArchived });
    return { items, migration };
  },
  'cognition.ontologyMd.read': async (payload: Payload, ctx: IpcContext) => {
    const account = captureSessionAccountGuard(ctx.userId);
    await ensureOntologyMdMigrated(ctx.userId, account);
    account();
    const id = ontologyId(payload.id, 'ontology id');
    const doc = readOntologyMd(ctx.userId, id);
    if (!doc) throw new OntologyMdError('not_found', 'ontology not found');
    return { doc };
  },
  'cognition.ontologyMd.create': async (payload: Payload, ctx: IpcContext) => {
    const account = captureSessionAccountGuard(ctx.userId);
    await ensureOntologyMdMigrated(ctx.userId, account);
    account();
    const title = ontologyText(payload.title, 'title', 200);
    if (!title) throw new OntologyMdError('invalid_input', 'title is required');
    const description = payload.description === undefined ? '' : ontologyText(payload.description, 'description', 1000);
    const scope: OntologyMdScope = payload.scope === 'project' || payload.scope === 'workspace' ? payload.scope : 'personal';
    const scopeId = typeof payload.scopeId === 'string' && payload.scopeId.trim() ? ontologyId(payload.scopeId, 'scope id') : undefined;
    const access: OntologyMdAccess = payload.access === 'owner_only' ? 'owner_only' : 'task';
    const id = typeof payload.id === 'string' && payload.id.trim() ? ontologyId(payload.id, 'ontology id') : undefined;
    const markdown = typeof payload.markdown === 'string' ? payload.markdown : undefined;
    if (scope !== 'personal' && !scopeId) throw new OntologyMdError('invalid_input', 'scope id is required');
    const doc = await createOntologyMd(ctx.userId, { id, title, description, scope, scopeId, access, markdown, assertCurrent: account });
    return { doc };
  },
  'cognition.ontologyMd.save': async (payload: Payload, ctx: IpcContext) => {
    const account = captureSessionAccountGuard(ctx.userId);
    const id = ontologyId(payload.id, 'ontology id');
    if (typeof payload.markdown !== 'string') throw new OntologyMdError('invalid_input', 'markdown must be a string');
    const expectedVersion = payload.expectedVersion === undefined ? undefined : positiveInteger(payload.expectedVersion, 'expectedVersion', 1);
    const summary = typeof payload.summary === 'string' ? payload.summary.trim().slice(0, 200) : undefined;
    const expectedRaw = typeof payload.expectedRaw === 'string' ? payload.expectedRaw : undefined;
    const preserveAuthority = isKstarOntologyMdId(id);
    if (!preserveAuthority) {
      const editedMeta = parseOntologyMd(payload.markdown, id).meta;
      if (editedMeta.scope !== 'personal') {
        const rawScopeId = typeof editedMeta.scopeId === 'string' ? editedMeta.scopeId.trim() : '';
        if (!rawScopeId || !safeId(rawScopeId) || rawScopeId.length > 160) {
          throw new OntologyMdError('invalid_input', 'scope id is required');
        }
      }
    }
    const doc = await saveOntologyMd(ctx.userId, id, payload.markdown,
      { expectedVersion, expectedRaw, summary, actor: 'user', assertCurrent: account, preserveAuthority, preserveStatus: true });
    return { doc };
  },
  'cognition.ontologyMd.mutate': async (payload: Payload, ctx: IpcContext) => {
    const account = captureSessionAccountGuard(ctx.userId);
    const id = ontologyId(payload.id, 'ontology id');
    const mutation = payload.mutation as OntologyMdMutation | undefined;
    if (!mutation || typeof mutation !== 'object'
      || !['upsertRule', 'deleteRule', 'upsertEntity', 'upsertConcept', 'toggleIssue', 'updateMeta'].includes(mutation.kind)) {
      throw new OntologyMdError('invalid_input', 'invalid mutation payload');
    }
    const expectedVersion = payload.expectedVersion === undefined ? undefined : positiveInteger(payload.expectedVersion, 'expectedVersion', 1);
    const expectedRaw = typeof payload.expectedRaw === 'string' ? payload.expectedRaw : undefined;
    let preserveAuthority = true;
    if (mutation.kind === 'updateMeta' && !isKstarOntologyMdId(id)) {
      preserveAuthority = false;
      if (mutation.scope !== undefined && mutation.scope !== 'personal' && mutation.scope !== 'project' && mutation.scope !== 'workspace') {
        throw new OntologyMdError('invalid_input', 'invalid scope');
      }
      if (mutation.access !== undefined && mutation.access !== 'task' && mutation.access !== 'owner_only') {
        throw new OntologyMdError('invalid_input', 'invalid access');
      }
      const current = readOntologyMd(ctx.userId, id);
      const targetScope = mutation.scope ?? current?.parsed.meta.scope ?? 'personal';
      const rawScopeId = mutation.scopeId !== undefined
        ? (typeof mutation.scopeId === 'string' ? mutation.scopeId.trim() : '')
        : (current?.parsed.meta.scopeId || '').trim();
      if (targetScope !== 'personal') {
        if (!rawScopeId || !safeId(rawScopeId) || rawScopeId.length > 160) {
          throw new OntologyMdError('invalid_input', 'scope id is required');
        }
      }
    }
    const doc = await mutateOntologyMd(ctx.userId, id, mutation,
      { expectedVersion, expectedRaw, actor: 'user', assertCurrent: account, preserveAuthority, preserveStatus: true });
    return { doc };
  },
  'cognition.ontologyMd.version': async (payload: Payload, ctx: IpcContext) => {
    const id = ontologyId(payload.id, 'ontology id');
    const version = positiveInteger(payload.version, 'version', 1);
    const markdown = readOntologyMdVersion(ctx.userId, id, version);
    if (markdown === null) throw new OntologyMdError('not_found', 'version not found');
    return { id, version, markdown };
  },
  'cognition.ontologyMd.rollback': async (payload: Payload, ctx: IpcContext) => {
    const account = captureSessionAccountGuard(ctx.userId);
    const id = ontologyId(payload.id, 'ontology id');
    const targetVersion = positiveInteger(payload.targetVersion, 'targetVersion', 1);
    const expectedVersion = payload.expectedVersion === undefined ? undefined : positiveInteger(payload.expectedVersion, 'expectedVersion', 1);
    const expectedRaw = typeof payload.expectedRaw === 'string' ? payload.expectedRaw : undefined;
    const doc = await rollbackOntologyMd(ctx.userId, id, targetVersion,
      { expectedVersion, expectedRaw, assertCurrent: account, preserveAuthority: isKstarOntologyMdId(id) });
    return { doc };
  },
  'cognition.ontologyMd.lifecycle': async (payload: Payload, ctx: IpcContext) => {
    const account = captureSessionAccountGuard(ctx.userId);
    const id = ontologyId(payload.id, 'ontology id');
    const expectedVersion = payload.expectedVersion === undefined ? undefined : positiveInteger(payload.expectedVersion, 'expectedVersion', 1);
    const expectedRaw = typeof payload.expectedRaw === 'string' ? payload.expectedRaw : undefined;
    if (payload.intent === 'archive' || payload.intent === 'restore') return {
      doc: await setOntologyMdStatus(ctx.userId, id, payload.intent === 'archive' ? 'archived' : 'active', 'user',
        { expectedVersion, expectedRaw, assertCurrent: account }),
    };
    if (payload.intent === 'delete') {
      await deleteOntologyMd(ctx.userId, id, { expectedVersion, expectedRaw, assertCurrent: account });
      return { deleted: true, id };
    }
    throw new OntologyMdError('invalid_input', 'invalid lifecycle intent');
  },
  'cognition.ontologyMd.search': async (payload: Payload, ctx: IpcContext) => {
    const account = captureSessionAccountGuard(ctx.userId);
    await ensureOntologyMdMigrated(ctx.userId, account);
    account();
    const query = ontologyText(payload.query, 'query', 200);
    const ontologyIdFilter = typeof payload.ontologyId === 'string' && payload.ontologyId.trim()
      ? ontologyId(payload.ontologyId, 'ontology id')
      : undefined;
    const includeArchived = payload.includeArchived === true;
    return { hits: searchOntologiesMd(ctx.userId, query, { includeArchived, ontologyId: ontologyIdFilter }) };
  },
  'cognition.ontologyMd.graph': async (payload: Payload, ctx: IpcContext) => {
    const account = captureSessionAccountGuard(ctx.userId);
    await ensureOntologyMdMigrated(ctx.userId, account);
    account();
    const ontologyIdFilter = typeof payload.ontologyId === 'string' && payload.ontologyId.trim()
      ? ontologyId(payload.ontologyId, 'ontology id')
      : undefined;
    return { graph: buildOntologyMdGraph(ctx.userId, ontologyIdFilter) };
  },
  'cognition.pins.list': async ({ cid }: Payload, ctx: IpcContext) => {
    if (typeof cid !== 'string' || !safeId(cid)) throw new Error('invalid conversation id');
    const { listConversationPinnedAssets } = await import('../features/cognition/pinned-context');
    return { ok: true, items: await listConversationPinnedAssets(ctx.userId, cid) };
  },
  'cognition.pins.revoke': async ({ pinId, projectionId }: Payload, ctx: IpcContext) => {
    const id = typeof pinId === 'string' && pinId ? pinId : projectionId;
    if (typeof id !== 'string' || !safeId(id)) throw new Error('invalid pin id');
    const { revokePinnedContext } = await import('../features/cognition/pinned-context');
    const revoked = await revokePinnedContext(ctx.userId, id);
    return { ok: true, pin: revoked, projection: { id: revoked.id, status: revoked.status } };
  },
  'cognition.observability.summary': async (_payload: Payload, ctx: IpcContext) => {
    const summary = await collectKstarObservabilitySummary(ctx.userId);
    return { summary };
  },
};
