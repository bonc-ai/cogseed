/**
 * BOT-native async KSTAR review & attribution proposal engine.
 *
 * Operates directly on `BotTaskKstarEnvelopeRecord` (anchored 1:1 to a BOT task
 * or root run), eliminating the fragile multi-table cross-proof deadlock while
 * strictly enforcing:
 *   - Two homes only (`ONTOLOGY.md` + `SKILL.md`)
 *   - Unified background model policy (`resolveBackgroundModelPolicy`)
 *   - All proposals land in pending human approval (`status: 'pending_review'`)
 *     with first-class Bot/Space/Trigger/Evidence-grade attribution.
 */
import { createHash } from 'node:crypto';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { createLogger } from '../../logger';
import { userSkillsDir } from '../../paths';
import { nowIso, safeId } from '../../storage';
import { scheduleBootBackground } from '../../util/boot_init';
import { assertNotForbiddenToPersist } from '../../util/cognition-sensitivity';
import { ensureOntologyMdMigrated } from '../cognition/ontology-md/migrate';
import { createOntologyMd, listOntologiesMd, readOntologyMd } from '../cognition/ontology-md/store';
import { isKstarOntologyMdId } from '../cognition/ontology-md/task-scope';
import { readCognitionScanProposal, writeCognitionScanProposal } from '../cognition/scan/store';
import type { CognitionProposal } from '../cognition/scan/types';
import { notifyCognitionWrite } from '../cognition/store-events';
import { captureSessionAccountGuard } from '../session-account';
import { isSelfBuiltSkillForUser } from '../skills';
import { draftScriptRepairProposal } from '../skill_evolution/script-repair-drafter';
import type { SkillScriptScanVerdict } from '../skill_evolution/script-gates';
import { getActiveUserId } from '../users';
import { resolveBackgroundModelPolicy } from './background-model-policy';
import { readBotKstarEnvelope, updateBotKstarEnvelope } from './envelope-store';
import type {
  BotKstarAttributionScope,
  BotKstarEnvelopeReview,
  BotKstarUserVerdict,
  BotTaskKstarEnvelopeRecord,
} from './envelope-types';
import type { KstarAttribution, KstarOutcome } from './types';

const log = createLogger('kstar.bot-review');
const inflightReviews = new Map<string, Promise<BotKstarEnvelopeReview | null>>();
const scheduledReviews = new Set<string>();
const pendingReruns = new Map<string, { manual?: boolean }>();
const MAX_BOT_SKILL_PATCH_CHARS = 7_600;
const MAX_BOT_SKILL_FILE_CHARS = 15_500;

function captureOptionalAccountGuard(userId: string): () => boolean {
  if (!getActiveUserId()) return () => true;
  try {
    const guard = captureSessionAccountGuard(userId);
    return () => {
      try {
        guard();
        return true;
      } catch {
        return false;
      }
    };
  } catch {
    return () => false;
  }
}

const VALID_OUTCOMES = new Set<KstarOutcome>([
  'better_than_expected',
  'met_expected',
  'worse_than_expected',
  'unclear',
]);
const VALID_ATTRIBUTIONS = new Set<KstarAttribution>([
  'knowledge_gap',
  'rule_gap',
  'template_gap',
  'skill_gap',
  'execution_gap',
  'unclear',
]);
const VALID_SCOPES = new Set<BotKstarAttributionScope>(['global', 'space', 'bot', 'skill']);

export interface RunBotEnvelopeReviewOptions {
  manual?: boolean;
  signal?: AbortSignal;
  runModel?: (input: { systemPrompt: string; message: string; signal?: AbortSignal }) => Promise<string>;
  /** Optional scanner override (primarily for deterministic tests of script repair drafting). */
  scanSkill?: (dir: string) => Promise<SkillScriptScanVerdict>;
}

export interface ConfirmBotEnvelopeReviewInput {
  envelopeId: string;
  verdict: Exclude<BotKstarUserVerdict, 'pending'>;
  note?: string;
  conversationId?: string;
  messageId?: string;
}

interface ParsedBotReviewModelOutput {
  outcome: KstarOutcome;
  attribution: KstarAttribution;
  attributionScope: BotKstarAttributionScope;
  reason: string;
  lesson?: string;
  confidence: number;
  targetSkillId?: string;
  proposal?: {
    kind: 'ontology_rule' | 'skill_patch' | 'script_repair';
    title: string;
    condition?: string;
    body: string;
    summary: string;
    skillId?: string;
    targetScript?: string;
    errorSummary?: string;
    find?: string;
    replace?: string;
  };
}

function deriveEvidenceGrade(envelope: BotTaskKstarEnvelopeRecord): 'hard' | 'soft' {
  if (envelope.userConfirmation?.status === 'missed') return 'hard';
  if (envelope.userConfirmation?.note?.trim()) return 'hard';
  if (envelope.evidence.userCorrections.length > 0) return 'hard';
  if (envelope.terminalVerdict?.verdict === 'not_met') return 'hard';
  if (envelope.evidence.toolCalls.some((call) => call.status === 'error')) return 'hard';
  if (envelope.evidence.scriptExecutions?.some((exec) => exec.status !== 'ok')) return 'hard';
  return 'soft';
}

function deriveDeterministicOutcome(envelope: BotTaskKstarEnvelopeRecord): {
  outcome: KstarOutcome;
  attribution: KstarAttribution;
  reason: string;
  confidence: number;
} {
  if (envelope.userConfirmation?.status === 'missed') {
    return {
      outcome: 'worse_than_expected',
      attribution: envelope.knowledge.invokedSkills.length ? 'skill_gap' : 'rule_gap',
      reason: envelope.userConfirmation.note?.trim() || '用户反馈本次任务结果存在偏差。',
      confidence: 0.9,
    };
  }
  if (envelope.userConfirmation?.status === 'met') {
    return {
      outcome: 'met_expected',
      attribution: 'unclear',
      reason: envelope.userConfirmation.note?.trim() || '用户已确认结果符合预期。',
      confidence: 0.95,
    };
  }
  if (envelope.evidence.finalStatus === 'failed' || envelope.terminalVerdict?.verdict === 'not_met') {
    return {
      outcome: 'worse_than_expected',
      attribution: 'execution_gap',
      reason: envelope.evidence.failureCode
        ? `任务失败（${envelope.evidence.failureCode}）`
        : `宿主客观验收未达标（${envelope.terminalVerdict?.reasons.join(', ') || 'unknown'}）`,
      confidence: 0.75,
    };
  }
  if (envelope.terminalVerdict?.verdict === 'met') {
    return {
      outcome: 'met_expected',
      attribution: 'unclear',
      reason: `宿主已核验客观产出与工具回执（${envelope.terminalVerdict.reasons.join(', ')}）`,
      confidence: 0.7,
    };
  }
  return {
    outcome: 'unclear',
    attribution: 'unclear',
    reason: '缺少明确预期偏差或人工确认信号。',
    confidence: 0.3,
  };
}

function buildBotReviewSystemPrompt(): string {
  return [
    'You are the KSTAR retrospective evaluator for a Personal BOT task.',
    'Compare frozen forecast (`R_hat`) against host-verified evidence (`A/R`) and any user feedback.',
    'Return ONLY strict JSON (no markdown fences, no commentary):',
    '{',
    '  "outcome": "better_than_expected | met_expected | worse_than_expected | unclear",',
    '  "attribution": "knowledge_gap | rule_gap | template_gap | skill_gap | execution_gap | unclear",',
    '  "attributionScope": "global | space | bot | skill",',
    '  "reason": "1-2 concise Chinese sentences grounded ONLY in observed evidence",',
    '  "lesson": "optional concise reusable Chinese lesson (omit if nothing durable)",',
    '  "confidence": 0.0,',
    '  "targetSkillId": "optional existing skillId when attributionScope is skill",',
    '  "proposal": {',
    '    "kind": "ontology_rule | skill_patch | script_repair",',
    '    "title": "short Chinese rule title (<= 40 chars)",',
    '    "condition": "optional natural-language applicability condition",',
    '    "body": "clear actionable requirement or skill step update",',
    '    "summary": "1 sentence Chinese approval summary",',
    '    "skillId": "optional skillId when kind is skill_patch or script_repair",',
    '    "targetScript": "optional script basename/path when kind is script_repair",',
    '    "errorSummary": "optional concise error detail when kind is script_repair"',
    '  }',
    '}',
    'Rules:',
    '- Omit `proposal` unless there is concrete, reusable knowledge worth human approval.',
    '- Choose kind="script_repair" ONLY when hard evidence (`evidence.scriptExecutions` error/timeout or explicit user feedback on script output) points to a bug in a skill\'s executable script code.',
    '- Use attributionScope="bot" when the rule specifically governs this BOT\'s workflow/role; "space" when tied to this workspace; "skill" when tied to an invoked skill; "global" only for universal personal rules.',
    '- Never include secrets, tokens, or unverified guesses.',
  ].join('\n');
}

function parseReviewJson(raw: string): ParsedBotReviewModelOutput | null {
  const cleaned = raw.trim().replace(/^```(?:json)?\s*/i, '').replace(/```\s*$/, '');
  let parsed: unknown;
  try {
    parsed = JSON.parse(cleaned);
  } catch {
    const start = cleaned.indexOf('{');
    const end = cleaned.lastIndexOf('}');
    if (start < 0 || end <= start) return null;
    try {
      parsed = JSON.parse(cleaned.slice(start, end + 1));
    } catch {
      return null;
    }
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
  const row = parsed as Record<string, unknown>;
  const outcome = VALID_OUTCOMES.has(row.outcome as KstarOutcome)
    ? (row.outcome as KstarOutcome)
    : 'unclear';
  const attribution = VALID_ATTRIBUTIONS.has(row.attribution as KstarAttribution)
    ? (row.attribution as KstarAttribution)
    : 'unclear';
  const attributionScope = VALID_SCOPES.has(row.attributionScope as BotKstarAttributionScope)
    ? (row.attributionScope as BotKstarAttributionScope)
    : 'global';
  const reason = typeof row.reason === 'string' && row.reason.trim()
    ? row.reason.trim().slice(0, 1_000)
    : '已完成任务客观对账。';
  const lesson = typeof row.lesson === 'string' && row.lesson.trim()
    ? row.lesson.trim().slice(0, 1_000)
    : undefined;
  const confidenceRaw = Number(row.confidence);
  const confidence = Number.isFinite(confidenceRaw) ? Math.max(0, Math.min(1, confidenceRaw)) : 0.5;
  const targetSkillId = typeof row.targetSkillId === 'string' && safeId(row.targetSkillId.trim())
    ? row.targetSkillId.trim()
    : undefined;

  let proposal: ParsedBotReviewModelOutput['proposal'];
  if (row.proposal && typeof row.proposal === 'object' && !Array.isArray(row.proposal)) {
    const p = row.proposal as Record<string, unknown>;
    const kind = p.kind === 'script_repair'
      ? 'script_repair'
      : p.kind === 'skill_patch'
        ? 'skill_patch'
        : p.kind === 'ontology_rule'
          ? 'ontology_rule'
          : null;
    const title = typeof p.title === 'string' ? p.title.trim().slice(0, 120) : '';
    const body = typeof p.body === 'string' ? p.body.trim().slice(0, 3_000) : '';
    const summary = typeof p.summary === 'string' ? p.summary.trim().slice(0, 400) : '';
    if (kind && title && (body || kind === 'script_repair')) {
      proposal = {
        kind,
        title,
        ...(typeof p.condition === 'string' && p.condition.trim() ? { condition: p.condition.trim().slice(0, 240) } : {}),
        body: body || summary || title,
        summary: summary || `根据 BOT 任务复盘建议补充：${title}`,
        ...(typeof p.skillId === 'string' && safeId(p.skillId.trim()) ? { skillId: p.skillId.trim() } : {}),
        ...(typeof p.targetScript === 'string' && p.targetScript.trim() ? { targetScript: p.targetScript.trim().slice(0, 120) } : {}),
        ...(typeof p.errorSummary === 'string' && p.errorSummary.trim() ? { errorSummary: p.errorSummary.trim().slice(0, 800) } : {}),
        ...(typeof p.find === 'string' && p.find.trim() ? { find: p.find.slice(0, 2_000) } : {}),
        ...(typeof p.replace === 'string' && p.replace.trim() ? { replace: p.replace.slice(0, 3_000) } : {}),
      };
    }
  }
  return { outcome, attribution, attributionScope, reason, lesson, confidence, targetSkillId, proposal };
}

async function resolveTargetOntologyId(
  userId: string,
  attributionScope: BotKstarAttributionScope,
  spaceId?: string,
): Promise<{ ontologyId: string; version?: number; title: string } | null> {
  try {
    await ensureOntologyMdMigrated(userId).catch(() => undefined);
    const docs = listOntologiesMd(userId, { includeArchived: false })
      .filter((d) => d.status === 'active' && d.access === 'task' && !isKstarOntologyMdId(d.id));
    if (attributionScope === 'space' && spaceId) {
      const spaceDoc = docs.find((d) => d.scope === 'workspace' && d.scopeId === spaceId);
      if (spaceDoc) return { ontologyId: spaceDoc.id, version: spaceDoc.version, title: spaceDoc.title };
    }
    const personal = docs.find((d) => d.id === 'personal' || d.scope === 'personal') || docs[0];
    if (personal) return { ontologyId: personal.id, version: personal.version, title: personal.title };
    // Bootstrap a default personal ONTOLOGY.md for fresh accounts with no docs yet.
    const created = await createOntologyMd(userId, {
      id: 'personal',
      title: '个人本体',
      scope: 'personal',
      access: 'task',
      actor: 'system',
      summary: 'BOT KSTAR 复盘初始化个人本体',
    }).catch(() => readOntologyMd(userId, 'personal'));
    if (!created) return null;
    return {
      ontologyId: created.id,
      version: created.parsed.meta.version,
      title: created.parsed.meta.title,
    };
  } catch {
    return null;
  }
}

async function hasValidSkillEvalSuite(userId: string, skillId: string): Promise<boolean> {
  try {
    const raw = await fs.readFile(path.join(userSkillsDir(userId), skillId, 'evals', 'evals.json'), 'utf8');
    const parsed = JSON.parse(raw) as { cases?: unknown };
    return Array.isArray(parsed?.cases);
  } catch {
    return false;
  }
}

function findUniqueTailAnchor(existingRaw: string): string | null {
  const trimmed = existingRaw.trimEnd();
  if (!trimmed) return null;
  const lines = trimmed.split('\n');
  let end = lines.length - 1;
  while (end >= 0 && !lines[end].trim()) end -= 1;
  if (end < 0) return null;
  const maxWindow = Math.min(12, end + 1);
  for (let size = 1; size <= maxWindow; size += 1) {
    const candidate = lines.slice(end - size + 1, end + 1).join('\n');
    if (candidate.trim().length < 6) continue;
    if (candidate.length > MAX_BOT_SKILL_PATCH_CHARS) break;
    const first = existingRaw.indexOf(candidate);
    if (first >= 0 && existingRaw.indexOf(candidate, first + 1) < 0) {
      return candidate;
    }
  }
  return null;
}

async function buildSafeSelfBuiltSkillPatch(
  userId: string,
  skillId: string,
  proposal: NonNullable<ParsedBotReviewModelOutput['proposal']>,
): Promise<{ file: 'SKILL.md'; find?: string; replace?: string; content?: string } | null> {
  if (!isSelfBuiltSkillForUser(userId, skillId)) return null;
  // Pre-verify evals/evals.json exists so human approval never fails at the
  // skill-evolution eval_cases gate; otherwise degrade cleanly to an ontology rule.
  if (!(await hasValidSkillEvalSuite(userId, skillId))) return null;
  let existingRaw: string;
  try {
    existingRaw = await fs.readFile(path.join(userSkillsDir(userId), skillId, 'SKILL.md'), 'utf8');
  } catch {
    return null;
  }
  if (!existingRaw.trim()) return null;
  // Prefer an exact unique find/replace patch when the model supplied one.
  if (proposal.find && proposal.replace) {
    const firstIdx = existingRaw.indexOf(proposal.find);
    const nextLength = existingRaw.length - proposal.find.length + proposal.replace.length;
    if (
      firstIdx >= 0
      && existingRaw.indexOf(proposal.find, firstIdx + 1) < 0
      && proposal.find.length <= MAX_BOT_SKILL_PATCH_CHARS
      && proposal.replace.length <= MAX_BOT_SKILL_PATCH_CHARS
      && nextLength <= MAX_BOT_SKILL_FILE_CHARS
    ) {
      return { file: 'SKILL.md', find: proposal.find, replace: proposal.replace };
    }
  }
  // Otherwise preserve YAML frontmatter & existing instructions by anchoring a
  // minimal find/replace append at the end of SKILL.md for clean Approval diffs.
  const sectionHeading = `## 经验补充：${proposal.title}`;
  if (existingRaw.includes(sectionHeading)) return null;
  const addition = `\n\n${sectionHeading}\n\n${proposal.body.trim()}`;
  const tailAnchor = findUniqueTailAnchor(existingRaw);
  if (tailAnchor) {
    const replace = `${tailAnchor}${addition}`;
    const nextLength = existingRaw.length - tailAnchor.length + replace.length;
    if (replace.length <= MAX_BOT_SKILL_PATCH_CHARS && nextLength <= MAX_BOT_SKILL_FILE_CHARS) {
      return { file: 'SKILL.md', find: tailAnchor, replace };
    }
  }
  const appended = `${existingRaw.trimEnd()}${addition}\n`;
  if (appended.length > MAX_BOT_SKILL_PATCH_CHARS) return null;
  return { file: 'SKILL.md', content: appended };
}

async function supersedePriorEnvelopeProposals(
  userId: string,
  envelope: BotTaskKstarEnvelopeRecord,
  activeProposalId: string,
  now: string,
): Promise<string[]> {
  const supersededIds: string[] = [];
  for (const oldId of envelope.proposalIds || []) {
    if (!oldId || oldId === activeProposalId || !safeId(oldId)) continue;
    try {
      const existing = await readCognitionScanProposal(userId, oldId);
      if (existing && existing.status === 'pending_review') {
        await writeCognitionScanProposal(userId, {
          ...existing,
          status: 'superseded',
          resolvedAt: now,
        });
        supersededIds.push(oldId);
      } else if (existing?.status === 'superseded') {
        supersededIds.push(oldId);
      }
    } catch {
      // Best-effort dedup of prior soft/stale proposals from the same task envelope.
    }
  }
  return supersededIds;
}

async function emitBotApprovalProposal(
  userId: string,
  envelope: BotTaskKstarEnvelopeRecord,
  parsed: ParsedBotReviewModelOutput,
  evidenceGrade: 'hard' | 'soft',
  isAccountCurrent: () => boolean,
  drafterCtx?: {
    runModel: (input: { systemPrompt: string; message: string; signal?: AbortSignal }) => Promise<string>;
    signal?: AbortSignal;
    scanSkill?: (dir: string) => Promise<SkillScriptScanVerdict>;
  },
): Promise<{ proposalId: string; supersededIds: string[] } | null> {
  const proposal = parsed.proposal;
  if (!proposal || !isAccountCurrent()) return null;

  const evidenceDetailText = [
    `目标：${envelope.goalText.slice(0, 300)}`,
    envelope.userConfirmation?.note ? `用户反馈：${envelope.userConfirmation.note}` : '',
    `复盘结论：${parsed.reason}`,
    parsed.lesson ? `经验提炼：${parsed.lesson}` : '',
  ].filter(Boolean).join('\n');

  // Sensitivity gate before persisting any proposal body or evidence text.
  try {
    assertNotForbiddenToPersist([
      proposal.title,
      proposal.condition ?? '',
      proposal.body,
      proposal.summary,
      proposal.find ?? '',
      proposal.replace ?? '',
      parsed.reason,
      parsed.lesson ?? '',
      evidenceDetailText,
    ]);
  } catch (error) {
    log.warn('bot review proposal blocked by sensitivity gate', {
      userId,
      envelopeId: envelope.id,
      error: (error as Error).message,
    });
    return null;
  }

  const hash = createHash('sha256')
    .update(JSON.stringify([envelope.id, proposal.kind, proposal.title, parsed.attributionScope]))
    .digest('hex')
    .slice(0, 12);
  const proposalId = `cprop-bot-${hash}`;
  // Never overwrite an already-applied or rejected human decision on re-review.
  const existingProposal = await readCognitionScanProposal(userId, proposalId).catch(() => null);
  if (existingProposal && (existingProposal.status === 'applied' || existingProposal.status === 'rejected')) {
    log.info('bot review preserved already-resolved proposal', {
      userId,
      envelopeId: envelope.id,
      proposalId,
      status: existingProposal.status,
    });
    return null;
  }
  const now = nowIso();

  const commonAttribution = {
    ...(envelope.botId ? { sourceBotId: envelope.botId } : {}),
    ...(envelope.spaceId ? { sourceSpaceId: envelope.spaceId } : {}),
    sourceEnvelopeId: envelope.id,
    sourceTriggerKind: envelope.triggerKind,
    evidenceGrade,
  };

  let fallbackSkillLinkId: string | undefined;
  const candidateSkillId = proposal.skillId || parsed.targetSkillId
    || envelope.evidence.scriptExecutions?.find((e) => e.status !== 'ok')?.skillId
    || envelope.knowledge.invokedSkills[0]?.skillId;
  const hasFailingScriptForSkill = Boolean(
    candidateSkillId
    && envelope.evidence.scriptExecutions?.some((e) => e.skillId === candidateSkillId && e.status !== 'ok'),
  );
  const shouldAttemptScriptRepair =
    evidenceGrade === 'hard'
    && Boolean(candidateSkillId && safeId(candidateSkillId))
    && Boolean(drafterCtx?.runModel)
    && (proposal.kind === 'script_repair'
      || ((proposal.kind === 'skill_patch' || parsed.attributionScope === 'skill') && hasFailingScriptForSkill));

  if (shouldAttemptScriptRepair && candidateSkillId && drafterCtx) {
    const drafted = await draftScriptRepairProposal({
      userId,
      skillId: candidateSkillId,
      envelope,
      ...(proposal.targetScript ? { targetScript: proposal.targetScript } : {}),
      ...(proposal.errorSummary ? { errorSummary: proposal.errorSummary } : {}),
      attributionReason: parsed.reason,
      runModel: drafterCtx.runModel,
      signal: drafterCtx.signal,
      ...(drafterCtx.scanSkill ? { scan: drafterCtx.scanSkill } : {}),
    });
    if (!isAccountCurrent()) return null;
    if (drafted.drafted) {
      const record: CognitionProposal = {
        id: proposalId,
        workOrderId: `wo-bot-${envelope.id}`,
        action: 'modify',
        target: { kind: 'skill', id: candidateSkillId, title: drafted.targetTitle },
        skillPatches: drafted.patches,
        skillVerification: drafted.verification,
        ...(drafted.forkSource ? { skillForkSource: drafted.forkSource } : {}),
        skillErrorFingerprint: drafted.errorFingerprint,
        summary: drafted.summary || proposal.summary,
        evidence: {
          conversationIds: [],
          reviewIds: [envelope.id],
          usageReceiptIds: [],
          structuralIssueKeys: [],
        },
        evidenceDetails: [{
          kind: 'review',
          id: envelope.id,
          title: envelope.title,
          outcome: parsed.outcome,
          attribution: parsed.attribution,
          confidence: parsed.confidence,
          text: evidenceDetailText,
        }],
        evidenceLabels: [`review:${envelope.id}`, `evidence:${evidenceGrade}`, 'script_repair:verified'],
        ...commonAttribution,
        status: 'pending_review',
        createdAt: now,
      };
      await writeCognitionScanProposal(userId, record);
      const supersededIds = await supersedePriorEnvelopeProposals(userId, envelope, proposalId, now);
      notifyCognitionWrite(userId, 'cognition-scan', 'update');
      return { proposalId, supersededIds };
    }
    // Security/escalation blocks or active cooldown stop cleanly without falling back to noisy proposals.
    if (!drafted.drafted && 'reason' in drafted && (drafted.securityBlocked || drafted.reason === 'cooldown_active' || proposal.kind === 'script_repair')) {
      log.info('script repair skipped or blocked before approval', {
        userId,
        envelopeId: envelope.id,
        skillId: candidateSkillId,
        reason: drafted.reason,
        securityBlocked: Boolean(drafted.securityBlocked),
      });
      return null;
    }
  }

  if (proposal.kind === 'skill_patch' || parsed.attributionScope === 'skill') {
    const skillId = candidateSkillId;
    if (skillId && safeId(skillId)) {
      const safePatch = await buildSafeSelfBuiltSkillPatch(userId, skillId, proposal);
      if (safePatch) {
        if (!isAccountCurrent()) return null;
        const record: CognitionProposal = {
          id: proposalId,
          workOrderId: `wo-bot-${envelope.id}`,
          action: 'modify',
          target: { kind: 'skill', id: skillId, title: skillId },
          skillPatch: safePatch,
          summary: proposal.summary,
          evidence: {
            conversationIds: [],
            reviewIds: [envelope.id],
            usageReceiptIds: [],
            structuralIssueKeys: [],
          },
          evidenceDetails: [{
            kind: 'review',
            id: envelope.id,
            title: envelope.title,
            outcome: parsed.outcome,
            attribution: parsed.attribution,
            confidence: parsed.confidence,
            text: evidenceDetailText,
          }],
          evidenceLabels: [`review:${envelope.id}`, `evidence:${evidenceGrade}`],
          ...commonAttribution,
          status: 'pending_review',
          createdAt: now,
        };
        await writeCognitionScanProposal(userId, record);
        const supersededIds = await supersedePriorEnvelopeProposals(userId, envelope, proposalId, now);
        notifyCognitionWrite(userId, 'cognition-scan', 'update');
        return { proposalId, supersededIds };
      }
      // Non-self-built (builtin/marketplace), missing eval suite, or oversized skill:
      // route cleanly to an ONTOLOGY.md rule linking [[skill:<id>]].
      fallbackSkillLinkId = skillId;
    }
  }

  // Ontology rule proposal (global, space, or Bot-scoped `> 适用：bot=<botId>`).
  const targetDoc = await resolveTargetOntologyId(userId, parsed.attributionScope, envelope.spaceId);
  if (!targetDoc || !isAccountCurrent()) return null;
  const fullDoc = readOntologyMd(userId, targetDoc.ontologyId);
  const existingRule = fullDoc?.parsed.rules.find((r) => r.title === proposal.title);

  let condition = proposal.condition || '';
  if ((parsed.attributionScope === 'bot' || fallbackSkillLinkId) && envelope.botId) {
    const botPrefix = `bot=${envelope.botId}`;
    if (!condition.toLowerCase().includes(botPrefix.toLowerCase())) {
      condition = condition ? `${botPrefix}; ${condition}` : botPrefix;
    }
  }
  const ruleBody = fallbackSkillLinkId && !proposal.body.includes(`[[skill:${fallbackSkillLinkId}]]`)
    ? `${proposal.body}\n\n关联技能：[[skill:${fallbackSkillLinkId}]]`
    : proposal.body;

  const record: CognitionProposal = {
    id: proposalId,
    workOrderId: `wo-bot-${envelope.id}`,
    action: existingRule ? 'modify' : 'create',
    target: {
      kind: 'ontology',
      id: `md:${targetDoc.ontologyId}`,
      title: proposal.title,
      moduleId: targetDoc.ontologyId,
      version: targetDoc.version,
    },
    ...(targetDoc.version !== undefined ? { targetVersion: targetDoc.version } : {}),
    ontologyMdPatch: {
      ontologyId: targetDoc.ontologyId,
      ...(targetDoc.version !== undefined ? { expectedVersion: targetDoc.version } : {}),
      mutation: {
        kind: 'upsertRule',
        title: proposal.title,
        ...(existingRule ? { previousTitle: existingRule.title } : {}),
        ...(condition ? { condition } : {}),
        body: ruleBody,
      },
    },
    summary: proposal.summary,
    evidence: {
      conversationIds: [],
      reviewIds: [envelope.id],
      usageReceiptIds: [],
      structuralIssueKeys: [],
    },
    evidenceDetails: [{
      kind: 'review',
      id: envelope.id,
      title: envelope.title,
      outcome: parsed.outcome,
      attribution: parsed.attribution,
      confidence: parsed.confidence,
      text: evidenceDetailText,
    }],
    evidenceLabels: [`review:${envelope.id}`, `evidence:${evidenceGrade}`],
    ...commonAttribution,
    status: 'pending_review',
    createdAt: now,
  };
  await writeCognitionScanProposal(userId, record);
  const supersededIds = await supersedePriorEnvelopeProposals(userId, envelope, proposalId, now);
  notifyCognitionWrite(userId, 'cognition-scan', 'update');
  return { proposalId, supersededIds };
}

async function executeBotEnvelopeReview(
  userId: string,
  envelopeId: string,
  options: RunBotEnvelopeReviewOptions = {},
): Promise<BotKstarEnvelopeReview | null> {
  const isAccountCurrent = captureOptionalAccountGuard(userId);
  if (!isAccountCurrent()) return null;
  const envelope = await readBotKstarEnvelope(userId, envelopeId);
  if (!envelope || !isAccountCurrent()) return null;
  if (envelope.learningPolicy === 'denied' || envelope.phase !== 'closed') {
    const skipped: BotKstarEnvelopeReview = {
      status: 'skipped',
      reason: envelope.learningPolicy === 'denied' ? 'learning_policy_denied' : 'envelope_not_closed',
      updatedAt: nowIso(),
    };
    await updateBotKstarEnvelope(userId, envelopeId, (cur) => ({ ...cur, review: skipped }));
    return skipped;
  }

  const evidenceGrade = deriveEvidenceGrade(envelope);
  const deterministic = deriveDeterministicOutcome(envelope);

  let runModel = options.runModel;
  let heldReason: string | undefined;
  if (!runModel) {
    const policy = await resolveBackgroundModelPolicy(userId, {
      trigger: options.manual ? 'manual' : 'task_review',
      manual: options.manual,
      jobId: 'kstar-bot-review',
      stage: 'evolution',
      signal: options.signal,
    });
    if (policy.authorized && policy.runModel) {
      runModel = policy.runModel;
    } else {
      heldReason = policy.heldReason || 'background_model_unavailable';
    }
  }

  if (!isAccountCurrent()) return null;
  if (!runModel) {
    const heldReview: BotKstarEnvelopeReview = {
      status: 'held',
      outcome: deterministic.outcome,
      attribution: deterministic.attribution,
      attributionScope: envelope.botId ? 'bot' : 'global',
      ...(envelope.botId ? { targetBotId: envelope.botId } : {}),
      ...(envelope.spaceId ? { targetSpaceId: envelope.spaceId } : {}),
      reason: deterministic.reason,
      confidence: deterministic.confidence,
      evidenceGrade,
      heldReason,
      updatedAt: nowIso(),
    };
    await updateBotKstarEnvelope(userId, envelopeId, (cur) => ({ ...cur, review: heldReview }));
    notifyCognitionWrite(userId, 'kstar-envelope', 'update');
    return heldReview;
  }

  const payload = {
    envelopeId: envelope.id,
    botId: envelope.botId,
    spaceId: envelope.spaceId,
    triggerKind: envelope.triggerKind,
    engineTrack: envelope.engineTrack,
    goal: envelope.goalText,
    forecast: envelope.forecast,
    terminalVerdict: envelope.terminalVerdict,
    userConfirmation: envelope.userConfirmation,
    evidence: {
      finalStatus: envelope.evidence.finalStatus,
      failureCode: envelope.evidence.failureCode,
      producedFiles: envelope.evidence.producedFiles,
      milestoneResults: envelope.evidence.milestoneResults,
      toolCalls: envelope.evidence.toolCalls.slice(-20),
      ...(envelope.evidence.scriptExecutions?.length
        ? { scriptExecutions: envelope.evidence.scriptExecutions.slice(-12) }
        : {}),
      finalTextExcerpt: envelope.evidence.finalText?.slice(0, 800),
    },
    knowledge: {
      l1RuleIds: envelope.knowledge.l1RuleIds.slice(0, 20),
      l2ReadRefs: envelope.knowledge.l2ReadRefs.slice(0, 20),
      invokedSkills: envelope.knowledge.invokedSkills,
    },
  };

  try {
    const raw = await runModel({
      systemPrompt: buildBotReviewSystemPrompt(),
      message: JSON.stringify(payload),
      signal: options.signal,
    });
    if (!isAccountCurrent()) return null;
    const parsed = parseReviewJson(raw);
    if (!parsed) {
      const fallback: BotKstarEnvelopeReview = {
        status: 'completed',
        outcome: deterministic.outcome,
        attribution: deterministic.attribution,
        attributionScope: envelope.botId ? 'bot' : 'global',
        ...(envelope.botId ? { targetBotId: envelope.botId } : {}),
        ...(envelope.spaceId ? { targetSpaceId: envelope.spaceId } : {}),
        reason: deterministic.reason,
        confidence: deterministic.confidence,
        evidenceGrade,
        updatedAt: nowIso(),
      };
      await updateBotKstarEnvelope(userId, envelopeId, (cur) => ({ ...cur, review: fallback }));
      notifyCognitionWrite(userId, 'kstar-envelope', 'update');
      return fallback;
    }

    const emitted = await emitBotApprovalProposal(
      userId,
      envelope,
      parsed,
      evidenceGrade,
      isAccountCurrent,
      {
        runModel,
        signal: options.signal,
        ...(options.scanSkill ? { scanSkill: options.scanSkill } : {}),
      },
    );
    if (!isAccountCurrent()) return null;
    const review: BotKstarEnvelopeReview = {
      reviewId: `botrev-${envelope.id}`,
      status: 'completed',
      outcome: parsed.outcome,
      attribution: parsed.attribution,
      attributionScope: parsed.attributionScope,
      ...(envelope.botId ? { targetBotId: envelope.botId } : {}),
      ...(envelope.spaceId ? { targetSpaceId: envelope.spaceId } : {}),
      ...(parsed.targetSkillId ? { targetSkillId: parsed.targetSkillId } : {}),
      reason: parsed.reason,
      ...(parsed.lesson ? { lesson: parsed.lesson } : {}),
      confidence: parsed.confidence,
      evidenceGrade,
      updatedAt: nowIso(),
    };
    const supersededSet = new Set(emitted?.supersededIds || []);
    await updateBotKstarEnvelope(userId, envelopeId, (cur) => {
      const retained = (cur.proposalIds || []).filter((id) => !supersededSet.has(id));
      const nextProposalIds = emitted?.proposalId
        ? [...new Set([...retained, emitted.proposalId])]
        : retained;
      return {
        ...cur,
        review,
        ...(nextProposalIds.length || cur.proposalIds ? { proposalIds: nextProposalIds } : {}),
      };
    });
    notifyCognitionWrite(userId, 'kstar-envelope', 'update');
    return review;
  } catch (error) {
    if (!isAccountCurrent()) return null;
    const errMsg = error instanceof Error ? error.message : String(error);
    log.warn('bot envelope async review degraded', { userId, envelopeId, error: errMsg });
    const heldReview: BotKstarEnvelopeReview = {
      status: 'held',
      outcome: deterministic.outcome,
      attribution: deterministic.attribution,
      reason: deterministic.reason,
      confidence: deterministic.confidence,
      evidenceGrade,
      heldReason: errMsg.includes('cancel') ? 'cancelled' : 'review_model_failed',
      updatedAt: nowIso(),
    };
    await updateBotKstarEnvelope(userId, envelopeId, (cur) => ({ ...cur, review: heldReview }));
    notifyCognitionWrite(userId, 'kstar-envelope', 'update');
    return heldReview;
  }
}

export async function runBotEnvelopeReview(
  userId: string,
  envelopeId: string,
  options: RunBotEnvelopeReviewOptions = {},
): Promise<BotKstarEnvelopeReview | null> {
  const key = `${userId}:${envelopeId}`;
  const existing = inflightReviews.get(key);
  if (existing) return existing;
  const work = executeBotEnvelopeReview(userId, envelopeId, options).finally(() => {
    inflightReviews.delete(key);
    const queued = pendingReruns.get(key);
    if (queued) {
      pendingReruns.delete(key);
      scheduleBotEnvelopeReview(userId, envelopeId, queued);
    }
  });
  inflightReviews.set(key, work);
  return work;
}

export function scheduleBotEnvelopeReview(
  userId: string,
  envelopeId: string,
  options: { manual?: boolean } = {},
): void {
  const key = `${userId}:${envelopeId}`;
  if (inflightReviews.has(key) || scheduledReviews.has(key)) {
    const prev = pendingReruns.get(key);
    pendingReruns.set(key, { manual: Boolean(prev?.manual || options.manual) });
    return;
  }
  scheduledReviews.add(key);

  scheduleBootBackground(
    'kstar:bot-envelope-review',
    async (signal) => {
      scheduledReviews.delete(key);
      try {
        await runBotEnvelopeReview(userId, envelopeId, {
          manual: options.manual,
          signal,
        });
      } catch {
        // Detached background review never throws to scheduler.
      }
    },
    0,
    { resourceClass: 'model', preferIdle: !options.manual, recentActivityMs: 0 },
  );
}

/**
 * Persists an inline BOT user verdict (`met | missed | skipped`) from the chat
 * confirmation bar and triggers manual-exempt async review / proposal drafting
 * whenever the user flags a miss or supplies feedback.
 */
export async function confirmBotEnvelopeReview(
  userId: string,
  input: ConfirmBotEnvelopeReviewInput,
): Promise<BotTaskKstarEnvelopeRecord> {
  if (!safeId(input.envelopeId)) throw new Error('invalid kstar envelope id');
  if (!['met', 'missed', 'skipped'].includes(input.verdict)) {
    throw new Error('invalid kstar envelope verdict');
  }
  const cleanNote = typeof input.note === 'string' ? input.note.trim().slice(0, 1_500) : undefined;
  const decidedAt = nowIso();
  const shouldRerun = input.verdict === 'missed' || (input.verdict === 'met' && Boolean(cleanNote));
  const updated = await updateBotKstarEnvelope(userId, input.envelopeId, (current) => ({
    ...current,
    userConfirmation: {
      status: input.verdict,
      ...(cleanNote ? { note: cleanNote } : {}),
      ...(current.botId ? { actorBotId: current.botId } : {}),
      decidedAt,
    },
    ...(shouldRerun
      ? {
        review: {
          ...(current.review ?? {}),
          status: 'pending' as const,
          updatedAt: decidedAt,
        },
      }
      : {}),
    ...(cleanNote && input.verdict === 'missed'
      ? {
        evidence: {
          ...current.evidence,
          userCorrections: [...current.evidence.userCorrections, cleanNote],
        },
      }
      : {}),
  }));
  if (!updated) throw new Error('kstar envelope not found');

  notifyCognitionWrite(userId, 'kstar-envelope', 'update');

  // Trigger manual-exempt review/proposal generation on miss or explicit note.
  if (shouldRerun) {
    scheduleBotEnvelopeReview(userId, updated.id, { manual: true });
  }
  return updated;
}
