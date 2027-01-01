/**
 * Applied-change observation (BOT-native single rail): watch ONTOLOGY.md record
 * versions written by automatic or evolutionary changes, verify effects from
 * confirmed BotTaskKstarEnvelope records (and ontology usage receipts), and
 * roll back deterministically via immutable ONTOLOGY.md snapshots when outcomes
 * degrade (Bayesian SPRT + incremental attribution by default).
 */
import { createLogger } from '../../logger';
import { safeId } from '../../storage';
import { captureSessionAccountGuard } from '../../model/core-agent/session-store';
import { isP3FeatureEnabled, type P3FeatureFlags } from '../cognition/p3-feature-flags';
import { createOntologyQueryReceiptReader } from '../cognition/ontology-shared/query-receipt';
import { listOntologyUsageReceipts } from '../cognition/ontology-shared/usage-receipt';
import { readOntologyMd, readOntologyMdVersion, rollbackOntologyMd } from '../cognition/ontology-md/store';
import { mdRecordFingerprintIn, mdRecordFingerprintInRaw, parseMdRecordRef } from '../cognition/ontology-md/ref-id';
import {
  computeIncrementalAssetAttribution,
  evaluateBayesianObservation,
  type BayesianObservationConfig,
  type ObservationTaskEvidence,
} from './bayesian-observation';
import { listBotKstarEnvelopes } from './envelope-store';
import type { BotTaskKstarEnvelopeRecord } from './envelope-types';
import { ensureKstarLegacyCutoverMigrated } from './kstar-legacy-cutover-migrate';
import { listKstarJsonRecords, readKstarJsonRecord, replaceKstarJsonRecord } from './record-store';
import type { KstarJsonRecord, KstarOutcome } from './types';

const log = createLogger('kstar.ontology-observation');

const OBSERVATION_COLLECTION = 'ontology-observations';

export const OBSERVATION_ROLLBACK_WORSE_THRESHOLD = 2;
export const OBSERVATION_MIN_CONFIRMED_USES = 3;

export interface OntologyObservationRecord extends KstarJsonRecord {
  schemaVersion: 1;
  id: string;
  ontologyId: string;
  commandId?: string;
  sourceRef: string;
  baselineRevision: number;
  appliedRevision: number;
  recordIds: string[];
  recordVersions: Record<string, number>;
  recordFingerprints?: Record<string, string>;
  status: 'watching' | 'healthy' | 'rolled_back' | 'rollback_blocked';
  since: string;
  until: string;
  checkedAt?: string;
  failureCode?: string;
  createdAt: string;
  updatedAt: string;
}

export function shouldRollbackObservation(counts: { worse: number; better: number }): boolean {
  return counts.worse >= OBSERVATION_ROLLBACK_WORSE_THRESHOLD && counts.better === 0;
}

/** Close observation early when enough healthy uses accumulate without regressions. */
export function shouldCloseObservationHealthy(counts: { worse: number; uses: number }): boolean {
  return counts.worse === 0 && counts.uses >= OBSERVATION_MIN_CONFIRMED_USES;
}

export async function listOntologyObservations(userId: string): Promise<OntologyObservationRecord[]> {
  if (!safeId(userId)) return [];
  const rows = await listKstarJsonRecords(userId, OBSERVATION_COLLECTION).catch(() => []);
  return rows.filter(
    (row): row is OntologyObservationRecord =>
      row.schemaVersion === 1
      && typeof row.ontologyId === 'string'
      && Array.isArray((row as Partial<OntologyObservationRecord>).recordIds)
      && typeof (row as Partial<OntologyObservationRecord>).status === 'string',
  );
}

export async function readOntologyObservation(userId: string, id: string): Promise<OntologyObservationRecord | null> {
  if (!safeId(userId) || !safeId(id)) return null;
  const row = await readKstarJsonRecord(userId, OBSERVATION_COLLECTION, id).catch(() => null);
  if (!row || row.schemaVersion !== 1 || typeof row.ontologyId !== 'string') return null;
  return row as OntologyObservationRecord;
}

export async function saveOntologyObservation(
  userId: string,
  record: OntologyObservationRecord,
): Promise<OntologyObservationRecord> {
  return replaceKstarJsonRecord(userId, OBSERVATION_COLLECTION, record) as Promise<OntologyObservationRecord>;
}

/** Snapshot current ONTOLOGY.md version & content fingerprints for a set of md-* record refs. */
export async function resolveAppliedOntologyRecordPins(
  userId: string,
  recordIds: readonly string[],
): Promise<{ recordVersions: Record<string, number>; recordFingerprints: Record<string, string> }> {
  const recordVersions: Record<string, number> = {};
  const recordFingerprints: Record<string, string> = {};
  for (const id of recordIds) {
    const parsed = parseMdRecordRef(id);
    if (!parsed) continue;
    const doc = readOntologyMd(userId, parsed.docId);
    if (!doc) continue;
    recordVersions[id] = doc.parsed.meta.version;
    const fp = mdRecordFingerprintIn(doc.parsed, id);
    if (fp) recordFingerprints[id] = fp;
  }
  return { recordVersions, recordFingerprints };
}

function isTransientAccountError(error: unknown): boolean {
  const msg = error instanceof Error ? error.message : String(error ?? '');
  return msg.includes('session account') || msg.includes('no active user');
}

async function revertObservation(userId: string, observation: OntologyObservationRecord) {
  const blocked = (code: string) => ({
    rolledBack: [] as string[],
    blocked: [{ recordId: observation.recordIds[0] || observation.ontologyId, code }],
    transientAccountMismatch: false,
  });
  let assertAccount: () => void;
  try {
    assertAccount = captureSessionAccountGuard(userId);
  } catch (error) {
    if (isTransientAccountError(error)) {
      return {
        rolledBack: [] as string[],
        blocked: [] as Array<{ recordId: string; code: string }>,
        transientAccountMismatch: true,
      };
    }
    return blocked('ontology_md_rollback_failed');
  }
  try {
    const doc = readOntologyMd(userId, observation.ontologyId);
    const version = observation.appliedRevision;
    const prevVersion = observation.baselineRevision;
    const commit = doc?.versions.find((item) => item.version === version);
    // Only the exact original automatic system version is eligible for rollback.
    if (
      !Number.isSafeInteger(prevVersion) || prevVersion < 1
      || version !== prevVersion + 1
      || !doc
      || doc.parsed.meta.version !== version
      || doc.raw !== readOntologyMdVersion(userId, observation.ontologyId, version)
      || (observation.commandId !== undefined && commit?.commandId !== undefined && commit.commandId !== observation.commandId)
      || commit?.actor !== 'system'
      || !commit.sourceRef
      || commit.sourceRef !== observation.sourceRef
    ) {
      return blocked('baseline_changed');
    }
    await rollbackOntologyMd(userId, observation.ontologyId, prevVersion, {
      expectedRaw: doc.raw,
      expectedVersion: version,
      preserveAuthority: true,
      assertCurrent: assertAccount,
      actor: 'system',
      summary: '回退 KSTAR 演进版本',
      sourceRef: observation.commandId || observation.id,
    });
    return {
      rolledBack: observation.recordIds,
      blocked: [] as Array<{ recordId: string; code: string }>,
      transientAccountMismatch: false,
    };
  } catch (error) {
    if (isTransientAccountError(error)) {
      return {
        rolledBack: [] as string[],
        blocked: [] as Array<{ recordId: string; code: string }>,
        transientAccountMismatch: true,
      };
    }
    return blocked((error as { code?: string })?.code === 'version_conflict' ? 'baseline_changed' : 'ontology_md_rollback_failed');
  }
}

function mdFingerprintAt(
  userId: string,
  recordId: string,
  version: number,
  cache: Map<string, string | undefined>,
): string | undefined {
  const ref = parseMdRecordRef(recordId);
  if (!ref) return undefined;
  const key = JSON.stringify([version, recordId]);
  if (cache.has(key)) return cache.get(key);
  let fingerprint: string | undefined;
  try {
    const raw = readOntologyMdVersion(userId, ref.docId, version);
    if (raw !== null) fingerprint = mdRecordFingerprintInRaw(raw, ref.docId, recordId);
  } catch {
    // Missing snapshot cannot verify unchanged content.
  }
  cache.set(key, fingerprint);
  return fingerprint;
}

export interface SweepOntologyObservationsOptions {
  p3Flags?: Partial<P3FeatureFlags>;
  bayesian?: BayesianObservationConfig;
  useIncrementalAttribution?: boolean;
}

function mapReviewOutcome(outcome: KstarOutcome): ObservationTaskEvidence['outcome'] {
  if (outcome === 'worse_than_expected') return 'worse';
  if (outcome === 'better_than_expected') return 'better';
  if (outcome === 'met_expected') return 'neutral';
  return 'unclear';
}

function resolveConfirmedEnvelopeOutcome(env: BotTaskKstarEnvelopeRecord): KstarOutcome | null {
  if (env.learningPolicy === 'denied') return null;
  if (env.userConfirmation?.status === 'missed') return 'worse_than_expected';
  if (env.userConfirmation?.status === 'met') {
    return env.review?.outcome === 'better_than_expected' ? 'better_than_expected' : 'met_expected';
  }
  return null;
}

function envelopeDecisionTimestamp(env: BotTaskKstarEnvelopeRecord): number {
  return Date.parse(env.userConfirmation?.decidedAt || env.closedAt || env.updatedAt || '');
}

function isEnvelopeExternalToolFailure(env: BotTaskKstarEnvelopeRecord): boolean {
  if (env.evidence.finalStatus === 'timed_out') return true;
  const code = env.evidence.failureCode;
  return code === 'environment' || code === 'external_tool' || code === 'network';
}

function envelopeRunKeys(env: BotTaskKstarEnvelopeRecord): string[] {
  return [env.id, env.rootRunId, env.cogseedTaskId, env.legacyTaskId, ...(env.turnIds || [])].filter((k): k is string => Boolean(k));
}

export async function sweepOntologyObservations(
  userId: string,
  now = Date.now(),
  options: SweepOntologyObservationsOptions = {},
): Promise<{ rolledBack: number; healthy: number; blocked: number }> {
  await ensureKstarLegacyCutoverMigrated(userId).catch(() => undefined);
  const useBayesian = isP3FeatureEnabled('bayesianObservation', options.p3Flags, { userId });
  const [observations, envelopes, receipts] = await Promise.all([
    listOntologyObservations(userId),
    listBotKstarEnvelopes(userId, { phase: 'closed', limit: 500 }).catch(() => [] as BotTaskKstarEnvelopeRecord[]),
    listOntologyUsageReceipts(userId),
  ]);
  const watching = observations.filter((obs) => obs.status === 'watching');
  if (!watching.length) return { rolledBack: 0, healthy: 0, blocked: 0 };

  const envelopeByRunId = new Map<string, BotTaskKstarEnvelopeRecord>();
  for (const env of envelopes) {
    for (const runKey of envelopeRunKeys(env)) {
      if (!envelopeByRunId.has(runKey)) envelopeByRunId.set(runKey, env);
    }
  }
  const receiptReader = useBayesian ? createOntologyQueryReceiptReader(userId) : null;
  const fingerprintCache = new Map<string, string | undefined>();
  let rolledBack = 0;
  let healthy = 0;
  let blocked = 0;

  for (const observation of watching) {
    const sinceRaw = Date.parse(observation.since);
    if (!Number.isFinite(sinceRaw)) continue;
    const since = Math.floor(sinceRaw / 1_000) * 1_000;
    const counts = { worse: 0, better: 0, uses: 0 };
    const seenRuns = new Set<string>();
    const seenEnvelopeIds = new Set<string>();
    const bayesianTasks: ObservationTaskEvidence[] = [];
    const usedRefsByRun = new Map<string, Set<string>>();
    if (useBayesian) {
      for (const r of receipts) {
        let set = usedRefsByRun.get(r.taskRunId);
        if (!set) {
          set = new Set<string>();
          usedRefsByRun.set(r.taskRunId, set);
        }
        set.add(r.recordId);
      }
    }

    for (const receipt of receipts) {
      if (!observation.recordIds.includes(receipt.recordId)) continue;
      const version = observation.recordVersions[receipt.recordId];
      if (version !== undefined && receipt.recordVersion !== version) {
        const pinned = observation.recordFingerprints?.[receipt.recordId];
        if (!pinned || receipt.recordVersion < version
          || mdFingerprintAt(userId, receipt.recordId, receipt.recordVersion, fingerprintCache) !== pinned) continue;
      }
      if (seenRuns.has(receipt.taskRunId)) continue;

      const env = envelopeByRunId.get(receipt.taskRunId);
      if (!env || seenEnvelopeIds.has(env.id)) continue;
      const envOutcome = resolveConfirmedEnvelopeOutcome(env);
      const startedAt = Date.parse(env.createdAt || '');
      const decidedAt = envelopeDecisionTimestamp(env);
      if (!envOutcome || !Number.isFinite(startedAt) || startedAt < since || !Number.isFinite(decidedAt) || decidedAt < since) continue;
      for (const k of envelopeRunKeys(env)) seenRuns.add(k);
      seenEnvelopeIds.add(env.id);
      counts.uses += 1;
      if (envOutcome === 'worse_than_expected') counts.worse += 1;
      else if (envOutcome === 'better_than_expected' || envOutcome === 'met_expected') counts.better += 1;
      if (useBayesian) {
        const readReceipts = receiptReader
          ? await receiptReader.readReceipts(receipt.taskRunId).catch(() => [])
          : [];
        const readRefIds = [...new Set([
          ...env.knowledge.l2ReadRefs,
          ...readReceipts.flatMap((rr) => rr.recordRefs.map((ref) => ref.recordId)),
        ])];
        bayesianTasks.push({
          taskRunId: receipt.taskRunId,
          outcome: mapReviewOutcome(envOutcome),
          readRefIds,
          usedRefIds: [...new Set([...(usedRefsByRun.get(receipt.taskRunId) ?? []), receipt.recordId])],
          usedSkillIds: [...new Set(env.knowledge.invokedSkills.map((s) => s.skillId).filter(Boolean))],
          externalToolFailure: isEnvelopeExternalToolFailure(env),
          targetUsed: true,
        });
      }
    }

    // BOT-native envelope pass: capture confirmed tasks that recorded L1/L2 usage
    // directly on the envelope and feed non-using envelopes as incremental baselines.
    for (const env of envelopes) {
      if (seenEnvelopeIds.has(env.id)) continue;
      const keys = envelopeRunKeys(env);
      if (keys.some((k) => seenRuns.has(k))) continue;
      const envOutcome = resolveConfirmedEnvelopeOutcome(env);
      const startedAt = Date.parse(env.createdAt || '');
      const decidedAt = envelopeDecisionTimestamp(env);
      if (!envOutcome || !Number.isFinite(startedAt) || startedAt < since || !Number.isFinite(decidedAt) || decidedAt < since) continue;

      const envRefs = [...new Set([...env.knowledge.l1RuleIds, ...env.knowledge.l2ReadRefs])];
      const matchingRefs = envRefs.filter((refId) => {
        if (!observation.recordIds.includes(refId)) return false;
        const pinnedVersion = observation.recordVersions[refId];
        const parsed = parseMdRecordRef(refId);
        if (!parsed || pinnedVersion === undefined) return true;
        const doc = readOntologyMd(userId, parsed.docId);
        if (!doc) return false;
        const liveVersion = doc.parsed.meta.version;
        if (liveVersion === pinnedVersion) return true;
        const pinnedFp = observation.recordFingerprints?.[refId];
        return Boolean(
          pinnedFp
          && liveVersion > pinnedVersion
          && mdFingerprintAt(userId, refId, liveVersion, fingerprintCache) === pinnedFp,
        );
      });

      seenEnvelopeIds.add(env.id);
      for (const k of keys) seenRuns.add(k);
      const touchesObservedRecord = envRefs.some((refId) => observation.recordIds.includes(refId));
      if (matchingRefs.length > 0) {
        counts.uses += 1;
        if (envOutcome === 'worse_than_expected') counts.worse += 1;
        else if (envOutcome === 'better_than_expected' || envOutcome === 'met_expected') counts.better += 1;
        if (useBayesian) {
          bayesianTasks.push({
            taskRunId: env.rootRunId || env.id,
            outcome: mapReviewOutcome(envOutcome),
            readRefIds: [...new Set(env.knowledge.l2ReadRefs)],
            usedRefIds: envRefs,
            usedSkillIds: [...new Set(env.knowledge.invokedSkills.map((s) => s.skillId).filter(Boolean))],
            externalToolFailure: isEnvelopeExternalToolFailure(env),
            targetUsed: true,
          });
        }
      } else if (useBayesian && options.useIncrementalAttribution !== false && !touchesObservedRecord) {
        const usedRefs = [...new Set(keys.flatMap((id) => [...(usedRefsByRun.get(id) ?? [])]))];
        if (usedRefs.some((id) => observation.recordIds.includes(id))) continue;
        const readReceipts = receiptReader
          ? (await Promise.all(keys.map((id) => receiptReader.readReceipts(id).catch(() => [])))).flat()
          : [];
        const readRefIds = [...new Set([
          ...env.knowledge.l2ReadRefs,
          ...readReceipts.flatMap((rr) => rr.recordRefs.map((ref) => ref.recordId)),
        ])];
        if (readRefIds.some((id) => observation.recordIds.includes(id))) continue;
        bayesianTasks.push({
          taskRunId: env.rootRunId || env.id,
          outcome: mapReviewOutcome(envOutcome),
          readRefIds,
          usedRefIds: [...new Set([...envRefs, ...usedRefs])],
          usedSkillIds: [...new Set(env.knowledge.invokedSkills.map((s) => s.skillId).filter(Boolean))],
          externalToolFailure: isEnvelopeExternalToolFailure(env),
          targetUsed: false,
        });
      }
    }

    let triggerRollback = false;
    let triggerHealthy = false;
    if (useBayesian) {
      if (options.useIncrementalAttribution !== false) {
        const attributed = computeIncrementalAssetAttribution(observation.recordIds, bayesianTasks);
        const verdict = evaluateBayesianObservation(attributed.effectiveCounts, options.bayesian);
        triggerRollback = verdict.decision === 'rollback';
        triggerHealthy = verdict.decision === 'healthy';
      } else {
        const verdict = evaluateBayesianObservation(counts, options.bayesian);
        triggerRollback = verdict.decision === 'rollback';
        triggerHealthy = verdict.decision === 'healthy';
      }
    } else {
      triggerRollback = shouldRollbackObservation(counts);
      triggerHealthy = shouldCloseObservationHealthy(counts);
    }

    const nowIso = new Date(now).toISOString();
    if (triggerRollback) {
      const reverted = await revertObservation(userId, observation);
      if (reverted.transientAccountMismatch) {
        log.warn('aborting ontology observation sweep due to inactive or switched session account', {
          userId,
          observationId: observation.id,
        });
        break;
      }
      if (reverted.blocked.length) {
        blocked += 1;
        await saveOntologyObservation(userId, {
          ...observation,
          status: 'rollback_blocked',
          checkedAt: nowIso,
          failureCode: reverted.blocked[0].code,
          updatedAt: nowIso,
        });
      } else if (reverted.rolledBack.length) {
        rolledBack += 1;
        await saveOntologyObservation(userId, {
          ...observation,
          status: 'rolled_back',
          checkedAt: nowIso,
          updatedAt: nowIso,
        });
      }
      continue;
    }

    const untilMs = Date.parse(observation.until);
    if (triggerHealthy || (Number.isFinite(untilMs) && now >= untilMs)) {
      healthy += 1;
      await saveOntologyObservation(userId, {
        ...observation,
        status: 'healthy',
        checkedAt: nowIso,
        updatedAt: nowIso,
      });
    }
  }

  if (rolledBack || healthy || blocked) {
    log.info('kstar ontology observation sweep', { userId, rolledBack, healthy, blocked });
  }
  return { rolledBack, healthy, blocked };
}
