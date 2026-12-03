/** Conversation edits of existing ontology records. Host intent and optional
 * complete preview precede the ontology commit rail; no candidate is made. */
import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { t } from '../../i18n';
import { withCognitionCommitLifetime } from '../cognition_kernel/store';
import { assertCognitionManagementActive, confirmCognitionManagement } from './management-confirmation';
import { withCognitionTransition } from '../cognition_bridge';
import { readAbilityAsset } from '../recall/asset-service';
import type { RecallAbilityAssetRecord } from '../recall/candidate-service';
import { readRecallCandidate } from '../recall/candidate-service';
import { isCognitionSourceEnabled } from '../recall/source-control';
import { assertNotForbiddenToPersist } from '../../util/cognition-sensitivity';
import { applyOntologyCommand, type OntologyAction, type OntologyCommand } from './ontology/commands';
import { ontologySearchScore } from './ontology/search-text';
import { ONTOLOGY_EDIT_FIELDS } from './ontology/edit-fields';
import {
  diffOrganizeOutcome, formatOrganizePlan, prepareOrganizePlan, undoAuthorized,
  type CognitionOrganizeAction, type OrganizeDiffRow,
} from './ontology/organize';
import { readOntologyDocument, commitOntologyCommand } from './ontology/service';
import { OntologyError, validateOntologyId, type OntologyRecord, type OntologyDocument } from './ontology/model';
import { ontologyScopeViolations } from './ontology/cognition-scope';
import type { RecallAbilityAssetScopePolicy } from '../recall/scope-policy';
import type { CognitionEditDecision } from './edit-decision';

export interface CognitionEditHost {
  userId: string; cid?: string; turnId?: string; sourceMessageId?: string;
  sourceMessageFromUser?: boolean; taskText?: string;
  /** Host-only execution lifetime; never persisted or accepted as tool input. */
  signal?: AbortSignal;
  /** Notify the tool runner only when the first irreversible write starts. */
  onCommitStarted?: () => void;
  /** Compatibility with the singular "this record" deictic target. */
  allowDeicticTarget?: boolean;
}
export interface CognitionEditInput {
  target: { ontologyRecordId: string };
  fields?: Record<string, unknown>;
  replaceText?: { before: string; after: string };
  ontologyChanges?: OntologyAction[];
  expectedVersion?: string | number; expectedOntologyRevision?: number;
  factIntent?: 'correct' | 'change'; effectiveFrom?: string;
  mode?: 'apply_if_authorized' | 'propose'; reason: string;
}
export interface CognitionOrganizeInput {
  operation: 'organize';
  moduleId?: string;
  actions: CognitionOrganizeAction[];
  expectedOntologyRevision: number;
  mode?: 'apply_if_authorized' | 'propose';
  reason: string;
}
export interface CognitionUndoInput {
  operation: 'undo';
  commandId: string;
  moduleId?: string;
  expectedOntologyRevision: number;
  mode?: 'apply_if_authorized' | 'propose';
  reason: string;
}
export interface CognitionEditResult {
  status: 'applied' | 'pending_confirmation' | 'blocked';
  reason?: string; decisionId?: string; version?: string; activeVersion?: string;
  ontologyRevision?: number; changedIds?: string[]; duplicate?: boolean;
  /** 整理的逐条差异；撤销也复用同一形状。 */
  diff?: OrganizeDiffRow[];
  /** 本次提交（或撤销提交）的命令回执 id。 */
  commandId?: string;
  /** 用 operation=undo 回滚本次命令的入口。 */
  undo?: { commandId: string; expectedOntologyRevision: number };
}
const normalize = (value: unknown) => String(value ?? '').normalize('NFKC').replace(/\s+/g, ' ').trim();
const stable = (value: unknown): unknown => Array.isArray(value) ? value.map(stable) : value && typeof value === 'object'
  ? Object.fromEntries(Object.entries(value).filter(([, item]) => item !== undefined).sort(([a], [b]) => a.localeCompare(b)).map(([key, item]) => [key, stable(item)])) : value;
function realUser(host: CognitionEditHost): void {
  if (host.sourceMessageFromUser !== true || !host.taskText?.trim()) throw new OntologyError('not_authorized', '需要当前用户的明确管理指令');
}
const EDIT_INTENT_RE = /(?:修改|微调|更新|调整|改动|改一下|改改|改为|改成|补充|加上|新增|加一行|去掉|删掉|删除|替换|重写|修订|完善|update|edit|modify|change|adjust|revise|tweak|replace)/i;
const NATURAL_TARGET_MIN_SCORE = 0.4;

function managementSearchFields(record: OntologyRecord): string[] {
  if (record.kind === 'rule') return [record.id, record.name, record.requirement].filter(Boolean);
  if (record.kind === 'module') return [record.id, record.name, record.description, record.scopeNote || ''].filter(Boolean);
  return [];
}

function matchNaturalManagementTarget(
  host: CognitionEditHost,
  record: { id: string; title?: string; name?: string },
  doc?: OntologyDocument,
): 'matched' | 'ambiguous' | 'none' {
  if (!doc) return 'none';
  const row = record as OntologyRecord;
  if (row.kind !== 'rule' && row.kind !== 'module') return 'none';
  const text = normalize(host.taskText);
  if (!EDIT_INTENT_RE.test(text)) return 'none';
  const targetScore = ontologySearchScore(managementSearchFields(row), text);
  if (targetScore < NATURAL_TARGET_MIN_SCORE) return 'none';
  let bestOther = 0;
  for (const candidate of Object.values(doc.records)) {
    if (candidate.id === row.id || candidate.kind !== row.kind || candidate.status !== 'active') continue;
    const score = ontologySearchScore(managementSearchFields(candidate), text);
    if (score > bestOther) bestOther = score;
  }
  if (bestOther > targetScore) return 'none';
  if (bestOther === targetScore) return 'ambiguous';
  return 'matched';
}

function targetNamed(host: CognitionEditHost, record: { id: string; title?: string; name?: string }, doc?: OntologyDocument): boolean {
  const text = normalize(host.taskText);
  if ([record.id, record.title, record.name].some(value => value && text.includes(normalize(value)))) return true;
  const row = record as OntologyRecord;
  if (row.kind === 'assertion' && doc) {
    const subject = doc.records[row.subjectId] as { name?: string } | undefined;
    const definition = doc.records[row.definitionId] as { name?: string } | undefined;
    if (subject?.name && definition?.name && text.includes(subject.name) && text.includes(definition.name)) return true;
  }
  if (host.allowDeicticTarget === true && /这条|这个|该条|this (?:asset|rule|preference)/i.test(text)) return true;
  return matchNaturalManagementTarget(host, record, doc) === 'matched';
}
export function assertCognitionManagementTarget(host: CognitionEditHost, record: { id: string; title?: string; name?: string }, doc?: OntologyDocument): void {
  realUser(host);
  if (!targetNamed(host, record, doc)) {
    if (matchNaturalManagementTarget(host, record, doc) === 'ambiguous') {
      throw new OntologyError('ambiguous_identity', '存在多条相近本体条目，请用户明确指定条目名称或 ID');
    }
    throw new OntologyError('not_authorized', '管理目标必须由当前用户明确点名；同名时请用户指定条目');
  }
  if (doc && 'name' in record && record.name && !normalize(host.taskText).includes(record.id)) {
    const matches = Object.values(doc.records).filter(row => 'name' in row && row.name === record.name);
    if (matches.length > 1) throw new OntologyError('ambiguous_identity', '存在同名本体条目，请用户指定条目 ID');
  }
}
/** 仅服务历史本体来源准入；旧资产本身已没有编辑或管理入口。 */
export async function assertAssetManagementSources(userId: string, asset: RecallAbilityAssetRecord): Promise<void> {
  if (asset.ownerId !== userId) throw new OntologyError('not_authorized', '该条目正文当前不可管理读取');
  // Keep the canonical asset-service invariant messages: callers, audit
  // classification and the model-facing receipt key on these exact reasons.
  if (asset.status === 'revoked') throw new Error('revoked ability asset cannot be changed');
  if (asset.status === 'deleted') throw new Error('deleted ability asset cannot be changed');
  if (asset.status === 'purged') throw new Error('ability asset has been purged');
  for (const source of asset.evidenceRefs) if (!await isCognitionSourceEnabled(userId, source))
    throw new OntologyError('source_unavailable', '来源已停用或撤权，正文不可读取或编辑');
}
/** 历史本体来源核对：本体记录只能引用旧资产身份，不能拥有其生命周期。
 * 旧来源的状态错误不能通过本体预览泄露，统一收敛成不可管理读取。 */
async function assertOntologyAssetSource(userId: string, assetId: string): Promise<void> {
  try {
    await assertAssetManagementSources(userId, await readAbilityAsset(userId, assetId));
  } catch (error) {
    if (error instanceof OntologyError) throw error;
    const message = error instanceof Error ? error.message : '';
    if (message === 'revoked ability asset cannot be changed'
      || message === 'deleted ability asset cannot be changed'
      || message === 'ability asset has been purged') {
      throw new OntologyError('not_authorized', '该本体来源当前不可管理读取');
    }
    throw error;
  }
}
export async function assertOntologyManagementSources(userId: string, record: OntologyRecord, visited = new Set<string>()): Promise<void> {
  if (!record) throw new OntologyError('not_found', '本体目标已变化');
  if (record.kind !== 'module' && !visited.has(`module:${record.moduleId}`)) {
    visited.add(`module:${record.moduleId}`);
    const module = readOntologyDocument(userId).records[record.moduleId];
    if (module) await assertOntologyManagementSources(userId, module, visited);
  }
  const sources = [...(record.source.refs || [])];
  if (record.source.kind === 'candidate' && record.source.recordId) sources.push({ kind: 'candidate', id: record.source.recordId });
  for (const ref of sources) {
    const key = `${ref.kind}:${ref.id}`;
    if (visited.has(key)) continue;
    visited.add(key);
    if (ref.kind === 'asset') await assertOntologyAssetSource(userId, ref.id);
    if (ref.kind === 'candidate') {
      const candidate = await readRecallCandidate(userId, ref.id);
      if (candidate.status === 'confirmed' && candidate.promotedAssetId) {
        await assertOntologyAssetSource(userId, candidate.promotedAssetId);
      } else {
        if (candidate.status !== 'integrated' || candidate.proposalTarget !== 'ontology') throw new OntologyError('source_unavailable', '本体来源不可用');
        for (const source of [...candidate.sourceRefs, ...candidate.evidenceRefs]) if (!await isCognitionSourceEnabled(userId, source))
          throw new OntologyError('source_unavailable', '本体来源已停用或撤权');
      }
    }
  }
}
function checkedFields(raw: unknown, allowed: Set<string>): Record<string, unknown> {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new OntologyError('invalid_input', 'fields 必须是对象');
  const fields = Object.fromEntries(Object.entries(raw as Record<string, unknown>).filter(([, value]) => value !== undefined));
  if (!Object.keys(fields).length || Object.keys(fields).some(key => !allowed.has(key))) throw new OntologyError('invalid_input', '包含不可编辑字段或没有改动');
  assertNotForbiddenToPersist([JSON.stringify(fields)]);
  return fields;
}
function patchText(current: string, patch: CognitionEditInput['replaceText']): string {
  if (!patch || typeof patch.before !== 'string' || !patch.before || typeof patch.after !== 'string'
    || current.indexOf(patch.before) < 0 || current.indexOf(patch.before) !== current.lastIndexOf(patch.before))
    throw new OntologyError('invalid_input', '原片段必须在当前正文中精确且唯一匹配；没有改动');
  return current.replace(patch.before, () => patch.after);
}
/** 明确否定才整组拒绝。词面不确定不替用户关门——编辑流的确认卡片
 *  （mustConfirm）承担"授权由用户拍板"；免卡精确写入另有 exactValues 的
 *  严格白名单，不会因入口放宽而静默落盘。裸「别」后接「人」不算否定
 *  （「别人修改过的条目也能再改」是描述不是否决）。 */
function editInstructionNegated(host: CognitionEditHost): boolean {
  // A scoped preservation clause is not a veto of the preceding body edit.
  // Strip only named condition/scope preservation, never "do not edit A".
  const text = normalize(host.taskText).replace(/(?:不要|不许|禁止|请勿)\s*(?:改变|改动|修改|更新|调整)(?:当前|现有|原有|其他)?的?(?:适用(?:和|与|及|、)禁用条件|适用条件|禁用条件|适用场景|禁用场景|作用范围|条件)(?=[，,。；;！？!?]|$)/g, '');
  return /(?:不要|不许|禁止|请勿|别(?!人)|暂不|do not|don't|n[aã]o|nunca)\s*[^。；;]{0,15}(?:改|更新|编辑|edit|change|altere|mude|atualize|substitua|corrija|edite|modifique)|(?:変更|修正|更新|編集|書き換え|置き換え)(?:しないで|ないで)/i.test(text);
}
function actionFor(record: OntologyRecord, fields: Record<string, unknown>, input: CognitionEditInput): OntologyAction {
  const sourceLabel = input.reason.slice(0, 200);
  if (record.kind !== 'assertion') return { intent: 'update', recordId: record.id, expectedVersion: record.version, patch: fields, sourceLabel };
  const common = { recordId: record.id, expectedVersion: record.version, sourceLabel,
    object: (fields.object ?? record.object) as import('./ontology/model').OntologyValue,
    ...(fields.subjectId ? { subjectId: String(fields.subjectId) } : {}),
    ...(fields.certainty ? { certainty: fields.certainty as 'confirmed' | 'inferred' | 'unknown' } : {}) };
  if (input.factIntent === 'change') {
    if (!input.effectiveFrom) throw new OntologyError('invalid_time', '现实变化需要明确生效日期');
    return { intent: 'change', ...common, effectiveFrom: input.effectiveFrom };
  }
  return { intent: 'correct', ...common };
}
async function confirm(host: CognitionEditHost, detail: string): Promise<string | undefined> {
  return confirmCognitionManagement(host, detail);
}
function decisionFor(host: CognitionEditHost, targetId: string, previousVersion: string, active: string,
  fields: Record<string, unknown>, interactionId?: string, requestId?: string): CognitionEditDecision {
  if (!host.cid || !host.sourceMessageId) throw new OntologyError('not_authorized', '保存决定需要真实会话和用户消息引用');
  const id = requestId || 'edit-' + createHash('sha256').update(JSON.stringify([host.cid, host.sourceMessageId, targetId, previousVersion, fields])).digest('hex').slice(0, 32);
  return { id, ownerId: host.userId, cid: host.cid, sourceMessageId: host.sourceMessageId, targetId,
    method: interactionId ? 'full_preview' : 'exact_patch', ...(interactionId ? { interactionId } : {}),
    previousVersion, previousActiveVersion: active, committedVersion: String(Number(previousVersion) + 1),
    changedFields: Object.keys(fields), patch: fields, createdAt: new Date().toISOString() };
}
const textValue = (value: unknown): string => {
  if (value === undefined || value === null || value === '' || (Array.isArray(value) && !value.length)) return t('cognition.edit.none');
  if (Array.isArray(value)) return value.map(item => `• ${textValue(item)}`).join('\n');
  if (typeof value === 'object') return Object.entries(value as Record<string, unknown>).map(([key, item]) => `${key}: ${textValue(item)}`).join('\n');
  return String(value);
};
export function describeCognitionOntology(record: OntologyRecord): string {
  return [`${'name' in record ? record.name : record.id} (${record.kind}, ${record.id}, v${record.version})`,
    record.kind === 'rule' ? record.requirement : record.kind === 'assertion' ? `${record.subjectId} → ${record.definitionId} → ${textValue(record.object)}` : 'description' in record ? record.description : '',
    ...Object.entries(record).filter(([key]) => !['id', 'kind', 'version', 'name', 'requirement', 'description', 'source', 'createdAt', 'updatedAt'].includes(key)).map(([key, value]) => `${key === 'status' ? t('cognition.edit.status') : key}: ${key === 'status' ? t(`cognition.edit.status_${value}`) : textValue(value)}`)].filter(Boolean).join('\n');
}
const describeOntology = describeCognitionOntology;
function ontologyPreview(before: OntologyRecord | undefined, after: OntologyRecord[]): string {
  return [`${t('cognition.edit.before')}\n${before ? describeOntology(before) : t('cognition.edit.none')}`,
    `${t('cognition.edit.after')}\n${after.map(describeOntology).join('\n\n')}`].join('\n\n');
}
function organizeMode(value: unknown): 'apply_if_authorized' | 'propose' {
  if (value === undefined) return 'apply_if_authorized';
  if (value !== 'apply_if_authorized' && value !== 'propose') throw new OntologyError('invalid_input', '无效修改模式');
  return value;
}
function organizeReason(value: unknown): string {
  const reason = String(value ?? '').trim();
  if (!reason || reason.length > 1_000) throw new OntologyError('invalid_input', '需要整理依据');
  return reason;
}
function expectedRevision(value: unknown, current: number): number {
  if (!Number.isSafeInteger(value) || Number(value) !== current) throw new OntologyError('baseline_changed', '本体已变化');
  return current;
}
function organizeRequestId(host: CognitionEditHost, input: unknown): string {
  return 'organize-' + createHash('sha256').update(JSON.stringify(stable([host.cid, host.sourceMessageId, input]))).digest('hex').slice(0, 32);
}

async function commitOrganizeCommand(host: CognitionEditHost, command: OntologyCommand, decision: CognitionEditDecision, revision: number) {
  return withCognitionCommitLifetime(host.userId, host.signal, () => withCognitionTransition(host.userId, async () => {
    assertCognitionManagementActive(host);
    const current = readOntologyDocument(host.userId);
    if (current.revision !== revision) throw new OntologyError('baseline_changed', '本体已变化');
    for (const action of command.actions) {
      const target = current.records[action.recordId];
      if (!target) throw new OntologyError('baseline_changed', '本体目标已变化');
      await assertOntologyManagementSources(host.userId, target);
    }
    assertCognitionManagementActive(host);
    return commitOntologyCommand(host.userId, command, undefined, decision);
  }), host.onCommitStarted);
}

async function organizeCognition(host: CognitionEditHost, input: CognitionOrganizeInput): Promise<CognitionEditResult> {
  assertCognitionManagementActive(host);
  realUser(host);
  const reason = organizeReason(input.reason);
  const mode = organizeMode(input.mode);
  // “只预览，不要保存”是预览请求本身，不是拒绝整理；只有真正落盘才受否定词约束。
  if (mode === 'apply_if_authorized' && editInstructionNegated(host)) throw new OntologyError('not_authorized', '当前用户没有要求整理已有认知');
  if (!Array.isArray(input.actions) || !input.actions.length) throw new OntologyError('invalid_input', '整理需要至少一个动作');
  const doc = readOntologyDocument(host.userId);
  const revision = expectedRevision(input.expectedOntologyRevision, doc.revision);
  const requestId = organizeRequestId(host, input);
  const existing = doc.receipts[requestId];
  if (existing?.userEditDecision?.sourceMessageId === host.sourceMessageId) {
    return { status: 'applied', duplicate: true, decisionId: requestId, ontologyRevision: existing.revision,
      changedIds: existing.changedIds, commandId: requestId,
      undo: { commandId: requestId, expectedOntologyRevision: existing.revision } };
  }
  const plan = prepareOrganizePlan({ doc, moduleId: input.moduleId, actions: input.actions,
    reason, commandId: requestId, recordedAt: new Date().toISOString() });
  const moduleName = plan.moduleId ? doc.records[plan.moduleId]?.kind === 'module' ? (doc.records[plan.moduleId] as { name: string }).name : undefined : undefined;
  const detail = formatOrganizePlan(plan, moduleName);
  if (mode === 'propose') return { status: 'pending_confirmation', reason: detail, diff: plan.diff };
  const interaction = await confirm(host, detail);
  if (!interaction) return { status: 'blocked', reason: t('cognition.edit.not_saved'), diff: plan.diff };
  assertCognitionManagementActive(host);
  const targetId = plan.moduleId || plan.actions[0].recordId;
  const decision = decisionFor(host, targetId, String(revision), String(revision),
    { organize: plan.actions.map((action) => action.intent).join(',') }, interaction, requestId);
  const saved = await commitOrganizeCommand(host, plan.command, decision, revision);
  return { status: 'applied', decisionId: decision.id, ontologyRevision: saved.receipt.revision,
    changedIds: saved.receipt.changedIds, duplicate: saved.duplicate, diff: plan.diff,
    commandId: requestId, undo: { commandId: requestId, expectedOntologyRevision: saved.receipt.revision } };
}

async function undoCognitionOrganization(host: CognitionEditHost, input: CognitionUndoInput): Promise<CognitionEditResult> {
  assertCognitionManagementActive(host);
  realUser(host);
  undoAuthorized(host.taskText);
  const reason = organizeReason(input.reason);
  const mode = organizeMode(input.mode);
  if (mode === 'apply_if_authorized' && editInstructionNegated(host)) throw new OntologyError('not_authorized', '当前用户没有要求撤销');
  const commandId = validateOntologyId(String(input.commandId || ''));
  const doc = readOntologyDocument(host.userId);
  const revision = expectedRevision(input.expectedOntologyRevision, doc.revision);
  const receipt = doc.receipts[commandId];
  const entries = doc.history.filter((row) => row.commandId === commandId);
  if (!receipt || !entries.length) throw new OntologyError('not_found', '没有可撤销的本体命令回执');
  const latestAfter = new Map<string, OntologyRecord>();
  for (const entry of entries) latestAfter.set(entry.after.id, entry.after);
  for (const [id, after] of latestAfter) {
    if (!isDeepStrictEqual(doc.records[id], after))
      throw new OntologyError('baseline_changed', '该命令影响的条目录已有后续改动，不能安全撤销');
  }
  if (input.moduleId !== undefined) {
    const moduleId = validateOntologyId(input.moduleId);
    const module = doc.records[moduleId];
    if (!module || module.kind !== 'module') throw new OntologyError('not_found', '本体模块不存在');
    for (const id of latestAfter.keys()) {
      const record = doc.records[id];
      if (!record) continue;
      const inScope = record.kind === 'module' ? record.id === moduleId : record.moduleId === moduleId;
      if (!inScope) throw new OntologyError('not_authorized', '撤销范围超出用户点名的模块');
    }
  }
  const mergeSource = entries.find((row) => row.intent === 'merge_source');
  const action: OntologyAction = mergeSource
    ? { intent: 'undo_merge', recordId: mergeSource.after.id, expectedVersion: doc.records[mergeSource.after.id].version,
        mergeCommandId: commandId, sourceLabel: reason.slice(0, 200) }
    : (() => {
        const recordId = receipt.changedIds.find((id) => Boolean(doc.records[id]));
        if (!recordId) throw new OntologyError('not_found', '该命令没有可撤销的现存条目');
        return { intent: 'undo_command' as const, recordId, expectedVersion: doc.records[recordId].version,
          originalCommandId: commandId, sourceLabel: reason.slice(0, 200) };
      })();
  const undoCommandId = 'undo-' + createHash('sha256').update(JSON.stringify(stable([host.cid, host.sourceMessageId, commandId, reason]))).digest('hex').slice(0, 32);
  const command: OntologyCommand = { commandId: undoCommandId, expectedRevision: revision, actions: [action] };
  const outcome = applyOntologyCommand(doc, command, new Date().toISOString());
  const { diff, omitted } = diffOrganizeOutcome(doc, undoCommandId, outcome);
  const detail = [`撤销命令：${commandId}`, `操作：1 项${omitted ? `（另有 ${omitted} 条受影响记录未展开）` : ''}`,
    ...diff.map((row) => `- ${row.name || row.recordId} (${row.recordId}) [${row.intent}] v${row.version.before} → v${row.version.after}${row.status ? `，状态 ${row.status.before} → ${row.status.after}` : ''}`),
    '确认后提交一条可追溯的撤销命令。'].join('\n').slice(0, 20_000);
  if (mode === 'propose') return { status: 'pending_confirmation', reason: detail, diff };
  const interaction = await confirm(host, detail);
  if (!interaction) return { status: 'blocked', reason: t('cognition.edit.not_saved'), diff };
  assertCognitionManagementActive(host);
  const decision = decisionFor(host, action.recordId, String(revision), String(revision),
    { undo: commandId }, interaction, undoCommandId);
  const saved = await commitOrganizeCommand(host, command, decision, revision);
  return { status: 'applied', decisionId: decision.id, ontologyRevision: saved.receipt.revision,
    changedIds: saved.receipt.changedIds, duplicate: saved.duplicate, diff,
    commandId: undoCommandId, undo: { commandId: undoCommandId, expectedOntologyRevision: saved.receipt.revision } };
}

/** Existing targets are edited or organized through their host-owned workflow.
 * prepare/commit stay internal so a model-provided
 * preview or authorization flag can never mint a host permit. */
export async function editCognition(userId: string, context: Omit<CognitionEditHost, 'userId'>, input: CognitionEditInput | CognitionOrganizeInput | CognitionUndoInput): Promise<CognitionEditResult> {
  const host: CognitionEditHost = { ...context, userId };
  if ('operation' in input) {
    if (input.operation === 'organize') return organizeCognition(host, input);
    if (input.operation === 'undo') return undoCognitionOrganization(host, input);
    throw new OntologyError('legacy_read_only', '旧资产整理链已下线；请在候选或本体页面处理。');
  }
  assertCognitionManagementActive(host);
  realUser(host);
  if (editInstructionNegated(host)) throw new OntologyError('not_authorized', '当前用户没有要求修改已有认知');
  if (!input.reason?.trim() || input.reason.length > 1000 || !input.target?.ontologyRecordId)
    throw new OntologyError('invalid_input', '需要唯一已有本体目标及修改依据');
  if (input.mode !== undefined && !['propose', 'apply_if_authorized'].includes(input.mode)) throw new OntologyError('invalid_input', '无效修改模式');
  const requestId = 'edit-' + createHash('sha256').update(JSON.stringify(stable([host.cid, host.sourceMessageId, { ...input, mode: input.mode ?? 'apply_if_authorized' }]))).digest('hex').slice(0, 32);
  const doc = readOntologyDocument(host.userId);
  const existingReceipt = doc.receipts[requestId] || Object.values(doc.receipts).find(receipt => receipt.userEditDecision?.id === requestId);
  if (existingReceipt?.userEditDecision?.sourceMessageId === host.sourceMessageId) return { status: 'applied', duplicate: true,
    decisionId: requestId, ontologyRevision: existingReceipt.revision, changedIds: existingReceipt.changedIds };
  const record = doc.records[validateOntologyId(input.target.ontologyRecordId)];
  if (!record) throw new OntologyError('not_found', '已有本体条目不存在或属于只读旧投影');
  assertCognitionManagementTarget(host, record, doc);
  if (record.kind === 'rule' && record.source.refs?.some(ref => ref.kind === 'asset')) {
    throw new OntologyError('legacy_read_only', '该规则仍绑定旧资产壳，正文只读；请先完成本体归位。');
  }
  await assertOntologyManagementSources(host.userId, record);
  if (record.source.kind === 'legacy' || (record.kind !== 'module' && doc.records[record.moduleId]?.source.kind === 'legacy')) throw new OntologyError('legacy_read_only', '旧本体投影只读');
  if (input.expectedVersion !== undefined && Number(input.expectedVersion) !== record.version) throw new OntologyError('baseline_changed', '本体版本已变化');
  let fields = { ...(input.fields || {}) };
  const actions = structuredClone(input.ontologyChanges || []);
  if (input.replaceText) fields[record.kind === 'rule' ? 'requirement' : 'description'] = patchText(record.kind === 'rule' ? record.requirement : 'description' in record ? record.description : '', input.replaceText);
  if (Object.keys(fields).length) fields = checkedFields(fields, new Set(ONTOLOGY_EDIT_FIELDS[record.kind]));
  else if (!actions.some(action => action.intent !== 'create' && action.recordId === record.id)) throw new OntologyError('invalid_input', '需要目标的字段变化或已有本体命令');
  if (Object.keys(fields).length) actions.unshift(actionFor(record, fields, input));
  if (input.expectedOntologyRevision !== undefined && input.expectedOntologyRevision !== doc.revision) throw new OntologyError('baseline_changed', '本体已变化');
  // Model-supplied ancillary actions cannot name unrelated unseen content.
  for (const action of actions) {
    if (action.intent === 'create') throw new OntologyError('invalid_intent', '主动编辑只修改已有条目，新增仍走形成流程');
    const target = doc.records[validateOntologyId(action.recordId)];
    if (!target) throw new OntologyError('not_found', '关联本体条目不存在');
    await assertOntologyManagementSources(host.userId, target);
    if (target.source.kind === 'legacy') throw new OntologyError('legacy_read_only', '旧本体只读');
    if (target.kind === 'rule' && target.source.refs?.some(ref => ref.kind === 'asset')) throw new OntologyError('legacy_read_only', '共享规则正文仍绑定旧资产壳，请先完成本体归位');
    if (target.id !== record.id && !targetNamed(host, target, doc)) throw new OntologyError('not_authorized', '关联改动超出用户点名目标');
  }
  const command: OntologyCommand = { commandId: requestId, expectedRevision: doc.revision, actions };
  const outcome = applyOntologyCommand(doc, command, new Date().toISOString());
  for (const id of outcome.receipt.changedIds) if (doc.records[id]) await assertOntologyManagementSources(host.userId, doc.records[id]);
  if (input.mode === 'propose') return { status: 'pending_confirmation', reason: ontologyPreview(record, outcome.receipt.changedIds.map(id => outcome.document.records[id])) };
  // 同步任务写：本体由本人当前指令直接授权，执行中即时保存，不再弹完整预览确认。
  assertCognitionManagementActive(host);
  const decision = decisionFor(host, record.id, String(record.version), String(record.version), Object.keys(fields).length ? fields : { ontologyChanges: actions }, undefined, requestId);
  const saved = await withCognitionCommitLifetime(userId, host.signal, () => withCognitionTransition(host.userId, async () => {
    assertCognitionManagementActive(host);
    for (const action of actions) if (action.intent !== 'create') {
      const target = readOntologyDocument(host.userId).records[action.recordId];
      if (!target) throw new OntologyError('baseline_changed', '本体目标已变化');
      await assertOntologyManagementSources(host.userId, target);
    }
    assertCognitionManagementActive(host);
    return commitOntologyCommand(host.userId, command, undefined, decision);
  }), host.onCommitStarted);
  return { status: 'applied', decisionId: decision.id, ontologyRevision: saved.receipt.revision, changedIds: saved.receipt.changedIds, duplicate: saved.duplicate };
}
