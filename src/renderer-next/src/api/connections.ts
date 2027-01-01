import { z } from 'zod';
import { invokeContract } from './bridge';

const connectorStatus = z.object({
  kind: z.string(),
}).strip();

const connectorTool = z.object({
  name: z.string(),
}).strip();

const connectorSchema = z.object({
  id: z.string(),
  display_name: z.string(),
  origin: z.enum(['catalog', 'custom']).optional(),
  enabled: z.boolean().optional(),
  status: connectorStatus.optional(),
  email_settings: z.object({
    address: z.string(), host: z.string(), port: z.number(), security: z.string(), username: z.string(),
  }).optional(),
  enabled_subtools: z.array(z.string()).nullable().optional(),
  tools_cache: z.array(connectorTool).optional(),
}).strip();

const connectorsContract = {
  channel: 'connectors.list',
  result: z.object({ instances: z.array(connectorSchema) }).strip(),
} as const;

const skillSecurity = z.object({
  status: z.string(),
  verdict: z.object({
    key: z.enum(['blocked', 'blocked_overridden', 'risk', 'declaration', 'pass', 'unchecked', 'paused']),
    rule: z.string().optional(),
    level: z.enum(['EXTREME', 'MEDIUM', 'LOW']).optional(),
    overrideUntil: z.number().optional(),
    overrideAt: z.number().optional(),
    overrideReason: z.string().optional(),
    loadable: z.boolean().optional(),
  }).strip().optional(),
  reason: z.string().optional(),
  scannedAt: z.string().optional(),
  validatorVersion: z.string().optional(),
  findingCount: z.number().optional(),
  securityScore: z.number().optional(),
  scannerVersion: z.string().optional(),
  rulesetVersion: z.string().optional(),
  isolated: z.boolean().optional(),
  rulesDegraded: z.boolean().optional(),
  scanner: z.enum(['deep', 'local']).optional(),
  verdictSource: z.enum(['local', 'deep']).optional(),
  userOverride: z.object({
    outcome: z.string().optional(), at: z.number().optional(),
    expiresAt: z.number().optional(), reason: z.string().optional(),
  }).passthrough().optional(),
}).strip();
const skillSchema = z.object({
  id: z.string(),
  name: z.string(),
  source: z.string(),
  description_zh: z.string().optional(),
  description_en: z.string().optional(),
  enabled: z.boolean(),
  bundled: z.boolean().optional(),
  readOnly: z.boolean().optional(),
  version: z.string().optional(),
  marketplace_published_at: z.number().optional(),
  marketplace_updated_at: z.number().optional(),
  status: z.string().optional(),
  category: z.string().optional(),
  ownerAgent: z.string().optional(),
  cognitionOwned: z.boolean().optional(),
  security: skillSecurity.optional(),
}).strip();

const skillsContract = {
  channel: 'skills.list',
  result: z.object({ skills: z.array(skillSchema) }).strip(),
} as const;

export type Connector = z.output<typeof connectorSchema>;
export type Skill = z.output<typeof skillSchema>;

export async function listConnectors() {
  return (await invokeContract(connectorsContract, {})).instances;
}

export async function listSkills() {
  return (await invokeContract(skillsContract, {})).skills;
}

const connectorToggleContract = {
  channel: 'connectors.set_enabled',
  result: z.object({ ok: z.literal(true), enabled: z.boolean() }).passthrough(),
} as const;

const skillToggleContract = {
  channel: 'skills.setEnabled',
  result: z.object({ ok: z.literal(true), enabled: z.boolean() }).passthrough(),
} as const;

export async function setConnectorEnabled(id: string, enabled: boolean) {
  return invokeContract(connectorToggleContract, { id, enabled });
}

export async function setSkillEnabled(id: string, enabled: boolean) {
  return invokeContract(skillToggleContract, { id, enabled });
}

const catalogEntry = z.object({
  id: z.string().min(1), display_name: z.string().min(1),
  auth_mode: z.string(), availability: z.string().optional(), runtime_installable: z.boolean().optional(),
  interactive_auth: z.object({ kind: z.string() }).optional(),
});
export type ConnectorEntry = z.output<typeof catalogEntry>;

export async function connectorCatalog() {
  return (await invokeContract({ channel: 'connectors.catalog', result: z.object({ catalog: z.array(catalogEntry) }) }, {})).catalog;
}

export const authorizationResult = z.object({
  catalog_id: z.string(), attempt_id: z.string().min(1),
  result: z.enum(['success', 'failure', 'cancelled']), code: z.string().optional(),
});
export type AuthorizationResult = z.output<typeof authorizationResult>;

export const startAuthorization = (catalog_id: string) => invokeContract({
  channel: 'connectors.start_oauth', result: z.object({ started: z.literal(true), attempt_id: z.string().min(1) }),
}, { catalog_id });
export const cancelAuthorization = (catalog_id: string, attempt_id: string) => invokeContract({
  channel: 'connectors.cancel_oauth', result: z.object({ cancelled: z.boolean() }),
}, { catalog_id, attempt_id });
export const prepareRuntime = (catalog_id: string) => invokeContract({
  channel: 'connectors.prepare_runtime', result: z.object({ ready: z.literal(true) }),
}, { catalog_id });
export const cancelRuntime = (catalog_id: string) => invokeContract({
  channel: 'connectors.cancel_runtime', result: z.object({ cancelled: z.boolean() }),
}, { catalog_id });
export const removeConnector = (id: string) => invokeContract({
  channel: 'connectors.remove', result: z.object({ removed: z.boolean() }),
}, { id });
const installed = z.object({ instance: connectorSchema });
export const refreshConnector = (id: string) => invokeContract({
  channel: 'connectors.refresh', result: installed,
}, { id });
export const connectEmail = (catalog_id: string, address: string, password: string, settings?: {
  host: string; port: number; security: string; username: string;
}) => invokeContract({ channel: 'connectors.connect_email', result: installed }, { catalog_id, address, password, settings });
export const connectToken = (catalog_id: string, credential: string) => invokeContract({
  channel: 'connectors.connect_interactive_token', result: z.object({ ok: z.literal(true), id: z.string(), status: connectorStatus }),
}, { catalog_id, credential });
export const addCustomConnector = (display_name: string, transport:
  | { kind: 'streamable-http'; url: string; headers: Record<string, string> }
  | { kind: 'stdio'; command: string; args: string[]; env: Record<string, string> }) => invokeContract({
  channel: 'connectors.add_custom', result: installed,
}, { display_name, transport });

export const connectorInstall = z.object({
  cid: z.string().min(1), request_id: z.string().min(1), display_name: z.string(), summary: z.string(),
  kind: z.enum(['stdio', 'streamable-http']),
});
export type ConnectorInstall = z.output<typeof connectorInstall>;
export const answerConnectorInstall = (request_id: string, approved: boolean) => invokeContract({
  channel: 'connectors.install_confirm_response', result: z.object({ handled: z.boolean() }),
}, { request_id, approved });

/** Read-only skills from external packages and the global skill folders. They are shown
 *  under "My skills → local" and never offered contribution or marketplace actions. */
export const openSkillSchema = z.object({
  id: z.string(),
  name: z.string(),
  description: z.string().optional(),
  source: z.string().optional(),
  enabled: z.boolean().optional(),
  package_name: z.string().optional(),
  package_kind: z.string().optional(),
  package_enabled: z.boolean().optional(),
}).passthrough();
export type OpenSkill = z.output<typeof openSkillSchema>;

export async function listOpenSkills() {
  return (await invokeContract({
    channel: 'skills.listOpen',
    result: z.object({ ok: z.boolean().optional(), skills: z.array(openSkillSchema) }).passthrough(),
  }, {})).skills;
}

export async function getGlobalSkillRootsEnabled(): Promise<boolean> {
  return (await invokeContract({
    channel: 'skills.getGlobalRootsEnabled',
    result: z.object({ enabled: z.boolean() }).passthrough(),
  }, {})).enabled;
}

export async function setGlobalSkillRootsEnabled(enabled: boolean): Promise<boolean> {
  return (await invokeContract({
    channel: 'skills.setGlobalRootsEnabled',
    result: z.object({ ok: z.literal(true), enabled: z.boolean() }).passthrough(),
  }, { enabled })).enabled;
}

export async function createCustomSkill(input: { name: string; description?: string; category?: string }) {
  return (await invokeContract({
    channel: 'skills.create',
    result: z.object({ skill: z.object({ id: z.string() }).passthrough() }).passthrough(),
  }, input)).skill;
}

const importedSkillResult = z.object({ skill: z.object({ id: z.string() }).passthrough() }).passthrough();

export async function createSkillFromUrl(input: { name?: string; description?: string; url: string }) {
  return (await invokeContract({ channel: 'skills.createFromUrl', result: importedSkillResult }, input)).skill;
}

export async function createSkillFromDir(input: { name?: string; description?: string; srcDir: string }) {
  return (await invokeContract({ channel: 'skills.createFromDir', result: importedSkillResult }, input)).skill;
}

export async function updateCustomSkill(id: string, updates: { name?: string; description?: string; category?: string }) {
  return (await invokeContract({
    channel: 'skills.update',
    result: z.object({ skill: z.object({ id: z.string() }).passthrough() }).passthrough(),
  }, { id, updates })).skill;
}

export async function pickSkillImportDir(): Promise<{ cancelled: boolean; path?: string }> {
  const result = await invokeContract({
    channel: 'skills.pickImportDir',
    result: z.object({ cancelled: z.boolean(), path: z.string().optional() }).passthrough(),
  }, {});
  return { cancelled: result.cancelled, ...(result.path ? { path: result.path } : {}) };
}

export async function removeSkillPackage(name: string): Promise<{ ok?: boolean; error?: string; stdout?: string }> {
  return await invokeContract({
    channel: 'packages.action',
    acceptFailure: true,
    result: z.object({ ok: z.boolean().optional(), error: z.string().optional(), stdout: z.string().optional() }).passthrough(),
  }, { command: 'remove', name });
}

export type SkillTreeNode = {
  name: string;
  path: string;
  type: string;
  ext?: string;
  children?: SkillTreeNode[];
};

const skillTreeResultSchema = z.object({
  ok: z.boolean().optional(),
  tree: z.array(z.unknown()).optional(),
  error: z.string().optional(),
}).passthrough();

export async function readCustomSkillTree(id: string): Promise<{
  ok?: boolean; tree: SkillTreeNode[]; error?: string;
}> {
  const result = await invokeContract({
    channel: 'skills.tree', result: skillTreeResultSchema,
  }, { source: 'custom', id });
  return {
    ...result,
    tree: (result.tree ?? []) as SkillTreeNode[],
  };
}

const skillFileResultSchema = z.object({
  ok: z.boolean().optional(),
  content: z.string().optional(),
  ext: z.string().optional(),
  path: z.string().optional(),
  error: z.string().optional(),
}).passthrough();

export async function readCustomSkillFile(id: string, file: string) {
  return await invokeContract({
    channel: 'skills.read', result: skillFileResultSchema,
  }, { source: 'custom', id, file });
}

export async function writeCustomSkillFile(id: string, file: string, content: string): Promise<{ written: boolean }> {
  return await invokeContract({
    channel: 'skills.writeFile', result: z.object({ written: z.boolean() }).passthrough(),
  }, { id, file, content });
}

const skillVersionEntrySchema = z.object({
  version: z.string(), revisionId: z.string().optional(), at: z.string(), note: z.string().optional(),
  operation: z.string().optional(), manifestHash: z.string().optional(), rollbackScope: z.string().optional(),
  restoredFromVersion: z.string().optional(), canRollback: z.boolean(),
}).passthrough();

const skillVersionSummarySchema = z.object({
  skillId: z.string(), version: z.string().optional(),
  currentRevisionId: z.string().optional(), currentManifestHash: z.string().optional(),
  baselineStatus: z.string().optional(), versions: z.array(skillVersionEntrySchema),
}).passthrough();

export type SkillVersionSummary = z.output<typeof skillVersionSummarySchema>;
export type SkillVersionEntry = z.output<typeof skillVersionEntrySchema>;

export async function readSkillVersionSummary(skillId: string): Promise<SkillVersionSummary> {
  return (await invokeContract({
    channel: 'skills.versions.summary',
    result: z.object({ ok: z.boolean().optional(), summary: skillVersionSummarySchema }).passthrough(),
  }, { skillId })).summary;
}

const skillDiffLineSchema = z.object({ type: z.string(), text: z.string() }).passthrough();
const skillFileDiffSchema = z.object({
  path: z.string(), status: z.string(), lines: z.array(skillDiffLineSchema).optional(),
  truncated: z.boolean().optional(),
}).passthrough();
const skillTreeDiffSchema = z.object({
  added: z.number(), modified: z.number(), deleted: z.number(), unchanged: z.number(),
  files: z.array(skillFileDiffSchema),
}).passthrough();

export type SkillTreeDiff = z.output<typeof skillTreeDiffSchema>;

const skillRollbackPreviewSchema = z.object({
  skillId: z.string(), currentVersion: z.string().optional(), currentRevisionId: z.string().optional(),
  currentManifestHash: z.string().optional(), targetVersion: z.string(),
  targetRevisionId: z.string().optional(), targetManifestHash: z.string().optional(),
  nextVersion: z.string().optional(), rollbackScope: z.string(), diff: skillTreeDiffSchema.optional(),
}).passthrough();

export type SkillRollbackPreview = z.output<typeof skillRollbackPreviewSchema>;

export async function readSkillVersionDiff(skillId: string, fromVersion: string, toVersion: string): Promise<SkillTreeDiff> {
  return (await invokeContract({
    channel: 'skills.versions.diff',
    result: z.object({ ok: z.boolean().optional(), diff: skillTreeDiffSchema }).passthrough(),
  }, { skillId, fromVersion, toVersion })).diff;
}

export async function previewSkillRollback(skillId: string, version: string): Promise<SkillRollbackPreview> {
  return (await invokeContract({
    channel: 'skills.versions.rollback.preview',
    result: z.object({ ok: z.boolean().optional(), preview: skillRollbackPreviewSchema }).passthrough(),
  }, { skillId, version })).preview;
}

export async function rollbackSkillVersion(skillId: string, version: string, expected: {
  manifestHash?: string; revisionId?: string;
}): Promise<unknown> {
  return (await invokeContract({
    channel: 'skills.versions.rollback',
    result: z.object({ ok: z.boolean().optional(), result: z.unknown().optional() }).passthrough(),
  }, {
    skillId, version,
    ...(expected.manifestHash ? { expectedManifestHash: expected.manifestHash } : {}),
    ...(expected.revisionId ? { expectedRevisionId: expected.revisionId } : {}),
  })).result;
}
