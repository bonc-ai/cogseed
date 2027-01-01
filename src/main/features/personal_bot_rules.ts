/**
 * 个人 Bot 的规则引用（P0-A5）。
 *
 * 「用户确认一条工作规则，同一 Bot 的新会话能够引用它」——正文和版本始终
 * 只存在于既有 Recall 资产记录里；Bot 侧只保存一层**更窄的引用**：
 *
 *   { botAgentId, assetId, assetVersion, purpose, sourceTaskId }
 *
 * 这样做的三个理由：
 * - 版本只有一个来源。这里存的是"确认时看到的那一版"，不是副本；资产升级后
 *   版本对不上就停止复用，必须再确认一次。
 * - 授权只能收紧。引用先按 Bot 与用途收窄，再与 Recall 自己的权限求交；
 *   任一环节不通过就不注入。
 * - 没有实际注入就没有"规则已复用"。注入回执由既有 Recall 注入点记录，
 *   本模块不另造凭证。
 *
 * 存储：`<uid>/cloud/personal_bot/rules/<agentId>.json`（可同步的用户私有
 * 状态）。删除/撤销用 tombstone 表达，不做物理删除。
 */

import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { nowIso, safeId, writeJson } from '../storage';
import { fileEditLock } from '../util/locks';
import { createReadInputProof, type ReadInputProof } from '../util/read-input-proof';
import { userPersonalBotRulesFile } from '../paths';
import { createLogger } from '../logger';
import { PersonalBotError, resolvePersonalBotAgent, validatePersonalBotSpace } from './personal_bot';
import { isOntologyMdRefId, parseMdRecordRef } from './cognition/ontology-md/ref-id';
import type { AssetRuntimeContext } from './cognition/runtime-eligibility';
import type { OntologyMdTaskScope } from './cognition/ontology-md/task-scope';

const log = createLogger('personal_bot_rules');

/** 一个 Bot 最多保留的规则引用数；超过时拒绝新增而不是静默淘汰。 */
export const MAX_PERSONAL_BOT_RULES = 20;
const MAX_PURPOSE_CHARS = 200;

export interface PersonalBotRule {
  /** 确定性的引用 ID，由 (sourceTaskId, assetId) 派生，重复确认不会产生两条。 */
  ruleId: string;
  assetId: string;
  /** 用户确认时看到的资产版本。资产升级后不再匹配，需要重新确认。 */
  assetVersion: string;
  /** 适用范围：这条规则用于这个 Bot 的哪类任务。 */
  purpose: string;
  /** 产生这条规则的来源任务，便于回查证据。 */
  sourceTaskId?: string;
  confirmedAt: string;
  revokedAt?: string;
}

interface PersonalBotRulesFile {
  version: 1;
  agentId: string;
  rules: unknown[];
}

export interface ConfirmPersonalBotRuleInput {
  agentId?: unknown;
  assetId?: unknown;
  assetVersion?: unknown;
  purpose?: unknown;
  sourceTaskId?: unknown;
  conversationId?: unknown;
}

type RuleScope = AssetRuntimeContext & OntologyMdTaskScope;

function classifyRuleReference(value: unknown) {
  if (typeof value !== 'string' || !value || value !== value.trim()) return 'invalid';
  const length = value.length;
  if (isOntologyMdRefId(value)) return parseMdRecordRef(value)?.kind === 'rule' ? 'ontology-rule' : 'invalid';
  return safeId(value) && length <= 160 ? 'recall' : 'invalid';
}

function validText(value: unknown, max: number): value is string {
  return typeof value === 'string' && value.length <= max && !!value.trim();
}

function validOptionalId(value: unknown): value is string | undefined {
  return value === undefined || (validText(value, 160) && safeId(value));
}

function isRule(raw: unknown): raw is PersonalBotRule {
  if (!raw || typeof raw !== 'object') return false;
  const row = raw as Partial<PersonalBotRule>;
  return validText(row.ruleId, 160) && classifyRuleReference(row.assetId) !== 'invalid'
    && validText(row.assetVersion, 60) && validText(row.purpose, MAX_PURPOSE_CHARS)
    && validText(row.confirmedAt, 64)
    && (row.sourceTaskId === undefined || (validText(row.sourceTaskId, 160) && safeId(row.sourceTaskId)))
    && (row.revokedAt === undefined || validText(row.revokedAt, 64));
}

export function personalBotRuleId(sourceTaskId: string, assetId: string): string {
  return 'pbrule_' + createHash('sha256').update(JSON.stringify([sourceTaskId, assetId])).digest('hex');
}

// readJson(strict) maps ENOENT to {}, which would also accept a damaged on-disk {}.
// Retain the entire document. Only the view, never the write buffer, is filtered.
async function readRulesFile(userId: string, agentId: string): Promise<PersonalBotRulesFile> {
  try {
    const raw = JSON.parse(await readFile(userPersonalBotRulesFile(userId, agentId), 'utf8'));
    if (raw?.version === 1 && raw.agentId === agentId && Array.isArray(raw.rules)) return raw;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { version: 1, agentId, rules: [] };
  }
  throw new PersonalBotError('cannot read this rules file; repair it or use a compatible version', 'invalid_rule');
}

export async function personalBotRuleScope(userId: string, cid: string, agentId: string): Promise<RuleScope> {
  const { getConversation } = await import('./chats');
  const conversation = await getConversation(userId, cid);
  if (!conversation || conversation.deleted_at || conversation.personal_bot_agent_id !== agentId) {
    throw new PersonalBotError('personal bot conversation unavailable', 'conversation_not_found');
  }
  const workspaceId = conversation.space_id || undefined;
  await validatePersonalBotSpace(userId, workspaceId ?? null, agentId);
  return { agentId, workspaceId, resolvedWorkspaceId: workspaceId ?? null,
    projectId: conversation.project_id || undefined, conversationKind: conversation.kind };
}

async function canonicalAssetId(userId: string, id: string, scope: RuleScope): Promise<string | undefined> {
  if (classifyRuleReference(id) === 'recall') return id;
  const { resolveVisibleMdRule } = await import('./cognition/ontology-md/record-ref');
  return resolveVisibleMdRule(userId, id, scope);
}

/**
 * The automatic ontology pass runs independently of personal-rule dispatch.
 * A tracked record needs at least one live confirmation at the current version.
 * This only narrows automatic selection, leaving explicit pins and history intact.
 */
export async function excludedPersonalBotRuleIds(
  userId: string,
  scope: OntologyMdTaskScope,
  visibleVersions: ReadonlyMap<string, number>,
  proof: ReadInputProof,
): Promise<Set<string>> {
  const excluded = new Set<string>();
  const { agentId } = scope;
  if (!agentId || !safeId(agentId) || !visibleVersions.size) return excluded;
  proof.file(userPersonalBotRulesFile(userId, agentId));
  const { rules } = await readRulesFile(userId, agentId);
  const canonical = new Map<string, string>();
  const current = new Set<string>();
  for (const rule of rules.filter(isRule)) {
    const ref = parseMdRecordRef(rule.assetId);
    if (ref?.kind !== 'rule' || !visibleVersions.has(ref.docId)) continue;
    // Older references used titles. Resolve them under the same uniqueness
    // and visibility checks as confirmation, never by document alone.
    const id = canonical.get(rule.assetId) ?? await canonicalAssetId(userId, rule.assetId, scope);
    if (!id) {
      excluded.add(rule.assetId);
      continue;
    }
    canonical.set(rule.assetId, id);
    excluded.add(id);
    if (!rule.revokedAt && rule.assetVersion === String(visibleVersions.get(ref.docId))) current.add(id);
  }
  for (const id of current) excluded.delete(id);
  return excluded;
}

/** 会话属于哪个个人 Bot（供运行时装配判定）。普通会话返回空串。 */
export async function personalBotAgentIdForConversation(
  userId: string,
  cid: string,
): Promise<string> {
  if (!safeId(cid)) return '';
  try {
    const { getConversation } = await import('./chats');
    const conversation = await getConversation(userId, cid);
    const agentId = conversation?.personal_bot_agent_id;
    return !conversation?.deleted_at && agentId && safeId(agentId) ? agentId : '';
  } catch (error) {
    log.warn('personal bot conversation lookup failed', {
      cid,
      error: error instanceof Error ? error.message : String(error),
    });
    return '';
  }
}

/** 一个 Bot 的所有规则引用（含已撤销，界面据此展示"撤销过什么"）。 */
export async function listPersonalBotRules(
  userId: string,
  agentId: unknown,
): Promise<Array<PersonalBotRule & { versionChanged?: true }>> {
  const agent = await resolvePersonalBotAgent(userId, agentId);
  const { rules } = await readRulesFile(userId, agent.agent_id);
  const visible = rules.filter(isRule);
  const active = new Set(visible.filter(rule => !rule.revokedAt).map(rule => rule.assetId));
  const versions = new Map<string, string>();
  if (active.size) {
    const { readCognitionAssetRecord, cognitionAssetActiveVersion } = await import('./cognition/cognition-asset-read');
    for (const id of active) {
      try {
        const current = await readCognitionAssetRecord(userId, id);
        if (current.ownerId === userId) versions.set(id, cognitionAssetActiveVersion(current));
      } catch { /* Keep the reference revocable even when its source cannot be opened. */ }
    }
  }
  return visible.map(rule => {
    const current = versions.get(rule.assetId);
    return !rule.revokedAt && current && current !== rule.assetVersion ? { ...rule, versionChanged: true as const } : rule;
  }).sort((a, b) => b.confirmedAt.localeCompare(a.confirmedAt));
}

/**
 * 用户确认一条规则用于这个 Bot 的同类任务。
 *
 * 版本由调用方给出（来自用户实际看到的资产版本）；这里再用既有 Recall
 * 派发路径核一次"当前能不能注入、当前是哪一版"，两者不一致就拒绝——
 * 既不能把用户没看过的版本记成已确认，也不能把不可注入的资产记成已确认。
 */
export async function confirmPersonalBotRule(
  userId: string,
  input: ConfirmPersonalBotRuleInput,
): Promise<PersonalBotRule> {
  const agent = await resolvePersonalBotAgent(userId, input.agentId, { submit: true });
  const { assetId: raw, sourceTaskId, assetVersion, conversationId } = input;
  if (typeof raw !== 'string' || classifyRuleReference(raw) === 'invalid') {
    throw new PersonalBotError('invalid rule asset id', 'invalid_asset_id');
  }
  if (!validText(assetVersion, 60) || !validText(input.purpose, MAX_PURPOSE_CHARS)
    || !validOptionalId(sourceTaskId) || !validOptionalId(conversationId)) {
    throw new PersonalBotError('invalid rule confirmation', 'invalid_rule');
  }
  const purpose = input.purpose.trim();
  const file = userPersonalBotRulesFile(userId, agent.agent_id);
  return fileEditLock(file).runExclusive(async () => {
    const current = await readRulesFile(userId, agent.agent_id);
    const scope = conversationId ? await personalBotRuleScope(userId, conversationId, agent.agent_id) : { agentId: agent.agent_id };
    const assetId = await canonicalAssetId(userId, raw, scope);
    if (!assetId) throw new PersonalBotError('rule asset is unavailable', 'rule_asset_unavailable');
    const { buildDispatchedAssetsPromptBlock } = await import('./cognition/harness/context-block');
    const resolved = await buildDispatchedAssetsPromptBlock(userId, [assetId], { ...scope, purpose, taskText: purpose }, 'personal-rule');
    const live = resolved.assets.find(asset => asset.id === assetId);
    if (!live) throw new PersonalBotError('rule asset is not injectable', 'rule_asset_unavailable');
    if (live.version !== assetVersion) {
      throw new PersonalBotError('rule asset version changed', 'rule_version_changed');
    }
    const rows = current.rules.filter(isRule);
    const matches: PersonalBotRule[] = [];
    const docId = parseMdRecordRef(assetId)?.docId;
    for (const row of rows) {
      if (row.sourceTaskId !== sourceTaskId) continue;
      // A historical title may now have a stable anchor. Never rewrite a
      // missing or ambiguous title just because it belongs to this document.
      if (row.assetId === assetId || row.assetId === raw || (docId && parseMdRecordRef(row.assetId)?.docId === docId
        && await canonicalAssetId(userId, row.assetId, scope) === assetId)) matches.push(row);
    }
    const previous = matches[0];
    const ruleId = previous?.ruleId ?? personalBotRuleId(sourceTaskId ?? '', assetId);
    if (matches.length > 1 || rows.some(row => row !== previous && row.ruleId === ruleId)) {
      throw new PersonalBotError('ambiguous rule identity', 'invalid_rule');
    }
    if ((!previous || previous.revokedAt) && rows.filter(row => !row.revokedAt).length >= MAX_PERSONAL_BOT_RULES) {
      throw new PersonalBotError('too many confirmed rules for this bot', 'rule_limit_reached');
    }
    const rule: PersonalBotRule = { ruleId, assetId, assetVersion, purpose,
      ...(sourceTaskId ? { sourceTaskId } : {}), confirmedAt: nowIso() };
    if (previous) {
      Object.assign(previous, rule);
      delete previous.revokedAt;
    } else current.rules.push(rule);
    await writeJson(file, current);
    return rule;
  });
}

/** 撤销一条引用：保留记录，之后的新会话不再装配它。 */
export async function revokePersonalBotRule(
  userId: string,
  agentId: unknown,
  ruleId: unknown,
): Promise<boolean> {
  const agent = await resolvePersonalBotAgent(userId, agentId);
  if (!validText(ruleId, 160)) throw new PersonalBotError('missing rule id', 'invalid_rule');
  const file = userPersonalBotRulesFile(userId, agent.agent_id);
  let revoked = false;
  await fileEditLock(file).runExclusive(async () => {
    const current = await readRulesFile(userId, agent.agent_id);
    const matches = current.rules.filter(isRule).filter(item => item.ruleId === ruleId);
    if (matches.length > 1) throw new PersonalBotError('ambiguous rule identity', 'invalid_rule');
    const rule = matches[0];
    if (!rule || rule.revokedAt) return;
    rule.revokedAt = nowIso();
    revoked = true;
    await writeJson(file, current);
  });
  return revoked;
}

async function personalRuleSourceFiles(userId: string, assetId: string): Promise<string[]> {
  const ref = parseMdRecordRef(assetId);
  if (ref) {
    const { ontologyMdFile } = await import('./cognition/ontology-md/store');
    return [ontologyMdFile(userId, ref.docId)];
  }
  const { cognitionStorePath } = await import('./cognition_kernel/store');
  const { recallJsonRecordPath } = await import('./cognition/paths');
  return [cognitionStorePath(userId), recallJsonRecordPath(userId, 'ability-assets', assetId)];
}

export interface PersonalBotRuleResolution {
  promptBlock: string;
  /** 实际注入的资产与它们的实时版本（供注入回执使用）。 */
  assets: Array<{ id: string; version: string }>;
  /** 被排除的引用及原因：撤销 / 版本变化 / 已不可注入。 */
  dropped: Array<{ ruleId: string; assetId: string; reason: 'revoked' | 'version_changed' | 'unavailable' }>;
}

/**
 * 装配一个 Bot 在这次任务里可以引用的规则。
 *
 * 判定顺序：撤销 → 当前版本是否仍等于确认版本 → Recall 是否仍允许注入。
 * 全部通过才进入 prompt block；任何一步失败只丢这一条，不阻断任务本身。
 */
export async function resolvePersonalBotRulesForRun(
  userId: string,
  agentId: string,
  context: string | RuleScope = '',
  supplied: ReadonlySet<string> = new Set(),
  maxChars = 14_000,
  deliveryProof?: ReadInputProof,
): Promise<PersonalBotRuleResolution> {
  const result: PersonalBotRuleResolution = { promptBlock: '', assets: [], dropped: [] };
  if (!safeId(agentId)) return result;
  const scope = typeof context === 'string' ? { purpose: context, taskText: context, agentId } : context;
  if (scope.agentId !== agentId) return result;
  deliveryProof?.file(userPersonalBotRulesFile(userId, agentId));
  const { rules } = await readRulesFile(userId, agentId);
  if (!rules.length) return result;
  const { buildDispatchedAssetsPromptBlock } = await import('./cognition/harness/context-block');
  const { scopeIncludes } = await import('./cognition/scope-policy');
  const seen = new Set(supplied);
  let active = 0;
  for (const rule of rules.filter(isRule)) {
    const { ruleId, assetId } = rule;
    if (rule.revokedAt) {
      result.dropped.push({ ruleId, assetId, reason: 'revoked' });
      continue;
    }
    if (++active > MAX_PERSONAL_BOT_RULES) break;
    const task = scope.taskText || scope.purpose;
    // Historical callers without a task may preview ordinary Recall assets.
    const applicable = task
      ? ['同类任务', '通用'].includes(rule.purpose) || scopeIncludes(rule.purpose, task)
      : classifyRuleReference(assetId) === 'recall';
    const unavailable = { ruleId, assetId, reason: 'unavailable' as const };
    try {
      // Only a source whose body fits and is accepted may fence the launch.
      const files = deliveryProof && applicable && !seen.has(assetId)
        ? await personalRuleSourceFiles(userId, assetId) : [];
      const candidate = createReadInputProof();
      for (const file of files) candidate.file(file);
      const id = applicable && await canonicalAssetId(userId, assetId, scope);
      if (!id) {
        result.dropped.push(unavailable);
        continue;
      }
      if (seen.has(id)) continue;
      // Only retain the exact rendering whose authorization and version were checked.
      const resolved = await buildDispatchedAssetsPromptBlock(userId, [id], scope, 'personal-rule');
      const live = resolved.assets.find(asset => asset.id === id);
      if (live && live.version !== rule.assetVersion) {
        result.dropped.push({ ruleId, assetId, reason: 'version_changed' });
        continue;
      }
      const block = (result.promptBlock ? '\n\n' : '') + resolved.promptBlock;
      if (!live || !resolved.promptBlock || result.promptBlock.length + block.length > maxChars) {
        result.dropped.push(unavailable);
        continue;
      }
      for (const file of files) deliveryProof?.file(file);
      candidate.assertCurrent();
      seen.add(id);
      result.assets.push(live);
      result.promptBlock += block;
    } catch {
      log.warn('personal bot rule unavailable', { agent_id: agentId });
      result.dropped.push(unavailable);
    }
  }
  return result;
}
