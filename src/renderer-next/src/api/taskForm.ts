import { z } from 'zod';
import { invokeContract } from './bridge';

const formField = z.object({
  id: z.string(),
  label: z.string(),
  description: z.string().optional(),
  type: z.string(),
  required: z.boolean().optional(),
  default: z.unknown().optional(),
  options: z.array(z.object({ value: z.string(), label: z.string() }).passthrough()).optional(),
  placeholder: z.string().optional(),
  min: z.number().optional(),
  max: z.number().optional(),
  multiple: z.boolean().optional(),
  accept: z.string().optional(),
}).passthrough();

export const formMessage = z.object({
  id: z.string(),
  ts: z.string().optional(),
  from: z.string(),
  text: z.string().optional(),
  run_id: z.string().optional(),
  turn_id: z.string().optional(),
  turn_end: z.boolean().optional(),
  deleted_at: z.string().optional(),
  dispatch: z.unknown().optional(),
  native_form_owner: z.object({ taskId: z.string().optional(), executionId: z.string().optional() }).passthrough().optional(),
  form: z.object({
    form_id: z.string(),
    agent_id: z.string(),
    fields: z.array(formField),
    submitted: z.boolean().optional(),
    values: z.record(z.unknown()).optional(),
  }).passthrough().optional(),
}).passthrough();

const historyContract = {
  channel: 'conversations.history',
  result: z.object({
    conversation: z.object({
      conversation_id: z.string(),
      personal_bot_agent_id: z.string().optional(),
      space_id: z.string().nullable().optional(),
      project_id: z.string().nullable().optional(),
    }).passthrough(),
    history: z.array(z.record(z.unknown())),
  }).passthrough(),
} as const;

const pickFilesContract = {
  channel: 'common.pickFiles',
  result: z.object({
    files: z.array(z.object({ name: z.string(), dataBase64: z.string(), size: z.number() }).passthrough()),
  }).passthrough(),
} as const;

const pickDirectoryContract = {
  channel: 'common.pickDirectory',
  result: z.object({ cancelled: z.boolean(), path: z.string().optional() }).passthrough(),
} as const;

const uploadContract = {
  channel: 'conversations.attachments.upload',
  result: z.object({ ok: z.literal(true), info: z.object({ name: z.string().min(1) }).passthrough() }).passthrough(),
} as const;

export type TaskFormField = z.output<typeof formField>;
export type TaskFormMessage = z.output<typeof formMessage>;
export async function readTaskFormHistory(cid: string, projectId: string | null, messageId: string) {
  const page = await invokeContract(historyContract, {
    cid,
    limit: 500,
    project_id: projectId,
  });
  const matches = page.history.filter(message => message.id === messageId);
  return { conversation: page.conversation, history: matches.map(message => formMessage.parse(message)) };
}

export async function pickTaskFiles(title: string, extensions: string[], multiple: boolean) {
  return invokeContract(pickFilesContract, { title, extensions, multiple });
}

export async function pickTaskDirectory(title: string) {
  return invokeContract(pickDirectoryContract, { title });
}

export async function uploadTaskAttachment(cid: string, name: string, dataBase64: string) {
  return invokeContract(uploadContract, { cid, name, data: dataBase64 });
}
