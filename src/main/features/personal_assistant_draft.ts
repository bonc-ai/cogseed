import { randomUUID } from 'node:crypto';
import { chatWithModel } from '../model/client';
import { captureSessionAccountGuard } from '../model/core-agent/session-store';
import { prompts } from '../prompts/loader';
import { getLanguageForUser } from './config';

function field(value: unknown, limit: number): string {
  if (typeof value !== 'string' || value.length > limit) throw new Error('invalid assistant profile');
  return value.trim();
}

// Only screen the opening of generated fields. A later conditional request
// for missing details can be a valid part of the assistant's workflow.
function opensAsReply(text: string): boolean {
  return /^(?:[你您]好(?:[！!，,。\s]|$)|欢迎使用|我会|我将为[你您])/.test(text)
    || /^请[你您]?先?(?:上传|发给我|[把将][^，。！？\n]*?(?:发送?给我|上传(?=[，。！？\s]|$)))/.test(text)
    || /^请[你您]?先?提供[^，。！？\n]*(?:(?:材料|文件|发票|凭证)(?=[，。！？]|$)|[，。]\s*我(?:会|将|来))/.test(text)
    || /^(?:hello|hi|welcome(?= to\b|[!,]|$)|I will|I['’]ll)\b/i.test(text)
    || /^(?:(?:can|could|would) you )?(?:please )?(?:upload|send me|(?:share|send|provide) your)\b/i.test(text);
}

// An explicit preview only. Saving still goes through the normal name, account
// and catalogue checks. Model output cannot configure tools or grant access.
export async function draftPersonalAssistant(userId: string, input: Record<string, unknown>) {
  const current = captureSessionAccountGuard(userId);
  const name = field(input.name, 200);
  const description = field(input.description, 200);
  const instructions = field(input.instructions, 8000);
  if (!name) throw new Error('missing assistant name');
  const result = await chatWithModel({
    userId, sessionId: `creator-${randomUUID()}`, ephemeralSession: true,
    disableTools: true, skillList: [], idleTimeout: 60, streamIdleTimeout: 30,
    systemPrompt: prompts.load('personal_assistant_draft', {}),
    message: JSON.stringify({ language: getLanguageForUser(userId), name, description, instructions }),
  });
  current();
  if (!result.ok || result.aborted || !result.text || result.text.length > 6000) {
    throw new Error('assistant draft unavailable');
  }
  let data: unknown;
  try {
    const text = result.text.trim();
    data = JSON.parse(/^```(?:json)?\s*\n([\s\S]*?)\n```$/i.exec(text)?.[1] ?? text);
  } catch {
    throw new Error('invalid assistant draft');
  }
  if (!data || typeof data !== 'object' || !('description' in data) || !('instructions' in data)
    || Object.keys(data).length !== 2) throw new Error('invalid assistant draft');
  const summary = field(data.description, 200);
  const workflow = field(data.instructions, 1000);
  if (!summary || !workflow || opensAsReply(summary) || opensAsReply(workflow)
    || /[<>\u0000-\u0008\u000b\u000c\u000e-\u001f]/.test(summary + workflow)) {
    throw new Error('invalid assistant draft');
  }
  return { description: summary, instructions: workflow };
}
