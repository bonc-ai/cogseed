/** Explicit conversational creation for SKILL targets directly through the
 *  versioned skill-tree mutation service (zero legacy recall/candidate-service
 *  dependency). Legacy 6-table ontology/cognition/joint targets are retired;
 *  ONTOLOGY.md creation goes through `editOntologyMdInLoop`. */
import { createHash } from 'node:crypto';
import { z } from 'zod';
import { t } from '../../i18n';
import { safeId } from '../../storage';
import { assertNotForbiddenToPersist } from '../../util/cognition-sensitivity';
import { withCognitionCommitLifetime } from '../cognition_kernel/store';
import { withCognitionTransition } from '../cognition_bridge';
import { getConversation, withConversationSourceConsistency } from '../chats';
import { cognitionMessageSourceId } from './source-catalog';
import { getCustomSkillForUser, setSkillCognitionMetaForUser, skillMdContent } from '../skills';
import { applySkillTreeVersion, prepareSkillTreeVersion, recoverSkillVersionMutations } from '../skills/version-mutation-service';
import { listSkillVersions } from '../skills/version-store';
import { requireContentCategory, type CognitionContentCategory } from './content-category';
import type { CognitionEditHost, CognitionEditResult } from './edit-service';
import { evaluateCandidate, isCandidateBlocked } from './gate';
import { humanInstructionDigest, readHumanInstructionSource } from './human-instruction-provenance';
import { assertCognitionManagementActive } from './management-confirmation';
import { OntologyError } from './ontology-primitives';
import { readReviewDecision, writeReviewDecision } from './review-decision';
import { normalizeAbilityAssetScopePolicy, resolveScopeForAsset, type RecallAbilityAssetScopePolicy } from './scope-policy';
import { upsertSkillReference } from './skill-home';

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

function clip(value: unknown, max: number): string {
  return String(value ?? '').replace(/\r\n/g, '\n').trim().slice(0, max);
}

function sha256(content: string): string {
  return createHash('sha256').update(content).digest('hex');
}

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
    rejectField('ontologyChanges', 'target=ontology 需要 ontologyChanges');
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

interface DirectSkillSpec {
  title: string;
  statement: string;
  value: string;
  contentCategory: CognitionContentCategory;
  suggestedScope: string;
  scopePolicy?: RecallAbilityAssetScopePolicy;
  spaceId?: string;
  applicableWhen?: string[];
  forbiddenWhen?: string[];
}

function preview(spec: DirectSkillSpec): string {
  return [
    t('cognition.create.preview_intro'),
    `${t('cognition.edit.title')}\n${spec.title}`,
    `${t('cognition.edit.body')}\n${spec.statement}`,
    `${t('cognition.edit.applicable')}\n${list(spec.applicableWhen)}`,
    `${t('cognition.edit.forbidden')}\n${list(spec.forbiddenWhen)}`,
    `${t('cognition.create.value')}\n${spec.value}`,
    `${t('cognition.edit.scope')}\n${spec.suggestedScope}${spec.scopePolicy ? '\n' + JSON.stringify(spec.scopePolicy, null, 2) : ''}`,
    t('cognition.create.save_boundary'),
  ].join('\n\n');
}

export function buildDirectSkillBody(spec: DirectSkillSpec): string {
  const title = clip(spec.title || spec.statement, 120);
  const statement = clip(spec.statement, 8_000);
  const hasHeadings = /^##\s+/m.test(statement);
  const applicable = (spec.applicableWhen ?? []).map((item) => clip(item, 300)).filter(Boolean);
  const forbidden = (spec.forbiddenWhen ?? []).map((item) => clip(item, 300)).filter(Boolean);
  const value = spec.value ? clip(spec.value, 2_000) : '';
  const parts = [
    `# ${title}`,
    ...(applicable.length ? [`## 何时使用\n\n${applicable.map((item) => `- ${item}`).join('\n')}`] : []),
    ...(forbidden.length ? [`## 不适用\n\n${forbidden.map((item) => `- ${item}`).join('\n')}`] : []),
    hasHeadings ? statement : `## 执行要点\n\n${statement}`,
    ...(value ? [`## 价值与目标\n\n${value}`] : []),
  ].filter(Boolean);
  return parts.join('\n\n').slice(0, 16_000);
}

interface DirectSkillCommit {
  kind: 'direct_skill_creation';
  schemaVersion: 1;
  userId: string;
  requestId: string;
  cid: string;
  sourceMessageId: string;
  sourceHash: string;
  skillId: string;
  bodyHash: string;
  spaceId?: string;
}

async function finishDirectSkill(
  userId: string,
  skillId: string,
  decisionId: string,
  version: string,
  revisionId: string,
  spaceId?: string,
  duplicate = false,
): Promise<CognitionCreateResult> {
  if (!(await getCustomSkillForUser(userId, skillId))) {
    throw new OntologyError('invalid_state', 'committed skill tree unavailable; recovery cannot rewrite it');
  }
  if (!setSkillCognitionMetaForUser(userId, skillId, { cognitionOwned: true, cognitionSource: 'manual' })) {
    throw new OntologyError('invalid_state', 'skill cognition marker write failed');
  }
  const reference = await upsertSkillReference(userId, {
    skillId,
    ...(spaceId ? { affiliationSpaceId: spaceId } : {}),
  });
  if (reference === 'conflict') throw new OntologyError('baseline_changed', 'skill reference conflict');
  return {
    status: 'applied',
    skillId,
    decisionId,
    receiptId: revisionId,
    version,
    activeVersion: version,
    ...(duplicate ? { duplicate } : {}),
  };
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
  const decisionId = 'rd_' + humanInstructionDigest(['creation', requestId]).slice(0, 24);
  const skillId = `skill-${humanInstructionDigest(['skill', requestId]).slice(0, 16)}`;
  if (!safeId(skillId)) fail('invalid_input', 'cognition.create.invalid_input');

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

  const spec: DirectSkillSpec = {
    title: body.title,
    statement: body.statement,
    value: body.value,
    contentCategory: requireContentCategory(body.contentCategory || 'unclassified'),
    suggestedScope: resolveScopeForAsset(body.scope),
    ...(normalizedPolicy ? { scopePolicy: normalizedPolicy } : {}),
    ...(conversation!.space_id ? { spaceId: conversation!.space_id } : {}),
    ...(body.applicableWhen?.length ? { applicableWhen: body.applicableWhen } : {}),
    ...(body.forbiddenWhen?.length ? { forbiddenWhen: body.forbiddenWhen } : {}),
  };

  assertNotForbiddenToPersist([JSON.stringify(spec)]);
  const gate = evaluateCandidate({ title: spec.title, summary: spec.value, body: spec.statement });
  if (isCandidateBlocked(gate)) {
    throw new OntologyError('gate_blocked', `技能创建未通过安全闸：${gate.findings.map((f) => f.rule).join(', ') || 'blocked'}`);
  }

  const detail = preview(spec);
  if (input.mode === 'propose') return { status: 'pending_confirmation', reason: detail, preview: detail };

  const content = skillMdContent(skillId, clip(spec.title || spec.statement, 500), buildDirectSkillBody(spec));
  const bodyHash = sha256(content);
  const commitRecord: DirectSkillCommit = {
    kind: 'direct_skill_creation',
    schemaVersion: 1,
    userId,
    requestId,
    cid: host.cid!,
    sourceMessageId: host.sourceMessageId!,
    sourceHash,
    skillId,
    bodyHash,
    ...(spec.spaceId ? { spaceId: spec.spaceId } : {}),
  };

  // Idempotent replay / crash recovery: if the immutable version already exists
  // for this exact requestId + decisionId, finish metadata without overwriting user edits.
  await recoverSkillVersionMutations(userId, skillId);
  const existingVersions = await listSkillVersions(userId, skillId);
  const matchedVersion = existingVersions.find(
    (record) => record.source.proposalId === requestId && record.source.runId === decisionId,
  );
  if (matchedVersion) {
    return withCognitionCommitLifetime(
      userId,
      host.signal,
      () => finishDirectSkill(userId, skillId, decisionId, matchedVersion.version, matchedVersion.revisionId, spec.spaceId, true),
      host.onCommitStarted,
    );
  }

  const prior = await readReviewDecision(userId, `cognition_creation:${requestId}`, decisionId);
  if (prior) {
    try {
      const saved = JSON.parse(prior.modified_content || 'null') as Partial<DirectSkillCommit> | null;
      if (saved?.requestId !== requestId || saved?.sourceHash !== sourceHash || saved?.skillId !== skillId) {
        fail('baseline_changed', 'cognition.create.baseline_changed');
      }
    } catch {
      fail('baseline_changed', 'cognition.create.baseline_changed');
    }
  }

  assertCognitionManagementActive(host);
  return withCognitionCommitLifetime(userId, host.signal, async () => {
    const prepared = await prepareSkillTreeVersion({
      userId,
      skillId,
      files: [{ path: 'SKILL.md', content }],
    });
    try {
      return await withCognitionTransition(userId, () =>
        withConversationSourceConsistency(userId, [host.cid!], async () => {
          assertCognitionManagementActive(host);
          const currentSource = await readHumanInstructionSource(userId, host.cid!, host.sourceMessageId!);
          if (humanInstructionDigest(currentSource.text) !== sourceHash) {
            fail('baseline_changed', 'cognition.create.source_changed');
          }
          await recoverSkillVersionMutations(userId, skillId);
          const replay = (await listSkillVersions(userId, skillId)).find(
            (record) => record.source.proposalId === requestId && record.source.runId === decisionId,
          );
          if (replay) {
            return finishDirectSkill(userId, skillId, decisionId, replay.version, replay.revisionId, spec.spaceId, true);
          }
          if (!prior) {
            await writeReviewDecision(userId, {
              targetRef: `cognition_creation:${requestId}`,
              decisionId,
              decisionType: 'accept',
              decision: 'direct_task_write',
              actor: 'user',
              antecedentRef: host.sourceMessageId!,
              sourceSignalRef: cognitionMessageSourceId(host.cid!, host.sourceMessageId!),
              scope: spec.suggestedScope,
              modifiedContent: JSON.stringify(commitRecord),
              idempotencyKey: requestId,
            });
          }
          const applied = await applySkillTreeVersion({
            userId,
            skillId,
            files: [{ path: 'SKILL.md', content }],
            operation: 'manual_edit',
            source: { kind: 'manual_edit', proposalId: requestId, runId: decisionId, draftHash: bodyHash },
            requireAbsent: true,
            preserveCommittedVersion: true,
            prepared,
          });
          return finishDirectSkill(userId, skillId, decisionId, applied.record.version, applied.record.revisionId, spec.spaceId, false);
        }),
      );
    } finally {
      await prepared.dispose();
    }
  }, host.onCommitStarted);
}
