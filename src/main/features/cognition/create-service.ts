/** Explicit conversational creation for SKILL targets via candidate confirmation
 *  and the skill formation writer. Legacy 6-table ontology/cognition/joint targets
 *  are retired; ONTOLOGY.md creation goes through `editOntologyMdInLoop`. */
import { z } from 'zod';
import { cognitionMessageSourceRef } from '../recall/source-locator';
import { t } from '../../i18n';
import { withCognitionCommitLifetime } from '../cognition_kernel/store';
import { withCognitionTransition } from '../cognition_bridge';
import { getConversation } from '../chats';
import { normalizeAbilityAssetScopePolicy, resolveScopeForAsset, type RecallAbilityAssetScopePolicy } from '../recall/scope-policy';
import { requireContentCategory, type CognitionContentCategory } from '../recall/content-category';
import { normalizeCognitionSourceRefsForWrite } from '../recall/source-service';
import { cognitionMessageSourceId } from '../recall/source-catalog';
import {
  candidateIdForCaptureKey,
  readRecallCandidate,
  type RecallCandidateRecord,
  type SaveRecallCandidateInput,
} from '../recall/candidate-service';
import { readRecallJsonRecord } from '../recall/store';
import { submitCognitionCandidate } from './candidate-submission';
import { readReviewDecision, writeReviewDecision } from './review-decision';
import { OntologyError } from './ontology-primitives';
import type { CognitionEditHost, CognitionEditResult } from './edit-service';
import { assertCognitionManagementActive } from './management-confirmation';
import {
  humanInstructionContractHash,
  humanInstructionDigest,
  humanInstructionProvenanceSchema,
  readHumanInstructionSource,
  verifyHumanInstructionCandidate,
  withHumanInstructionCreation,
  type HumanInstructionProvenance,
} from './human-instruction-provenance';
import { assertNotForbiddenToPersist } from '../../util/cognition-sensitivity';

export interface CognitionCreateInput {
  target: 'cognition' | 'ontology' | 'joint' | 'skill';
  cognition?: {
    title: string;
    statement: string;
    value: string;
    contentCategory?: CognitionContentCategory;
    scope: string;
    scopePolicy?: RecallAbilityAssetScopePolicy;
    applicableWhen?: string[];
    forbiddenWhen?: string[];
  };
  explanation?: {
    title: string;
    description: string;
    value: string;
    scope: string;
    scopePolicy?: RecallAbilityAssetScopePolicy;
  };
  ontologyChanges?: { actions: unknown[]; refs?: unknown[]; reason: string };
  expectedOntologyRevision?: number;
  mode?: 'apply_if_authorized' | 'propose';
  reason: string;
}

export interface CognitionCreateResult extends CognitionEditResult {
  assetId?: string;
  candidateId?: string;
  skillId?: string;
  receiptId?: string;
  recordIds?: string[];
  moduleId?: string;
  preview?: string;
}

const text = (max: number) => z.string().trim().min(1).max(max);
const boundaries = z.array(text(500)).max(32).optional();
const scopePolicy = z.record(z.unknown()).optional();
const schema = z.object({
  target: z.enum(['cognition', 'ontology', 'joint', 'skill']),
  cognition: z.object({
    title: text(120),
    statement: text(4000),
    value: text(4000),
    scope: text(500),
    contentCategory: z.enum(['rule', 'preference', 'template', 'method', 'lesson', 'unclassified']).optional(),
    scopePolicy,
    applicableWhen: boundaries,
    forbiddenWhen: boundaries,
  }).strict().optional(),
  explanation: z.object({
    title: text(120),
    description: text(4000),
    value: text(4000),
    scope: text(500),
    scopePolicy,
  }).strict().optional(),
  ontologyChanges: z.object({
    actions: z.array(z.unknown()).min(1).max(50),
    refs: z.array(z.unknown()).max(100).optional(),
    reason: text(2000),
  }).strict().optional(),
  expectedOntologyRevision: z.number().int().nonnegative().optional(),
  mode: z.enum(['apply_if_authorized', 'propose']).optional(),
  reason: text(1000),
}).strict();

const list = (values?: readonly string[]) => (values?.length ? values.map(value => `• ${value}`).join('\n') : t('cognition.edit.none'));
const fail = (code: string, key: string, details?: Record<string, unknown>): never => {
  throw new OntologyError(code, t(key), details);
};
const CREATE_INTENT_RE = /(?:创建|新建|新增|保存|记住|记下|记录|记一下|记一记|沉淀|收录|写入|存到|建一个|建立|添加|加上|留下来|存下来|写进|存入|create|save|remember|record|add|store|keep|criar|salvar|memorizar|作成|新規|記録|覚え)/i;

function requireCreateIntent(host: CognitionEditHost, previewOnly: boolean): void {
  if (!host.cid || !host.turnId || !host.sourceMessageId || host.sourceMessageFromUser !== true || !host.taskText?.trim())
    fail('not_authorized', 'cognition.create.user_instruction_required');
  const value = host.taskText!;
  if (previewOnly && /预览|草稿|方案|preview|draft|rascunho|prévia|下書き|プレビュー/i.test(value)
    && /认知|本体|cognition|ontology|cogni[cç][aã]o|ontologia|認知|オントロジー/i.test(value)) return;
  if (/(?:不要|不许|禁止|先别|暂不|请勿|do not|don't|n[aã]o|nunca)[^。；;]{0,20}(?:创建|新建|保存|记住|记下|记录|记一下|记一记|create|save|remember|criar|salvar)/i.test(value))
    fail('not_authorized', 'cognition.create.user_instruction_required');
  if (!previewOnly && !CREATE_INTENT_RE.test(value))
    fail('not_authorized', 'cognition.create.user_instruction_required');
}

function requireRequestedCreationTarget(host: CognitionEditHost, input: CognitionCreateInput): void {
  const instruction = host.taskText!;
  const newCognition = /(?:新建|新增|创建|保存为|记住|记下)[^。；;\n]{0,160}(?:认知|资产|偏好)|(?:create|add|remember|save)[^.!;\n]{0,160}(?:cognition|preference|asset)|(?:criar|adicionar|salvar|memorizar)[^.!;\n]{0,160}(?:cogni[cç][aã]o|prefer[eê]ncia)|(?:作成|新規)[^。\n]{0,160}(?:認知|好み)/i.test(instruction);
  const sharedBody = /(?:共用|共享)(?:同一份?|完整)?正文|同正文|同一份正文|shar(?:e|ed|ing)[^.!;\n]{0,24}(?:body|text)|compartilh[^.!;\n]{0,24}(?:texto|conte[uú]do)|(?:同じ|共有)[^。\n]{0,16}本文/i.test(instruction);
  const ontology = /本体|ontology|ontologia|オントロジー/i.test(instruction);
  const denySharedBody = /(?:不要|无需|不必|禁止|do not|don't|n[aã]o)[^。；;\n]{0,24}(?:共用|共享|shar|compartilh)/i.test(instruction);
  if (input.target !== 'joint' && newCognition && sharedBody && ontology && !denySharedBody)
    throw new OntologyError('not_authorized', t('cognition.create.joint_required'), { requiredTarget: 'joint' });
}

function creationShapeIssues(input: CognitionCreateInput): Array<{ path: string; message: string }> {
  const issues: Array<{ path: string; message: string }> = [];
  const requireField = (field: 'cognition' | 'explanation' | 'ontologyChanges', message: string) => {
    if (!input[field]) issues.push({ path: field, message });
  };
  const rejectField = (field: 'cognition' | 'explanation' | 'ontologyChanges', message: string) => {
    if (input[field]) issues.push({ path: field, message });
  };
  if (input.target === 'skill') {
    requireField('cognition', 'target=skill 需要完整 cognition');
    rejectField('explanation', 'target=skill 不接受 explanation');
    rejectField('ontologyChanges', 'target=skill 不接受 ontologyChanges');
  } else if (input.target === 'ontology') {
    requireField('explanation', 'target=ontology 需要完整 explanation');
    rejectField('cognition', 'target=ontology 不接受 cognition');
    requireField('ontologyChanges', 'target=ontology 需要 ontologyChanges');
  } else if (input.target === 'cognition') {
    requireField('cognition', 'target=cognition 需要完整 cognition');
    rejectField('explanation', 'target=cognition 不接受 explanation');
    rejectField('ontologyChanges', 'target=cognition 不接受 ontologyChanges');
  } else {
    requireField('cognition', 'target=joint 需要完整 cognition');
    requireField('ontologyChanges', 'target=joint 需要 ontologyChanges');
    rejectField('explanation', 'target=joint 不接受 explanation');
  }
  return issues;
}

function preview(input: Pick<SaveRecallCandidateInput, 'summary' | 'proposalTarget' | 'judgment' | 'value'
  | 'applicableWhen' | 'forbiddenWhen' | 'suggestedScope' | 'scopePolicy'>): string {
  return [
    t('cognition.create.preview_intro'),
    `${t('cognition.edit.title')}\n${input.summary}`,
    `${t('cognition.edit.body')}\n${input.judgment}`,
    `${t('cognition.edit.applicable')}\n${list(input.applicableWhen)}`,
    `${t('cognition.edit.forbidden')}\n${list(input.forbiddenWhen)}`,
    `${t('cognition.create.value')}\n${input.value}`,
    `${t('cognition.edit.scope')}\n${input.suggestedScope}${input.scopePolicy ? '\n' + JSON.stringify(input.scopePolicy, null, 2) : ''}`,
    t('cognition.create.save_boundary'),
  ].join('\n\n');
}

async function finish(userId: string, candidate: RecallCandidateRecord, duplicate = false): Promise<CognitionCreateResult> {
  if (candidate.proposalTarget === 'skill') {
    const { writeSkillFromCandidate } = await import('./skill-formation');
    const formed = await writeSkillFromCandidate(userId, candidate, { actor: 'user' });
    return {
      status: 'applied',
      candidateId: candidate.id,
      skillId: formed.skillId,
      decisionId: formed.decision.decision_id,
      receiptId: formed.revisionId,
      version: formed.version,
      activeVersion: formed.version,
      ...(duplicate ? { duplicate } : {}),
    };
  }
  throw new OntologyError('retired', '旧版 6 表本体/资产创建已退役，请改用 target="ontology" + ontologyMd 或 target="skill"。', {
    issues: [{ path: 'target', message: '旧版 6 表写入目标已退役。' }],
  });
}

export async function createCognition(
  userId: string,
  context: Omit<CognitionEditHost, 'userId'>,
  raw: CognitionCreateInput,
): Promise<CognitionCreateResult> {
  const host = { ...context, userId };
  assertCognitionManagementActive(host);
  const parsed = schema.safeParse(raw);
  if (!parsed.success) {
    fail('invalid_input', 'cognition.create.invalid_input', {
      issues: parsed.error.issues.slice(0, 16).map(issue => ({
        path: String(issue.path.join('.') || 'input').slice(0, 300),
        message: String(issue.message).slice(0, 400),
      })),
    });
  }
  const input = parsed.data as CognitionCreateInput;
  if (input.target === 'cognition' || input.target === 'joint') {
    fail('invalid_input', 'cognition.create.two_homes_target_retired', {
      issues: [{
        path: 'target',
        message: '资产库已退役：陈述性知识只能进本体（target=ontology + ontologyMd），程序性知识只能进 SKILL（target=skill）。',
      }],
    });
  }
  if (input.target === 'ontology') {
    throw new OntologyError('retired', '旧版 6 表本体创建已退役，请改用 target="ontology" + ontologyMd（editOntologyMdInLoop）', {
      issues: [{ path: 'ontologyChanges', message: '旧版 6 表本体创建已退役，请改用 ontologyMd 参数。' }],
    });
  }
  requireCreateIntent(host, input.mode === 'propose');
  const shapeIssues = creationShapeIssues(input);
  if (shapeIssues.length) fail('invalid_input', 'cognition.create.invalid_input', { issues: shapeIssues });
  const source = await readHumanInstructionSource(userId, host.cid!, host.sourceMessageId!);
  if (source.text.trim() !== host.taskText!.trim()) fail('not_authorized', 'cognition.create.user_instruction_required');
  requireRequestedCreationTarget(host, input);
  const sourceHash = humanInstructionDigest(source.text);
  const requestId = 'create-' + humanInstructionDigest({
    cid: host.cid,
    messageId: host.sourceMessageId,
    sourceHash,
    input: { ...input, mode: undefined },
  }).slice(0, 32);
  const captureKey = 'human-' + requestId;
  const candidateId = candidateIdForCaptureKey(captureKey);
  const decisionId = 'rd_' + humanInstructionDigest(['creation', requestId]).slice(0, 24);
  if (await readRecallJsonRecord(userId, 'candidates', candidateId)) {
    const existing = await readRecallCandidate(userId, candidateId);
    if (existing.humanInstructionProvenance?.requestId !== requestId) fail('baseline_changed', 'cognition.create.baseline_changed');
    if (input.mode === 'propose') return { status: 'pending_confirmation', reason: preview(existing), preview: preview(existing) };
    return withCognitionCommitLifetime(userId, host.signal, () => finish(userId, existing, true), host.onCommitStarted);
  }
  const conversation = await getConversation(userId, host.cid!);
  if (!conversation) fail('source_unavailable', 'cognition.create.source_unavailable');
  const body = input.cognition!;
  const explicitPolicy = normalizeAbilityAssetScopePolicy(body.scopePolicy);
  const policy = explicitPolicy ?? {};
  for (const [key, actual] of [['projectIds', conversation!.project_id], ['workspaceIds', conversation!.space_id]] as const) {
    if (actual && explicitPolicy?.[key] && explicitPolicy[key]!.some(id => id !== actual)) {
      fail('not_authorized', 'cognition.create.scope_exceeded');
    }
  }
  if (conversation!.project_id) policy.projectIds ??= [conversation!.project_id];
  const normalizedPolicy = normalizeAbilityAssetScopePolicy(policy);
  const refs = normalizeCognitionSourceRefsForWrite([
    { kind: 'conversation', subtype: 'session', id: host.cid!, scope: 'conversation', title: conversation!.title },
    { ...cognitionMessageSourceRef(host.cid!, source), excerpt: source.text.slice(0, 240) },
  ]);
  const prepared: SaveRecallCandidateInput = {
    proposalTarget: 'skill',
    rawStatement: true,
    judgment: body.statement,
    value: body.value,
    summary: body.title,
    suggestedType: body.contentCategory === 'template' ? 'template' : 'skill_method',
    contentCategory: requireContentCategory(body.contentCategory || 'unclassified'),
    suggestedScope: resolveScopeForAsset(body.scope),
    suggestedAction: 'create',
    risk: 'low',
    captureKey,
    sourceRefs: refs,
    evidenceRefs: refs,
    ...(normalizedPolicy ? { scopePolicy: normalizedPolicy } : {}),
    ...(conversation!.space_id ? { spaceId: conversation!.space_id } : {}),
    ...(body.applicableWhen?.length ? { applicableWhen: body.applicableWhen } : {}),
    ...(body.forbiddenWhen?.length ? { forbiddenWhen: body.forbiddenWhen } : {}),
  };
  assertNotForbiddenToPersist([JSON.stringify(prepared)]);
  const detail = preview(prepared);
  if (input.mode === 'propose') return { status: 'pending_confirmation', reason: detail, preview: detail };
  const prior = await readReviewDecision(userId, `cognition_creation:${requestId}`, decisionId);
  let proof: HumanInstructionProvenance;
  let actual = prepared;
  if (prior) {
    const saved = JSON.parse(prior.modified_content || 'null') as { provenance: HumanInstructionProvenance; input: SaveRecallCandidateInput };
    proof = humanInstructionProvenanceSchema.parse(saved?.provenance);
    actual = saved.input;
    if (proof.requestId !== requestId || proof.sourceHash !== sourceHash || !actual) fail('baseline_changed', 'cognition.create.baseline_changed');
  } else {
    proof = {
      schemaVersion: 1,
      pipeline: 'human_instruction',
      ownerId: userId,
      requestId,
      candidateId,
      cid: host.cid!,
      sourceMessageId: host.sourceMessageId!,
      sourceHash,
      contractHash: humanInstructionContractHash(actual),
      interactionId: `direct-${requestId}`,
      decisionId,
      confirmedAt: new Date().toISOString(),
    };
    actual = { ...actual, humanInstructionProvenance: proof };
  }
  assertCognitionManagementActive(host);
  return withCognitionCommitLifetime(userId, host.signal, async () => {
    const candidate = await withCognitionTransition(userId, async () => {
      assertCognitionManagementActive(host);
      const currentSource = await readHumanInstructionSource(userId, proof.cid, proof.sourceMessageId);
      if (humanInstructionDigest(currentSource.text) !== proof.sourceHash) fail('baseline_changed', 'cognition.create.source_changed');
      assertCognitionManagementActive(host);
      if (!prior) {
        await writeReviewDecision(userId, {
          targetRef: `cognition_creation:${requestId}`,
          decisionId,
          decisionType: 'accept',
          decision: 'direct_task_write',
          actor: 'user',
          antecedentRef: proof.sourceMessageId,
          sourceSignalRef: cognitionMessageSourceId(proof.cid, proof.sourceMessageId),
          scope: actual.suggestedScope,
          modifiedContent: JSON.stringify({ provenance: proof, input: actual }),
          idempotencyKey: requestId,
        });
      }
      return withHumanInstructionCreation(userId, proof, async () => {
        await verifyHumanInstructionCandidate(userId, actual, { newWrite: true });
        assertCognitionManagementActive(host);
        return submitCognitionCandidate(userId, actual, { humanConfirmed: true });
      });
    });
    return finish(userId, candidate);
  }, host.onCommitStarted);
}
