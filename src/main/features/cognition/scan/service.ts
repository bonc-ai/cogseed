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
import { readOntologyMd } from '../ontology-md/store';
import { advanceSkillForkedFromVersionForUser } from '../../skills';
import { listRunTraces, summarizeRunTracesBySignal } from '../../kstar/run-trace-store';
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
          || (expectedVersion !== undefined && mdDoc.parsed.meta.version !== expectedVersion)) {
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
            advanceSkillForkedFromVersionForUser(userId, entry.ref.id, entry.upstreamUpdate.toVersion);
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
    let scannedCreateChanged = false;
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
          scannedCreateConversations[conversation.id] = conversation.updatedAt;
          scannedCreateChanged = true;
          consecutiveFailures = 0;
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
      const batchMax = conversations.conversations
        .map((conversation) => conversation.updatedAt)
        .filter((at) => Number.isFinite(Date.parse(at)))
        .sort()
        .pop();
      const nextWatermark = batchMax && (!state.lastConversationAt || batchMax > state.lastConversationAt)
        ? batchMax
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
    } else if (scannedCreateChanged) {
      // 预算截断或中途失败时持久化本轮已成功检查过的会话时间戳，确保下轮直接覆盖剩余会话而非重复扫前 N 条。
      const entries = Object.entries(scannedCreateConversations).slice(-200);
      state = {
        ...state,
        scannedCreateConversations: Object.fromEntries(entries),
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
