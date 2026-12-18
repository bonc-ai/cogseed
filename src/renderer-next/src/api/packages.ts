import { z } from 'zod';
import { invokeContract } from './bridge';

const packageUiRow = z.object({
  name: z.string(),
  display_name: z.string().optional(),
  kind: z.enum(['skill', 'cli', 'both']),
  enabled: z.boolean(),
  skill_count: z.number().optional(),
  skills: z.array(z.string()).optional(),
  bin_names: z.array(z.string()).optional(),
  has_ui: z.boolean().optional(),
  updated_at: z.string().optional(),
  repo_url: z.string().optional(),
  commit: z.string().optional(),
  manifest: z.object({
    version: z.string().optional(),
    description: z.object({ zh: z.string().optional(), en: z.string().optional() }).optional(),
    name: z.object({ zh: z.string().optional(), en: z.string().optional() }).optional(),
    audience_roles: z.array(z.string()).optional(),
    ui: z.object({ commands: z.array(z.string()).optional() }).optional(),
    lifecycle: z.object({
      removable: z.boolean().optional(),
      disableable: z.boolean().optional(),
    }).optional(),
  }).optional(),
});

const listContract = {
  channel: 'packages.list',
  result: z.object({ packages: z.array(packageUiRow) }).passthrough(),
} as const;

const actionContract = {
  channel: 'packages.action',
  result: z.object({ ok: z.boolean(), error: z.string().optional() }).passthrough(),
} as const;

export type PackageUiRow = z.output<typeof packageUiRow>;

export async function listPackages(): Promise<PackageUiRow[]> {
  return (await invokeContract(listContract, {})).packages;
}

export async function packageAction(command: 'enable' | 'disable' | 'remove', name: string) {
  return invokeContract(actionContract, { command, name });
}

const installContract = {
  channel: 'packages.install',
  result: z.object({ ok: z.boolean(), error: z.string().optional(), stdout: z.string().optional() }).passthrough(),
} as const;

const pickDirectoryContract = {
  channel: 'common.pickDirectory',
  result: z.object({ cancelled: z.boolean(), path: z.string().optional() }).passthrough(),
} as const;

export async function installPackage(source: string, name: string) {
  return invokeContract(installContract, { source, name });
}

export async function pickInstallDirectory(title: string): Promise<{ cancelled: boolean; path?: string }> {
  return invokeContract(pickDirectoryContract, { title });
}
