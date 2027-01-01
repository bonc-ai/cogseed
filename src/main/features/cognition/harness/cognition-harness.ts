/**
 * Unified Cognition Harness lifecycle layer (`beforeTurn` / `inLoop` / `afterTurn`).
 *
 * Centralizes knowledge assembly across BOTH homes (L1 standing `ONTOLOGY.md` rules,
 * conditional rule catalog, L1.5 on-demand rule pointers, cross-home `[[skill:]]`
 * pointers, and knowledge pointers), L2 tool read receipts, and after-turn honest
 * citation reconciliation so `bus.ts`, subagents, and background loops share one
 * deterministic, Markdown-first contract.
 */
import { createLogger } from '../../../logger';
import { safeId } from '../../../storage';
import { maskId } from '../../../util/log-redact';
import { userOntologyDir } from '../../../paths';
import { createReadInputProof } from '../../../util/read-input-proof';
import {
  renderStandingOntologyPromptBlock,
  selectStandingOntologyRecords,
  type StandingOntologyItem,
} from '../ontology-md/standing';
import {
  renderRulePointerLines,
  selectApplicableRulePointersWithSemantic,
  type RulePointer,
} from '../ontology-md/rule-pointers';
import {
  listOntologyQueryReadReceipts,
  recordOntologyQueryReadReceipt,
  type OntologyQueryReadRef,
} from '../ontology-shared/query-receipt';
import { listOntologiesMd, ontologyMdFile, readOntologyMd } from '../ontology-md/store';
import { ensureOntologyMdMigrated } from '../ontology-md/migrate';
import { ontologyMdVisibleToTask } from '../ontology-md/standing';
import { readOntologyMdRecord } from '../ontology-md/query';
import { composeAssetContextBlock, formatKnowledgePointerLines, type KnowledgePointerCitation } from './context-block';
import type { RecallPromptCitation } from '../asset-read-filter';
import type { RecallMessageCitation } from '../../group_chat/visibility';
import {
  collectLinkedSkillPointers,
  renderLinkedSkillPointerBlock,
  resolveInstalledSkillMeta,
  type HarnessSkillPointer,
} from './skill-bridge';
import { classifySkillEvolutionPolicy, type SkillEvolutionPolicy } from './skill-policy';
import { extractInvokedSkillIdFromToolCall, type CognitionToolObservation } from './tool-wrapper';

const log = createLogger('cognition.harness');

export interface CognitionBeforeTurnInput {
  userId: string;
  cid: string;
  fromUser: boolean;
  turnText: string;
  agentId?: string;
  resolvedWorkspaceId?: string | null;
  taskGoal?: string;
  ledgerResumeText?: string;
  projectId?: string;
  workspaceId?: string;
  recallCitations?: readonly RecallPromptCitation[];
  recallProfileBlock?: string;
  injectedAssetIds?: readonly string[];
  markdownOnly?: boolean;
  disabledSkillIds?: ReadonlySet<string>;
  allowedSkillIds?: ReadonlySet<string>;
  skillCatalogChars?: number;
  /** Turn/task run id under which L1 standing exposure is receipted so cited markers become usage receipts. */
  receiptRunId?: string;
}

export interface CognitionBeforeTurnBudget {
  standingChars: number;
  pointerChars: number;
  linkedSkillChars: number;
  skillCatalogChars: number;
  totalChars: number;
}

export interface CognitionBeforeTurnDiagnostics {
  visibleScope: {
    workspaceId?: string;
    projectId?: string;
    agentId?: string;
  };
  visibleOntologyIds: string[];
  injectedStandingVersions: Array<{ ontologyId: string; recordId: string; version: number }>;
  catalogRecordIds: string[];
  pointerRecordIds: string[];
  semanticPointerRecordIds: string[];
}

export interface CognitionBeforeTurnResult {
  standingItems: StandingOntologyItem[];
  standingBlock: string;
  rulePointerBlock: string;
  semanticRulePointerBlock: string;
  promptAppend: string;
  rulePointers: RulePointer[];
  pointerCount: number;
  semanticPointerCount: number;
  assertCurrent(): void;
  catalogCount: number;
  linkedSkillPointers: HarnessSkillPointer[];
  linkedSkillBlock: string;
  budget: CognitionBeforeTurnBudget;
  diagnostics: CognitionBeforeTurnDiagnostics;
}

/**
 * Before-Turn Harness hook: assembles L1 standing ontology rules and conditional rule catalog
 * (from `ONTOLOGY.md`), L1.5 on-demand rule pointers (deduplicated against L1), cross-home
 * `[[skill:]]` pointers, and knowledge pointers without blocking first-token generation.
 */
export async function prepareCognitionBeforeTurn(
  input: CognitionBeforeTurnInput,
): Promise<CognitionBeforeTurnResult> {
  let standingItems: StandingOntologyItem[] = [];
  let standingBlock = '';
  let rulePointerBlock = '';
  let rulePointers: RulePointer[] = [];
  let semanticRulePointerBlock = '';
  let pointerCount = 0;
  let semanticPointerCount = 0;
  const proof = createReadInputProof();
  let catalogCount = 0;
  let catalogRecordIds: string[] = [];
  const visibleVersions = new Map<string, number>();
  let semanticPointerRecordIds: string[] = [];
  let linkedSkillPointers: HarnessSkillPointer[] = [];
  let linkedSkillBlock = '';

  const scope = {
    ...(input.agentId ? { agentId: input.agentId } : {}),
    ...(input.resolvedWorkspaceId !== undefined ? { resolvedWorkspaceId: input.resolvedWorkspaceId } : {}),
    ...(input.projectId ? { projectId: input.projectId } : {}),
    ...(input.workspaceId ? { workspaceId: input.workspaceId } : {}),
  };

  if (input.fromUser) {
    // Ensure legacy cognition-store.json is migrated into ONTOLOGY.md on first turn
    // (O(1) in-memory cache hit thereafter) so upgraded users get historical recall
    // immediately even before opening the Ontology UI tab.
    await ensureOntologyMdMigrated(input.userId).catch((error) => {
      log.warn('harness ontology-md migration failed', {
        cid: maskId(input.cid),
        error: error instanceof Error ? error.message : String(error),
      });
    });
    proof.directory(userOntologyDir(input.userId));
    for (const doc of listOntologiesMd(input.userId)) {
      if (ontologyMdVisibleToTask(doc, scope)) {
        proof.file(ontologyMdFile(input.userId, doc.id));
        visibleVersions.set(doc.id, doc.version);
      }
    }
    const blockedRules = scope.agentId && visibleVersions.size
      ? await (await import('../../personal_bot_rules')).excludedPersonalBotRuleIds(input.userId, scope, visibleVersions, proof)
      : new Set<string>();
    const excluded = new Set([...blockedRules, ...(input.injectedAssetIds ?? [])]);
    try {
      const standing = selectStandingOntologyRecords(input.userId, scope, { excludeRecordIds: excluded });
      standingItems = standing.items;
      // Preserve conditional catalog emitted by `selectStandingOntologyMd` instead of re-rendering `items` alone.
      standingBlock = standing.promptBlock || renderStandingOntologyPromptBlock(standing.items);
      if ('catalog' in standing && Array.isArray((standing as { catalog?: unknown[] }).catalog)) {
        const entries = (standing as { catalog: Array<{ recordId?: unknown }> }).catalog;
        catalogCount = entries.length;
        catalogRecordIds = entries
          .map((entry) => (typeof entry.recordId === 'string' ? entry.recordId : ''))
          .filter(Boolean);
      }
    } catch (error) {
      log.warn('harness standing ontology injection failed', {
        cid: maskId(input.cid),
        error: error instanceof Error ? error.message : String(error),
      });
    }

    const standingRecordIds = new Set(standingItems.map(entry => entry.recordId));
    // L1 exposure receipt: injected general rules carry citation markers; receipting the exact
    // versions lets a later citation in the persisted answer become an honest usage receipt.
    if (input.receiptRunId && standingItems.length) {
      const refs: OntologyQueryReadRef[] = standingItems
        .filter((item) => /^md(?:-(?:rule|entity|concept))?:/.test(item.recordId))
        .slice(0, 150)
        .map((item) => ({
          moduleId: item.moduleId,
          recordId: item.recordId,
          recordVersion: Math.max(1, Math.trunc(item.version || 1)),
          kind: item.kind === 'assertion' ? 'assertion' : 'rule',
          sourceKind: 'user',
        }));
      if (refs.length) {
        proof.assertCurrent();
        await recordOntologyQueryReadReceipt(input.userId, input.receiptRunId, refs).catch((error) => {
          log.warn('harness standing exposure receipt failed', {
            cid: maskId(input.cid),
            error: error instanceof Error ? error.message : String(error),
          });
        });
      }
    }
    const rawTurn = String(input.turnText || '').trim();
    const extraParts = [input.taskGoal || '', input.ledgerResumeText || '']
      .map((part) => String(part).trim())
      .filter((part) => Boolean(part) && !rawTurn.includes(part));
    const combinedTurnText = [rawTurn, ...extraParts].filter(Boolean).join('\n');
    const matchedRuleIds: string[] = [];

    try {
      const selection = await selectApplicableRulePointersWithSemantic(input.userId, combinedTurnText, {
        ...scope, excludeRecordIds: excluded,
      });
      const filteredPointers = selection.pointers.filter((p) => !standingRecordIds.has(p.recordId));
      const filteredSemantic = selection.semanticPointers.filter((p) => !standingRecordIds.has(p.recordId));
      pointerCount = filteredPointers.length;
      rulePointers = filteredPointers;
      semanticPointerCount = filteredSemantic.length;
      semanticPointerRecordIds = filteredSemantic.map((p) => p.recordId);
      for (const p of filteredPointers) matchedRuleIds.push(p.recordId);
      for (const p of filteredSemantic) matchedRuleIds.push(p.recordId);
      rulePointerBlock = renderRulePointerLines({ pointers: filteredPointers });
      semanticRulePointerBlock = filteredSemantic.length
        ? renderRulePointerLines({ pointers: filteredSemantic })
        : '';
    } catch (error) {
      log.warn('harness rule pointer injection failed', {
        cid: maskId(input.cid),
        error: error instanceof Error ? error.message : String(error),
      });
    }

    try {
      linkedSkillPointers = collectLinkedSkillPointers(input.userId, {
        turnText: combinedTurnText,
        scope,
        matchedRuleIds,
        excludeRecordIds: blockedRules,
        disabledSkillIds: input.disabledSkillIds,
        allowedSkillIds: input.allowedSkillIds,
        ...(input.agentId ? { agentId: input.agentId } : {}),
      });
      linkedSkillBlock = renderLinkedSkillPointerBlock(linkedSkillPointers);
    } catch (error) {
      log.warn('harness linked skill pointer resolution failed', {
        cid: maskId(input.cid),
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  let promptAppend = '';
  try {
    const knowledgePointers = input.recallCitations?.length
      ? formatKnowledgePointerLines(input.recallCitations, 12)
      : '';
    promptAppend = composeAssetContextBlock({
      ...(standingBlock ? { standingOntology: standingBlock } : {}),
      ...(knowledgePointers ? { pointers: knowledgePointers } : {}),
      ...(rulePointerBlock ? { rulePointers: rulePointerBlock } : {}),
      ...(semanticRulePointerBlock ? { semanticRulePointers: semanticRulePointerBlock } : {}),
      ...(linkedSkillBlock ? { linkedSkills: linkedSkillBlock } : {}),
      ...(input.recallProfileBlock ? { profile: input.recallProfileBlock } : {}),
    });
  } catch (error) {
    log.warn('harness asset context compose failed; falling back to concatenation', {
      cid: maskId(input.cid),
      error: error instanceof Error ? error.message : String(error),
    });
    promptAppend = [standingBlock, input.recallProfileBlock || '', rulePointerBlock, semanticRulePointerBlock, linkedSkillBlock]
      .filter(Boolean)
      .join('\n\n');
  }

  const skillCatalogChars = Math.max(0, Math.trunc(input.skillCatalogChars ?? 0));
  const budget: CognitionBeforeTurnBudget = {
    standingChars: standingBlock.length,
    pointerChars: rulePointerBlock.length + semanticRulePointerBlock.length,
    linkedSkillChars: linkedSkillBlock.length,
    skillCatalogChars,
    totalChars: promptAppend.length + skillCatalogChars,
  };

  proof.assertCurrent();
  return {
    standingItems,
    standingBlock,
    rulePointerBlock,
    semanticRulePointerBlock,
    promptAppend,
    rulePointers,
    pointerCount,
    semanticPointerCount,
    assertCurrent: proof.assertCurrent,
    catalogCount,
    linkedSkillPointers,
    linkedSkillBlock,
    budget,
    diagnostics: {
      visibleScope: {
        ...(input.workspaceId ? { workspaceId: input.workspaceId } : {}),
        ...(input.projectId ? { projectId: input.projectId } : {}),
        ...(input.agentId ? { agentId: input.agentId } : {}),
      },
      visibleOntologyIds: [...visibleVersions.keys()],
      injectedStandingVersions: standingItems.map((item) => ({
        ontologyId: item.moduleId,
        recordId: item.recordId,
        version: Math.max(1, Math.trunc(item.version || 1)),
      })),
      catalogRecordIds,
      pointerRecordIds: rulePointers.map((pointer) => pointer.recordId),
      semanticPointerRecordIds,
    },
  };
}

/**
 * In-Loop Harness hook: records honest L2 read receipts whenever `cognition_ontology_query`
 * returns live `ONTOLOGY.md` rules, entities, or document excerpts.
 */
export async function recordOntologyMdReadReceipt(
  userId: string,
  runId: string | undefined,
  refs: readonly OntologyQueryReadRef[],
  executionId?: string,
): Promise<{ id?: string; status: 'recorded' | 'no_turn_id' | 'no_result_refs' | 'unavailable' }> {
  if (!runId) return { status: 'no_turn_id' };
  if (!refs.length) return { status: 'no_result_refs' };
  try {
    const receipt = await recordOntologyQueryReadReceipt(userId, runId, [...refs], executionId);
    return receipt ? { id: receipt.id, status: 'recorded' } : { status: 'no_result_refs' };
  } catch (error) {
    log.warn('harness ontology-md read receipt failed', {
      userId: maskId(userId),
      runId: maskId(runId),
      error: error instanceof Error ? error.message : String(error),
    });
    return { status: 'unavailable' };
  }
}

export type PersistedHarnessCitation = RecallMessageCitation;

export interface CognitionAfterTurnInput {
  userId: string;
  cid: string;
  turnId: string;
  agentId?: string;
  resolvedWorkspaceId?: string | null;
  projectId?: string;
  workspaceId?: string;
  markdownOnly?: boolean;
  activeKstarTaskId?: string;
  turnSuccess: boolean;
  isCommander: boolean;
  includeSubagentCitations?: boolean;
  standingItems: readonly Pick<StandingOntologyItem, 'recordId' | 'moduleId' | 'kind' | 'title' | 'version'>[];
  existingCitationIds: readonly string[];
  invokedSkillIds?: readonly string[];
}

export interface CognitionAfterTurnResult {
  addedCitations: PersistedHarnessCitation[];
  l2ReadRecordIds: string[];
  invokedSkillCitationIds: string[];
  invokedSkillPolicies: SkillEvolutionPolicy[];
}

function resolveMdCitationRef(
  userId: string,
  recordId: string,
): { title: string; kind: 'rule' | 'assertion'; version: number } | null {
  const m = /^md-(rule|entity|concept):([^:]+):(.+)$/.exec(recordId);
  if (m) {
    const [, kindRaw, ontId, label] = m;
    if (!safeId(ontId)) return null;
    const doc = readOntologyMd(userId, ontId);
    if (!doc || doc.parsed.meta.status !== 'active' || doc.parsed.meta.access !== 'task') return null;
    let resolvedTitle = label;
    if (kindRaw === 'rule') {
      const hit = doc.parsed.rules.find((r) => (r.anchorId && r.anchorId === label) || r.title.trim() === label);
      if (hit) resolvedTitle = hit.title;
    } else if (kindRaw === 'entity') {
      const hit = doc.parsed.entities.find((e) => (e.anchorId && e.anchorId === label) || e.name.trim() === label);
      if (hit) resolvedTitle = hit.name;
    } else if (kindRaw === 'concept') {
      const hit = doc.parsed.concepts.find((c) => (c.anchorId && c.anchorId === label) || c.name.trim() === label);
      if (hit) resolvedTitle = hit.name;
    }
    return {
      title: resolvedTitle,
      kind: kindRaw === 'rule' ? 'rule' : 'assertion',
      version: doc.parsed.meta.version,
    };
  }
  if (recordId.startsWith('md:')) {
    const ontId = recordId.slice(3);
    if (!safeId(ontId)) return null;
    const doc = readOntologyMd(userId, ontId);
    if (!doc || doc.parsed.meta.status !== 'active' || doc.parsed.meta.access !== 'task') return null;
    return { title: doc.parsed.meta.title, kind: 'assertion', version: doc.parsed.meta.version };
  }
  return null;
}

/**
 * After-Turn Harness hook: reconciles honest L1 standing citations, L2 `cognition_ontology_query`
 * read citations across BOTH `ONTOLOGY.md` and legacy records, AND genuinely invoked skills.
 */
export async function finalizeCognitionAfterTurn(
  input: CognitionAfterTurnInput,
): Promise<CognitionAfterTurnResult> {
  const addedCitations: PersistedHarnessCitation[] = [];
  const l2ReadRecordIds: string[] = [];
  const invokedSkillCitationIds: string[] = [];
  const invokedSkillPolicies: SkillEvolutionPolicy[] = [];
  if (!input.turnSuccess || (!input.isCommander && !input.includeSubagentCitations)) {
    return { addedCitations, l2ReadRecordIds, invokedSkillCitationIds, invokedSkillPolicies };
  }

  const seenKeys = new Set(input.existingCitationIds.filter(Boolean));
  const standingIdSet = new Set(input.standingItems.map((item) => item.recordId));
  const turnTag = input.turnId.replace(/[^A-Za-z0-9_-]/g, '').slice(-24) || 'turn';

  for (const standing of input.standingItems) {
    if (seenKeys.has(standing.recordId)) continue;
    seenKeys.add(standing.recordId);
    addedCitations.push({
      asset_id: standing.recordId,
      record_id: standing.recordId,
      title: standing.title,
      type: standing.kind === 'rule' ? 'rule' : 'fact',
      version: String(standing.version),
      scope: 'standing',
      projection_id: `standing-${turnTag}`,
      match_method: 'standing_preference',
      home: 'ontology',
      home_label: standing.kind === 'rule' ? '本体·规则' : '本体·陈述',
      home_kind: standing.kind,
      home_id: standing.recordId,
      home_title: standing.title,
    });
  }

  for (const rawSkillId of input.invokedSkillIds || []) {
    const trimmed = String(rawSkillId || '').trim();
    if (!trimmed) continue;
    const strippedColon = trimmed.replace(/^skill:/i, '');
    if (!strippedColon || !safeId(strippedColon)) continue;
    const meta = resolveInstalledSkillMeta(input.userId, strippedColon, ...(input.agentId ? [{ agentId: input.agentId }] : []));
    const skillId = meta?.skillId
      ?? (/^skill-/i.test(strippedColon) && strippedColon.length > 6 ? strippedColon.slice(6) : strippedColon);
    if (!skillId || !safeId(skillId)) continue;
    invokedSkillPolicies.push(
      classifySkillEvolutionPolicy(input.userId, skillId, ...(input.agentId ? [{ agentId: input.agentId }] : [])),
    );
    const assetKey = `skill-${skillId}`;
    if (seenKeys.has(skillId) || seenKeys.has(assetKey)) continue;
    seenKeys.add(skillId);
    seenKeys.add(assetKey);
    const title = meta?.title || skillId;
    addedCitations.push({
      asset_id: assetKey,
      record_id: assetKey,
      title,
      type: 'skill_method',
      version: meta?.version || '1',
      scope: 'skill_invoked',
      projection_id: `skill-invoked-${turnTag}`,
      match_method: 'skill_invoked',
      home: 'skill',
      home_label: '认知技能',
      home_kind: 'bundle',
      home_id: skillId,
      home_title: title,
    });
    invokedSkillCitationIds.push(skillId);
  }

  try {
    const queryKeys = [
      input.turnId,
      ...(input.activeKstarTaskId && input.activeKstarTaskId !== input.turnId ? [input.activeKstarTaskId] : []),
    ];
    const receiptLists = await Promise.all(
      queryKeys.map((key) => listOntologyQueryReadReceipts(input.userId, key).catch(() => [])),
    );
    const readReceipts = receiptLists.flat();
    if (readReceipts.length) {
      for (const rec of readReceipts) {
        for (const ref of rec.recordRefs) {
          if (ref.kind !== 'rule' && ref.kind !== 'assertion' && ref.kind !== 'entity' && ref.kind !== 'definition' && ref.kind !== 'module') continue;
          // L1 exposure receipts are "seen", not an L2 on-demand read; keep the trace honest.
          if (standingIdSet.has(ref.recordId)) continue;

          const mdRecord = readOntologyMdRecord(input.userId, ref.recordId, {
            context: {
              ...(input.agentId ? { agentId: input.agentId } : {}),
              ...(input.resolvedWorkspaceId !== undefined ? { resolvedWorkspaceId: input.resolvedWorkspaceId } : {}),
              ...(input.workspaceId ? { workspaceId: input.workspaceId } : {}),
              ...(input.projectId ? { projectId: input.projectId } : {}),
            },
          });
          const mdHit = (!mdRecord || mdRecord.accessible === false) ? null : resolveMdCitationRef(input.userId, ref.recordId);
          if (mdHit) {
            if (!l2ReadRecordIds.includes(ref.recordId)) l2ReadRecordIds.push(ref.recordId);
            if (seenKeys.has(ref.recordId)) continue;
            seenKeys.add(ref.recordId);
            addedCitations.push({
              asset_id: ref.recordId,
              record_id: ref.recordId,
              title: mdHit.title,
              type: mdHit.kind === 'rule' ? 'rule' : 'fact',
              version: String(ref.recordVersion || mdHit.version || 1),
              scope: 'ontology_query',
              projection_id: `ont-read-${turnTag}`,
              match_method: 'ontology',
              home: 'ontology',
              home_label: mdHit.kind === 'rule' ? '本体·规则' : '本体·陈述',
              home_kind: mdHit.kind,
              home_id: ref.recordId,
              home_title: mdHit.title,
            });
          }
        }
      }
    }
  } catch (error) {
    log.warn('harness after-turn citation reconciliation failed', {
      cid: maskId(input.cid),
      error: error instanceof Error ? error.message : String(error),
    });
  }

  return { addedCitations, l2ReadRecordIds, invokedSkillCitationIds, invokedSkillPolicies };
}

export interface CognitionHarnessTerminalCheckInput {
  executedToolCalls?: number;
  finalText?: string;
}

export interface CognitionHarnessTerminalVerdict {
  accepted: boolean;
  reason: string;
}

export interface CognitionHarnessSessionConfig {
  userId: string;
  cid: string;
  turnId: string;
  agentId?: string;
  isCommander: boolean;
  includeSubagentCitations?: boolean;
  onBeforeTool?: (call: { toolName: string; input: Record<string, unknown> }) => Promise<void> | void;
  onCheckTerminal?: (input: CognitionHarnessTerminalCheckInput) => Promise<CognitionHarnessTerminalVerdict> | CognitionHarnessTerminalVerdict;
}

/**
 * Unified 5-hook Cognition Harness lifecycle contract shared across Commander,
 * subagents, and runtime worker sessions.
 */
export function createCognitionHarnessSession(config: CognitionHarnessSessionConfig) {
  const observations: CognitionToolObservation[] = [];
  const invokedSkillIds: string[] = [];
  let standingItems: StandingOntologyItem[] = [];
  let activeKstarTaskId: string | undefined;
  let turnScope: { workspaceId?: string; resolvedWorkspaceId?: string | null; projectId?: string } = {};

  return {
    setActiveKstarTaskId(taskId: string | undefined): void {
      activeKstarTaskId = taskId;
    },
    getObservations(): readonly CognitionToolObservation[] {
      return observations;
    },
    getInvokedSkillIds(): readonly string[] {
      return invokedSkillIds;
    },
    async beforeTurn(input: Omit<CognitionBeforeTurnInput, 'userId' | 'cid' | 'receiptRunId' | 'agentId'>): Promise<CognitionBeforeTurnResult> {
      turnScope = {
        ...(input.workspaceId !== undefined ? { workspaceId: input.workspaceId } : {}),
        ...(input.resolvedWorkspaceId !== undefined ? { resolvedWorkspaceId: input.resolvedWorkspaceId } : {}),
        ...(input.projectId !== undefined ? { projectId: input.projectId } : {}),
      };
      const result = await prepareCognitionBeforeTurn({
        ...input,
        userId: config.userId,
        cid: config.cid,
        receiptRunId: config.turnId,
        ...(config.agentId ? { agentId: config.agentId } : {}),
      });
      standingItems = result.standingItems;
      return result;
    },
    async beforeTool(call: { toolName: string; input: Record<string, unknown> }): Promise<void> {
      if (config.onBeforeTool) {
        await config.onBeforeTool(call);
      }
    },
    afterTool(obs: CognitionToolObservation, input?: Record<string, unknown>): void {
      observations.push(obs);
      if (obs.ok) {
        const rawInvoked = extractInvokedSkillIdFromToolCall(obs.toolName, input)
          ?? (obs.home === 'skill' && (obs.action === 'execute' || obs.action === 'read') && obs.targetId ? obs.targetId : undefined);
        const invoked = rawInvoked ? String(rawInvoked).trim().replace(/^skill:/i, '') : undefined;
        if (invoked && safeId(invoked) && !invokedSkillIds.includes(invoked)) {
          invokedSkillIds.push(invoked);
        }
      }
    },
    async checkTerminal(input: CognitionHarnessTerminalCheckInput = {}): Promise<CognitionHarnessTerminalVerdict> {
      if (config.onCheckTerminal) {
        return config.onCheckTerminal(input);
      }
      return { accepted: true, reason: 'default_pass' };
    },
    async afterTurn(input: { turnSuccess: boolean; existingCitationIds?: readonly string[] }): Promise<CognitionAfterTurnResult> {
      return finalizeCognitionAfterTurn({
        userId: config.userId,
        cid: config.cid,
        turnId: config.turnId,
        ...(config.agentId ? { agentId: config.agentId } : {}),
        ...(turnScope.workspaceId !== undefined ? { workspaceId: turnScope.workspaceId } : {}),
        ...(turnScope.resolvedWorkspaceId !== undefined ? { resolvedWorkspaceId: turnScope.resolvedWorkspaceId } : {}),
        ...(turnScope.projectId !== undefined ? { projectId: turnScope.projectId } : {}),
        ...(activeKstarTaskId ? { activeKstarTaskId } : {}),
        turnSuccess: input.turnSuccess,
        isCommander: config.isCommander,
        includeSubagentCitations: config.includeSubagentCitations ?? !config.isCommander,
        standingItems,
        existingCitationIds: input.existingCitationIds ?? [],
        invokedSkillIds,
      });
    },
  };
}

export function resolveOntologyMdDeepLink(
  userId: string,
  rawId: string,
): { home: 'ontology'; id: string; moduleId: string; recordId: string } | null {
  const m = /^md-(?:rule|entity|concept):([^:]+):.+$/.exec(rawId);
  const ontId = m ? m[1] : rawId.startsWith('md:') ? rawId.slice(3) : '';
  if (!ontId || !safeId(ontId)) return null;
  const doc = readOntologyMd(userId, ontId);
  if (!doc) return null;
  return { home: 'ontology', id: rawId, moduleId: doc.id, recordId: rawId };
}

export function resolveCognitionHarnessDeepLink(
  userId: string,
  rawId: string,
): { home: 'ontology'; id: string; moduleId: string; recordId: string } | { home: 'skill'; id: string; skillId: string; recordId: string } | null {
  const mdLink = resolveOntologyMdDeepLink(userId, rawId);
  if (mdLink) return mdLink;
  const trimmed = String(rawId || '').trim();
  if (!trimmed) return null;
  const checkId = trimmed.replace(/^skill:/i, '');
  if (!checkId || !safeId(checkId)) return null;
  const meta = resolveInstalledSkillMeta(userId, trimmed, { allowAnyOwnerAgent: true });
  if (!meta) return null;
  return { home: 'skill', id: rawId, skillId: meta.skillId, recordId: rawId };
}
