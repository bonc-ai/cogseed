import { z } from 'zod';

const inputId = z.string().trim().min(1).max(160);

export const workspaceCreationSchema = z.object({
  requestId: z.string().uuid().optional(),
  name: z.string().trim().min(1).max(48),
  assistantId: inputId.optional(),
  space_type: z.enum(['complex_project', 'professional_work', 'recurring_routine', 'temporary_task']).optional(),
  sustained_outcome: z.string().trim().max(200).optional(),
  instructions: z.string().trim().max(4000).optional(),
  primary_template_id: inputId.optional(),
  secondary_template_ids: z.array(inputId).max(2).optional(),
  projectDir: z.string().trim().min(1).max(4096).optional(),
  extra_agents: z.array(inputId).max(50).optional(),
  extra_skills: z.array(inputId).max(50).optional(),
});

export type WorkspaceCreation = z.infer<typeof workspaceCreationSchema>;

const resourceChangesSchema = z.object({ add: z.array(inputId).max(50), remove: z.array(inputId).max(50) });

export const workspaceResourceUpdateSchema = z.object({
  projectDir: workspaceCreationSchema.shape.projectDir.unwrap().nullable().optional(),
  agentChanges: resourceChangesSchema.optional(),
  skillChanges: resourceChangesSchema.optional(),
});

export type WorkspaceResourceUpdate = z.infer<typeof workspaceResourceUpdateSchema>;
