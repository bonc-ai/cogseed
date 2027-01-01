import { z } from 'zod';
import { invokeContract } from './bridge';
import { listSkills } from './connections';

const scanPatchRow = z.object({
  key: z.string(),
  value: z.string().default(''),
  before: z.string().optional(),
  structured: z.boolean().optional(),
}).passthrough();

const scanRef = z.object({
  kind: z.string().optional(),
  title: z.string().optional(),
  version: z.number().optional(),
}).passthrough();

const skillPatchDiffItem = z.object({
  file: z.string(),
  action: z.enum(['modify', 'create']).default('modify'),
  find: z.string().optional(),
  replace: z.string().optional(),
  content: z.string().optional(),
  before: z.string().optional(),
  after: z.string().optional(),
  addedLines: z.number().optional(),
  removedLines: z.number().optional(),
}).passthrough();

const skillVerificationGate = z.object({
  gate: z.string(),
  ok: z.boolean(),
  detail: z.string().default(''),
}).passthrough();

const skillVerificationSchema = z.object({
  allPassed: z.boolean(),
  gates: z.array(skillVerificationGate).default([]),
  evalSummary: z.object({
    total: z.number(),
    passed: z.number(),
    scriptCases: z.number(),
    baselineReproduced: z.boolean().optional(),
    caseResults: z.array(z.object({
      id: z.string(),
      script: z.string(),
      ok: z.boolean(),
      exitCode: z.number(),
      detail: z.string().optional(),
    }).passthrough()).optional(),
  }).passthrough().optional(),
  plainExplanation: z.string().optional(),
  verifiedAt: z.string().optional(),
}).passthrough();

const skillForkSourceSchema = z.object({
  sourceKind: z.enum(['marketplace', 'system']),
  sourceTitle: z.string(),
  sourceVersion: z.string(),
}).passthrough();

const scanProposal = z.object({
  action: z.string(),
  target: scanRef.optional(),
  mergeInto: scanRef.optional(),
  patch: z.array(scanPatchRow).optional(),
  skillPatch: z.object({
    file: z.string(),
    find: z.string().optional(),
    replace: z.string().optional(),
    content: z.string().optional(),
  }).passthrough().optional(),
  skillPatches: z.array(skillPatchDiffItem).optional(),
  skillVerification: skillVerificationSchema.optional(),
  skillForkSource: skillForkSourceSchema.optional(),
  createRecord: z.object({
    kind: z.string().optional(),
    name: z.string().optional(),
    description: z.string().optional(),
    requirement: z.string().optional(),
    value: z.string().optional(),
    body: z.string().optional(),
  }).passthrough().optional(),
  evidenceCounts: z.object({
    conversations: z.number().default(0),
    reviews: z.number().default(0),
    usage: z.number().default(0),
    structural: z.number().default(0),
  }).optional(),
  evidenceLabels: z.array(z.string()).optional(),
  moduleTitle: z.string().optional(),
  targetRecordKind: z.string().optional(),
  evidenceItems: z.array(z.object({
    kind: z.string(),
    outcome: z.string().optional(),
    attribution: z.string().optional(),
    title: z.string().optional(),
    turns: z.number().nullable().optional(),
    text: z.string().optional(),
  }).passthrough()).optional(),
  sourceBotId: z.string().optional(),
  sourceSpaceId: z.string().optional(),
  sourceEnvelopeId: z.string().optional(),
  sourceTriggerKind: z.enum(['interactive', 'routine', 'delegated']).optional(),
  evidenceGrade: z.enum(['hard', 'soft']).optional(),
  status: z.string().optional(),
  resolvedAt: z.string().optional(),
  resolution: z.object({
    decision: z.enum(['approve', 'reject']),
    actor: z.enum(['user', 'system']),
    at: z.string(),
    ontologyRevision: z.number().optional(),
    skillVersion: z.string().optional(),
    reason: z.string().optional(),
  }).passthrough().optional(),
}).passthrough();

const inbox = z.object({
  id: z.string(),
  kind: z.string(),
  title: z.string(),
  detail: z.string().optional(),
  at: z.string().optional(),
  status: z.string().optional(),
  resolvedAt: z.string().optional(),
  actions: z.array(z.string()).optional(),
  urgency: z.string().optional(),
  assetIds: z.array(z.string()).optional(),
  scan: scanProposal.optional(),
});

const inboxAction = z.enum(['approve', 'reject']);

const skill = z.object({
  id: z.string(),
  title: z.string(),
  displayTitle: z.string().optional(),
  description: z.string(),
  version: z.string(),
  status: z.string(),
  source: z.string().optional(),
  includedAt: z.string().optional(),
  usage: z.object({
    tasks: z.number().optional(),
    succeededTasks: z.number().optional(),
    lastUsedAt: z.string().optional(),
    count: z.number().optional(),
    lastAt: z.string().optional(),
    lastVersion: z.string().optional(),
  }).passthrough().transform(value => {
    const tasks = value.tasks ?? value.count ?? 0;
    const lastUsedAt = value.lastUsedAt ?? value.lastAt;
    return {
      ...value,
      tasks,
      succeededTasks: value.succeededTasks ?? 0,
      count: tasks,
      ...(lastUsedAt ? { lastUsedAt, lastAt: lastUsedAt } : {}),
    };
  }).optional(),
  versionSummary: z.object({
    count: z.number().default(0),
    current: z.string().optional(),
    lastAt: z.string().optional(),
  }).passthrough().optional(),
  reference: z.object({
    id: z.string(),
    versionPolicy: z.string().optional(),
    targetVersion: z.number().optional(),
  }).optional(),
}).passthrough();

const modelCandidate = z.object({
  provider: z.string(),
  model: z.string(),
});
const configuredModel = modelCandidate.extend({
  label: z.string(),
  available: z.boolean().optional(),
  configured: z.boolean().optional(),
}).passthrough();
const settings = z.object({
  enabled: z.boolean(),
  nightlyStart: z.string(),
  nightlyEnd: z.string(),
  modelCandidates: z.array(modelCandidate).optional(),
}).passthrough();
const run = z.object({
  runId: z.string(),
  trigger: z.enum(['nightly', 'manual', 'catchup']),
  startedAt: z.string(),
  finishedAt: z.string().optional(),
  aborted: z.boolean().optional(),
  interrupted: z.boolean().optional(),
  status: z.string().optional(),
  reason: z.string().optional(),
  windowKey: z.string().optional(),
  scanned: z.number(),
  evaluated: z.number(),
  skipped: z.number(),
  blocked: z.number().optional(),
  failed: z.number(),
  counts: z.object({
    conversations: z.number().optional(),
    inspected: z.number().optional(),
    candidates: z.number().optional(),
    findings: z.number().optional(),
    pending: z.number().optional(),
    awaiting: z.number().optional(),
    blocked: z.number().optional(),
  }).optional(),
});
const runItem = z.object({
  title: z.string(),
  outcome: z.string(),
  reasons: z.array(z.string()),
  at: z.string(),
  stage: z.enum(['conversation', 'inspection', 'evolution']).optional(),
  conversationId: z.string().optional(),
  candidateIds: z.array(z.string()).optional(),
  findingKey: z.string().optional(),
  targets: z.array(z.object({
    kind: z.enum(['ontology', 'skill']),
    status: z.string(),
    candidateId: z.string().optional(),
    skillId: z.string().optional(),
  })).optional(),
});
const ok = z.literal(true);

const skillEvolutionGate = z.object({
  gate: z.string(),
  ok: z.boolean(),
  detail: z.string().optional(),
}).passthrough();

const skillEvolutionProposal = z.object({
  id: z.string(),
  skillId: z.string(),
  title: z.string().optional(),
  mode: z.string().optional(),
  status: z.string(),
  baseVersion: z.string().optional(),
  rationale: z.string().default(''),
  evidenceRefs: z.array(z.string()).default([]),
  gates: z.array(skillEvolutionGate).default([]),
  promotedVersion: z.string().optional(),
  eval: z.object({ status: z.string() }).optional(),
  createdAt: z.string(),
  updatedAt: z.string().optional(),
}).passthrough();

const nightly = z.object({
  ok,
  settings,
  window: z.object({ state: z.string(), nextRunAt: z.string().optional() }),
  runtime: z.object({
    running: z.boolean(),
    stopRequested: z.boolean(),
    total: z.number(),
    done: z.number(),
    phase: z.string().optional(),
    currentTitle: z.string().optional(),
  }),
  modelSelection: z.object({
    source: z.enum(['system-first', 'custom']),
    configured: z.array(configuredModel),
    effective: z.array(configuredModel),
  }).passthrough().optional(),
  backgroundModelPolicy: z.object({
    authorized: z.boolean(),
    source: z.enum(['custom', 'system-first', 'none']),
    heldReason: z.string().optional(),
  }).passthrough().optional(),
  recentRuns: z.array(run),
  lastRun: run.extend({ items: z.array(runItem).optional() }).nullable().optional(),
}).passthrough();

export type InboxItem = z.output<typeof inbox>;
export type ScanProposalDetail = z.output<typeof scanProposal>;
export type SkillPatchDiffItem = z.output<typeof skillPatchDiffItem>;
export type SkillVerification = z.output<typeof skillVerificationSchema>;
export type SkillForkSource = z.output<typeof skillForkSourceSchema>;
export type InboxAction = z.output<typeof inboxAction>;
export type CognitionSkill = z.output<typeof skill>;
export type NightlyStatus = z.output<typeof nightly>;
export type NightlyRunItem = z.output<typeof runItem>;
export type NightlySettings = z.output<typeof settings>;
export type SkillEvolutionProposal = z.output<typeof skillEvolutionProposal>;

export interface InboxProposalUpdateInput {
  summary?: string;
  title?: string;
  body?: string;
  condition?: string;
  exception?: string;
  description?: string;
}

export function directInboxActions(item: InboxItem): InboxAction[] {
  return (item.actions ?? []).flatMap(value => {
    const action = inboxAction.safeParse(value);
    return action.success ? [action.data] : [];
  });
}

export function isSkillEvolutionPending(proposal: SkillEvolutionProposal): boolean {
  return proposal.status === 'staged' || proposal.status === 'confirmed';
}

export async function readSkillEvolutionProposals(skillId?: string): Promise<SkillEvolutionProposal[]> {
  return (await invokeContract({
    channel: 'skills.evolution.list',
    result: z.object({ proposals: z.array(skillEvolutionProposal) }),
  }, skillId ? { skillId, limit: 10 } : { limit: 200 })).proposals;
}

export async function confirmSkillEvolutionProposal(skillId: string, proposalId: string) {
  return (await invokeContract({
    channel: 'skills.evolution.confirm',
    result: z.object({
      result: z.object({ confirmed: z.boolean(), reason: z.string().optional() }).passthrough(),
    }),
  }, { skillId, proposalId, acknowledgedAt: new Date().toISOString() })).result;
}

export async function promoteSkillEvolutionProposal(skillId: string, proposalId: string) {
  return (await invokeContract({
    channel: 'skills.evolution.promote',
    result: z.object({
      result: z.object({
        promoted: z.boolean(),
        reason: z.string().optional(),
        version: z.string().optional(),
        revisionId: z.string().optional(),
      }).passthrough(),
    }),
  }, { skillId, proposalId, acknowledgedAt: new Date().toISOString() })).result;
}

export async function rejectSkillEvolutionProposal(
  skillId: string,
  proposalId: string,
  reason?: string,
): Promise<SkillEvolutionProposal | undefined> {
  return (await invokeContract({
    channel: 'skills.evolution.reject',
    result: z.object({
      ok,
      proposal: skillEvolutionProposal.optional(),
    }).passthrough(),
  }, {
    skillId,
    proposalId,
    ...(reason?.trim() ? { reason: reason.trim() } : {}),
  })).proposal;
}

export async function readCognitionInbox() {
  return (await invokeContract({
    channel: 'cognition.inbox.list', result: z.object({ ok, items: z.array(inbox), resolved: z.array(inbox).optional() }),
  }, {})).items;
}

export async function readCognitionInboxBundle(): Promise<{ items: InboxItem[]; resolved: InboxItem[] }> {
  const res = await invokeContract({
    channel: 'cognition.inbox.list', result: z.object({ ok, items: z.array(inbox), resolved: z.array(inbox).optional() }),
  }, {});
  return { items: res.items, resolved: res.resolved ?? [] };
}

export async function resolveInboxItem(id: string, action: InboxAction) {
  return invokeContract({
    channel: 'cognition.inbox.resolve', result: z.object({ ok, status: z.string(), target: z.string() }),
  }, { id, action });
}

export async function updateInboxProposal(id: string, patch: InboxProposalUpdateInput) {
  return invokeContract({
    channel: 'cognition.inbox.update',
    result: z.object({ ok, proposal: z.record(z.unknown()) }),
  }, { id, ...patch });
}

export async function readCognitionSkills() {
  return (await invokeContract({
    channel: 'cognition.twoHomes.read', result: z.object({ ok, result: z.object({ items: z.array(skill) }) }),
  }, { home: 'skill' })).result.items;
}

export async function readCognitionSkillCandidates() {
  const skills = await listSkills();
  return skills.filter(skill => skill.source === 'custom' && !skill.ownerAgent
    && skill.category !== 'external' && !skill.cognitionOwned);
}

export function markCognitionSkill(skillId: string) {
  return invokeContract({
    channel: 'cognition.skills.mark', result: z.object({ ok }),
  }, { skillId, source: 'manual' });
}

export async function readCognitionSkillMarkdown(skillId: string): Promise<{ content: string; path?: string }> {
  const res = await invokeContract({
    channel: 'skills.read',
    result: z.object({ ok, content: z.string(), path: z.string().optional() }).passthrough(),
  }, { source: 'custom', id: skillId, file: 'SKILL.md' });
  return { content: res.content, path: res.path };
}

export async function readCognitionSkillVersions(skillId: string) {
  const { summary } = await invokeContract({
    channel: 'skills.versions.summary',
    result: z.object({ ok, summary: z.object({
      skillId: z.literal(skillId),
      version: z.string().optional(),
      versions: z.array(z.object({
        version: z.string(),
        revisionId: z.string().optional(),
        at: z.string(),
        note: z.string().optional(),
      })),
    }) }),
  }, { skillId });
  return summary;
}

export function readNightlyStatus() {
  return invokeContract({ channel: 'kstar.nightly.status', result: nightly }, {});
}

export async function readNightlyRun(runId: string) {
  return (await invokeContract({
    channel: 'kstar.nightly.run.read',
    result: z.object({ ok, run: z.object({ runId: z.literal(runId), items: z.array(runItem).optional() }) }),
  }, { runId })).run;
}

export function writeNightlySettings(patch: Partial<NightlySettings>) {
  return invokeContract({
    channel: 'kstar.nightly.settings.update', result: z.object({ ok, settings }),
  }, patch);
}

export function startNightlyRun() {
  return invokeContract({
    channel: 'kstar.nightly.run', result: z.object({ ok, accepted: z.boolean(), reason: z.string().optional() }),
  }, {});
}

export function stopNightlyRun() {
  return invokeContract({
    channel: 'kstar.nightly.stop', result: z.object({ ok, stopping: z.boolean() }),
  }, {});
}

const observabilitySummary = z.object({
  asOf: z.string(),
  retrieval: z.object({
    standingExposureCount: z.number(),
    readReceiptCount: z.number(),
    readRecordCount: z.number(),
    usageReceiptCount: z.number(),
    emptyResultCount: z.number(),
    adoptionRate: z.number().nullable(),
    sampleCount: z.number(),
  }).passthrough(),
  writeStability: z.object({
    ontologyMd: z.object({
      documentCount: z.number(),
      totalVersions: z.number(),
      byActor: z.object({
        user: z.number().default(0),
        system: z.number().default(0),
        migration: z.number().default(0),
      }).optional(),
      rollbackCount: z.number(),
      proposalOutcomes: z.object({
        applied: z.number(),
        superseded: z.number(),
        rejected: z.number(),
        pending: z.number(),
      }).passthrough(),
      directWriteConflicts: z.number().nullable(),
      gateBlocks: z.number().nullable(),
    }).passthrough(),
    skills: z.object({
      evolutionTargets: z.object({
        applied: z.number(),
        awaitingConfirmation: z.number(),
        rejected: z.number(),
        failed: z.number(),
        rolledBack: z.number(),
        skipped: z.number(),
      }).passthrough(),
      taskUsage: z.object({
        skillCount: z.number().default(0),
        totalTasks: z.number().default(0),
        succeededTasks: z.number().default(0),
      }).optional(),
    }).passthrough(),
  }).passthrough(),
  evolutionApproval: z.object({
    proposals: z.object({
      total: z.number(),
      pendingReview: z.number(),
      applied: z.number(),
      rejected: z.number(),
      superseded: z.number(),
      approvalRate: z.number().nullable(),
      labeledApprovalCount: z.number(),
    }).passthrough(),
    reviews: z.object({
      total: z.number(),
      confirmed: z.number(),
      pending: z.number(),
      rejected: z.number(),
      skipped: z.number(),
      labeledApprovalCount: z.number(),
      byOutcome: z.record(z.number()).optional(),
      byAttribution: z.record(z.number()).optional(),
    }).passthrough(),
  }).passthrough(),
  regressionSafety: z.object({
    observedTotal: z.number(),
    watching: z.number(),
    healthy: z.number(),
    rolledBack: z.number(),
    rollbackBlocked: z.number(),
    rollbackRate: z.number().nullable(),
    skillRolledBack: z.number().optional(),
  }).passthrough(),
  latencyAndCost: z.object({
    turnCount: z.number(),
    failedTurns: z.number(),
    cancelledTurns: z.number().optional(),
    toolCallTotal: z.number().optional(),
    durationP95Ms: z.number().nullable(),
    durationSampleCount: z.number(),
    toolRetryCount: z.number(),
    toolFailureCount: z.number(),
    episodeCount: z.number(),
    requirementCount: z.number(),
    envelopeCount: z.number().optional(),
  }).passthrough(),
}).passthrough();

export type ObservabilitySummary = z.output<typeof observabilitySummary>;

export async function readCognitionObservabilitySummary(): Promise<ObservabilitySummary | null> {
  const { summary } = await invokeContract({
    channel: 'cognition.observability.summary',
    result: z.object({ ok, summary: observabilitySummary.nullable().optional() }),
  }, {});
  return summary ?? null;
}
