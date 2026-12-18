/**
 * KSTAR 知识声明核对：预测自称读了/查了/不需要知识，都要有可核对证据。
 * 本体看读取回执与空结果尝试回执；技能看 skill_invoked 信号；判无知识时
 * 对照宿主已选中的候选资产。旧预测没有声明时返回 undefined，不补造审计。
 */
import { createLogger } from '../../logger';
import { safeId } from '../../storage';
import {
  normalizeStoredKstarKnowledge,
  type KstarForecastKnowledge,
  type LegacyKstarForecastKnowledge,
} from '../cogseed_runtime/kernel/kstar-forecast';
import {
  listOntologyQueryEmptyResults,
  listOntologyQueryReadReceipts,
  type OntologyQueryReceiptReader,
} from '../cognition/ontology-shared/query-receipt';
import { querySignalsForUser, type Signal, type SkillBodyReadEvidence } from '../expert_signals';
import { readKstarEpisode } from './episode-store';
import { read as readExecution } from '../execution-records';
import { resolveOntologyRecordRefForUser, stripOntologyModulePrefix } from '../cognition/ontology-md/record-ref';

const log = createLogger('kstar.knowledge-audit');

export interface KstarKnowledgeAuditContext {
  /** Invocation-local owner reader; each audit still filters its own scope. */
  ontologyReceipts?: OntologyQueryReceiptReader;
  /** Persisted owning episode, never the current conversation task pointer. */
  episodeId?: string;
  /** Optional strict per-snapshot constraints. Never widen C1 membership. */
  snapshotScope?: { receiptTaskRunIds: readonly string[]; turnIds: readonly string[]; receiptsBefore: string; receiptsSince?: string; executionId?: string };
  /** 用于查 skill_invoked 信号；runtime 会话无值。 */
  conversationId?: string;
  /** ISO 起点：技能信号可能早于 episode 建档，调用方应留出覆盖窗口。 */
  since?: string;
  /** ISO 终点（不含）；通常取 episode.updatedAt 后一秒。 */
  until?: string;
  /** 宿主已选中的候选资产，用于对照“判为不需要知识”。 */
  candidateAssetIds?: readonly string[];
}

export interface KstarKnowledgeAudit {
  schemaVersion: 1;
  status: 'none' | 'complete' | 'partial';
  basis: KstarForecastKnowledge['basis'];
  declared: KstarForecastKnowledge;
  /** 本轮真正读到过的本体记录 id（去重排序）。 */
  ontologyRead: string[];
  /** 声明了、但本轮没有对应回执（或版本不符）的本体引用。 */
  ontologyMissing: Array<{ id: string; version?: string }>;
  /** 声明了、且 skill_invoked 信号能证明读过的技能。 */
  skillRead: string[];
  /** 声明了、但本轮没有 skill_invoked 信号的技能。 */
  skillsMissing: string[];
  /** Ownership, scan, historical revision or body coverage is unresolved. */
  skillsUnverified: string[];
  /** Only explicit source digests can be compared; semantic versions have no
   * historical digest mapping here. Legacy audits omit these new fields. */
  skillsVersionMismatch?: Array<{ id: string; version: string; sourceHashes: string[] }>;
  skillCoverage?: { membershipComplete: boolean; queryComplete: boolean };
  /** checked_empty：是否找到对应的空结果尝试回执。 */
  checkedEmptyVerified?: boolean;
  /** not_applicable 但宿主已选中候选资产：只提示，不阻断。 */
  noneDeclaredWithCandidates: string[];
}

function normalizeQuery(value: string | undefined): string {
  return String(value || '').replace(/\s+/g, ' ').trim().toLocaleLowerCase();
}

export function isKstarKnowledgeAudit(value: unknown): value is KstarKnowledgeAudit {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const audit = value as Record<string, unknown>;
  if (audit.schemaVersion !== 1 || !['none', 'complete', 'partial'].includes(String(audit.status))) return false;
  if (!['read', 'checked_empty', 'not_applicable'].includes(String(audit.basis))) return false;
  if (!audit.declared || typeof audit.declared !== 'object' || Array.isArray(audit.declared)) return false;
  if (!Array.isArray(audit.ontologyRead) || !audit.ontologyRead.every((id) => typeof id === 'string')) return false;
  if (!Array.isArray(audit.ontologyMissing)) return false;
  if (!audit.ontologyMissing.every((row) => Boolean(row) && typeof row === 'object'
    && !Array.isArray(row) && typeof (row as Record<string, unknown>).id === 'string'
    && ((row as Record<string, unknown>).version === undefined || typeof (row as Record<string, unknown>).version === 'string'))) return false;
  for (const key of ['skillRead', 'skillsMissing', 'skillsUnverified', 'noneDeclaredWithCandidates'] as const) {
    if (!Array.isArray(audit[key]) || !(audit[key] as unknown[]).every((id) => typeof id === 'string')) return false;
  }
  if (audit.checkedEmptyVerified !== undefined && typeof audit.checkedEmptyVerified !== 'boolean') return false;
  if (audit.skillsVersionMismatch !== undefined && (!Array.isArray(audit.skillsVersionMismatch)
    || !audit.skillsVersionMismatch.every(row => row && typeof row === 'object'
      && typeof row.id === 'string' && typeof row.version === 'string'
      && Array.isArray(row.sourceHashes) && row.sourceHashes.every(hash => typeof hash === 'string')))) return false;
  if (audit.skillCoverage !== undefined && (!audit.skillCoverage || typeof audit.skillCoverage !== 'object'
    || typeof (audit.skillCoverage as Record<string, unknown>).membershipComplete !== 'boolean'
    || typeof (audit.skillCoverage as Record<string, unknown>).queryComplete !== 'boolean')) return false;
  return true;
}

/** Exact positive joins from the cognition-reuse subset only. reuseTurnIds
 * are NOT an all-turn ledger, even when nontruncated. signal.turn_id is the
 * final persisted reply ID. No time/evidenceRefs join or result repair. */
async function skillMembers(userId: string, runIds: readonly string[], context: KstarKnowledgeAuditContext): Promise<Map<string, string | null> | undefined> {
  if (!safeId(context.episodeId) || !safeId(context.conversationId) || !context.since || !context.until) return undefined;
  const since = Date.parse(context.since), until = Date.parse(context.until);
  if (!Number.isFinite(since) || !Number.isFinite(until) || since >= until) return undefined;
  const episode = await readKstarEpisode(userId, context.episodeId!);
  if (!episode || episode.ownerId !== userId || episode.sessionId !== `gconv-${context.conversationId}`
    || !episode.taskRunId || !runIds.includes(episode.taskRunId)
    || !episode.reuseTurnIds?.length) return undefined;
  const members = new Map<string, string | null>();
  const ambiguous = new Set<string>();
  for (const turnId of episode.reuseTurnIds) {
    if (context.snapshotScope && !context.snapshotScope.turnIds.includes(turnId)) continue;
    let record: Awaited<ReturnType<typeof readExecution>>;
    try { record = await readExecution(userId, `turn-${turnId}`); }
    catch { continue; } // An unresolved subset entry cannot erase other exact positives.
    if (record.uid !== userId || record.executionId !== `turn-${turnId}` || record.conversationId !== context.conversationId
      || !safeId(record.agentId) || record.boundary !== 'real' || record.status !== 'completed'
      || !record.resultMessage || record.resultMessage === 'pending' || !safeId(record.resultMessage.id)
      || !Number.isFinite(Date.parse(record.startedAt)) || !Number.isFinite(Date.parse(record.completedAt || ''))
      || since > Date.parse(record.startedAt) || until <= Date.parse(record.completedAt!)) continue;
    // A single message cannot authoritatively represent two different turns.
    const messageId = record.resultMessage.id;
    if (members.has(messageId)) { members.delete(messageId); ambiguous.add(messageId); }
    if (!ambiguous.has(messageId)) members.set(messageId, record.agentId === 'commander' ? null : record.agentId!);
  }
  return members;
}

/** Exact positive signals from the existing C1 subset. Never an all-turn or absence proof. */
export async function queryKstarEpisodeSkillSignals(userId: string, episodeId: string, conversationId: string): Promise<Signal[]> {
  const episode = await readKstarEpisode(userId, episodeId);
  if (!episode || episode.ownerId !== userId || !episode.taskRunId) return [];
  const context = { episodeId, conversationId,
    since: new Date(Date.parse(episode.createdAt) - 24 * 60 * 60_000).toISOString(),
    until: new Date(Date.parse(episode.updatedAt) + 1_000).toISOString() };
  const members = await skillMembers(userId, [episode.taskRunId], context);
  if (!members) return [];
  const result = await querySignalsForUser(userId, { cid: conversationId, since: context.since, until: context.until,
    types: ['skill_invoked'], limit: 2_000 });
  return result.ownerId === userId ? result.signals.filter(signal => signal.type === 'skill_invoked'
    && signal.cid === conversationId && members.has(signal.turn_id) && members.get(signal.turn_id) === signal.aid) : [];
}

const SOURCE_DIGEST = /^sha256:[a-f0-9]{64}$/;
function validRead(value: unknown): value is SkillBodyReadEvidence {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const row = value as SkillBodyReadEvidence;
  return typeof row.sourceHash === 'string' && SOURCE_DIGEST.test(row.sourceHash)
    && Number.isSafeInteger(row.totalChars) && row.totalChars >= 0
    && Boolean(row.range) && typeof row.range === 'object' && !Array.isArray(row.range)
    && Number.isSafeInteger(row.range.charStart) && Number.isSafeInteger(row.range.charEnd)
    && row.range.charStart >= 0 && row.range.charEnd >= row.range.charStart && row.range.charEnd <= row.totalChars;
}

function bodyCoverage(signals: Signal[]): { whole: Set<string>; observed: Set<string>; uncertain: boolean } {
  const groups = new Map<string, SkillBodyReadEvidence[]>();
  let uncertain = false;
  for (const signal of signals) {
    const reads = signal.delta?.reads;
    if (!Array.isArray(reads) || !reads.length) { uncertain = true; continue; }
    for (const read of reads) {
      if (!validRead(read)) { uncertain = true; continue; }
      const rows = groups.get(read.sourceHash) || [];
      rows.push(read); groups.set(read.sourceHash, rows);
    }
  }
  const whole = new Set<string>();
  for (const [hash, rows] of groups) {
    // Conflicting totals cannot be stitched into a whole-body claim.
    if (rows.some(row => row.totalChars !== rows[0].totalChars)) { uncertain = true; continue; }
    let end = 0;
    for (const row of [...rows].sort((a, b) => a.range.charStart - b.range.charStart)) {
      if (row.range.charStart > end) break;
      end = Math.max(end, row.range.charEnd);
    }
    if (end === rows[0].totalChars) whole.add(hash);
    else uncertain = true;
  }
  return { whole, observed: new Set(groups.keys()), uncertain };
}

export async function auditKstarKnowledge(
  userId: string,
  taskRunIds: readonly string[],
  knowledgeInput: KstarForecastKnowledge | LegacyKstarForecastKnowledge | undefined,
  context: KstarKnowledgeAuditContext = {},
): Promise<KstarKnowledgeAudit | undefined> {
  const knowledge = normalizeStoredKstarKnowledge(knowledgeInput);
  if (!knowledge) return undefined;
  if (!safeId(userId)) throw new Error('invalid knowledge audit owner');
  const candidateAssetIds = [...new Set((context.candidateAssetIds || []).filter((id) => safeId(id)))].sort();
  const base = {
    schemaVersion: 1 as const,
    basis: knowledge.basis,
    declared: knowledge,
    ontologyRead: [] as string[],
    ontologyMissing: [] as KstarKnowledgeAudit['ontologyMissing'],
    skillRead: [] as string[],
    skillsMissing: [] as string[],
    skillsUnverified: [] as string[],
    noneDeclaredWithCandidates: [] as string[],
  };
  if (knowledge.basis === 'not_applicable') {
    return { ...base, status: 'none', noneDeclaredWithCandidates: candidateAssetIds };
  }
  const runIds = [...new Set(taskRunIds)].filter((id) => safeId(id));
  const receiptRunIds = context.snapshotScope ? runIds.filter(id => context.snapshotScope!.receiptTaskRunIds.includes(id)) : runIds;
  const receiptInScope = (receipt: { createdAt: string; executionId?: string }) => {
    const scope = context.snapshotScope;
    if (!scope) return true;
    const at = Date.parse(receipt.createdAt), before = Date.parse(scope.receiptsBefore);
    return Number.isFinite(at) && Number.isFinite(before) && at <= before
      && (!scope.receiptsSince || at >= Date.parse(scope.receiptsSince))
      && (!scope.executionId || receipt.executionId === scope.executionId);
  };
  if (knowledge.basis === 'checked_empty') {
    let verified = false;
    for (const taskRunId of receiptRunIds) {
      try {
        const attempts = await (context.ontologyReceipts
          ? context.ontologyReceipts.emptyResults(taskRunId) : listOntologyQueryEmptyResults(userId, taskRunId));
        if (attempts.some((attempt) => receiptInScope(attempt) && attempt.scopeExcludedCount === 0
          && normalizeQuery(attempt.query) === normalizeQuery(knowledge.query))) {
          verified = true;
          break;
        }
      } catch (error) {
        log.warn('ontology empty query attempts unavailable for knowledge audit', {
          userId, taskRunId, error: (error as Error).message,
        });
      }
    }
    return { ...base, status: verified ? 'complete' : 'partial', checkedEmptyVerified: verified };
  }

  const versionsByRecord = new Map<string, Set<string>>();
  for (const taskRunId of knowledge.refs.some(ref => ref.kind === 'ontology') ? receiptRunIds : []) {
    try {
      const receipts = await (context.ontologyReceipts
        ? context.ontologyReceipts.readReceipts(taskRunId) : listOntologyQueryReadReceipts(userId, taskRunId));
      for (const receipt of receipts) {
        if (!receiptInScope(receipt)) continue;
        for (const ref of receipt.recordRefs) {
          // A new snapshot cannot certify an unspecified historical revision.
          if (context.snapshotScope && !knowledge.refs.some(claim => claim.kind === 'ontology'
            && stripOntologyModulePrefix(claim.id) === stripOntologyModulePrefix(ref.recordId)
            && claim.version === String(ref.recordVersion))) continue;
          const versions = versionsByRecord.get(ref.recordId) || new Set<string>();
          versions.add(String(ref.recordVersion));
          versionsByRecord.set(ref.recordId, versions);
        }
      }
    } catch (error) {
      log.warn('ontology read receipts unavailable for knowledge audit', {
        userId, taskRunId, error: (error as Error).message,
      });
    }
  }
  const ontologyMissing: KstarKnowledgeAudit['ontologyMissing'] = [];
  const declaredSkills: Array<{ id: string; version?: string }> = [];
  for (const ref of knowledge.refs) {
    if (ref.kind === 'skill') {
      declaredSkills.push(ref);
      continue;
    }
    const directId = stripOntologyModulePrefix(ref.id);
    let versions = versionsByRecord.get(directId) || versionsByRecord.get(ref.id);
    if (!versions) {
      try {
        const resolved = await resolveOntologyRecordRefForUser(userId, ref.id);
        versions = versionsByRecord.get(resolved.recordId);
      } catch {
        // A declaration that cannot be resolved is still audited as missing.
      }
    }
    if (!versions || (ref.version && !versions.has(ref.version))) {
      ontologyMissing.push({ id: ref.id, ...(ref.version ? { version: ref.version } : {}) });
    }
  }
  let skillRead: string[] = [];
  let skillsMissing: string[] = [];
  let skillsUnverified: string[] = [];
  const skillsVersionMismatch: NonNullable<KstarKnowledgeAudit['skillsVersionMismatch']> = [];
  let skillCoverage: KstarKnowledgeAudit['skillCoverage'];
  if (declaredSkills.length) {
    const cid = String(context.conversationId || '').trim();
    skillCoverage = { membershipComplete: false, queryComplete: false };
    if (context.snapshotScope) {
      // Turn-end pins cannot order reads before any snapshot. Keep S1 unknown
      // without scanning membership/signals that cannot certify this claim.
      skillsUnverified = declaredSkills.map(ref => ref.id);
    } else {
      try {
        const members = await skillMembers(userId, runIds, context);
        if (members) {
          // No existing durable aggregate relation proves all skill turns. The
          // receipt-gated subset supplies positive observations, never absence
          // or version-exclusion proof, regardless of storage scan completeness.
          const result = await querySignalsForUser(userId, {
            cid,
            since: context.since,
            ...(context.until ? { until: context.until } : {}),
            types: ['skill_invoked'],
            limit: 2_000,
          });
          skillCoverage.queryComplete = result.ownerId === userId && result.coverage.complete;
          const owned = result.ownerId === userId ? result.signals.filter(signal => signal.type === 'skill_invoked'
            && signal.cid === cid && members.has(signal.turn_id) && members.get(signal.turn_id) === signal.aid) : [];
          for (const ref of declaredSkills) {
            const invoked = owned.filter(signal => signal.delta?.skill_id === ref.id);
            if (!invoked.length) {
              skillsUnverified.push(ref.id);
              continue;
            }
            const coverage = bodyCoverage(invoked);
            if (ref.version && !SOURCE_DIGEST.test(ref.version)) {
              // No trustworthy semantic-version -> historical source mapping.
              skillsUnverified.push(ref.id);
            } else if (ref.version ? coverage.whole.has(ref.version) : coverage.whole.size > 0) {
              skillRead.push(ref.id);
            } else {
              skillsUnverified.push(ref.id);
            }
          }
        } else {
          skillsUnverified = declaredSkills.map(ref => ref.id);
        }
      } catch (error) {
        log.warn('skill evidence unavailable for knowledge audit', {
          userId, conversationId: cid, error: (error as Error).message,
        });
        skillsUnverified = declaredSkills.map(ref => ref.id);
      }
    }
  }
  return {
    ...base,
    status: ontologyMissing.length || skillsMissing.length || skillsUnverified.length || skillsVersionMismatch.length
      || (skillCoverage && (!skillCoverage.membershipComplete || !skillCoverage.queryComplete)) ? 'partial' : 'complete',
    ontologyRead: [...versionsByRecord.keys()].sort(),
    ontologyMissing,
    skillRead: [...new Set(skillRead)].sort(),
    skillsMissing: [...new Set(skillsMissing)].sort(),
    skillsUnverified: [...new Set(skillsUnverified)].sort(),
    ...(declaredSkills.length ? { skillsVersionMismatch, skillCoverage } : {}),
  };
}
