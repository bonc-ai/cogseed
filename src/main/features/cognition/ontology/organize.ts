/** 整库整理合同：在模块范围内批量改字段/归档/恢复/合并；先给完整差异，
 * 用户在运行时确认卡上允许后作为一条命令提交。
 * 这里只做范围、字段和差异的纯计算，确认与落盘仍由 edit-service 承担。 */
import { OntologyError, validateOntologyId, type OntologyDocument, type OntologyRecord } from './model';
import { ONTOLOGY_EDIT_FIELDS } from './edit-fields';
import {
  applyOntologyCommand, sameValue,
  type OntologyAction, type OntologyCommand, type OntologyCommandOutcome,
} from './commands';

export interface CognitionOrganizeAction {
  intent: 'update' | 'archive' | 'restore' | 'merge';
  recordId: string;
  expectedVersion: number;
  patch?: Record<string, unknown>;
  targetId?: string;
  expectedTargetVersion?: number;
  /** merge 的身份依据；缺省用整理原因。 */
  evidence?: string;
}

export interface OrganizeDiffRow {
  recordId: string;
  kind: OntologyRecord['kind'];
  name?: string;
  intent: string;
  version: { before: number; after: number };
  status?: { before: string; after: string };
  changedFields: Array<{ field: string; before?: unknown; after?: unknown }>;
  /** 合并时被自动重定向的引用/事实。 */
  redirected?: boolean;
}

export interface OrganizePlan {
  moduleId?: string;
  actions: OntologyAction[];
  command: OntologyCommand;
  outcome: OntologyCommandOutcome;
  diff: OrganizeDiffRow[];
  omitted: number;
}

const UNDO_RE = /(撤销|撤回|回滚|复原|恢复原样|恢复刚才|undo|revert|rollback)/i;
const normalize = (value: unknown) => String(value ?? '').normalize('NFKC').replace(/\s+/g, ' ').trim();
const MAX_ACTIONS = 50;
const MAX_DIFF_ROWS = 50;

/** 整理范围由模块界定；是否放行由运行时确认卡的逐条差异与用户点击决定。 */
export function organizeModuleScope(doc: OntologyDocument, moduleIdRaw?: unknown): string | undefined {
  if (moduleIdRaw === undefined) return undefined;
  const moduleId = validateOntologyId(String(moduleIdRaw));
  const module = doc.records[moduleId];
  if (!module || module.kind !== 'module') throw new OntologyError('not_found', '本体模块不存在');
  return moduleId;
}

export function undoAuthorized(text: string | undefined): void {
  if (!UNDO_RE.test(normalize(text))) throw new OntologyError('not_authorized', '需要当前用户明确要求撤销');
}

function scopeOf(record: OntologyRecord, moduleId: string | undefined): boolean {
  return moduleId === undefined || (record.kind === 'module' ? record.id === moduleId : record.moduleId === moduleId);
}

function actionSource(action: CognitionOrganizeAction, reason: string): string {
  return normalize(action.evidence || reason).slice(0, 200);
}

function requireVersion(value: unknown, field: string): number {
  if (!Number.isSafeInteger(value) || Number(value) < 1) throw new OntologyError('invalid_input', `${field} is invalid`);
  return Number(value);
}

function normalizePatch(record: OntologyRecord, patchRaw: unknown): Record<string, unknown> {
  if (!patchRaw || typeof patchRaw !== 'object' || Array.isArray(patchRaw)) throw new OntologyError('invalid_input', 'update requires a patch object');
  const patch = Object.fromEntries(Object.entries(patchRaw as Record<string, unknown>).filter(([, value]) => value !== undefined));
  if (!Object.keys(patch).length) throw new OntologyError('invalid_input', 'update patch is empty');
  const allowed = new Set(ONTOLOGY_EDIT_FIELDS[record.kind]);
  if (record.kind === 'assertion') throw new OntologyError('invalid_intent', 'facts must be corrected or changed through edit_cognition, not overwritten by organize');
  for (const key of Object.keys(patch)) if (!allowed.has(key)) throw new OntologyError('invalid_input', `field ${key} cannot be organized on a ${record.kind}`);
  return patch;
}

/** 把模型给的紧凑动作变成命令层动作，同时校验范围、版本与合并前提。 */
export function normalizeOrganizeActions(
  doc: OntologyDocument,
  moduleId: string | undefined,
  raw: unknown,
  reason: string,
): OntologyAction[] {
  if (!Array.isArray(raw) || !raw.length || raw.length > MAX_ACTIONS)
    throw new OntologyError('invalid_input', `organize requires 1-${MAX_ACTIONS} actions`);
  const actions = raw as CognitionOrganizeAction[];
  if (actions.some((action) => action?.intent === 'merge') && actions.length !== 1)
    throw new OntologyError('invalid_intent', 'identity merge must be one standalone organize action');
  const seen = new Set<string>();
  return actions.map((action, index) => {
    if (!action || typeof action !== 'object' || Array.isArray(action)) throw new OntologyError('invalid_input', `action ${index} is invalid`);
    if (!['update', 'archive', 'restore', 'merge'].includes(action.intent)) throw new OntologyError('invalid_input', `action ${index} intent is invalid`);
    const recordId = validateOntologyId(String(action.recordId || ''));
    if (seen.has(recordId)) throw new OntologyError('invalid_input', `duplicate organize target ${recordId}`);
    seen.add(recordId);
    const record = doc.records[recordId];
    if (!record) throw new OntologyError('not_found', '本体条目不存在', { recordId });
    if (!scopeOf(record, moduleId)) throw new OntologyError('not_authorized', '整理动作超出用户点名的模块范围', { recordId });
    if (record.source.kind === 'legacy') throw new OntologyError('legacy_read_only', '旧本体投影只读');
    const expectedVersion = requireVersion(action.expectedVersion, 'expectedVersion');
    const sourceLabel = actionSource(action, reason);
    if (action.intent === 'update') {
      return { intent: 'update', recordId, expectedVersion, patch: normalizePatch(record, action.patch), sourceLabel };
    }
    if (action.intent === 'archive') {
      if (record.kind === 'module') throw new OntologyError('invalid_intent', 'module lifecycle uses the module control, not organize');
      if (record.status === 'archived') throw new OntologyError('invalid_intent', 'record is already archived');
      return { intent: 'archive', recordId, expectedVersion, sourceLabel };
    }
    if (action.intent === 'restore') {
      if (record.kind === 'module') throw new OntologyError('invalid_intent', 'module lifecycle uses the module control, not organize');
      if (record.status !== 'archived') throw new OntologyError('invalid_intent', 'only archived records can be restored');
      return { intent: 'restore', recordId, expectedVersion, sourceLabel };
    }
    if (record.kind !== 'entity' || record.identityStatus !== 'confirmed' || record.status !== 'active')
      throw new OntologyError('invalid_intent', 'merge source must be an active confirmed identity');
    const targetId = validateOntologyId(String(action.targetId || ''));
    const target = doc.records[targetId];
    if (!target || target.kind !== 'entity') throw new OntologyError('not_found', 'merge target does not exist', { recordId: targetId });
    if (!scopeOf(target, moduleId)) throw new OntologyError('not_authorized', '合并目标超出用户点名的模块范围', { recordId: targetId });
    if (sourceLabel.length < 5) throw new OntologyError('invalid_input', 'merge requires explicit identity evidence');
    return {
      intent: 'merge', recordId, expectedVersion, targetId,
      expectedTargetVersion: requireVersion(action.expectedTargetVersion, 'expectedTargetVersion'), sourceLabel,
    };
  });
}

function recordName(record: OntologyRecord): string | undefined {
  return 'name' in record && typeof record.name === 'string' ? record.name : undefined;
}

export function diffOrganizeOutcome(
  before: OntologyDocument,
  commandId: string,
  outcome: OntologyCommandOutcome,
): { diff: OrganizeDiffRow[]; omitted: number } {
  const rows: OrganizeDiffRow[] = [];
  for (const id of outcome.receipt.changedIds) {
    const prior = before.records[id];
    const next = outcome.document.records[id];
    if (!next) continue;
    const history = outcome.document.history.filter((row) => row.commandId === commandId && row.after.id === id);
    const intent = history[history.length - 1]?.intent || 'update';
    const changedFields: OrganizeDiffRow['changedFields'] = [];
    if (prior) {
      const keys = new Set([...Object.keys(prior), ...Object.keys(next)]);
      for (const key of [...keys].sort()) {
        if (['id', 'version', 'createdAt', 'updatedAt', 'source'].includes(key)) continue;
        const beforeValue = (prior as unknown as Record<string, unknown>)[key];
        const afterValue = (next as unknown as Record<string, unknown>)[key];
        if (!sameValue(beforeValue, afterValue)) changedFields.push({ field: key, before: beforeValue, after: afterValue });
      }
    }
    rows.push({
      recordId: id, kind: next.kind, ...(recordName(next) ? { name: recordName(next) } : {}), intent,
      version: { before: prior?.version ?? 0, after: next.version },
      ...(prior && prior.status !== next.status ? { status: { before: prior.status, after: next.status } } : {}),
      changedFields,
      ...(intent === 'merge_redirect' ? { redirected: true } : {}),
    });
  }
  return { diff: rows.slice(0, MAX_DIFF_ROWS), omitted: Math.max(0, rows.length - MAX_DIFF_ROWS) };
}

export function prepareOrganizePlan(input: {
  doc: OntologyDocument;
  moduleId?: unknown;
  actions: unknown;
  reason: string;
  commandId: string;
  recordedAt: string;
}): OrganizePlan {
  const moduleId = organizeModuleScope(input.doc, input.moduleId);
  const actions = normalizeOrganizeActions(input.doc, moduleId, input.actions, input.reason);
  const command: OntologyCommand = { commandId: input.commandId, expectedRevision: input.doc.revision, actions };
  const outcome = applyOntologyCommand(input.doc, command, input.recordedAt);
  return { ...(moduleId ? { moduleId } : {}), actions, command, outcome, ...diffOrganizeOutcome(input.doc, input.commandId, outcome) };
}

function compact(value: unknown, max = 220): string {
  const text = typeof value === 'string' ? value : JSON.stringify(value);
  return String(text ?? '').replace(/\s+/g, ' ').slice(0, max);
}

export function formatOrganizePlan(plan: OrganizePlan, moduleName?: string): string {
  const scope = plan.moduleId ? `模块 ${moduleName || plan.moduleId} (${plan.moduleId})` : '全部本体';
  const lines = [
    `整理范围：${scope}`,
    `操作：${plan.actions.length} 项${plan.omitted ? `（另有 ${plan.omitted} 条受影响记录未展开）` : ''}`,
    ...plan.diff.map((row) => {
      const status = row.status ? `，状态 ${row.status.before} → ${row.status.after}` : '';
      const fields = row.changedFields
        .filter((field) => !['name', 'status'].includes(field.field))
        .map((field) => `${field.field}: ${compact(field.before)} → ${compact(field.after)}`);
      return `- ${row.name || row.recordId} (${row.recordId}, ${row.kind}) [${row.intent}] v${row.version.before} → v${row.version.after}${status}${fields.length ? `；${fields.join('；')}` : ''}`;
    }),
    '确认后作为一条本体命令提交，可在返回的 revision 收据上用 operation=undo 撤销。',
  ];
  return lines.join('\n').slice(0, 20_000);
}
