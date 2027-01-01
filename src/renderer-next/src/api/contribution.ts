import { z } from 'zod';
import { invokeContract } from './bridge';
import type { SecurityDeclaration } from '../contributionSecurity';

const identitySchema = z.object({ outcome: z.string(), reason: z.string().optional() }).passthrough();
export type ContributionIdentity = z.output<typeof identitySchema>;

const componentsSchema = z.object({ ready: z.boolean(), blocking: z.array(z.unknown()).optional() }).passthrough();

const previewFileSchema = z.object({ path: z.string(), size: z.number(), sha256: z.string() }).passthrough();
export type ContributionPreviewFile = z.output<typeof previewFileSchema>;

const previewSchema = z.object({
  files: z.array(previewFileSchema), totalBytes: z.number(), digest: z.string(),
}).passthrough();
export type ContributionPreview = z.output<typeof previewSchema>;

const declarationsSchema = z.object({
  origin: z.unknown().nullable().optional(),
  terms: z.unknown().nullable().optional(),
  maintenance: z.unknown().nullable().optional(),
}).passthrough();

export type ContributionDeclarations = z.output<typeof declarationsSchema>;

const completionSchema = z.object({
  present: z.object({
    name: z.string().optional(), description: z.string().optional(), version: z.string().optional(),
    security_manifest: z.string().optional(),
  }).passthrough().optional(),
  missing: z.array(z.string()).optional(),
  conflicts: z.array(z.unknown()).optional(),
}).passthrough();

export type ContributionCompletion = z.output<typeof completionSchema>;

const blockingIssueSchema = z.object({
  code: z.string(),
  rule: z.string(),
  path: z.string().optional(),
  skill: z.string().optional(),
  message: z.string().optional(),
}).passthrough();
export type ContributionBlockingIssue = z.output<typeof blockingIssueSchema>;

const admissionSchema = z.object({
  outcome: z.string(),
  // `renderableAdmission` (main) always includes `reason`; it is null on pass.
  // Normalize that wire value to undefined for the existing UI checks.
  reason: z.string().nullish().transform(value => value ?? undefined),
  componentsBlocking: z.array(z.unknown()).optional(),
  /** Agent admission blocking items: code, rule, field path (C-03-safe projection). */
  blocking: z.array(blockingIssueSchema).optional(),
}).passthrough();
export type ContributionAdmission = z.output<typeof admissionSchema>;

export async function readContributionPreflight() {
  return await invokeContract({
    channel: 'contribution.preflight',
    result: z.object({ identity: identitySchema, components: componentsSchema }).passthrough(),
  }, {});
}

const startSchema = z.object({
  identity: identitySchema,
  token: z.string().nullable().optional(),
  declarations: declarationsSchema.optional(),
  admission: admissionSchema.optional(),
  completion: completionSchema.optional(),
  preview: previewSchema.nullable().optional(),
}).passthrough();

export type ContributionStartResult = z.output<typeof startSchema>;

export async function startSkillContribution(skillId: string): Promise<ContributionStartResult> {
  return await invokeContract({
    channel: 'contribution.start', result: startSchema,
  }, { skill_id: skillId });
}

const agentHintSchema = z.object({
  kind: z.string(), file: z.string(), line: z.number(), excerpt: z.string(),
}).passthrough();

const agentStartSchema = z.object({
  identity: identitySchema,
  token: z.string().nullable().optional(),
  declarations: declarationsSchema.optional(),
  admission: admissionSchema.optional(),
  preview: previewSchema.nullable().optional(),
  bundledSkills: z.array(z.string()).optional(),
  hints: z.array(agentHintSchema).optional(),
}).passthrough();

export type AgentContributionStartResult = z.output<typeof agentStartSchema>;

export async function startAgentContribution(agentId: string): Promise<AgentContributionStartResult> {
  return await invokeContract({
    channel: 'contribution.agent.start', result: agentStartSchema,
  }, { agent_id: agentId });
}

export async function confirmAgentContribution(token: string, digest: string, acknowledgeHints: boolean) {
  return await invokeContract({
    channel: 'contribution.agent.confirm', acceptFailure: true,
    result: z.object({
      confirmed: z.boolean(), reason: z.string().optional(),
      missing: z.array(z.string()).optional(), preview: previewSchema.optional(),
      count: z.number().optional(), violations: z.unknown().optional(),
    }).passthrough(),
  }, { token, digest, acknowledge_hints: acknowledgeHints });
}

export async function submitAgentContribution(token: string, version: string, options: {
  targetContentId?: string; replaceConfirmed?: boolean;
} = {}): Promise<ContributionSubmitResult> {
  return await invokeContract({
    channel: 'contribution.agent.submit', acceptFailure: true,
    result: z.object({
      ok: z.boolean().optional(), delivery: z.string().optional(), reason: z.string().optional(),
      result: z.unknown().optional(), error: z.unknown().optional(),
    }).passthrough(),
  }, {
    token, version,
    ...(options.targetContentId ? { target_content_id: options.targetContentId } : {}),
    ...(options.replaceConfirmed === true ? { replace_confirmed: true } : {}),
  }) as ContributionSubmitResult;
}

export async function readContributionTerms() {
  return await invokeContract({
    channel: 'contribution.terms',
    result: z.object({ state: z.unknown() }).passthrough(),
  }, {});
}

export async function declareContribution(token: string, payload: {
  kind: 'origin' | 'terms' | 'maintenance';
  origin_type?: 'original' | 'derived_from_hub' | 'third_party';
  note?: string;
  forked_from?: { content_id: string; version: string } | null;
}) {
  return await invokeContract({
    channel: 'contribution.declare',
    result: z.object({
      declarations: declarationsSchema.optional(),
      missing: z.array(z.string()).optional(),
      terms_state: z.unknown().optional(),
    }).passthrough(),
  }, { token, ...payload });
}

export async function readContributionFile(token: string, path: string) {
  return await invokeContract({
    channel: 'contribution.readFile',
    result: z.object({
      content: z.string().nullable(), binary: z.boolean(), size: z.number(),
    }).passthrough(),
  }, { token, path });
}

export async function completeContribution(token: string, payload: {
  name?: string; description?: string; version?: string; security_manifest?: string;
  security_declaration?: SecurityDeclaration;
}) {
  return await invokeContract({
    channel: 'contribution.complete',
    result: z.object({
      admission: admissionSchema.optional(),
      completion: completionSchema.optional(),
      preview: previewSchema.nullable().optional(),
    }).passthrough(),
  }, { token, ...payload });
}

export async function recheckContribution(token: string) {
  return await invokeContract({
    channel: 'contribution.recheck',
    result: z.object({
      admission: admissionSchema.optional(),
      completion: completionSchema.optional(),
      preview: previewSchema.nullable().optional(),
      hints: z.array(agentHintSchema).optional(),
      bundledSkills: z.array(z.string()).optional(),
    }).passthrough(),
  }, { token });
}

export async function confirmContribution(token: string, digest: string) {
  return await invokeContract({
    channel: 'contribution.confirm',
    acceptFailure: true,
    result: z.object({
      confirmed: z.boolean(),
      reason: z.string().optional(),
      missing: z.array(z.string()).optional(),
      preview: previewSchema.optional(),
      terms_state: z.unknown().optional(),
    }).passthrough(),
  }, { token, digest });
}

export type ContributionSubmitResult = {
  ok?: boolean;
  delivery?: string;
  reason?: string;
  result?: unknown;
  error?: unknown;
};

export async function submitContribution(token: string, payload: {
  target_content_id?: string; replace_confirmed?: boolean;
} = {}): Promise<ContributionSubmitResult> {
  return await invokeContract({
    channel: 'contribution.submit',
    acceptFailure: true,
    result: z.object({
      ok: z.boolean().optional(), delivery: z.string().optional(), reason: z.string().optional(),
      result: z.unknown().optional(), error: z.unknown().optional(),
    }).passthrough(),
  }, { token, ...payload }) as ContributionSubmitResult;
}

export async function cancelContribution(token: string) {
  return await invokeContract({
    channel: 'contribution.cancel',
    result: z.object({ cancelled: z.boolean() }).passthrough(),
  }, { token });
}

export async function abortContributionUpload(token: string) {
  return await invokeContract({
    channel: 'contribution.abortUpload',
    result: z.object({ cancelled: z.boolean() }).passthrough(),
  }, { token });
}

export async function readContributionSubmission(submissionId: string) {
  return await invokeContract({
    channel: 'contribution.submission', acceptFailure: true,
    result: z.object({
      ok: z.boolean().optional(), reason: z.string().optional(),
      result: z.unknown().optional(), error: z.unknown().optional(),
    }).passthrough(),
  }, { submission_id: submissionId });
}

export async function endAllContributions() {
  return await invokeContract({
    channel: 'contribution.endAll',
    result: z.object({ ended: z.number().or(z.boolean()) }).passthrough(),
  }, {});
}

export async function withdrawPendingContribution(submissionId: string) {
  return await invokeContract({
    channel: 'contribution.withdrawPending', acceptFailure: true,
    result: z.object({ ok: z.boolean().optional(), reason: z.string().optional(), result: z.unknown().optional(), error: z.unknown().optional() }).passthrough(),
  }, { submission_id: submissionId });
}

export async function requestContributionWithdrawal(contentId: string, reason: string) {
  return await invokeContract({
    channel: 'contribution.requestWithdrawal', acceptFailure: true,
    result: z.object({ ok: z.boolean().optional(), reason: z.string().optional(), result: z.unknown().optional(), error: z.unknown().optional() }).passthrough(),
  }, { content_id: contentId, reason });
}

export async function readContributionWithdrawalHistory(contentId: string) {
  return await invokeContract({
    channel: 'contribution.withdrawalHistory', acceptFailure: true,
    result: z.object({ ok: z.boolean().optional(), result: z.unknown().optional(), error: z.unknown().optional() }).passthrough(),
  }, { content_id: contentId });
}

export async function readMyContributions(refresh = false) {
  return await invokeContract({
    channel: 'contribution.mine', acceptFailure: true,
    result: z.object({ ok: z.boolean().optional(), reason: z.string().optional(), stale: z.boolean().optional(), cache: z.unknown().optional() }).passthrough(),
  }, { refresh });
}
