/**
 * Shared edit types & user-turn target/negation guards for loop-level ONTOLOGY.md and skill editing tools.
 * Legacy 6-table ontology edit/organize/undo entrypoints are retired and fail explicitly.
 */
import { OntologyError } from './ontology-primitives';

export interface CognitionEditHost {
  userId: string;
  cid?: string;
  turnId?: string;
  sourceMessageId?: string;
  sourceMessageFromUser?: boolean;
  taskText?: string;
  /** Host-only execution lifetime; never persisted or accepted as tool input. */
  signal?: AbortSignal;
  /** Notify the tool runner only when the first irreversible write starts. */
  onCommitStarted?: () => void;
  /** Compatibility with the singular "this record" deictic target. */
  allowDeicticTarget?: boolean;
  /** Optional host receipt callback so group chat / stream persists ONTOLOGY.md save cards. */
  onCognitionSaveReceipt?: (receipt: import('../../model/client').CognitionSaveReceipt) => void | Promise<void>;
}

export interface CognitionOrganizeAction {
  intent: 'update' | 'archive' | 'restore' | 'merge';
  recordId: string;
  expectedVersion: number;
  patch?: Record<string, unknown>;
  targetId?: string;
  expectedTargetVersion?: number;
  evidence?: string;
}

export interface OrganizeDiffRow {
  recordId: string;
  kind: 'module' | 'definition' | 'entity' | 'assertion' | 'rule' | 'reference';
  name?: string;
  intent: string;
  version: { before: number; after: number };
  status?: { before: string; after: string };
  changedFields: Array<{ field: string; before?: unknown; after?: unknown }>;
  redirected?: boolean;
}

export interface CognitionEditInput {
  target: { ontologyRecordId: string };
  fields?: Record<string, unknown>;
  replaceText?: { before: string; after: string };
  ontologyChanges?: unknown[];
  expectedVersion?: string | number;
  expectedOntologyRevision?: number;
  factIntent?: 'correct' | 'change';
  effectiveFrom?: string;
  mode?: 'apply_if_authorized' | 'propose';
  reason: string;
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
  reason?: string;
  decisionId?: string;
  version?: string;
  activeVersion?: string;
  ontologyRevision?: number;
  changedIds?: string[];
  recordIds?: string[];
  moduleId?: string;
  duplicate?: boolean;
  diff?: OrganizeDiffRow[];
  commandId?: string;
  undo?: { commandId: string; expectedOntologyRevision: number };
}

const normalize = (value: unknown) => String(value ?? '').normalize('NFKC').replace(/\s+/g, ' ').trim();

function realUser(host: CognitionEditHost): void {
  if (host.sourceMessageFromUser !== true || !host.taskText?.trim()) {
    throw new OntologyError('not_authorized', '需要当前用户的明确管理指令');
  }
}

export function assertCognitionManagementTarget(
  host: CognitionEditHost,
  record: { id: string; title?: string; name?: string },
): void {
  realUser(host);
  const text = normalize(host.taskText);
  const named = [record.id, record.title, record.name].some(value => value && text.includes(normalize(value)));
  const deictic = host.allowDeicticTarget === true && /这条|这个|该条|this (?:asset|rule|preference)/i.test(text);
  if (!named && !deictic) {
    throw new OntologyError('not_authorized', '管理目标必须由当前用户明确点名；同名时请用户指定条目');
  }
}

/** 明确否定才整组拒绝。裸「别」后接「人」不算否定（「别人修改过的条目也能再改」是描述不是否决）。 */
export function editInstructionNegated(host: CognitionEditHost): boolean {
  const text = normalize(host.taskText).replace(
    /(?:不要|不许|禁止|请勿)\s*(?:改变|改动|修改|更新|调整)(?:当前|现有|原有|其他)?的?(?:适用(?:和|与|及|、)禁用条件|适用条件|禁用条件|适用场景|禁用场景|作用范围|条件)(?=[，,。；;！？!?]|$)/g,
    '',
  );
  return /(?:不要|不许|禁止|请勿|别(?!人)|暂不|do not|don't|n[aã]o|nunca)\s*[^。；;]{0,15}(?:改|更新|编辑|edit|change|altere|mude|atualize|substitua|corrija|edite|modifique)|(?:変更|修正|更新|編集|書き換え|置き換え)(?:しないで|ないで)/i.test(text);
}

export function describeCognitionOntology(_record: unknown): string {
  throw new OntologyError('retired', '旧版 6 表本体已退役，请改用 ONTOLOGY.md');
}

export async function editCognition(
  _userId: string,
  _context: Omit<CognitionEditHost, 'userId'>,
  _input: CognitionEditInput | CognitionOrganizeInput | CognitionUndoInput,
): Promise<CognitionEditResult> {
  throw new OntologyError('retired', '旧版 6 表本体编辑已退役，请改用 ONTOLOGY.md（editOntologyMdInLoop）');
}
