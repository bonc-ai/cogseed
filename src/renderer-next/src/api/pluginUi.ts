import { z } from 'zod';
import { invokeContract } from './bridge';

const infoSchema = z.object({
  name: z.string(),
  display_name: z.string().optional(),
  kind: z.string(),
  enabled: z.boolean(),
  version: z.string().optional(),
  latest_version: z.string().optional(),
  roles: z.array(z.string()).optional(),
  license: z.object({ model: z.string().optional(), unit: z.string().optional() }).optional(),
  skill_count: z.number(),
  skills: z.array(z.string()),
  ui: z.object({ entry: z.string(), commands: z.array(z.string()), entryAvailable: z.boolean().optional() }).optional(),
  config: z.object({
    configured: z.boolean(),
    has_manual_key: z.boolean().optional(),
    manual_key_ignored: z.boolean().optional(),
    key_format: z.enum(['v2', 'legacy']).optional(),
    server_url: z.string().optional(),
    role: z.string().optional(),
    student_id: z.string().optional(),
    cohort: z.string().optional(),
    course_id: z.string().optional(),
  }),
  auth: z.object({
    state: z.string(),
    method: z.string(),
    authorized: z.boolean(),
    masked_access: z.string(),
    person_id: z.string(),
    role: z.string(),
    server_url: z.string(),
    needs_reauth: z.boolean(),
    corrupt: z.boolean(),
    last_error_code: z.string(),
    hub_signed_in: z.boolean(),
  }),
});

const infoContract = { channel: 'packages.ui.info', result: z.object({ info: infoSchema }) } as const;
const saveContract = {
  channel: 'packages.ui.save-config',
  result: z.object({
    ok: z.boolean(),
    error: z.string().optional(),
    identity: z.object({ resolved: z.boolean(), role: z.string().optional(), person_id: z.string().optional(), error: z.string().optional() }).optional(),
  }).passthrough(),
} as const;
const clearLegacyContract = {
  channel: 'packages.ui.clear-legacy-config',
  result: z.object({ ok: z.boolean(), error: z.string().optional() }).passthrough(),
} as const;
const runtimeContract = {
  channel: 'packages.ui.invoke',
  result: z.object({
    ok: z.boolean(),
    error: z.string().optional(),
    auth_reason: z.string().optional(),
    needs_reauth: z.boolean().optional(),
    result: z.unknown().optional(),
  }).passthrough(),
} as const;

export type PluginInfo = z.output<typeof infoSchema>;
export type PluginConfig = PluginInfo['config'];

export async function readPluginInfo(name: string): Promise<PluginInfo> {
  return (await invokeContract(infoContract, { name })).info;
}

export async function savePluginConfig(name: string, config: Record<string, string>) {
  return invokeContract(saveContract, { name, config });
}

export async function clearPluginLegacyConfig(name: string) {
  return invokeContract(clearLegacyContract, { name });
}

export function invokePluginMethod(name: string, method: 'get-info' | 'runtime', params?: unknown) {
  return invokeContract(runtimeContract, { name, method, params });
}

export async function runPluginHealth(name: string, skill: string) {
  return invokePluginMethod(name, 'runtime', { skill, command: 'health', args: {} });
}

const authStartContract = {
  channel: 'packages.auth.start',
  result: z.object({ ok: z.literal(true) }),
} as const;

const authDisconnectContract = {
  channel: 'packages.auth.disconnect',
  result: z.object({
    ok: z.boolean(),
    error: z.string().optional(),
    revoked: z.number().optional(),
    serverRevoked: z.boolean().optional(),
  }),
} as const;

export async function startPluginAuth(name: string) {
  return invokeContract(authStartContract, { name });
}

export async function disconnectPluginAuth(name: string) {
  return invokeContract(authDisconnectContract, { name });
}
