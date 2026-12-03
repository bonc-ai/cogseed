import { randomBytes } from 'node:crypto';

import { createLogger } from '../../../logger';
import { safeId } from '../../../storage';
import { readRecallCaptureSettings } from '../../recall/capture-settings';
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
import { readOntologyDocument } from '../ontology/service';
import { validateOntologyPatch } from './patch-guard';
import { advanceSkillForkedFromVersionForUser } from '../../skills';
import { judgeCognitionAsset, extractKnowledgeFromConversation, selectSemanticCreateOrders, selectSemanticOrders } from './semantic';
import type {
  CognitionAssetRef,
  CognitionProposal,
  CognitionScanOptions,
  CognitionScanReceipt,
  CognitionScanRuntime,
  CognitionScanState,
  CognitionScanStatus,
  CognitionScanTrigger,
} from './types';
import { buildCognitionWorkOrders } from './work-orders';

const log = createLogger('cognition.scan');
const MAX_CONVERSATIONS = 60;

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
    if (!settings || !settings.enabled) {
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
      if (!proposal.target && proposal.action === 'create' && proposal.evidence.conversationIds.length) {
        for (const conversationId of proposal.evidence.conversationIds) {
          const order = plan.workOrders.find((row) => !row.asset
            && row.evidence.conversationIds.includes(conversationId));
          if (!order) continue;
          if (proposal.status === 'pending_review') {
            order.conclusion = 'create';
            order.reason = proposal.summary;
            order.proposalId = proposal.id;
          } else if (order.conclusion === 'no_change') {
            order.reason = `proposal_${proposal.status}`;
          }
          semanticConversationsWithProposal.add(conversationId);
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
        if (proposal.action === 'modify' && proposal.target.kind === 'ontology' && proposal.patch) {
          const record = readOntologyDocument(userId).records[proposal.target.id];
          if (record && validateOntologyPatch(record, proposal.patch).ok === false) {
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
        }
        // A still-open proposal is durable work, not a reason to spend model again.
        if (order.conclusion === 'no_change') {
          order.conclusion = proposal.action;
          order.reason = proposal.summary;
          order.proposalId = proposal.id;
        }
        semanticAssetsWithProposal.add(key);
      } else {
        semanticAssetsWithProposal.add(key);
        if (order.conclusion === 'no_change') order.reason = `proposal_${proposal.status}`;
      }
    }
    const semanticLimit = Number.isSafeInteger(options.maxSemanticAssets) && (options.maxSemanticAssets as number) >= 0
      ? options.maxSemanticAssets as number : 5;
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
      const selected = selectSemanticOrders(plan.workOrders, semanticLimit)
        .filter((order) => !order.asset || !semanticAssetsWithProposal.has(`${order.asset.kind}:${order.asset.id}`));
      let consecutiveFailures = 0;
      for (const order of selected) {
        if (signal.aborted) break;
        const entry = order.asset ? entries.get(`${order.asset.kind}:${order.asset.id}`) : undefined;
        if (!entry) continue;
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
            advanceSkillForkedFromVersionForUser(userId, entry.ref.id, entry.upstreamUpdate.toVersion);
          }
          consecutiveFailures = 0;
        } catch (error) {
          consecutiveFailures += 1;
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
    if (options.runModel && createLimit > 0 && !signal.aborted) {
      const conversationsById = new Map(conversations.conversations.map((conversation) => [conversation.id, conversation]));
      const selected = selectSemanticCreateOrders(plan.workOrders, createLimit)
        .filter((order) => order.evidence.conversationIds
          .some((id) => !semanticConversationsWithProposal.has(id)));
      let consecutiveFailures = 0;
      for (const order of selected) {
        if (signal.aborted) break;
        const conversation = order.evidence.conversationIds
          .map((id) => conversationsById.get(id))
          .find((row): row is NonNullable<typeof row> => Boolean(row));
        if (!conversation) continue;
        try {
          const outcome = await extractKnowledgeFromConversation({
            userId,
            order,
            conversation,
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
          consecutiveFailures = 0;
        } catch (error) {
          consecutiveFailures += 1;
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
    if (signal.aborted) {
      receipt.status = 'cancelled';
      receipt.reason = 'cancelled';
    }
    if (receipt.status !== 'cancelled') {
      receipt.status = conversations.errors.length ? 'partial' : 'completed';
    }
    receipt.counts = countsFor(receipt);
    receipt.reason ||= receipt.status === 'partial' ? 'conversation_source_degraded' : undefined;

    if (receipt.status === 'completed') {
      state = {
        ...state,
        lastSuccessfulRunAt: new Date().toISOString(),
        lastRunId: runId,
        // A wall-clock watermark means messages arriving during this scan are
        // picked up next time rather than silently skipped.
        lastConversationAt: startedAt,
      };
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
  return {
    state: base,
    runtime: runtime || emptyRuntime(userId),
    lastRun,
  };
}
