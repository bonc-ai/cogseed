import { createHash, randomBytes } from 'node:crypto';
import * as path from 'node:path';

import { createLogger } from '../../../logger';
import { safeId } from '../../../storage';
import { classifyCognitionSensitivity } from '../../../util/cognition-sensitivity';
import { readRecallCaptureSettings } from '../capture-settings';
import {
  listCognitionScanProposals,
  readCognitionScanLastRun,
  readCognitionScanRuntime,
  readCognitionScanState,
  writeCognitionScanLastRun,
  writeCognitionScanProposal,
  writeCognitionScanRun,
  writeCognitionScanRuntime,
  writeCognitionScanState,
} from './store';
import { readCognitionAssetSnapshot, readCognitionConversationSnapshot } from './snapshot';
import { readOntologyMd } from '../ontology-md/store';
import { canRebaseCreateOntologyPatch } from './proposals';
import { advanceSkillForkedFromVersionForUser } from '../../skills';
import { listBotKstarEnvelopes } from '../../kstar/envelope-store';
import type { BotKstarScriptExecutionReceipt, BotTaskKstarEnvelopeRecord } from '../../kstar/envelope-types';
import { listRunTraces, summarizeRunTracesBySignal } from '../../kstar/run-trace-store';
import { redactScriptTelemetryText } from '../../kstar/script-telemetry';
import { draftScriptRepairProposal, type DraftScriptRepairInput } from '../../skill_evolution/script-repair-drafter';
import { judgeCognitionAsset, extractKnowledgeFromConversation, selectSemanticCreateOrders, selectSemanticOrders } from './semantic';
import type {
  CognitionAssetRef,
  CognitionEvidenceDetail,
  CognitionProposal,
  CognitionScanFailedCreateEntry,
  CognitionScanOptions,
  CognitionScanReceipt,
  CognitionScanRuntime,
  CognitionScanState,
  CognitionScanStatus,
  CognitionScanTrigger,
  CognitionWorkOrder,
} from './types';
import { buildCognitionWorkOrders } from './work-orders';

const log = createLogger('cognition.scan');
const MAX_CONVERSATIONS = 60;
export const MAX_CREATE_INVALID_RETRIES = 2;
const REJECTED_PROPOSAL_COOLDOWN_MS = 7 * 24 * 60 * 60 * 1000;
const DEFAULT_MAX_SCRIPT_REPAIRS = 2;
const HARD_MAX_SCRIPT_REPAIRS = 5;
const SCRIPT_REPAIR_WINDOW_MS = 14 * 24 * 60 * 60 * 1000;
const SCRIPT_REPAIR_ENVELOPE_LIMIT = 120;
const SCRIPT_REPAIR_PRE_MODEL_SKIP_REASONS = new Set([
  'cooldown_active',
  'unsupported_skill_source',
  'no_scripts_in_skill',
  'binary_skill_files_unsupported',
  'symlink_skill_files_unsupported',
  'skill_snapshot_too_large',
  'proposal_pending_review',
  'proposal_applied',
  'proposal_rejected',
]);

interface ScriptFailureOccurrence {
  envelope: BotTaskKstarEnvelopeRecord;
  exec: BotKstarScriptExecutionReceipt;
  tsMs: number;
}

interface ScriptRepairCandidate {
  skillId: string;
  priority: 1 | 2;
  distinctEnvelopeCount: number;
  latestFailureMs: number;
  primaryScript: string;
  primaryEnvelope: BotTaskKstarEnvelopeRecord;
  primaryExec: BotKstarScriptExecutionReceipt;
  relatedEnvelopes: BotTaskKstarEnvelopeRecord[];
  occurrencesByEnvelope: Map<string, ScriptFailureOccurrence>;
}

function normalizeScriptGroupKey(raw: string): string {
  const cleaned = raw.trim().replace(/^scripts[\\/]/, '');
  const base = path.basename(cleaned, path.extname(cleaned));
  return (base || cleaned).toLowerCase();
}

function scriptRepairProposalId(skillId: string, errorFingerprint: string, targetScript: string): string {
  const hash = createHash('sha256')
    .update(JSON.stringify([skillId, errorFingerprint, targetScript]))
    .digest('hex')
    .slice(0, 16);
  return `csp-script-${hash}`;
}

function sanitizeEvidenceLine(raw: string): string {
  const normalized = raw.replace(/\*\*\*REDACTED\*\*\*/g, '[REDACTED]');
  return classifyCognitionSensitivity(normalized).level === 'L3' ? '[REDACTED]' : normalized;
}

function selectNightlyScriptRepairCandidates(
  envelopes: readonly BotTaskKstarEnvelopeRecord[],
  nowMs: number,
  known: ReadonlyMap<string, CognitionProposal>,
  currentProposals: readonly CognitionProposal[],
): ScriptRepairCandidate[] {
  const blockedSkillIds = new Set<string>();

  for (const proposal of known.values()) {
    if (proposal.target?.kind !== 'skill') continue;
    if (proposal.status === 'pending_review' && proposal.skillPatches?.length) {
      blockedSkillIds.add(proposal.target.id);
      if (proposal.skillForkSource?.sourceSkillId) {
        blockedSkillIds.add(proposal.skillForkSource.sourceSkillId);
      }
    }
  }

  for (const proposal of currentProposals) {
    if (proposal.target?.kind !== 'skill') continue;
    blockedSkillIds.add(proposal.target.id);
    if (proposal.skillForkSource?.sourceSkillId) {
      blockedSkillIds.add(proposal.skillForkSource.sourceSkillId);
    }
  }

  interface SkillBucket {
    skillId: string;
    envelopes: Map<string, { envelope: BotTaskKstarEnvelopeRecord; latestFailureMs: number }>;
    scripts: Map<string, {
      representativeScript: string;
      failCount: number;
      latestFailureMs: number;
      occurrencesByEnvelope: Map<string, ScriptFailureOccurrence>;
    }>;
  }

  const buckets = new Map<string, SkillBucket>();

  for (const env of envelopes) {
    if (env.phase !== 'closed' || env.learningPolicy !== 'allowed') continue;
    const envTsMs = Date.parse(env.closedAt || env.updatedAt || env.createdAt);
    if (!Number.isFinite(envTsMs) || (nowMs - envTsMs) > SCRIPT_REPAIR_WINDOW_MS) continue;
    const failingExecs = (env.evidence.scriptExecutions || []).filter(
      (exec) => Boolean(exec && safeId(exec.skillId) && exec.script?.trim())
        && (exec.status === 'error' || exec.status === 'timed_out'),
    );
    if (!failingExecs.length) continue;

    for (const exec of failingExecs) {
      if (blockedSkillIds.has(exec.skillId)) continue;
      const execTsMsRaw = Date.parse(exec.at || '');
      const tsMs = Number.isFinite(execTsMsRaw) ? execTsMsRaw : envTsMs;
      let bucket = buckets.get(exec.skillId);
      if (!bucket) {
        bucket = { skillId: exec.skillId, envelopes: new Map(), scripts: new Map() };
        buckets.set(exec.skillId, bucket);
      }
      const prevEnv = bucket.envelopes.get(env.id);
      if (!prevEnv || tsMs > prevEnv.latestFailureMs) {
        bucket.envelopes.set(env.id, { envelope: env, latestFailureMs: tsMs });
      }
      const scriptKey = normalizeScriptGroupKey(exec.script);
      let scriptEntry = bucket.scripts.get(scriptKey);
      if (!scriptEntry) {
        scriptEntry = {
          representativeScript: exec.script.trim(),
          failCount: 0,
          latestFailureMs: tsMs,
          occurrencesByEnvelope: new Map(),
        };
        bucket.scripts.set(scriptKey, scriptEntry);
      }
      scriptEntry.failCount += 1;
      if (tsMs >= scriptEntry.latestFailureMs) {
        scriptEntry.latestFailureMs = tsMs;
        scriptEntry.representativeScript = exec.script.trim();
      }
      const prevOcc = scriptEntry.occurrencesByEnvelope.get(env.id);
      if (!prevOcc || tsMs >= prevOcc.tsMs) {
        scriptEntry.occurrencesByEnvelope.set(env.id, { envelope: env, exec, tsMs });
      }
    }
  }

  const candidates: ScriptRepairCandidate[] = [];
  for (const bucket of buckets.values()) {
    const distinctEnvelopeEntries = [...bucket.envelopes.values()];
    const distinctCount = distinctEnvelopeEntries.length;
    if (distinctCount === 0) continue;

    let priority: 1 | 2 | null = null;
    if (distinctCount >= 2) {
      priority = 1;
    } else if (distinctEnvelopeEntries[0].envelope.review?.status !== 'completed') {
      priority = 2;
    }
    if (!priority) continue;

    const sortedScripts = [...bucket.scripts.values()].sort(
      (a, b) =>
        b.occurrencesByEnvelope.size - a.occurrencesByEnvelope.size
        || b.failCount - a.failCount
        || b.latestFailureMs - a.latestFailureMs,
    );
    const primaryScriptEntry = sortedScripts[0];
    if (!primaryScriptEntry) continue;

    const sortedOccurrences = [...primaryScriptEntry.occurrencesByEnvelope.values()].sort(
      (a, b) => b.tsMs - a.tsMs || b.envelope.id.localeCompare(a.envelope.id),
    );
    const primaryOccurrence = sortedOccurrences[0];
    if (!primaryOccurrence) continue;

    candidates.push({
      skillId: bucket.skillId,
      priority,
      distinctEnvelopeCount: distinctCount,
      latestFailureMs: primaryScriptEntry.latestFailureMs,
      primaryScript: primaryScriptEntry.representativeScript,
      primaryEnvelope: primaryOccurrence.envelope,
      primaryExec: primaryOccurrence.exec,
      relatedEnvelopes: sortedOccurrences.map((occ) => occ.envelope),
      occurrencesByEnvelope: primaryScriptEntry.occurrencesByEnvelope,
    });
  }

  return candidates.sort((a, b) => {
    if (a.priority !== b.priority) return a.priority - b.priority;
    if (a.distinctEnvelopeCount !== b.distinctEnvelopeCount) {
      return b.distinctEnvelopeCount - a.distinctEnvelopeCount;
    }
    return b.latestFailureMs - a.latestFailureMs || a.skillId.localeCompare(b.skillId);
  });
}

function hasNewEvidenceSinceProposal(
  orderEvidence: CognitionProposal['evidence'],
  proposalEvidence: CognitionProposal['evidence'],
): boolean {
  const prevConversations = new Set(proposalEvidence.conversationIds);
  if (orderEvidence.conversationIds.some((id) => !prevConversations.has(id))) return true;
  const prevReviews = new Set(proposalEvidence.reviewIds);
  if (orderEvidence.reviewIds.some((id) => !prevReviews.has(id))) return true;
  const prevUsage = new Set(proposalEvidence.usageReceiptIds);
  if (orderEvidence.usageReceiptIds.some((id) => !prevUsage.has(id))) return true;
  const prevStructural = new Set(proposalEvidence.structuralIssueKeys);
  if (orderEvidence.structuralIssueKeys.some((key) => !prevStructural.has(key))) return true;
  return false;
}

interface ActiveScan {
  userId: string;
  runId: string;
}

let activeScan: ActiveScan | null = null;

function emptyState(userId: string): CognitionScanState {
  return { schemaVersion: 1, ownerId: userId, id: 'state' };
}

function emptyRuntime(userId: string): CognitionScanRuntime {
  return {
    schemaVersion: 1,
    ownerId: userId,
    id: 'runtime',
    running: false,
    total: 0,
    done: 0,
    stopRequested: false,
    updatedAt: new Date().toISOString(),
  };
}

function emptyReceipt(userId: string, runId: string, trigger: CognitionScanTrigger, startedAt: string,
  from: string | null): CognitionScanReceipt {
  return {
    schemaVersion: 1,
    ownerId: userId,
    id: runId,
    runId,
    trigger,
    startedAt,
    status: 'running',
    window: { from, to: startedAt },
    snapshot: { ontologyRecords: 0, skills: 0, conversations: 0, assets: 0 },
    counts: { workOrders: 0, noChange: 0, proposals: 0, skipped: 0, failed: 0 },
    workOrders: [],
    proposals: [],
    errors: [],
  };
}

function countsFor(receipt: CognitionScanReceipt): CognitionScanReceipt['counts'] {
  return {
    workOrders: receipt.workOrders.length,
    noChange: receipt.workOrders.filter((order) => order.conclusion === 'no_change').length,
    proposals: receipt.proposals.length,
    skipped: receipt.counts.skipped,
    failed: receipt.counts.failed,
  };
}

/**
 * Run one scan. Nightly, catch-up and manual runs share every stage; the
 * trigger only selects the window and progress label. Proposals are durable
 * but never applied here.
 */
export async function runCognitionScan(
  userId: string,
  trigger: CognitionScanTrigger = 'manual',
  options: CognitionScanOptions = {},
): Promise<CognitionScanReceipt> {
  if (!safeId(userId)) throw new Error('invalid cognition scan user');
  if (activeScan) throw Object.assign(new Error('cognition scan already running'), { code: 'cognition_scan_already_running' });
  const now = options.now || new Date();
  const startedAt = now.toISOString();
  const runId = `csr-${now.getTime()}-${randomBytes(3).toString('hex')}`;
  const signal = options.signal ?? new AbortController().signal;
  activeScan = { userId, runId };

  let state = emptyState(userId);
  let receipt = emptyReceipt(userId, runId, trigger, startedAt, null);
  const runtime = (patch: Partial<CognitionScanRuntime>): CognitionScanRuntime => ({
    ...emptyRuntime(userId),
    running: true,
    runId,
    trigger,
    startedAt,
    total: receipt.counts.workOrders,
    done: receipt.workOrders.length,
    updatedAt: new Date().toISOString(),
    ...patch,
  });

  try {
    state = (await readCognitionScanState(userId)) || emptyState(userId);
    receipt = emptyReceipt(userId, runId, trigger, startedAt, state.lastConversationAt || null);
    await writeCognitionScanRuntime(userId, runtime({ phase: 'snapshot', stopRequested: false }));

    const settings = await readRecallCaptureSettings(userId).catch(() => null);
    if (!settings || (trigger !== 'manual' && !settings.enabled)) {
      receipt.status = 'held';
      receipt.reason = settings ? 'background_learning_disabled' : 'scan_settings_unavailable';
      return receipt;
    }

    try {
      const { inspectTwoHomes } = await import('../two-homes-inspection');
      await inspectTwoHomes(userId, { trigger: trigger === 'manual' ? 'manual' : 'nightly' });
    } catch (error) {
      log.warn('cognition scan inspection degraded', { userId, runId, error: (error as Error).message });
    }
    const assets = await readCognitionAssetSnapshot(userId);
    const conversationLimit = Number.isSafeInteger(options.conversationLimit) && (options.conversationLimit as number) > 0
      ? options.conversationLimit as number : MAX_CONVERSATIONS;
    const conversations = await readCognitionConversationSnapshot(userId, state.lastConversationAt || null, conversationLimit);
    receipt.snapshot = {
      ontologyRecords: assets.ontologyRecords,
      skills: assets.skills,
      conversations: conversations.conversations.length,
      assets: assets.entries.length,
    };
    receipt.errors.push(...conversations.errors);
    receipt.counts.skipped = conversations.skipped;

    const ledger: CognitionProposal[] = await listCognitionScanProposals(userId).catch(() => []);
    const previous = await readCognitionScanLastRun(userId).catch(() => null);
    const known = new Map<string, CognitionProposal>();
    for (const proposal of ledger) known.set(proposal.id, proposal);
    for (const proposal of previous?.proposals || []) if (!known.has(proposal.id)) known.set(proposal.id, proposal);
    const plan = buildCognitionWorkOrders({
      userId,
      runId,
      at: startedAt,
      assets: assets.entries,
      conversations: conversations.conversations,
      previousProposals: [...known.values()],
      ontologyDocs: assets.ontologyDocs,
    });
    for (const proposal of plan.proposals) await writeCognitionScanProposal(userId, proposal);
    receipt.counts.workOrders = plan.workOrders.length;
    await writeCognitionScanRun(userId, receipt);
    await writeCognitionScanRuntime(userId, runtime({
      phase: 'work-orders',
      total: plan.workOrders.length,
      done: 0,
    }));

    for (const order of plan.workOrders) {
      if (signal.aborted) {
        receipt.status = 'cancelled';
        receipt.reason = 'cancelled';
        break;
      }
      receipt.workOrders.push(order);
      receipt.counts = countsFor(receipt);
      await writeCognitionScanRun(userId, receipt);
      await writeCognitionScanRuntime(userId, runtime({
        phase: 'work-orders',
        total: plan.workOrders.length,
        done: receipt.workOrders.length,
        currentAssetId: order.asset?.id,
        stopRequested: signal.aborted,
      }));
    }
    receipt.proposals.push(...plan.proposals);
    const semanticAssetsWithProposal = new Set<string>();
    const semanticConversationsWithProposal = new Set<string>();
    for (const proposal of known.values()) {
      if (proposal.status === 'pending_review' && proposal.ontologyMdPatch) {
        const expectedVersion = proposal.targetVersion ?? proposal.ontologyMdPatch.expectedVersion;
        let mdDoc: ReturnType<typeof readOntologyMd> = null;
        try {
          mdDoc = readOntologyMd(userId, proposal.ontologyMdPatch.ontologyId);
        } catch {
          mdDoc = null;
        }
        if (!mdDoc || mdDoc.parsed.meta.status !== 'active'
          || (expectedVersion !== undefined
            && mdDoc.parsed.meta.version !== expectedVersion
            && !canRebaseCreateOntologyPatch(proposal, mdDoc))) {
          const superseded: CognitionProposal = {
            ...proposal,
            status: 'superseded',
            resolvedAt: new Date().toISOString(),
          };
          await writeCognitionScanProposal(userId, superseded);
          known.set(proposal.id, superseded);
          if (proposal.target) {
            const key = `${proposal.target.kind}:${proposal.target.id}`;
            const order = plan.workOrders.find((row) => row.asset
              && `${row.asset.kind}:${row.asset.id}` === key);
            if (order && order.conclusion === 'no_change') order.reason = 'proposal_superseded';
          }
          continue;
        }
      }
      if (proposal.action === 'create' && proposal.evidence.conversationIds.length) {
        for (const conversationId of proposal.evidence.conversationIds) {
          const order = plan.workOrders.find((row) => !row.asset
            && row.evidence.conversationIds.includes(conversationId));
          if (order) {
            if (proposal.status === 'pending_review') {
              order.conclusion = 'create';
              order.reason = proposal.summary;
              order.proposalId = proposal.id;
            } else if (proposal.status !== 'superseded' && order.conclusion === 'no_change') {
              order.reason = `proposal_${proposal.status}`;
            }
          }
          if (proposal.status !== 'superseded') {
            semanticConversationsWithProposal.add(conversationId);
          }
        }
        continue;
      }
      if (!proposal.target) continue;
      const key = `${proposal.target.kind}:${proposal.target.id}`;
      const order = plan.workOrders.find((row) => row.asset
        && `${row.asset.kind}:${row.asset.id}` === key);
      if (!order) continue;
      const entry = assets.entries.find((row) => `${row.ref.kind}:${row.ref.id}` === key);
      if (proposal.status === 'pending_review' && proposal.targetVersion !== undefined
        && (!entry || entry.ref.version !== proposal.targetVersion)) {
        const superseded: CognitionProposal = {
          ...proposal,
          status: 'superseded',
          resolvedAt: new Date().toISOString(),
        };
        await writeCognitionScanProposal(userId, superseded);
        known.set(proposal.id, superseded);
        if (order.conclusion === 'no_change') order.reason = 'proposal_superseded';
        continue;
      }
      if (proposal.status === 'pending_review') {
        // A still-open proposal is durable work, not a reason to spend model again.
        if (order.conclusion === 'no_change') {
          order.conclusion = proposal.action;
          order.reason = proposal.summary;
          order.proposalId = proposal.id;
        }
        semanticAssetsWithProposal.add(key);
      } else if (proposal.status === 'rejected') {
        // Only suppress re-judging a rejected proposal while the asset version/upstream is unchanged,
        // no new signals arrived, and the rejection cooldown is still active.
        const sameVersion = proposal.targetVersion === undefined
          || (entry !== undefined && entry.ref.version === proposal.targetVersion);
        const sameUpstream = !proposal.upstream
          || !entry?.upstreamUpdate
          || proposal.upstream.toVersion === entry.upstreamUpdate.toVersion;
        const resolvedMs = Date.parse(proposal.resolvedAt || proposal.createdAt || '');
        const withinCooldown = Number.isFinite(resolvedMs)
          && (now.getTime() - resolvedMs) < REJECTED_PROPOSAL_COOLDOWN_MS;
        if (sameVersion && sameUpstream && withinCooldown
          && !hasNewEvidenceSinceProposal(order.evidence, proposal.evidence)) {
          semanticAssetsWithProposal.add(key);
          if (order.conclusion === 'no_change') order.reason = 'proposal_rejected';
        }
      }
    }
    const semanticLimit = Number.isSafeInteger(options.maxSemanticAssets) && (options.maxSemanticAssets as number) >= 0
      ? options.maxSemanticAssets as number : 5;
    const runTraces = options.runModel
      ? await listRunTraces(userId, { days: 7, limit: 200 }).catch(() => [])
      : [];
    const traceSignals = summarizeRunTracesBySignal(runTraces);
    let hadModelFailure = false;
    let truncatedCreates = false;
    if (options.runModel && semanticLimit > 0 && !signal.aborted) {
      const entries = new Map(assets.entries.map((entry) => [`${entry.ref.kind}:${entry.ref.id}`, entry]));
      const conversationsById = new Map(conversations.conversations.map((conversation) => [conversation.id, conversation]));
      const mergeTargets = assets.entries
        .filter((entry) => entry.ref.kind === 'ontology' && entry.ref.typeId)
        .map((entry) => entry.ref);
      // 重复技能组：合并补丁写进保留方正文，副本在批准后移出认知。
      const skillGroups = new Map<string, Array<{ ref: CognitionAssetRef; bodyText?: string }>>();
      for (const entry of assets.entries) {
        if (entry.ref.kind !== 'skill' || !entry.duplicateKey) continue;
        const group = skillGroups.get(entry.duplicateKey) || [];
        group.push({ ref: entry.ref, ...(entry.bodyText ? { bodyText: entry.bodyText } : {}) });
        skillGroups.set(entry.duplicateKey, group);
      }
      const eligibleOrders = plan.workOrders.filter(
        (order) => !order.asset || !semanticAssetsWithProposal.has(`${order.asset.kind}:${order.asset.id}`),
      );
      const selected = selectSemanticOrders(eligibleOrders, semanticLimit, traceSignals.assetScores);
      let consecutiveFailures = 0;
      for (const order of selected) {
        if (signal.aborted) break;
        const entry = order.asset ? entries.get(`${order.asset.kind}:${order.asset.id}`) : undefined;
        if (!entry) continue;
        const runTraceHint = traceSignals.assetHints.get(entry.ref.id);
        try {
          const outcome = await judgeCognitionAsset({
            userId,
            order,
            entry,
            conversations: order.evidence.conversationIds
              .map((id) => conversationsById.get(id))
              .filter((row): row is NonNullable<typeof row> => Boolean(row)),
            reviewEvidence: assets.reviews,
            mergeTargets,
            ...(entry.ref.kind === 'skill' && entry.duplicateKey ? {
              skillMergeTargets: (skillGroups.get(entry.duplicateKey) || [])
                .filter((target) => target.ref.id !== entry.ref.id),
            } : {}),
            ...(entry.upstreamUpdate ? { upstreamUpdate: entry.upstreamUpdate } : {}),
            ...(runTraceHint ? { runTraceHint } : {}),
            existing: known,
            at: startedAt,
          }, options.runModel);
          const index = receipt.workOrders.findIndex((row) => row.id === order.id);
          if (index >= 0) receipt.workOrders[index] = outcome.order;
          if (outcome.proposal) {
            receipt.proposals.push(outcome.proposal);
            known.set(outcome.proposal.id, outcome.proposal);
            await writeCognitionScanProposal(userId, outcome.proposal);
          }
          if (entry.ref.kind === 'skill' && entry.upstreamUpdate && !outcome.proposal
            && outcome.order.reason === 'semantic_no_change') {
            if (entry.upstreamUpdate.upstreamScriptsChanged) {
              if (index >= 0) {
                receipt.workOrders[index] = {
                  ...outcome.order,
                  reason: 'upstream_scripts_changed_manual_review',
                };
              }
            } else {
              advanceSkillForkedFromVersionForUser(userId, entry.ref.id, entry.upstreamUpdate.toVersion);
            }
          }
          consecutiveFailures = 0;
        } catch (error) {
          if (signal.aborted || (error as Error).name === 'AbortError') break;
          hadModelFailure = true;
          consecutiveFailures += 1;
          receipt.counts.failed += 1;
          const index = receipt.workOrders.findIndex((row) => row.id === order.id);
          if (index >= 0) receipt.workOrders[index] = { ...order, reason: 'semantic_model_failed' };
          log.warn('cognition scan semantic judgment failed', { userId, assetId: order.asset?.id, error: (error as Error).message });
          if (consecutiveFailures >= 3) break;
        }
        receipt.counts = countsFor(receipt);
        await writeCognitionScanRun(userId, receipt);
        await writeCognitionScanRuntime(userId, runtime({
          phase: 'judging',
          total: plan.workOrders.length,
          done: receipt.workOrders.length,
          currentAssetId: order.asset?.id,
        }));
      }
    }
    const createLimit = Number.isSafeInteger(options.maxSemanticCreates) && (options.maxSemanticCreates as number) >= 0
      ? options.maxSemanticCreates as number : 3;
    const scannedCreateConversations: Record<string, string> = { ...(state.scannedCreateConversations || {}) };
    const failedCreateConversations: Record<string, CognitionScanFailedCreateEntry> = { ...(state.failedCreateConversations || {}) };
    let scannedCreateChanged = false;
    let failedCreateChanged = false;
    if (options.runModel && createLimit > 0 && !signal.aborted) {
      const conversationsById = new Map(conversations.conversations.map((conversation) => [conversation.id, conversation]));
      const isAlreadyChecked = (id: string): boolean => {
        const conversation = conversationsById.get(id);
        return Boolean(conversation && scannedCreateConversations[id] === conversation.updatedAt);
      };
      const eligibleCreateOrders = plan.workOrders.filter((order) => order.evidence.conversationIds
        .some((id) => !semanticConversationsWithProposal.has(id) && !isAlreadyChecked(id)));
      const allCreateCandidates = selectSemanticCreateOrders(
        eligibleCreateOrders,
        Number.MAX_SAFE_INTEGER,
        traceSignals.conversationScores,
        { userId, conversations: conversations.conversations },
      );
      const selected = allCreateCandidates.slice(0, createLimit);
      if (allCreateCandidates.length > selected.length) truncatedCreates = true;
      let consecutiveFailures = 0;
      for (const order of selected) {
        if (signal.aborted) break;
        const conversation = order.evidence.conversationIds
          .map((id) => conversationsById.get(id))
          .find((row): row is NonNullable<typeof row> => Boolean(row));
        if (!conversation) continue;
        const runTraceHint = traceSignals.conversationHints.get(conversation.id);
        try {
          const outcome = await extractKnowledgeFromConversation({
            userId,
            order,
            conversation,
            ...(runTraceHint ? { runTraceHint } : {}),
            existing: known,
            at: startedAt,
          }, options.runModel);
          const index = receipt.workOrders.findIndex((row) => row.id === order.id);
          if (index >= 0) receipt.workOrders[index] = outcome.order;
          if (outcome.proposal) {
            receipt.proposals.push(outcome.proposal);
            known.set(outcome.proposal.id, outcome.proposal);
            semanticConversationsWithProposal.add(conversation.id);
            await writeCognitionScanProposal(userId, outcome.proposal);
          }
          if (outcome.order.reason === 'semantic_unparsable' || outcome.order.reason === 'semantic_invalid_create') {
            const prev = failedCreateConversations[conversation.id];
            const attempts = prev && prev.updatedAt === conversation.updatedAt ? prev.attempts + 1 : 1;
            failedCreateConversations[conversation.id] = {
              updatedAt: conversation.updatedAt,
              attempts,
              lastReason: outcome.order.reason,
            };
            failedCreateChanged = true;
            if (attempts >= MAX_CREATE_INVALID_RETRIES) {
              scannedCreateConversations[conversation.id] = conversation.updatedAt;
              scannedCreateChanged = true;
              receipt.errors.push(`conversation:${conversation.id}:${outcome.order.reason}`);
              log.warn('cognition scan create extraction settled after max invalid retries', {
                userId,
                conversationId: conversation.id,
                reason: outcome.order.reason,
                attempts,
              });
            } else {
              hadModelFailure = true;
              consecutiveFailures += 1;
              receipt.counts.failed += 1;
              receipt.errors.push(`conversation:${conversation.id}:${outcome.order.reason}`);
              log.warn('cognition scan create extraction returned invalid output', {
                userId,
                conversationId: conversation.id,
                reason: outcome.order.reason,
                attempts,
              });
              if (consecutiveFailures >= 3) break;
            }
          } else {
            scannedCreateConversations[conversation.id] = conversation.updatedAt;
            scannedCreateChanged = true;
            if (Object.hasOwn(failedCreateConversations, conversation.id)) {
              delete failedCreateConversations[conversation.id];
              failedCreateChanged = true;
            }
            consecutiveFailures = 0;
          }
        } catch (error) {
          if (signal.aborted || (error as Error).name === 'AbortError') break;
          hadModelFailure = true;
          consecutiveFailures += 1;
          receipt.counts.failed += 1;
          const index = receipt.workOrders.findIndex((row) => row.id === order.id);
          if (index >= 0) receipt.workOrders[index] = { ...order, reason: 'semantic_model_failed' };
          log.warn('cognition scan create extraction failed', { userId, conversationId: conversation.id, error: (error as Error).message });
          if (consecutiveFailures >= 3) break;
        }
        receipt.counts = countsFor(receipt);
        await writeCognitionScanRun(userId, receipt);
        await writeCognitionScanRuntime(userId, runtime({
          phase: 'judging',
          total: plan.workOrders.length,
          done: receipt.workOrders.length,
          currentAssetId: 'conversation',
        }));
      }
    }
    const scriptRepairLimit = Number.isSafeInteger(options.maxScriptRepairs) && (options.maxScriptRepairs as number) >= 0
      ? Math.min(options.maxScriptRepairs as number, HARD_MAX_SCRIPT_REPAIRS)
      : DEFAULT_MAX_SCRIPT_REPAIRS;
    if (options.runModel && scriptRepairLimit > 0 && !signal.aborted) {
      const scanRunModel = options.runModel;
      const adaptRunModel: DraftScriptRepairInput['runModel'] = async ({ systemPrompt, message, signal: callSignal }) => {
        if (signal.aborted || callSignal?.aborted) {
          const abortErr = new Error('aborted');
          abortErr.name = 'AbortError';
          throw abortErr;
        }
        return scanRunModel({ systemPrompt, message });
      };
      const closedEnvelopes = await listBotKstarEnvelopes(userId, {
        phase: 'closed',
        limit: SCRIPT_REPAIR_ENVELOPE_LIMIT,
      }).catch(() => [] as BotTaskKstarEnvelopeRecord[]);
      const repairCandidates = selectNightlyScriptRepairCandidates(
        closedEnvelopes,
        now.getTime(),
        known,
        receipt.proposals,
      );

      let attemptedDrafts = 0;
      for (const candidate of repairCandidates) {
        if (signal.aborted || attemptedDrafts >= scriptRepairLimit) break;
        const primaryEnv = candidate.primaryEnvelope;
        const primaryExec = candidate.primaryExec;
        const errorSummary = primaryExec.stderrExcerpt
          || primaryEnv.review?.reason
          || primaryEnv.userConfirmation?.note
          || `脚本 ${primaryExec.script} 执行失败 (${primaryExec.status})`;
        const attributionReason = candidate.relatedEnvelopes.length >= 2
          ? `最近 14 天内有 ${candidate.relatedEnvelopes.length} 次独立任务调用脚本 ${primaryExec.script} 时失败（${primaryExec.status}${primaryExec.exitCode !== undefined ? `，exitCode=${primaryExec.exitCode}` : ''}），属于跨任务复现的脚本缺陷。`
          : `任务「${primaryEnv.title.slice(0, 80)}」调用脚本 ${primaryExec.script} 时失败（${primaryExec.status}${primaryExec.exitCode !== undefined ? `，exitCode=${primaryExec.exitCode}` : ''}），实时复盘未完成，由夜间巡检补齐脚本修复。`;

        try {
          const drafted = await draftScriptRepairProposal({
            userId,
            skillId: candidate.skillId,
            envelope: primaryEnv,
            relatedEnvelopes: candidate.relatedEnvelopes,
            targetScript: candidate.primaryScript,
            errorSummary,
            attributionReason,
            runModel: adaptRunModel,
            signal,
            ...(options.scriptScan ? { scan: options.scriptScan } : {}),
            shouldSkipDraft: ({ targetScriptFile, errorFingerprint }) => {
              const candidateId = scriptRepairProposalId(candidate.skillId, errorFingerprint, targetScriptFile);
              const existing = known.get(candidateId);
              if (existing && (existing.status === 'pending_review' || existing.status === 'applied' || existing.status === 'rejected')) {
                return `proposal_${existing.status}`;
              }
              for (const prev of known.values()) {
                if (
                  prev.target?.kind !== 'skill'
                  || (prev.target.id !== candidate.skillId && prev.skillForkSource?.sourceSkillId !== candidate.skillId)
                  || prev.skillErrorFingerprint !== errorFingerprint
                ) continue;
                const resolvedMs = Date.parse(prev.resolvedAt || prev.createdAt || '');
                if (
                  prev.status === 'rejected'
                  && Number.isFinite(resolvedMs)
                  && (now.getTime() - resolvedMs) < REJECTED_PROPOSAL_COOLDOWN_MS
                ) {
                  return 'cooldown_active';
                }
                if (
                  prev.status === 'applied'
                  && prev.skillPatches?.length
                  && Number.isFinite(resolvedMs)
                  && resolvedMs >= candidate.latestFailureMs
                ) {
                  return 'proposal_applied';
                }
              }
              return null;
            },
          });

          if (!('patches' in drafted)) {
            if (!SCRIPT_REPAIR_PRE_MODEL_SKIP_REASONS.has(drafted.reason)) {
              attemptedDrafts += 1;
            }
            log.info('cognition scan script repair skipped or not drafted', {
              userId,
              runId,
              skillId: candidate.skillId,
              targetScript: candidate.primaryScript,
              reason: drafted.reason,
              securityBlocked: Boolean(drafted.securityBlocked),
            });
            continue;
          }

          attemptedDrafts += 1;
          const proposalId = scriptRepairProposalId(
            candidate.skillId,
            drafted.errorFingerprint,
            drafted.targetScript,
          );
          const existing = known.get(proposalId);
          if (existing && (existing.status === 'pending_review' || existing.status === 'applied' || existing.status === 'rejected')) {
            log.info('cognition scan skipped duplicate script repair proposal', {
              userId,
              runId,
              skillId: candidate.skillId,
              proposalId,
              status: existing.status,
            });
            continue;
          }

          const contributingEnvelopes = candidate.relatedEnvelopes.slice(0, 10);
          const contributingReviewIds = contributingEnvelopes.map((env) => env.id);
          const evidenceDetails: CognitionEvidenceDetail[] = contributingEnvelopes.map((env) => {
            const occ = candidate.occurrencesByEnvelope.get(env.id);
            const exec = occ?.exec ?? primaryExec;
            const lines = [
              `目标：${sanitizeEvidenceLine(redactScriptTelemetryText(env.goalText, 200) || env.title)}`,
              `脚本：${exec.script}${exec.argsSummary ? ` (${sanitizeEvidenceLine(redactScriptTelemetryText(exec.argsSummary, 120) || '')})` : ''}`,
              `状态：${exec.status}${exec.exitCode !== undefined ? ` (exitCode=${exec.exitCode})` : ''}`,
              exec.stderrExcerpt ? `报错：${sanitizeEvidenceLine(redactScriptTelemetryText(exec.stderrExcerpt, 240) || '')}` : '',
              env.userConfirmation?.note ? `用户反馈：${sanitizeEvidenceLine(redactScriptTelemetryText(env.userConfirmation.note, 160) || '')}` : '',
            ].filter(Boolean);
            return {
              kind: 'review',
              id: env.id,
              title: env.title,
              outcome: env.review?.outcome || 'worse_than_expected',
              attribution: env.review?.attribution || 'skill_gap',
              confidence: env.review?.confidence ?? 0.9,
              text: lines.join('\n'),
            };
          });

          const existingOrderIndex = receipt.workOrders.findIndex(
            (order) => order.asset?.kind === 'skill' && order.asset.id === candidate.skillId,
          );
          let workOrderId: string;
          if (existingOrderIndex >= 0) {
            const existingOrder = receipt.workOrders[existingOrderIndex];
            const mergedReviewIds = [...new Set([...existingOrder.evidence.reviewIds, ...contributingReviewIds])].slice(0, 10);
            const mergedIssues = existingOrder.evidence.structuralIssueKeys.includes(`script_repair:${drafted.targetScript}`)
              ? existingOrder.evidence.structuralIssueKeys
              : [...existingOrder.evidence.structuralIssueKeys, `script_repair:${drafted.targetScript}`];
            receipt.workOrders[existingOrderIndex] = {
              ...existingOrder,
              conclusion: 'modify',
              reason: drafted.summary,
              proposalId,
              evidence: {
                ...existingOrder.evidence,
                reviewIds: mergedReviewIds,
                structuralIssueKeys: mergedIssues,
              },
            };
            workOrderId = existingOrder.id;
          } else {
            const woHash = createHash('sha256')
              .update([runId, 'skill', candidate.skillId, drafted.targetScript].join('\u0000'))
              .digest('hex')
              .slice(0, 16);
            const newOrder: CognitionWorkOrder = {
              id: `cwo-${woHash}`,
              asset: { kind: 'skill', id: candidate.skillId, title: drafted.targetTitle },
              conclusion: 'modify',
              reason: drafted.summary,
              evidence: {
                conversationIds: [],
                reviewIds: contributingReviewIds,
                usageReceiptIds: [],
                structuralIssueKeys: [`script_repair:${drafted.targetScript}`],
              },
              proposalId,
              at: startedAt,
            };
            receipt.workOrders.push(newOrder);
            workOrderId = newOrder.id;
          }

          const proposal: CognitionProposal = {
            id: proposalId,
            workOrderId,
            action: 'modify',
            target: { kind: 'skill', id: candidate.skillId, title: drafted.targetTitle },
            skillPatches: drafted.patches,
            skillVerification: drafted.verification,
            ...(drafted.forkSource ? { skillForkSource: drafted.forkSource } : {}),
            skillErrorFingerprint: drafted.errorFingerprint,
            summary: drafted.summary,
            evidence: {
              conversationIds: [],
              reviewIds: contributingReviewIds,
              usageReceiptIds: [],
              structuralIssueKeys: [`script_repair:${drafted.targetScript}`],
            },
            evidenceDetails,
            evidenceLabels: [
              ...contributingReviewIds.map((id) => `review:${id}`),
              'evidence:hard',
              'script_repair:verified',
              contributingReviewIds.length >= 2
                ? `script_repair:cross_task:${contributingReviewIds.length}`
                : 'script_repair:catchup',
            ],
            ...(primaryEnv.botId ? { sourceBotId: primaryEnv.botId } : {}),
            ...(primaryEnv.spaceId ? { sourceSpaceId: primaryEnv.spaceId } : {}),
            sourceEnvelopeId: primaryEnv.id,
            sourceTriggerKind: primaryEnv.triggerKind,
            evidenceGrade: 'hard',
            status: 'pending_review',
            createdAt: startedAt,
          };

          await writeCognitionScanProposal(userId, proposal);
          receipt.proposals.push(proposal);
          known.set(proposal.id, proposal);
          receipt.counts = countsFor(receipt);
          await writeCognitionScanRun(userId, receipt);
          await writeCognitionScanRuntime(userId, runtime({
            phase: 'judging',
            total: Math.max(plan.workOrders.length, receipt.workOrders.length),
            done: receipt.workOrders.length,
            currentAssetId: candidate.skillId,
          }));
        } catch (error) {
          if (signal.aborted || (error as Error).name === 'AbortError') break;
          log.warn('cognition scan script repair failed', {
            userId,
            runId,
            skillId: candidate.skillId,
            targetScript: candidate.primaryScript,
            error: (error as Error).message,
          });
        }
      }
    }
    const hasIncrementalSkipped = Boolean(state.lastConversationAt) && conversations.skipped > 0;
    if (signal.aborted) {
      receipt.status = 'cancelled';
      receipt.reason = 'cancelled';
    }
    if (receipt.status !== 'cancelled') {
      // 模型失败、读会话错误、或因预算上限未覆盖全部新会话时，标记 partial。
      // 首次全量回填（无历史水位线）的 60 条上限属于有界冷启动，不永久阻断水位线。
      receipt.status = (conversations.errors.length || hadModelFailure || hasIncrementalSkipped || truncatedCreates)
        ? 'partial'
        : 'completed';
    }
    receipt.counts = countsFor(receipt);
    receipt.reason ||= receipt.status === 'partial'
      ? (hadModelFailure ? 'semantic_model_failed' : conversations.errors.length ? 'conversation_source_degraded' : 'scan_budget_truncated')
      : undefined;

    if (receipt.status === 'completed') {
      state = {
        schemaVersion: 1,
        ownerId: userId,
        id: 'state',
        lastSuccessfulRunAt: new Date().toISOString(),
        lastRunId: runId,
        // A wall-clock watermark means messages arriving during this scan are
        // picked up next time rather than silently skipped.
        lastConversationAt: startedAt,
      };
      await writeCognitionScanState(userId, state);
    } else if (hasIncrementalSkipped && !hadModelFailure && !conversations.errors.length && !truncatedCreates && !signal.aborted) {
      // 增量回补超出单次会话上限且本批已全部干净扫完：按升序批次末尾推进水位线并清空进度缓存。
      let batchMaxMs = -Infinity;
      for (const conversation of conversations.conversations) {
        const ms = Date.parse(conversation.updatedAt);
        if (Number.isFinite(ms) && ms > batchMaxMs) batchMaxMs = ms;
      }
      const prevMs = state.lastConversationAt ? Date.parse(state.lastConversationAt) : Number.NaN;
      const nextWatermark = Number.isFinite(batchMaxMs)
        && (!Number.isFinite(prevMs) || batchMaxMs > prevMs)
        ? new Date(batchMaxMs).toISOString()
        : state.lastConversationAt;
      state = {
        schemaVersion: 1,
        ownerId: userId,
        id: 'state',
        ...(state.lastSuccessfulRunAt ? { lastSuccessfulRunAt: state.lastSuccessfulRunAt } : {}),
        ...(state.lastRunId ? { lastRunId: state.lastRunId } : {}),
        ...(nextWatermark ? { lastConversationAt: nextWatermark } : {}),
      };
      await writeCognitionScanState(userId, state);
    } else if (scannedCreateChanged || failedCreateChanged) {
      // 预算截断或中途失败时持久化本轮已检查会话及有界重试计数，确保下轮推进且异常会话不会永久阻塞水位线。
      const scannedEntries = Object.entries(scannedCreateConversations).slice(-200);
      const failedEntries = Object.entries(failedCreateConversations).slice(-200);
      const nextState: CognitionScanState = {
        ...state,
        ...(scannedEntries.length ? { scannedCreateConversations: Object.fromEntries(scannedEntries) } : {}),
        ...(failedEntries.length ? { failedCreateConversations: Object.fromEntries(failedEntries) } : {}),
      };
      if (!scannedEntries.length) delete nextState.scannedCreateConversations;
      if (!failedEntries.length) delete nextState.failedCreateConversations;
      state = nextState;
      await writeCognitionScanState(userId, state);
    }
    return receipt;
  } catch (error) {
    receipt.status = signal.aborted ? 'cancelled' : 'failed';
    receipt.reason = signal.aborted ? 'cancelled' : 'scan_failed';
    receipt.errors.push((error as Error).message);
    log.warn('cognition scan failed', { userId, runId, error: (error as Error).message });
    return receipt;
  } finally {
    const finishedAt = new Date().toISOString();
    receipt.finishedAt = finishedAt;
    receipt.counts = countsFor(receipt);
    await writeCognitionScanRun(userId, receipt).catch(() => undefined);
    await writeCognitionScanLastRun(userId, receipt).catch(() => undefined);
    await writeCognitionScanRuntime(userId, {
      ...emptyRuntime(userId),
      runId,
      trigger,
      startedAt,
      finishedAt,
      total: receipt.counts.workOrders,
      done: receipt.workOrders.length,
      updatedAt: finishedAt,
    }).catch(() => undefined);
    if (activeScan?.runId === runId) activeScan = null;
  }
}

export async function readCognitionScanStatus(userId: string): Promise<CognitionScanStatus> {
  if (!safeId(userId)) throw new Error('invalid cognition scan user');
  const [state, runtime, lastRunRecord, ledger] = await Promise.all([
    readCognitionScanState(userId).catch(() => null),
    readCognitionScanRuntime(userId).catch(() => null),
    readCognitionScanLastRun(userId).catch(() => null),
    listCognitionScanProposals(userId).catch((): CognitionProposal[] => []),
  ]);
  const base = state || emptyState(userId);
  const byId = new Map<string, CognitionProposal>();
  for (const proposal of ledger) byId.set(proposal.id, proposal);
  const lastRun = lastRunRecord
    ? { ...lastRunRecord, proposals: lastRunRecord.proposals.map((proposal) => byId.get(proposal.id) || proposal) }
    : null;
  let runtimeView = runtime || emptyRuntime(userId);
  if (runtimeView.running
    && !(activeScan && activeScan.userId === userId && activeScan.runId === runtimeView.runId)) {
    runtimeView = { ...runtimeView, running: false };
  }
  return {
    state: base,
    runtime: runtimeView,
    lastRun,
  };
}
