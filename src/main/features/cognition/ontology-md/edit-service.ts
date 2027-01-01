/**
 * Governed in-loop Markdown-first Ontology writer for Commander / Agent tools.
 * Enforces real-user authorization, secret/sensitivity guards, optimistic versioning,
 * atomic writes with `history/vN.md` snapshots, and 1-call rollback — without requiring
 * the LLM to synthesize 6-table T/R/A JSON commands.
 */
import { isKstarOntologyMdId, ontologyMdTaskAssignmentMatches } from './task-scope';
import { assertNotForbiddenToPersist } from '../../../util/cognition-sensitivity';
import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import { isDeepStrictEqual } from 'node:util';
import { t } from '../../../i18n';
import { projectMetaFile } from '../../../paths';
import { readJson, safeId } from '../../../storage';
import { captureSessionAccountGuard } from '../../../model/core-agent/session-store';
import { captureConversationSourceScopeGuard, getConversationSourceSnapshot } from '../../chats';
import { getSpace } from '../../spaces';
import { createReadInputProof } from '../../../util/read-input-proof';
import { withCognitionCommitLifetime } from '../../cognition_kernel/store';
import { validatePersonalBotSpace } from '../../personal_bot';
import { assertHostTaskAction, captureHostTaskAction } from '../task-learning-boundary';
import { assertCognitionManagementTarget, editInstructionNegated, type CognitionEditHost } from '../edit-service';
import { OntologyError, type OntologyTaskScopeContext } from '../ontology-primitives';
import { confirmCognitionManagement } from '../management-confirmation';
import { recordCognitionWriteDiagnostic } from '../write-diagnostics';
import {
  extractSourceTags,
  parseOntologyMd,
  serializeOntologyMd,
  type OntologyMdAccess,
  type OntologyMdDocument,
  type OntologyMdRule,
  type OntologyMdScope,
} from './model';
import { ontologyMdVisibleToTask } from './standing';
import {
  createOntologyMd,
  listOntologiesMd,
  OntologyMdError,
  prepareOntologyMdMutation,
  readOntologyMd,
  readOntologyMdVersion,
  saveOntologyMd,
  type OntologyMdMutation,
} from './store';

export type OntologyMdLoopHost = CognitionEditHost & {
  allowOwnerOnly?: boolean;
  /** When true on an interactive apply turn, skip Step 1 target_confirmation_required
   * for create_ontology / upsert_rule and proceed directly to the single host confirmation modal. */
  singleStepConfirmation?: boolean;
  context?: OntologyTaskScopeContext;
  projectId?: string;
  workspaceId?: string;
};

export type OntologyMdLoopOperation =
  | 'upsert_rule'
  | 'delete_rule'
  | 'upsert_entity'
  | 'upsert_concept'
  | 'toggle_issue'
  | 'edit_markdown'
  | 'create_ontology'
  | 'rollback';

export interface OntologyMdLoopEditInput {
  operation: OntologyMdLoopOperation;
  ontologyId?: string;
  expectedVersion?: number;
  mode?: 'apply_if_authorized' | 'propose';
  reason: string;
  // Rule fields
  title?: string;
  previousTitle?: string;
  body?: string;
  condition?: string;
  exception?: string;
  sources?: string[];
  // Entity fields
  entityName?: string;
  previousEntityName?: string;
  entityType?: string;
  summary?: string;
  relations?: Array<{
    predicate: string;
    target: string;
    targetKind?: 'entity' | 'ontology' | 'skill';
    status?: string;
    note?: string;
    sources?: string[];
  }>;
  facts?: Array<{
    key: string;
    value: string;
    status?: string;
    sources?: string[];
  }>;
  // Concept fields
  conceptName?: string;
  description?: string;
  boundary?: string;
  // Issue fields
  issueText?: string;
  resolved?: boolean;
  // Markdown patch / rewrite fields
  find?: string;
  replace?: string;
  markdown?: string;
  // Create ontology fields
  scope?: OntologyMdScope;
  scopeId?: string;
  access?: OntologyMdAccess;
  rules?: Array<{
    title: string;
    body: string;
    condition?: string;
    exception?: string;
  }>;
  // Rollback field
  targetVersion?: number;
}

export interface OntologyMdTargetConfirmation {
  suggestedTitle: string;
  operation: OntologyMdLoopOperation;
  scope: OntologyMdScope;
  scopeId?: string;
  access: OntologyMdAccess;
  sourceMessageId?: string;
  existingTargets: Array<{
    ontologyId: string;
    title: string;
    scope: OntologyMdScope;
    scopeId?: string;
    version: number;
  }>;
  promptQuestion: string;
  requiredAction: string;
}

export interface OntologyMdLoopEditResult {
  status: 'applied' | 'preview' | 'blocked';
  code?: string;
  ontologyId?: string;
  existingOntologyId?: string;
  version?: number;
  existingVersion?: number;
  previousVersion?: number;
  summary?: string;
  warning?: string;
  ruleCount?: number;
  preview?: string;
  reason?: string;
  confirmationRequired?: OntologyMdTargetConfirmation;
  rollbackHint?: { ontologyId: string; targetVersion: number };
}

function normalizeTitleKey(value: string): string {
  return String(value || '').normalize('NFKC').replace(/\s+/g, ' ').trim().toLowerCase();
}

async function resolveScopeDisplayName(
  userId: string,
  scope: OntologyMdScope,
  scopeId?: string,
): Promise<string | undefined> {
  if (!scopeId || !safeId(scopeId)) return undefined;
  if (scope === 'workspace') {
    try {
      const space = await getSpace(userId, scopeId);
      const name = String(space?.name || '').trim();
      if (name) return name;
    } catch {
      // Fall back to generic workspace label without exposing raw IDs.
    }
    return undefined;
  }
  if (scope === 'project') {
    try {
      const file = projectMetaFile(userId, scopeId);
      if (!fs.existsSync(file)) return undefined;
      const meta = await readJson<Record<string, unknown>>(file);
      const name = String(meta?.name || meta?.title || '').trim();
      if (name) return name;
    } catch {
      // Fall back to generic project label without exposing raw IDs.
    }
    return undefined;
  }
  return undefined;
}

function formatScopeLabel(scope: OntologyMdScope, scopeName?: string): string {
  if (scope === 'workspace') return scopeName ? `仅当前工作空间「${scopeName}」生效` : '仅当前工作空间生效';
  if (scope === 'project') return scopeName ? `项目「${scopeName}」` : '当前项目';
  return '个人通用（跨所有工作空间生效）';
}

function formatAccessLabel(access: OntologyMdAccess): string {
  return access === 'owner_only' ? '仅自己可见' : '允许助手读取';
}

function listEditableVisibleTargets(
  userId: string,
  scope: Awaited<ReturnType<typeof sourceScope>>,
): OntologyMdTargetConfirmation['existingTargets'] {
  const targets: OntologyMdTargetConfirmation['existingTargets'] = [];
  for (const summary of listOntologiesMd(userId, { includeArchived: false })) {
    if (isKstarOntologyMdId(summary.id)) continue;
    const doc = readOntologyMd(userId, summary.id);
    if (!doc) continue;
    const meta = doc.parsed.meta;
    if (meta.status !== 'active' || meta.access !== 'task') continue;
    if (!ontologyMdVisibleToTask(meta, scope.taskContext)) continue;
    const isSharedPersonal = meta.scope === 'personal' && meta.access === 'task';
    if (!isSharedPersonal && (meta.scope !== scope.scope || meta.scopeId !== scope.scopeId)) continue;
    targets.push({
      ontologyId: doc.id,
      title: meta.title,
      scope: meta.scope,
      ...(meta.scopeId ? { scopeId: meta.scopeId } : {}),
      version: meta.version,
    });
    if (targets.length >= 5) break;
  }
  return targets;
}

function findDuplicateVisibleOntology(
  userId: string,
  title: string,
  requestedScope: { scope: OntologyMdScope; scopeId?: string },
  scope: Awaited<ReturnType<typeof sourceScope>>,
): OntologyMdDocument | null {
  const key = normalizeTitleKey(title);
  if (!key) return null;
  for (const summary of listOntologiesMd(userId, { includeArchived: false })) {
    if (isKstarOntologyMdId(summary.id)) continue;
    const doc = readOntologyMd(userId, summary.id);
    if (!doc) continue;
    const meta = doc.parsed.meta;
    if (meta.status !== 'active') continue;
    if (meta.scope !== requestedScope.scope || meta.scopeId !== requestedScope.scopeId) continue;
    if (!ontologyMdVisibleToTask(meta, scope.taskContext)) continue;
    if (normalizeTitleKey(meta.title) === key) return doc;
  }
  return null;
}

function buildTargetConfirmationResult(params: {
  reason: string;
  suggestedTitle: string;
  operation: OntologyMdLoopOperation;
  scope: OntologyMdScope;
  scopeId?: string;
  scopeName?: string;
  access: OntologyMdAccess;
  sourceMessageId?: string;
  existingTargets: OntologyMdTargetConfirmation['existingTargets'];
  ontologyId?: string;
  version?: number;
}): OntologyMdLoopEditResult {
  const scopeText = formatScopeLabel(params.scope, params.scopeName);
  const existingHint = params.existingTargets.length
    ? `（或写入已有本体：${params.existingTargets.map((t) => `「${t.title}」`).join('、')}）`
    : '';
  const promptQuestion = `是否将这些内容保存为正式本体规则「${params.suggestedTitle}」，适用于${scopeText}${existingHint}？请回复确认该名称、提供自定义名称或选择取消。`;
  return {
    status: 'blocked',
    code: 'target_confirmation_required',
    ...(params.ontologyId ? { ontologyId: params.ontologyId } : {}),
    ...(params.version !== undefined ? { version: params.version } : {}),
    reason: params.reason,
    confirmationRequired: {
      suggestedTitle: params.suggestedTitle,
      operation: params.operation,
      scope: params.scope,
      ...(params.scopeId ? { scopeId: params.scopeId } : {}),
      access: params.access,
      ...(params.sourceMessageId ? { sourceMessageId: params.sourceMessageId } : {}),
      existingTargets: params.existingTargets,
      promptQuestion,
      requiredAction: '不要在同一回合换名重试，也不要静默改写助手策略笔记后承诺“已记住/下次照做”。请用 promptQuestion 向用户确认正式名称与适用范围，待用户回复明确目标名后再调用写入；未完成正式写入时必须明说尚未成为正式规则。',
    },
  };
}

function assertAuthorizedUserTurn(host: CognitionEditHost): void {
  if (!host.cid || !host.turnId || !host.sourceMessageId || host.sourceMessageFromUser !== true
    || !String(host.taskText || '').trim() || editInstructionNegated(host)
    || /(?:不要|禁止|请勿|do not|don't|never)\s*[^。；;]{0,16}(?:创[建作]|记录|删除|回退|保存|记住|create|delete|save|rollback|remember)/i.test(host.taskText || '')) {
    throw new OntologyMdError('not_authorized', '需要当前用户的明确指令才能修改本体');
  }
}

function assertCleanPersistableContent(input: OntologyMdLoopEditInput): void {
  const fragments = [
    input.title,
    input.condition,
    input.body,
    input.exception,
    input.entityName,
    input.summary,
    input.conceptName,
    input.description,
    input.boundary,
    input.issueText,
    input.replace,
    input.markdown,
    ...(input.relations || []).map((r) => `${r.predicate} ${r.target} ${r.note || ''}`),
    ...(input.facts || []).map((f) => `${f.key} ${f.value}`),
    ...(input.rules || []).map((r) => `${r?.title || ''} ${r?.condition || ''} ${r?.body || ''} ${r?.exception || ''}`),
  ].filter((v): v is string => typeof v === 'string' && v.trim().length > 0);
  if (fragments.length) {
    assertNotForbiddenToPersist(fragments);
  }
}

function normalizeOntologyId(raw: string | undefined): string {
  const clean = String(raw || '').trim();
  return clean === 'mod-personal' ? 'personal' : clean.replace(/^md:/, '');
}

async function sourceScope(userId: string, cid: string) {
  const snapshot = await getConversationSourceSnapshot(userId, cid);
  const conversation = snapshot?.conversation;
  if (!conversation || conversation.deleted_at || conversation.a2a || conversation.channel_platform)
    throw new OntologyMdError('not_authorized', t('cognition.create.source_unavailable'));
  const assertConversation = captureConversationSourceScopeGuard(userId, conversation);
  const proof = createReadInputProof();
  if (conversation.personal_bot_agent_id) {
    await validatePersonalBotSpace(userId, conversation.space_id || null, conversation.personal_bot_agent_id, proof);
  }
  const assertCurrent = () => {
    assertConversation();
    proof.assertCurrent();
  };
  assertCurrent();
  const isPersonalBot = Boolean(conversation.personal_bot_agent_id);
  const taskContext = {
    agentId: conversation.personal_bot_agent_id,
    workspaceId: conversation.space_id || undefined,
    resolvedWorkspaceId: conversation.space_id || null,
    projectId: conversation.project_id || undefined,
  };
  if (conversation.space_id) return { scope: 'workspace' as const, scopeId: conversation.space_id, isPersonalBot, assertCurrent, taskContext };
  if (conversation.project_id) return { scope: 'project' as const, scopeId: conversation.project_id, isPersonalBot, assertCurrent, taskContext };
  return { scope: 'personal' as const, isPersonalBot, assertCurrent, taskContext };
}

function assertTargetScope(scope: Awaited<ReturnType<typeof sourceScope>>, meta: { scope: string; scopeId?: string }) {
  if (meta.scope !== scope.scope || meta.scopeId !== scope.scopeId) {
    throw new OntologyMdError('not_authorized', t('cognition.create.scope_exceeded'));
  }
}

function requireCompletePreview(preview: string) {
  if (Buffer.byteLength(preview, 'utf8') > 24_000) {
    throw new OntologyMdError('too_large', 'The full preview exceeds the dialog limit. Edit this document on the ontology page.');
  }
  return preview;
}

function previewMarkdownChange(current: OntologyMdDocument, next: string, heading: string, restoring = false): string {
  if (next === current.raw) throw new OntologyMdError('invalid_input', '没有实际的本体变更');
  const parsed = parseOntologyMd(next, current.id);
  const { scope, scopeId, access, status } = current.parsed.meta;
  if (!isDeepStrictEqual({ scope, scopeId, access, status }, {
    scope: parsed.meta.scope, scopeId: parsed.meta.scopeId, access: parsed.meta.access, status: parsed.meta.status,
  })) throw new OntologyMdError('scope_changed', t('cognition.create.scope_exceeded'));
  if (!isDeepStrictEqual(parsed.sources, current.parsed.sources)) {
    throw new OntologyMdError('invalid_input', '请在本体页管理来源登记');
  }
  const before = current.raw.split('\n');
  const after = next.split('\n');
  let first = 0;
  while (first < before.length && first < after.length && before[first] === after[first]) first++;
  let endBefore = before.length;
  let endAfter = after.length;
  while (endBefore > first && endAfter > first && before[endBefore - 1] === after[endAfter - 1]) {
    endBefore--;
    endAfter--;
  }
  const changedBefore = before.slice(first, endBefore).join('\n');
  const changedAfter = after.slice(first, endAfter).join('\n');
  if (!restoring && extractSourceTags(changedAfter).some(tag => !extractSourceTags(changedBefore).includes(tag))) {
    throw new OntologyMdError('invalid_input', '请在本体页管理来源引用');
  }
  assertNotForbiddenToPersist([next]);
  return requireCompletePreview(`${heading}\n${t('cognition.edit.before')}\n${changedBefore}\n${t('cognition.edit.after')}\n${changedAfter}`);
}

export async function editOntologyMdInLoop(
  userId: string,
  host: OntologyMdLoopHost,
  input: OntologyMdLoopEditInput,
  createOnly = false,
): Promise<OntologyMdLoopEditResult> {
  try {
    assertAuthorizedUserTurn(host);
    assertCleanPersistableContent(input);
    const assertAccount = captureSessionAccountGuard(userId);
    const cid = host.cid!;
    const scope = await sourceScope(userId, cid);

    if (input.mode !== undefined && input.mode !== 'propose' && input.mode !== 'apply_if_authorized')
      throw new OntologyMdError('invalid_input', t('cognition.create.invalid_input'));
    const mode = input.mode === 'propose' ? 'propose' : 'apply_if_authorized';
    const useSingleStepConfirmation = host.singleStepConfirmation === true
      && mode === 'apply_if_authorized'
      && Boolean(host.cid && host.turnId);
    const reason = String(input.reason || '').trim();
    if (!reason || reason.length > 1_000) throw new OntologyMdError('invalid_input', t('cognition.create.invalid_input'));
    assertNotForbiddenToPersist([reason]);

    async function authorize(id: string, title: string) {
      const proof = await captureHostTaskAction(userId, host, { id, name: title, home: 'ontology' });
      return async () => {
        assertAccount();
        host.signal?.throwIfAborted();
        await assertHostTaskAction(userId, proof);
        scope.assertCurrent();
        assertAccount();
        host.signal?.throwIfAborted();
      };
    }

    async function confirm(preview: string, assertCurrent: () => Promise<void>) {
      await assertCurrent();
      const allowed = await confirmCognitionManagement(host, requireCompletePreview(preview));
      if (!allowed) throw new OntologyMdError('not_authorized', t('cognition.edit.not_saved'));
      await assertCurrent();
    }

    const commit = <T>(work: () => Promise<T>) =>
      withCognitionCommitLifetime(userId, host.signal, work, host.onCommitStarted);

    if (input.operation === 'create_ontology') {
      const title = String(input.title || '').trim();
      if (!title) return { status: 'blocked', code: 'invalid_input', reason: '创建本体需要提供 title' };
      const id = normalizeOntologyId(input.ontologyId) || 'ont-' + createHash('sha256')
        .update(JSON.stringify([cid, host.sourceMessageId, title])).digest('hex').slice(0, 24);
      if (!ontologyMdTaskAssignmentMatches(id, scope.taskContext)) throw new OntologyMdError('not_authorized', t('cognition.create.scope_exceeded'));
      const access = input.access || 'task';
      if (access !== 'task' && access !== 'owner_only') throw new OntologyMdError('invalid_input', t('cognition.create.invalid_input'));
      if (host.allowOwnerOnly === false && access === 'owner_only') {
        return {
          status: 'blocked',
          code: 'not_authorized',
          reason: '对话中不能创建仅本人可见（owner_only）的本体，否则助手在当前和后续会话中均无法读取。请改用 access: "task" 重新提交。',
        };
      }
      const targetScope: OntologyMdScope = input.scope ?? scope.scope;
      if (targetScope !== 'personal' && targetScope !== 'project' && targetScope !== 'workspace') {
        throw new OntologyMdError('invalid_input', t('cognition.create.invalid_input'));
      }
      const rawScopeId = input.scopeId !== undefined ? String(input.scopeId).trim() : undefined;
      const targetScopeId = targetScope === 'personal'
        ? (rawScopeId || undefined)
        : (input.scopeId !== undefined ? (rawScopeId || undefined) : (targetScope === scope.scope ? scope.scopeId : undefined));
      const requestedScope: { scope: OntologyMdScope; scopeId?: string } = targetScopeId
        ? { scope: targetScope, scopeId: targetScopeId }
        : { scope: targetScope };
      const isAllowedCrossSpacePersonalCreate = scope.isPersonalBot
        && scope.scope === 'workspace'
        && requestedScope.scope === 'personal'
        && !requestedScope.scopeId
        && access === 'task'
        && !isKstarOntologyMdId(id);
      if (!isAllowedCrossSpacePersonalCreate) {
        assertTargetScope(scope, requestedScope);
      }
      const scopeName = await resolveScopeDisplayName(userId, requestedScope.scope, requestedScope.scopeId);
      if (!useSingleStepConfirmation) {
        try {
          assertCognitionManagementTarget(host, { id, title });
        } catch (err) {
          if (err instanceof OntologyError && err.code === 'not_authorized') {
            return buildTargetConfirmationResult({
              reason: err.message,
              suggestedTitle: title,
              operation: 'create_ontology',
              scope: requestedScope.scope,
              scopeId: requestedScope.scopeId,
              scopeName,
              access,
              sourceMessageId: host.sourceMessageId,
              existingTargets: listEditableVisibleTargets(userId, scope),
            });
          }
          throw err;
        }
      }
      const duplicate = findDuplicateVisibleOntology(userId, title, requestedScope, scope);
      if (duplicate) {
        return {
          status: 'blocked',
          code: 'duplicate_ontology_title',
          ontologyId: duplicate.id,
          existingOntologyId: duplicate.id,
          version: duplicate.parsed.meta.version,
          existingVersion: duplicate.parsed.meta.version,
          reason: `当前范围已存在同名本体「${duplicate.parsed.meta.title}」（ontologyId: ${duplicate.id}，v${duplicate.parsed.meta.version}），请复用已有本体走编辑分支，不要重复新建。`,
        };
      }
      const description = String(input.description || '').trim();
      const initialRules: OntologyMdRule[] = [];
      if (input.rules !== undefined) {
        if (!Array.isArray(input.rules) || input.rules.length > 30) {
          return { status: 'blocked', code: 'invalid_input', reason: 'create_ontology 的 rules 须为不超过 30 条的规则数组' };
        }
        const seenRuleTitles = new Set<string>();
        for (const rawRule of input.rules) {
          const ruleTitle = String(rawRule?.title || '').trim();
          const ruleBody = String(rawRule?.body || '').trim();
          if (!ruleTitle || !ruleBody) {
            return { status: 'blocked', code: 'invalid_input', reason: 'create_ontology 的每条规则都需要非空 title 和 body' };
          }
          const key = normalizeTitleKey(ruleTitle);
          if (seenRuleTitles.has(key)) {
            return { status: 'blocked', code: 'invalid_input', reason: `create_ontology 的 rules 中存在重复标题「${ruleTitle}」` };
          }
          seenRuleTitles.add(key);
          const condition = String(rawRule?.condition || '').trim();
          const exception = String(rawRule?.exception || '').trim();
          initialRules.push({
            title: ruleTitle,
            body: ruleBody,
            condition,
            exception,
            unconditional: !condition,
            sources: [],
            links: [],
          });
        }
      }
      const now = new Date().toISOString();
      const initialMarkdown = initialRules.length
        ? serializeOntologyMd({
          meta: {
            id,
            title,
            description,
            scope: requestedScope.scope,
            ...(requestedScope.scopeId ? { scopeId: requestedScope.scopeId } : {}),
            access,
            status: 'active',
            version: 1,
            createdAt: now,
            updatedAt: now,
            links: [],
          },
          concepts: [],
          entities: [],
          rules: initialRules,
          openIssues: [],
          sources: [],
        })
        : undefined;
      const assertCurrent = await authorize(id, title);
      const rulesPreview = initialRules.length
        ? `\n包含 ${initialRules.length} 条规则：\n` + initialRules
          .map((r, i) => `${i + 1}. ${r.title}${r.condition ? `（适用：${r.condition}）` : ''}：${r.body}`)
          .join('\n')
        : '';
      const previewLines = [
        `将创建新本体「${title}」`,
        ...(description ? [description] : []),
        `适用范围：${formatScopeLabel(requestedScope.scope, scopeName)}`,
        `可见权限：${formatAccessLabel(access)}`,
      ];
      const preview = requireCompletePreview(`${previewLines.join('\n')}${rulesPreview}`);
      if (mode === 'propose') {
        await assertCurrent();
        return { status: 'preview', summary: preview, preview };
      }
      await confirm(preview, assertCurrent);
      const created = await commit(() => createOntologyMd(userId, {
        id,
        title,
        description,
        ...requestedScope,
        access,
        ...(initialMarkdown ? { markdown: initialMarkdown } : {}),
        actor: 'user',
        summary: reason,
        sourceRef: cid,
        assertCurrent,
      }));
      const savedRuleCount = created.parsed.rules.length;
      return {
        status: 'applied',
        ontologyId: created.id,
        version: created.parsed.meta.version,
        ruleCount: savedRuleCount,
        summary: savedRuleCount > 0
          ? `已创建本体「${created.parsed.meta.title}」并写入 ${savedRuleCount} 条规则`
          : `已创建空白本体外壳「${created.parsed.meta.title}」（0 条规则）`,
        ...(savedRuleCount === 0
          ? { warning: '注意：本次仅创建了空白本体外壳（0 条规则），尚未写入任何规则正文。请继续调用 upsert_rule 写入具体规则后再向用户报告已保存。' }
          : {}),
      };
    }

    const ontologyId = normalizeOntologyId(input.ontologyId);
    if (ontologyId && !ontologyMdTaskAssignmentMatches(ontologyId, scope.taskContext))
      throw new OntologyMdError('not_authorized', t('cognition.create.scope_exceeded'));
    if (!ontologyId) throw new OntologyMdError('invalid_input', '请先读取目标本体，提供文档 ID 和版本');
    const current = readOntologyMd(userId, ontologyId);
    if (!current) {
      return { status: 'blocked', ontologyId, reason: `未找到本体「${ontologyId}」，请先查询确认 ontologyId 或使用 create_ontology 创建` };
    }
    if (current.parsed.meta.status === 'archived') {
      return { status: 'blocked', ontologyId, reason: `本体「${current.parsed.meta.title}」已停用，请先在本体页恢复启用` };
    }
    if (current.parsed.meta.access === 'owner_only') {
      return { status: 'blocked', ontologyId, reason: '仅本人可见的本体请在本体页编辑' };
    }
    const isSharedPersonalTarget = current.parsed.meta.scope === 'personal'
      && current.parsed.meta.access === 'task'
      && !isKstarOntologyMdId(ontologyId);
    if (!isSharedPersonalTarget) {
      assertTargetScope(scope, current.parsed.meta);
    }
    const title = current.parsed.meta.title;
    const assertCurrent = await authorize(ontologyId, title);
    const prevVersion = current.parsed.meta.version;
    if (input.expectedVersion === undefined) {
      return {
        status: 'blocked',
        ontologyId,
        version: prevVersion,
        reason: '需要传入当前版本号 expectedVersion，请先读取本体确认版本',
      };
    }
    if (input.expectedVersion !== prevVersion) {
      recordCognitionWriteDiagnostic(userId, {
        kind: 'version_conflict',
        source: 'ontology_md_edit',
        ontologyId,
        code: 'expected_version_mismatch',
      });
      return {
        status: 'blocked',
        ontologyId,
        version: prevVersion,
        reason: `版本基线已变化（期望 v${input.expectedVersion}，当前为 v${prevVersion}），请先重读后再提交`,
      };
    }
    const writeOptions = { expectedVersion: prevVersion, expectedRaw: current.raw, preserveAuthority: true, assertCurrent,
      actor: 'user' as const, summary: reason, sourceRef: cid };
    const currentScopeName = await resolveScopeDisplayName(userId, current.parsed.meta.scope, current.parsed.meta.scopeId);
    const previewHeading = `「${title}」（v${prevVersion}）\n适用范围：${formatScopeLabel(current.parsed.meta.scope, currentScopeName)} · ${formatAccessLabel(current.parsed.meta.access)}\n变更说明：${reason}`;

    if (input.operation === 'rollback') {
      assertCognitionManagementTarget({ ...host, allowDeicticTarget: false }, { id: ontologyId, title });
      const targetVersion = Number(input.targetVersion);
      if (!Number.isInteger(targetVersion) || targetVersion < 1) {
        return { status: 'blocked', ontologyId, reason: 'rollback 需要有效的整数 targetVersion' };
      }
      const target = readOntologyMdVersion(userId, ontologyId, targetVersion);
      if (target === null) return { status: 'blocked', ontologyId, reason: `Version v${targetVersion} not found` };
      const preview = previewMarkdownChange(current, target, `${previewHeading}\n恢复版本 v${targetVersion}`, true);
      if (mode === 'propose') {
        await assertCurrent();
        return { status: 'preview', ontologyId, version: prevVersion, summary: `将把「${current.parsed.meta.title}」回退到 v${targetVersion}`, preview };
      }
      await confirm(preview, assertCurrent);
      const rolled = await commit(() => saveOntologyMd(userId, ontologyId, target, writeOptions));
      return {
        status: 'applied',
        ontologyId,
        version: rolled.parsed.meta.version,
        previousVersion: prevVersion,
        summary: `已将「${rolled.parsed.meta.title}」回退到 v${targetVersion}（新版本 v${rolled.parsed.meta.version}）`,
        rollbackHint: { ontologyId, targetVersion: prevVersion },
      };
    }

    if (input.operation === 'edit_markdown') {
      try {
        assertCognitionManagementTarget({ ...host, allowDeicticTarget: false }, { id: ontologyId, title });
      } catch (err) {
        if (err instanceof OntologyError && err.code === 'not_authorized') {
          return buildTargetConfirmationResult({
            reason: err.message,
            suggestedTitle: title,
            operation: 'edit_markdown',
            scope: current.parsed.meta.scope,
            scopeId: current.parsed.meta.scopeId,
            scopeName: currentScopeName,
            access: current.parsed.meta.access,
            sourceMessageId: host.sourceMessageId,
            existingTargets: listEditableVisibleTargets(userId, scope),
            ontologyId,
            version: prevVersion,
          });
        }
        throw err;
      }
      let nextMarkdown = '';
      if (typeof input.find === 'string' && typeof input.replace === 'string' && input.markdown === undefined) {
        if (!input.find) return { status: 'blocked', ontologyId, reason: 'find 不能为空' };
        const firstIdx = current.raw.indexOf(input.find);
        if (firstIdx < 0) return { status: 'blocked', ontologyId, reason: '未在 ONTOLOGY.md 中找到要替换的原文片段' };
        if (current.raw.indexOf(input.find, firstIdx + input.find.length) >= 0) {
          return { status: 'blocked', ontologyId, reason: 'find 片段在 ONTOLOGY.md 中出现多次，请提供更精确的唯一上下文' };
        }
        nextMarkdown = current.raw.slice(0, firstIdx) + input.replace + current.raw.slice(firstIdx + input.find.length);
      } else if (typeof input.markdown === 'string' && input.markdown.trim()
        && input.find === undefined && input.replace === undefined) {
        nextMarkdown = input.markdown;
      } else {
        return { status: 'blocked', ontologyId, reason: 'edit_markdown 需要提供成对的 find/replace，或完整的 markdown 原文' };
      }
      const preview = previewMarkdownChange(current, nextMarkdown, previewHeading);
      if (mode === 'propose') {
        await assertCurrent();
        return { status: 'preview', ontologyId, version: prevVersion, summary: reason, preview };
      }
      await confirm(preview, assertCurrent);
      const saved = await commit(() => saveOntologyMd(userId, ontologyId, nextMarkdown, writeOptions));
      return {
        status: 'applied',
        ontologyId,
        version: saved.parsed.meta.version,
        previousVersion: prevVersion,
        summary: `已更新「${saved.parsed.meta.title}」（v${prevVersion} → v${saved.parsed.meta.version}）`,
        rollbackHint: { ontologyId, targetVersion: prevVersion },
      };
    }

    // Structured Markdown mutations
    let mutation: OntologyMdMutation;
    switch (input.operation) {
      case 'upsert_rule': {
        const title = String(input.title || '').trim();
        const body = String(input.body || '').trim();
        if (!title || !body) return { status: 'blocked', ontologyId, reason: 'upsert_rule 需要 title 和 body' };
        mutation = {
          kind: 'upsertRule',
          title,
          ...(input.previousTitle ? { previousTitle: input.previousTitle.trim() } : {}),
          body,
          ...(input.condition !== undefined ? { condition: String(input.condition).trim() } : {}),
          ...(input.exception !== undefined ? { exception: String(input.exception).trim() } : {}),
          ...(input.sources?.length ? { sources: input.sources } : {}),
        };
        break;
      }
      case 'delete_rule': {
        const title = String(input.title || '').trim();
        if (!title) return { status: 'blocked', ontologyId, reason: 'delete_rule 需要 title' };
        mutation = { kind: 'deleteRule', ruleTitle: title };
        break;
      }
      case 'upsert_entity': {
        const name = String(input.entityName || input.title || '').trim();
        if (!name) return { status: 'blocked', ontologyId, reason: 'upsert_entity 需要 entityName' };
        mutation = {
          kind: 'upsertEntity',
          name,
          ...(input.previousEntityName ? { previousName: input.previousEntityName.trim() } : {}),
          ...(input.entityType !== undefined ? { entityType: String(input.entityType).trim() } : {}),
          ...(input.summary !== undefined ? { summary: String(input.summary).trim() } : {}),
          ...(input.relations ? { relations: input.relations } : {}),
          ...(input.facts ? { facts: input.facts } : {}),
        };
        break;
      }
      case 'upsert_concept': {
        const name = String(input.conceptName || input.title || '').trim();
        const description = String(input.description || input.body || '').trim();
        if (!name || !description) return { status: 'blocked', ontologyId, reason: 'upsert_concept 需要 conceptName 与 description' };
        mutation = {
          kind: 'upsertConcept',
          name,
          description,
          ...(input.boundary !== undefined ? { boundary: String(input.boundary).trim() } : {}),
        };
        break;
      }
      case 'toggle_issue': {
        const text = String(input.issueText || input.title || '').trim();
        if (!text || typeof input.resolved !== 'boolean') {
          return { status: 'blocked', ontologyId, reason: 'toggle_issue 需要 issueText 与布尔值 resolved' };
        }
        mutation = { kind: 'toggleIssue', text, resolved: input.resolved };
        break;
      }
      default:
        return { status: 'blocked', ontologyId, reason: `不支持的操作类型：${String(input.operation)}` };
    }

    const targetName = mutation.kind === 'upsertRule' ? mutation.previousTitle || mutation.title
      : mutation.kind === 'deleteRule' ? mutation.ruleTitle : mutation.kind === 'upsertEntity' ? mutation.previousName || mutation.name
        : mutation.kind === 'upsertConcept' ? mutation.name : mutation.text;
    const matches = mutation.kind === 'upsertRule' || mutation.kind === 'deleteRule'
      ? current.parsed.rules.filter(row => row.title === targetName)
      : mutation.kind === 'upsertEntity' ? current.parsed.entities.filter(row => row.name === targetName)
        : mutation.kind === 'upsertConcept' ? current.parsed.concepts.filter(row => row.name === targetName)
          : current.parsed.openIssues.filter(row => row.text === targetName);
    if (matches.length > 1) throw new OntologyMdError('invalid_input', '文档有多个同名条目，请在本体页核对');
    if (createOnly && (matches.length || input.previousTitle !== undefined || input.previousEntityName !== undefined)) {
      throw new OntologyMdError('invalid_input', '已有条目请使用 edit_cognition');
    }
    if (!matches.length && (input.previousTitle || input.previousEntityName
      || mutation.kind === 'deleteRule' || mutation.kind === 'toggleIssue')) {
      throw new OntologyMdError('not_found', '没有找到需要编辑的原条目');
    }
    if ((mutation.kind === 'upsertRule' && mutation.previousTitle && mutation.title !== targetName
      && current.parsed.rules.some(row => row.title === mutation.title))
      || (mutation.kind === 'upsertEntity' && mutation.previousName && mutation.name !== targetName
      && current.parsed.entities.some(row => row.name === mutation.name))) {
      throw new OntologyMdError('invalid_input', '文档已有新名称对应的条目');
    }
    // Task proof binds real user intent, so the model's unrelated fields cannot name a target.
    const skipTargetCheckForSingleStep = useSingleStepConfirmation && input.operation === 'upsert_rule';
    if (!skipTargetCheckForSingleStep && !String(host.taskText).normalize('NFKC').includes(targetName.normalize('NFKC'))) {
      try {
        assertCognitionManagementTarget(host, { id: ontologyId, title });
      } catch (err) {
        if (
          err instanceof OntologyError
          && err.code === 'not_authorized'
          && (input.operation === 'upsert_rule' || input.operation === 'upsert_entity' || input.operation === 'upsert_concept')
        ) {
          return buildTargetConfirmationResult({
            reason: err.message,
            suggestedTitle: targetName,
            operation: input.operation,
            scope: current.parsed.meta.scope,
            scopeId: current.parsed.meta.scopeId,
            scopeName: currentScopeName,
            access: current.parsed.meta.access,
            sourceMessageId: host.sourceMessageId,
            existingTargets: listEditableVisibleTargets(userId, scope),
            ontologyId,
            version: prevVersion,
          });
        }
        throw err;
      }
    }
    const { nextRaw } = prepareOntologyMdMutation(current, mutation);
    const preview = previewMarkdownChange(current, nextRaw, previewHeading);
    if (mode === 'propose') {
      await assertCurrent();
      return {
        status: 'preview',
        ontologyId,
        version: prevVersion,
        summary: `预览变更（未写入）：${reason}`,
        preview,
      };
    }

    await confirm(preview, assertCurrent);
    const updated = await commit(() => saveOntologyMd(userId, ontologyId, nextRaw, writeOptions));
    return {
      status: 'applied',
      ontologyId,
      version: updated.parsed.meta.version,
      previousVersion: prevVersion,
      summary: `已保存至「${updated.parsed.meta.title}」（v${prevVersion} → v${updated.parsed.meta.version}）`,
      rollbackHint: { ontologyId, targetVersion: prevVersion },
    };
  } catch (error) {
    const code = error instanceof OntologyMdError || error instanceof OntologyError ? error.code : undefined;
    const message = error instanceof Error ? error.message : '修改本体失败';
    if (message.startsWith('cognition is forbidden to persist:')) {
      recordCognitionWriteDiagnostic(userId, {
        kind: 'gate_blocked',
        source: 'ontology_md_edit',
        ...(typeof input.ontologyId === 'string' ? { ontologyId: normalizeOntologyId(input.ontologyId) } : {}),
        code: 'forbidden_to_persist',
      });
    }
    return {
      status: 'blocked',
      ...(code ? { code } : {}),
      reason: message,
    };
  }
}
