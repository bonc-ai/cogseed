import { z } from 'zod';
import { invokeContract } from './bridge';

export const taskTemplateRefSchema = z.object({
  source: z.string(),
  kind: z.string(),
  id: z.string(),
  compat: z.object({ min_version: z.string().optional() }).passthrough().optional(),
  hub_availability: z.string().optional(),
}).passthrough();

export type TaskTemplateRef = z.output<typeof taskTemplateRefSchema>;

const taskTemplateScheduleSchema = z.union([
  z.object({ type: z.literal('one_time') }).passthrough(),
  z.object({ type: z.literal('daily'), hour: z.number().int(), minute: z.number().int() }).passthrough(),
  z.object({ type: z.literal('weekly'), weekday: z.number().int(), hour: z.number().int(), minute: z.number().int() }).passthrough(),
  z.object({ type: z.literal('monthly'), day: z.number().int(), hour: z.number().int(), minute: z.number().int() }).passthrough(),
]);

export type TaskTemplateSchedule = z.output<typeof taskTemplateScheduleSchema>;

const taskTemplateSchema = z.object({
  template_id: z.string(),
  version: z.string(),
  status: z.string(),
  min_app_version: z.string().optional(),
  name: z.string(),
  fill_ins: z.array(z.object({
    id: z.string(), label_zh: z.string(), label_en: z.string().optional(), hint: z.string().optional(),
  }).passthrough()),
  title: z.string(),
  content: z.string(),
  schedule: taskTemplateScheduleSchema,
  execution_agent: taskTemplateRefSchema.nullable(),
  skills: z.array(taskTemplateRefSchema),
}).passthrough();

export type HubTaskTemplate = z.output<typeof taskTemplateSchema>;

const summarySchema = z.object({
  template_id: z.string(),
  name: z.string(),
  summary: z.string(),
  version: z.string(),
  min_app_version: z.string().optional(),
  creatable: z.boolean(),
  blocked_reason: z.string().optional(),
}).passthrough();

export type TaskTemplateSummary = z.output<typeof summarySchema>;

const listResultSchema = z.object({
  ok: z.boolean(),
  items: z.array(summarySchema),
  signed_out: z.boolean().optional(),
  hidden: z.boolean().optional(),
  from_cache: z.boolean().optional(),
  error: z.string().optional(),
}).passthrough();

export type TaskTemplateListResult = z.output<typeof listResultSchema>;

export async function listTaskTemplateSummaries(): Promise<TaskTemplateListResult> {
  return await invokeContract({
    channel: 'templates.catalog.list', acceptFailure: true, result: listResultSchema,
  }, { type: 'task' });
}

const detailResultSchema = z.union([
  z.object({
    ok: z.literal(true),
    template: taskTemplateSchema,
    creatable: z.boolean(),
    blocked_reason: z.string().optional(),
    risk: z.array(z.object({ text: z.string() }).passthrough()).default([]),
  }).passthrough(),
  z.object({ ok: z.literal(false), error: z.string() }).passthrough(),
]);

export type TaskTemplateDetailResult = z.output<typeof detailResultSchema>;

export async function readTaskTemplate(templateId: string): Promise<TaskTemplateDetailResult> {
  return await invokeContract({
    channel: 'templates.catalog.detail', acceptFailure: true, result: detailResultSchema,
  }, { type: 'task', template_id: templateId });
}

const refResolutionSchema = z.object({
  ref: taskTemplateRefSchema,
  state: z.string(),
  local_id: z.string().optional(),
  via: taskTemplateRefSchema.optional(),
  packaged_install: z.boolean().optional(),
}).passthrough();

export type TaskTemplateRefResolution = z.output<typeof refResolutionSchema>;

export async function resolveTaskTemplateRefs(refs: TaskTemplateRef[]): Promise<TaskTemplateRefResolution[]> {
  return (await invokeContract({
    channel: 'templates.refs.resolve',
    result: z.object({ items: z.array(refResolutionSchema) }).passthrough(),
  }, { refs, connector_types: [] })).items;
}

export async function installPackagedTaskTemplateRefs(refs: TaskTemplateRef[]): Promise<boolean> {
  return (await invokeContract({
    channel: 'templates.refs.installPackaged',
    result: z.object({ installed: z.boolean() }).passthrough(),
  }, { refs })).installed;
}
