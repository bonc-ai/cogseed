import { z } from 'zod';
import { invokeContract } from './bridge';
import { invalidateBotComposerModelCache } from './composerTools';

export const thinkingLevel = z.enum(['auto', 'off', 'low', 'high']);
export const localExecMode = z.enum(['workspace_approval', 'all_files_approval', 'all_files_auto']);

export function desktopSetting<S extends z.ZodTypeAny>(
  channel: string, result: S, payload: unknown = {}, opts: { acceptFailure?: true } = {},
) {
  return invokeContract({ channel, result, ...(opts.acceptFailure ? { acceptFailure: true as const } : {}) }, payload);
}

let layoutQueue = Promise.resolve();
export function fitThreadWindow(compact: boolean, details: boolean) {
  // Keep successive toggles in order even if resolving the desktop account is slow.
  layoutQueue = layoutQueue.then(async () => {
    await desktopSetting('app.threadLayout', z.object({ ok: z.literal(true) }), { compact, details });
  }).catch(() => {
    // The responsive grid also supports hosts without native resizing.
  });
}

const enabled = z.object({ enabled: z.boolean() });
const level = z.object({ level: thinkingLevel });
const localExec = z.object({ mode: localExecMode });
const a2a = z.object({
  discoverable: z.boolean(), assistantQuestions: z.boolean(),
  source: z.enum(['hub', 'local', 'unavailable']).optional(),
});
export const generalSettings = {
  load: () => Promise.all([
    desktopSetting('prefs.getThinkingLevel', level),
    desktopSetting('prefs.getTaskNotifications', enabled),
    desktopSetting('prefs.getCloseToTray', enabled),
    desktopSetting('permissions.getLocalExec', localExec),
  ]).then(([thinking, notifications, close, tools]) => ({
    level: thinking.level,
    notifications: notifications.enabled,
    closeToTray: close.enabled,
    mode: tools.mode,
  })),
  level: (value: z.infer<typeof thinkingLevel>) =>
    desktopSetting('prefs.setThinkingLevel', level, { level: value }).then(result => result.level),
  notifications: (value: boolean) =>
    desktopSetting('prefs.setTaskNotifications', enabled, { enabled: value }).then(result => result.enabled),
  closeToTray: (value: boolean) =>
    desktopSetting('prefs.setCloseToTray', enabled, { enabled: value }).then(result => result.enabled),
  getCommunication: () => desktopSetting('prefs.getA2A', a2a),
  communication: (key: 'discoverable' | 'assistantQuestions', value: boolean) =>
    desktopSetting('prefs.setA2A', enabled, { key, enabled: value }).then(result => result.enabled),
  mode: (value: z.infer<typeof localExecMode>) =>
    desktopSetting('permissions.setLocalExecMode', localExec, { mode: value }).then(result => result.mode),
};

const recycleBatch = z.object({
  kind: z.string().optional(),
  source: z.string().optional(),
  id: z.string(),
  label: z.string().optional(),
  display_title: z.string().optional(),
  display_summary: z.string().optional(),
  created_at_ms: z.number(),
  paths_preview: z.array(z.string()).optional(),
  items: z.array(z.object({ path: z.string() })).optional(),
});
export type RecycleBatch = z.infer<typeof recycleBatch>;
export const dataSettings = {
  root: () => desktopSetting('app.dataRootPath', z.object({ path: z.string() })),
  openRoot: () => desktopSetting('app.openDataRoot', z.object({ ok: z.literal(true) })),
  list: () => desktopSetting('recycle.list', z.object({ batches: z.array(recycleBatch) })).then(result => result.batches),
  restore: (id: string) => desktopSetting('recycle.restore', z.object({
    restored: z.number(), skipped_paths: z.array(z.string()).optional(), failed_paths: z.array(z.string()),
  }), { id }),
  remove: (id: string) => desktopSetting('recycle.delete', z.object({ deleted: z.boolean() }), { id }),
};

const entry = z.object({
  entryId: z.string(),
  provider: z.string(),
  profileId: z.string(),
  providerLabel: z.string(),
  model: z.string(),
  modelName: z.string().optional(),
  profileLabel: z.string(),
  profileMasked: z.string().optional(),
  oauthExpired: z.boolean().optional(),
  modelAvailable: z.boolean().optional(),
});
const modelProvider = z.object({
  id: z.string(),
  label: z.string(),
  providerKind: z.enum(['builtin', 'custom']),
  supportsApiKey: z.boolean(),
  manualModel: z.boolean().optional(),
});
const modelAuthorization = z.object({
  authorizationId: z.string(),
  label: z.string(),
  masked: z.string().optional(),
  unbound: z.boolean(),
  models: z.array(z.object({ entryId: z.string() })),
});
export type DesktopModelEntry = z.infer<typeof entry>;
export type DesktopModelAuthorization = z.infer<typeof modelAuthorization>;
export const MODEL_ENTRIES_CHANGED = 'cogseed:model-entries-changed';

const connectionResult = z.object({ ok: z.boolean(), durationMs: z.number().optional(), error: z.string().optional() });

export async function testModelConnection(entry: DesktopModelEntry) {
  const response = entry.provider.startsWith('cp:')
    ? await desktopSetting('customProviders.model.test', connectionResult,
      { providerId: entry.provider.slice(3), modelId: entry.model }, { acceptFailure: true })
    : await desktopSetting('auth.testConnection', connectionResult,
      { provider: entry.provider, model: entry.model, profileId: entry.profileId }, { acceptFailure: true });
  if (response.ok) return { status: 'ok', durationMs: response.durationMs } as const;
  const reason = response.error ?? '';
  if (/\b(401|403|unauthorized|forbidden)\b|invalid api key|no credential|profile not found/i.test(reason)) return { status: 'auth' } as const;
  if (/not supported|unsupported|no test-connection|not registered|no models registered/i.test(reason)) return { status: 'unsupported' } as const;
  if (/network|fetch failed|ECONN|ENOTFOUND|ETIMEDOUT|timed? ?out|timeout/i.test(reason)) return { status: 'network' } as const;
  return { status: 'failed' } as const;
}

async function notifyModelEntriesChanged<T>(operation: Promise<T>, changed: (result: T) => boolean): Promise<T> {
  const result = await operation;
  if (changed(result)) {
    invalidateBotComposerModelCache();
    window.dispatchEvent(new Event(MODEL_ENTRIES_CHANGED));
  }
  return result;
}

export const modelSettings = {
  entries: () => desktopSetting('auth.listEntries', z.object({ entries: z.array(entry) }), {
    includeUnavailable: true,
  }).then(result => result.entries),
  authorizations: () => desktopSetting('modelAuthorizations.list', z.object({ authorizations: z.array(modelAuthorization) }))
    .then(result => result.authorizations),
  providers: () => desktopSetting('auth.listProviders', z.object({ providers: z.array(modelProvider) }))
    .then(result => result.providers.filter(provider => provider.providerKind === 'builtin' && provider.supportsApiKey)),
  models: (provider: string) => desktopSetting('auth.listModels', z.object({
    models: z.array(z.object({ id: z.string(), name: z.string() })),
  }), { provider }).then(result => result.models),
  complete: (providerId: string, model: string, apiKey: string, requestId: string) =>
    notifyModelEntriesChanged(desktopSetting('modelAuthorizations.complete', z.object({ ok: z.literal(true) }), {
      providerId, apiKey, requestId, defaultModel: model, selectedModels: [model],
      source: 'manual', authType: 'api_key', providerKind: 'builtin',
    }), result => result.ok),
  remove: (entryId: string) =>
    notifyModelEntriesChanged(desktopSetting('auth.removeEntry', z.object({ removed: z.boolean() }), { entryId }),
      result => result.removed),
  removeAuthorization: (authorizationId: string) =>
    notifyModelEntriesChanged(desktopSetting('modelAuthorizations.remove', z.object({ removed: z.boolean() }), { authorizationId }),
      result => result.removed),
  reorder: (orderedIds: string[]) =>
    notifyModelEntriesChanged(desktopSetting('auth.reorderEntries', z.object({ entries: z.array(entry) }), { orderedIds }),
      () => true),
  hasConfigured: () => desktopSetting('model.hasConfigured', z.object({ configured: z.boolean() }))
    .then(result => result.configured),
};

const accountStatus = z.object({
  signed_in: z.boolean(),
  release_enabled: z.boolean(),
  hub_reachable: z.boolean(),
});
export const accountSettings = {
  status: () => desktopSetting('hub-account.status', z.object({ status: accountStatus })).then(result => result.status),
  me: () => desktopSetting('hub-account.me', z.object({ me: z.object({ account: z.object({
    community_profile: z.object({ display_name: z.string().nullable() }).optional(),
    login_id: z.string().nullish(),
    phone: z.object({ masked: z.string() }).nullish(),
  }) }) })).then(result => result.me.account),
  login: () => desktopSetting('hub-account.start_login', z.object({ started: z.literal(true) })),
  logout: () => desktopSetting('hub-account.logout', z.object({ signed_out: z.literal(true) })),
  desktopAccess: () => desktopSetting('hub-account.desktopAccess', z.object({
    state: z.enum(['ready', 'signed_out', 'unavailable']),
  })).then(result => result.state),
  preferenceKey: () => desktopSetting('hub-account.preferenceKey', z.object({
    key: z.string().min(1),
  })).then(result => result.key),
  openLegal: (document: 'terms' | 'privacy') => desktopSetting('hub-account.openLegal',
    z.object({ opened: z.literal(true) }), { document }),
};

const onboardingStatus = z.object({ completed: z.boolean() });
export const onboardingSettings = {
  status: () => desktopSetting('prefs.getOnboarding', onboardingStatus).then(result => result.completed),
  complete: () => desktopSetting('prefs.setOnboarding', z.object({ completed: z.literal(true) }), { completed: true }),
};

const guardrailStatus = z.object({
  scanner: z.enum(['present', 'absent_by_build', 'broken']),
  scannerIntegrity: z.enum(['verified', 'tampered', 'unpinned', 'unreadable']),
  sentryEngineVersion: z.string(),
  sentryRulesetVersion: z.string(),
  declarationEngineVersion: z.string().optional(),
  declarationIntegrity: z.enum(['verified', 'tampered', 'unpinned', 'unreadable']).optional(),
  scannerAbsentByBuild: z.boolean().optional(),
  rules: z.object({
    total: z.number(), groups: z.array(z.string()), hardBlock: z.number(), versioned: z.boolean(),
  }).optional(),
  capabilities: z.array(z.object({
    id: z.string(), status: z.string(), method: z.string().optional(), reason: z.string().optional(),
  }).passthrough()).optional(),
  externalTools: z.array(z.object({ id: z.string(), available: z.boolean() }).passthrough()).optional(),
  signaturePacks: z.object({
    vulnerabilityDb: z.object({ entries: z.number(), asOf: z.string() }).passthrough().nullable().optional(),
    yaraRules: z.number(),
  }).passthrough().optional(),
  interpreter: z.string().optional(),
}).strip();
const securityVerdict = z.object({
  key: z.enum(['blocked', 'blocked_overridden', 'risk', 'declaration', 'pass', 'unchecked', 'paused']),
  rule: z.string().optional(),
  level: z.enum(['EXTREME', 'MEDIUM', 'LOW']).optional(),
  overrideUntil: z.number().optional(),
  overrideAt: z.number().optional(),
  overrideReason: z.string().optional(),
  loadable: z.boolean(),
}).strip();
const trustReceipt = z.object({
  skillId: z.string(),
  decision: z.string(),
  securityNotable: z.boolean().optional(),
  verdict: securityVerdict.optional(),
  verdictSource: z.string().optional(),
  scannedAt: z.string().optional(),
  rulesetVersion: z.string().optional(),
  scannerVersion: z.string().optional(),
  scanner: z.string().optional(),
  isolated: z.boolean().optional(),
  rulesDegraded: z.boolean().optional(),
  violationCount: z.number().optional(),
  securityScore: z.number().optional(),
  topRule: z.string().optional(),
  topLevel: z.string().optional(),
  userOverride: z.object({
    outcome: z.string().optional(), at: z.number().optional(),
    expiresAt: z.number().optional(), reason: z.string().optional(),
  }).passthrough().optional(),
  declarationCheck: z.object({
    status: z.string(), engineResult: z.string().optional(),
    findings: z.array(z.object({
      ruleId: z.string(), severity: z.string(), message: z.string(),
    }).passthrough()).optional(),
  }).passthrough().optional(),
  attackSurface: z.object({
    egressPoints: z.number().optional(), dynamicExecPoints: z.number().optional(),
    persistencePoints: z.number().optional(), hasBinaries: z.boolean().optional(),
  }).passthrough().optional(),
  instructionRisk: z.record(z.unknown()).optional(),
}).strip();

const evidenceFinding = z.object({
  ruleId: z.string(),
  severity: z.string(),
  originalSeverity: z.string().optional(),
  demoted: z.boolean().optional(),
  confidence: z.string().optional(),
  category: z.string().optional(),
  file: z.string().optional(),
  line: z.number().nullable().optional(),
  description: z.string().optional(),
  remediation: z.string().optional(),
  hardBlock: z.boolean().optional(),
  context: z.string().optional(),
  cwe: z.array(z.string()).optional(),
  owaspLlm: z.array(z.string()).optional(),
  owaspAgentic: z.array(z.string()).optional(),
  owaspAst: z.array(z.string()).optional(),
  references: z.array(z.string()).optional(),
  derived: z.string().optional(),
  example: z.boolean().optional(),
  fingerprint: z.string(),
  suppressed: z.boolean().optional(),
  suppressedReason: z.string().optional(),
  suppressionRefused: z.boolean().optional(),
}).passthrough();

const securityEvidence = z.object({
  skillId: z.string(),
  scannedAt: z.string(),
  schemaVersion: z.string().optional(),
  outcome: z.string(),
  score: z.number().nullable().optional(),
  riskClassification: z.string().optional(),
  recommendation: z.string().optional(),
  hardBlocked: z.boolean().optional(),
  confirmedCritical: z.boolean().optional(),
  scannerVersion: z.string().optional(),
  rulesetVersion: z.string().optional(),
  override: z.object({
    outcome: z.string(), at: z.number(),
    expiresAt: z.number().optional(), reason: z.string().optional(),
  }).passthrough().optional(),
  isolated: z.boolean().optional(),
  externalSkill: z.boolean().optional(),
  scanMode: z.string().optional(),
  rulesDegraded: z.boolean().optional(),
  rulesSource: z.string().optional(),
  warning: z.string().optional(),
  unavailableReason: z.string().optional(),
  severityCounts: z.record(z.number()).optional(),
  findings: z.array(evidenceFinding),
  scoreBreakdown: z.object({
    rawPenalty: z.number().optional(),
    penalty: z.number().optional(),
    byCategory: z.array(z.object({
      category: z.string(), count: z.number().optional(),
      penalty: z.number().optional(), capped: z.boolean().optional(),
    }).passthrough()).optional(),
    floors: z.array(z.string()).optional(),
  }).passthrough().optional(),
  coverage: z.object({
    filesScanned: z.number().optional(),
    bytesScanned: z.number().optional(),
    ruleCount: z.number().optional(),
    ruleGroups: z.array(z.string()).optional(),
    hardBlockRules: z.number().optional(),
    rulesetResolved: z.boolean().optional(),
    rulesetVersion: z.string().optional(),
    vulnerabilityDb: z.object({
      status: z.string().optional(), entries: z.number().optional(), asOf: z.string().optional(),
    }).passthrough().nullable().optional(),
    signaturePack: z.object({
      status: z.string().optional(), rules: z.number().optional(), errors: z.number().optional(),
    }).passthrough().nullable().optional(),
    externalTools: z.record(z.unknown()).optional(),
    derivedViews: z.record(z.unknown()).optional(),
    derivedFindings: z.number().optional(),
    invalidRules: z.array(z.object({
      id: z.string(), where: z.string().optional(), error: z.string().optional(),
    }).passthrough()).optional(),
    scanTier: z.string().optional(),
  }).passthrough().optional(),
  frameworkSummary: z.object({
    owaspLlm: z.array(z.object({
      id: z.string(), title: z.string().optional(), count: z.number(), rules: z.array(z.string()).optional(),
    }).passthrough()).optional(),
    owaspAgentic: z.array(z.object({
      id: z.string(), title: z.string().optional(), count: z.number(), rules: z.array(z.string()).optional(),
    }).passthrough()).optional(),
    owaspAst: z.array(z.object({
      id: z.string(), title: z.string().optional(), count: z.number(), rules: z.array(z.string()).optional(),
    }).passthrough()).optional(),
  }).passthrough().optional(),
  structuralSummary: z.object({
    fileCount: z.number().optional(), totalBytes: z.number().optional(),
    executableCount: z.number().optional(), archiveCount: z.number().optional(),
    symlinkCount: z.number().optional(),
    topExtensions: z.array(z.object({ ext: z.string(), count: z.number() })).optional(),
  }).passthrough().optional(),
  dependencyManifests: z.record(z.unknown()).optional(),
  baseline: z.record(z.unknown()).optional(),
  attackSurface: z.object({
    egressPoints: z.number().optional(), dynamicExecPoints: z.number().optional(),
    persistencePoints: z.number().optional(), hasBinaries: z.boolean().optional(),
  }).passthrough().optional(),
  requiredMitigations: z.array(z.object({ id: z.string(), name: z.string() })).optional(),
  limitations: z.array(z.string()).optional(),
  instructionRisk: z.record(z.unknown()).optional(),
  localRedLines: z.array(z.string()).optional(),
  blockingRules: z.array(z.string()).optional(),
  scanTier: z.string().optional(),
}).passthrough();

const acceptance = z.object({
  fingerprint: z.string(),
  ruleId: z.string(),
  file: z.string(),
  reason: z.string(),
  expiresAt: z.string(),
  expired: z.boolean(),
}).passthrough();

const compositionSkill = z.object({
  skillId: z.string(),
  capabilities: z.array(z.string()),
  score: z.number().nullable().optional(),
  decision: z.string().optional(),
  analyzed: z.boolean().optional(),
}).passthrough();

const compositionPath = z.object({
  id: z.string(),
  severity: z.string(),
  participants: z.array(z.string()),
  capabilities: z.array(z.string()),
}).passthrough();

const compositionReport = z.object({
  skills: z.array(compositionSkill),
  paths: z.array(compositionPath),
  coverage: z.object({
    analyzedSkills: z.number(),
    resolvableSkills: z.number(),
    unresolvedSkills: z.number(),
    budgetLimited: z.boolean(),
    cacheHits: z.number().optional(),
    rulesetVersion: z.string().optional(),
  }).passthrough(),
}).passthrough();

const okResult = z.object({ ok: z.boolean(), error: z.string().optional() }).passthrough();
const exportResult = z.object({
  ok: z.boolean(), canceled: z.boolean().optional(), path: z.string().optional(), reason: z.string().optional(),
}).passthrough();

export type SecurityGuardrailStatus = z.output<typeof guardrailStatus>;
export type SecurityTrustReceipt = z.output<typeof trustReceipt>;
export type SecurityEvidence = z.output<typeof securityEvidence>;
export type SecurityAcceptance = z.output<typeof acceptance>;
export type SecurityCompositionReport = z.output<typeof compositionReport>;

export const securitySettings = {
  status: () => desktopSetting('skills.security.status', z.object({ status: guardrailStatus })).then(result => result.status),
  receipts: () => desktopSetting('skills.trust.list', z.object({ receipts: z.array(trustReceipt) })).then(result => result.receipts),
  reverify: (skillId: string) => desktopSetting('skills.trust.reverify', z.object({
    result: z.object({
      skillId: z.string().optional(),
      decision: z.string().optional(),
      rescanned: z.boolean().optional(),
      canceled: z.boolean().optional(),
    }).passthrough().optional(),
  }).passthrough(), { skillId, force: true }).then(result => result.result ?? {}),
  cancelReverify: (skillId: string) => desktopSetting('skills.trust.cancel',
    z.object({ canceled: z.boolean() }), { skillId }),
  report: (skillId: string) => desktopSetting('skills.security.report', z.object({
    ok: z.boolean(),
    reason: z.string().optional(),
    evidence: securityEvidence.optional(),
    verdict: securityVerdict.optional(),
  }).passthrough(), { skillId }, { acceptFailure: true }),
  acceptances: (skillId: string) => desktopSetting('skills.security.acceptances',
    z.object({ acceptances: z.array(acceptance) }), { skillId }).then(result => result.acceptances),
  accept: (skillId: string, finding: {
    fingerprint: string; ruleId: string; file: string; reason: string; days: number; severity: string;
  }) => desktopSetting('skills.security.accept', okResult, { skillId, ...finding }, { acceptFailure: true }),
  revoke: (skillId: string, fingerprint: string) =>
    desktopSetting('skills.security.revoke', okResult, { skillId, fingerprint }, { acceptFailure: true }),
  composition: () => desktopSetting('skills.security.composition', compositionReport),
  grantOverride: (skillId: string, reason: string, days: number) =>
    desktopSetting('skills.security.grantOverride', okResult, { skillId, reason, days }, { acceptFailure: true }),
  revokeOverride: (skillId: string) =>
    desktopSetting('skills.security.revokeOverride', okResult, { skillId }, { acceptFailure: true }),
  saveExport: (args: { skillId?: string; format?: string }) =>
    desktopSetting('skills.security.saveExport', exportResult, args, { acceptFailure: true }),
};

const updateInfo = z.object({ latest_version: z.string() }).passthrough();
const autoUpdateStatus = z.object({
  state: z.string(),
  version: z.string().optional(),
  percent: z.number().optional(),
  message: z.string().optional(),
  reason: z.string().optional(),
}).passthrough();
export type UpdateStatus = z.output<typeof autoUpdateStatus>;
export function parseUpdateStatus(value: unknown): UpdateStatus | null {
  const parsed = autoUpdateStatus.safeParse(value);
  return parsed.success ? parsed.data : null;
}
const updateState = z.object({
  latest_info: updateInfo.optional(),
  install: z.object({ version: z.string(), attempts: z.number().optional() }).passthrough().optional(),
  downloaded: z.object({ version: z.string() }).passthrough().optional(),
}).passthrough();
const updateBootGuard = z.object({
  unstable: z.boolean(),
  installMissed: z.boolean().optional(),
  reason: z.string().optional(),
}).passthrough();
export const updateSettings = {
  get: () => desktopSetting('updates.getState', z.object({
    current_version: z.string(),
    has_update: z.boolean(),
    install_ready: z.boolean(),
    state: updateState,
    auto_install: z.object({ version: z.string() }).passthrough().nullable().optional(),
    boot_guard: updateBootGuard.nullable().optional(),
    download: z.object({
      phase: z.string(),
      version: z.string().optional(),
      received: z.number(),
      total: z.number(),
      percent: z.number(),
      error: z.string().optional(),
      resumable: z.boolean().optional(),
    }).passthrough().optional(),
  }).passthrough()),
  check: () => desktopSetting('updates.check', z.object({
    checked: z.boolean(), has_update: z.boolean(), current_version: z.string(), info: updateInfo.optional(),
  }), { manual: true }),
  download: () => desktopSetting('updates.download', z.object({ ok: z.literal(true) })),
  open: () => desktopSetting('updates.open', z.object({ opened: z.literal(true) })),
  autoStatus: () => desktopSetting('updates.autoStatus', z.object({ status: autoUpdateStatus })).then(result => result.status),
  autoRetry: () => desktopSetting('updates.autoRetry', z.object({ status: autoUpdateStatus })).then(result => result.status),
  autoInstall: () => desktopSetting('updates.autoInstall', z.object({ status: autoUpdateStatus })).then(result => result.status),
};

const hubDevice = z.object({
  device_id: z.string(),
  device_name: z.string().optional(),
  device_os: z.string().optional(),
  is_current: z.boolean(),
  first_seen_at: z.string().optional(),
  last_seen_at: z.string().optional(),
  active_sessions: z.number().optional(),
  status: z.string().optional(),
}).passthrough();
const hubConsent = z.object({
  consent_id: z.string(),
  scope: z.string(),
  granted: z.boolean(),
  granted_at: z.string().nullable().optional(),
  revoked_at: z.string().nullable().optional(),
  consent_version: z.string().optional(),
}).passthrough();

export type HubDevice = z.output<typeof hubDevice>;
export type HubConsent = z.output<typeof hubConsent>;

export const hubAccountSecurity = {
  devices: () => desktopSetting('hub-account.devices', z.object({ devices: z.array(hubDevice) }))
    .then(result => result.devices),
  revokeDevice: (deviceId: string) => desktopSetting('hub-account.revoke_device',
    z.object({ revoked_sessions: z.number() }), { device_id: deviceId }),
  consents: () => desktopSetting('hub-account.consents', z.object({ consents: z.array(hubConsent) }))
    .then(result => result.consents),
  setConsent: (scope: string) => desktopSetting('hub-account.set_consent',
    z.object({ consent: hubConsent }), { scope }).then(result => result.consent),
  revokeConsent: (scope: string) => desktopSetting('hub-account.revoke_consent',
    z.object({ consent: hubConsent }), { scope }).then(result => result.consent),
};
