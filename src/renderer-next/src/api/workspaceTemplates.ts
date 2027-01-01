import { z } from 'zod';
import { invokeContract } from './bridge';
import { accountSettings } from './desktopSettings';
import type { WorkspaceCreation } from '../../../shared/workspace-creation-contract';

const optionalIds = z.array(z.string()).optional();
const scenarioSchema = z.object({
  scenarioId: z.string(), name: z.string(), nameKey: z.string(),
  description: z.string(), descriptionKey: z.string(),
  suggestedPrimaryTemplateId: z.string().optional(), suggestedSecondaryTemplateIds: optionalIds,
  suggestedExtraSkills: optionalIds, suggestedExtraAgents: optionalIds,
});
const refSchema = z.object({
  source: z.enum(['builtin', 'hub']), kind: z.string(), id: z.string(),
  compat: z.object({ min_version: z.string().optional() }).optional(),
  hub_availability: z.string().optional(),
});
const summarySchema = z.object({
  template_id: z.string(), name: z.string(), summary: z.string(),
  creatable: z.boolean(), blocked_reason: z.string().optional(),
});
const hubTemplateSchema = z.object({
  template_id: z.string(), name: z.string(), version: z.string(),
  project_dir: z.enum(['required', 'optional', 'none']),
  suggested_name: z.string(), goal: z.string(), instructions: z.string(),
  role_templates: z.array(refSchema), extra_agents: z.array(refSchema), extra_skills: z.array(refSchema),
  connector_types: z.array(z.string()),
  fill_ins: z.array(z.object({ id: z.string(), label_zh: z.string(), label_en: z.string().optional() })),
});
const refDispositionSchema = z.object({
  ref: refSchema, via: refSchema.optional(),
  state: z.enum(['ready', 'needs_fetch', 'missing', 'incompatible', 'disabled', 'user_disabled', 'unknown']),
  packaged_install: z.boolean().optional(),
});
const dependencySchema = z.object({
  items: z.array(refDispositionSchema),
  connectors: z.array(z.object({ connector_type: z.string(), state: z.string() })),
});
const marketplaceRow = z.object({
  id: z.string(), name: z.string().optional(), version: z.string(),
  published_at: z.number(), updated_at: z.number().optional(), min_app_version: z.string().optional(),
}).passthrough();

export type WorkspaceScenario = z.infer<typeof scenarioSchema>;
export type HubWorkspaceTemplate = z.infer<typeof hubTemplateSchema>;
export type WorkspaceTemplateRef = z.infer<typeof refSchema>;
export type WorkspaceTemplateDependency = z.infer<typeof refDispositionSchema>;
export type WorkspaceTemplateResolution = z.infer<typeof dependencySchema>;

export type WorkspaceTemplateSelection =
  | { kind: 'scenario'; scenario: WorkspaceScenario }
  | { kind: 'hub'; template: HubWorkspaceTemplate; risk: { text: string }[] };

export async function listWorkspaceScenarios() {
  return (await invokeContract({
    channel: 'personalOntology.scenarios.list',
    result: z.object({ scenarios: z.array(scenarioSchema) }),
  }, {})).scenarios;
}

export async function listHubWorkspaceTemplates() {
  return invokeContract({
    channel: 'templates.catalog.list', acceptFailure: true,
    result: z.object({
      items: z.array(summarySchema), signed_out: z.boolean().optional(), hidden: z.boolean().optional(),
      from_cache: z.boolean().optional(), error: z.string().optional(),
    }),
  }, { type: 'workspace' });
}

export async function readHubWorkspaceTemplate(templateId: string): Promise<WorkspaceTemplateSelection> {
  const detail = await invokeContract({
    channel: 'templates.catalog.detail',
    result: z.object({
      template: hubTemplateSchema, creatable: z.boolean(), blocked_reason: z.string().optional(),
      risk: z.array(z.object({ text: z.string() })).default([]),
    }),
  }, { type: 'workspace', template_id: templateId });
  if (!detail.creatable || detail.template.template_id !== templateId) {
    throw new Error(detail.blocked_reason ?? 'invalid_template');
  }
  return { kind: 'hub', template: detail.template, risk: detail.risk };
}

export function resolveWorkspaceTemplateRefs(refs: WorkspaceTemplateRef[], connectorTypes: string[]) {
  return invokeContract({ channel: 'templates.refs.resolve', result: dependencySchema }, {
    refs, connector_types: connectorTypes,
  });
}

export async function installPackagedWorkspaceRefs(refs: WorkspaceTemplateRef[]) {
  return invokeContract({
    channel: 'templates.refs.installPackaged', result: z.object({ installed: z.literal(true) }),
  }, { refs: refs.filter(ref => ref.source === 'builtin') });
}

export async function installHubWorkspaceRef(ref: { source: string; kind: string; id: string }, assertCurrent: () => void) {
  if (ref.source !== 'hub' || (ref.kind !== 'agent' && ref.kind !== 'skill')) throw new Error('invalid_template');
  const { signed_in } = await accountSettings.status();
  assertCurrent();
  if (!signed_in) throw new Error('signed_out');
  const channel = ref.kind === 'agent' ? 'marketplace.listAgents' : 'marketplace.listSkills';
  for (let page = 1; page <= 10; page += 1) {
    const { list } = await invokeContract({
      channel, result: z.object({ list: z.array(z.unknown()) }),
    }, { page, size: 100 });
    assertCurrent();
    for (const item of list) {
      const parsed = marketplaceRow.safeParse(item);
      if (!parsed.success || parsed.data.id !== ref.id) continue;
      const result = await invokeContract({
        channel: ref.kind === 'agent' ? 'marketplace.installAgent' : 'marketplace.installSkill',
        result: z.object({}).passthrough(),
      }, parsed.data);
      assertCurrent();
      return result;
    }
    if (list.length < 100) break;
  }
  throw new Error('install_not_found');
}

export async function createHubWorkspace(
  requestId: string, template: HubWorkspaceTemplate, input: WorkspaceCreation, refs: WorkspaceTemplateRef[],
) {
  const result = await invokeContract({
    channel: 'spaces.createFromTemplate', acceptFailure: true,
    result: z.discriminatedUnion('ok', [
      z.object({ ok: z.literal(true), space: z.object({ space_id: z.string() }) }),
      z.object({ ok: z.literal(false), code: z.string().optional(), error: z.string().optional() }),
    ]),
  }, {
    request_id: requestId,
    template: { template_id: template.template_id, name: template.name, version: template.version, project_dir: template.project_dir },
    name: input.name, goal: input.sustained_outcome, instructions: input.instructions,
    project_dir: input.projectDir, space_type: input.space_type, connector_types: template.connector_types,
    role_templates: refs.filter(ref => ref.kind === 'role_template'),
    extra_agents: refs.filter(ref => ref.kind === 'agent'),
    extra_skills: refs.filter(ref => ref.kind === 'skill' || ref.kind === 'builtin_capability'),
  });
  if (result.ok === false) throw new Error(result.code ?? result.error ?? 'server_error');
  return result.space.space_id;
}
