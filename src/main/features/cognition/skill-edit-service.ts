import { captureHostTaskAction, assertHostTaskAction } from '../recall/task-learning-boundary';
import { createHash } from 'node:crypto';
/**
 * 任务内修改认知技能正文：只对已纳入认知的自建技能开放，系统自带技能只读。
 * 用户当前指令点名技能才允许写；补丁必须唯一定位，或用户明确要求整篇重写。
 */
import * as fs from 'node:fs';
import * as path from 'node:path';

import { createLogger } from '../../logger';
import { safeId } from '../../storage';
import {
  deleteCustomSkillForUser,
  getCustomSkillForUser,
  listCognitionSkillsForUser,
  readSkillCognitionMetaForUser,
  writeSkillFileForEditCheckedForUser,
} from '../skills';
import { unmarkSkillCognitionForUser } from './skill-home';
import { readCurrentSkillVersionForUser, readSkillVersionEnvelope } from '../skills/version-store';
import type { CognitionEditHost } from './edit-service';

const log = createLogger('cognition.skill-edit');

const MAX_FILE_CHARS = 64_000;
const MAX_PREVIEW_CHARS = 8_000;
const PATCHABLE_FILE = /^(?:SKILL\.md|references\/[A-Za-z0-9_-]+\.md)$/;

export interface CognitionSkillEditInput {
  skillId: string;
  file?: string;
  expectedVersion?: string;
  find?: string;
  replace?: string;
  content?: string;
  /** 用户明确要求彻底删除该认知技能包时置 true：物理删除包与版本，不可恢复。 */
  delete?: boolean;
  mode?: 'apply_if_authorized' | 'propose';
  reason: string;
}

export interface CognitionSkillEditResult {
  status: 'applied' | 'preview' | 'blocked';
  skillId: string;
  file?: string;
  preview?: string;
  version?: string;
  revisionId?: string;
  reason?: string;
}

function blocked(skillId: string, reason: string): CognitionSkillEditResult {
  return { status: 'blocked', skillId, reason };
}

function requiresUserInstruction(host: CognitionEditHost): string | undefined {
  if (host.sourceMessageFromUser !== true) return '需要当前用户的明确指令';
  if (!host.taskText?.trim()) return '需要当前用户的明确指令';
  return undefined;
}

function mentionsSkill(taskText: string, skillId: string, skillName: string): boolean {
  return taskText.includes(skillId) || (Boolean(skillName.trim()) && taskText.includes(skillName.trim()));
}

/** A deictic "this skill / this chain" is only safe when exactly one cognition
 *  skill has a version ledger; otherwise the target is ambiguous. */
async function deicticTargetMatches(userId: string, taskText: string, skillId: string): Promise<boolean> {
  if (!/这个\s*(?:技能|SKILL)|该技能|这条(?:技能)?链路|这个链路/i.test(taskText)) return false;
  const candidates = await listCognitionSkillsForUser(userId);
  const versioned: string[] = [];
  for (const candidate of candidates) {
    const current = await readCurrentSkillVersionForUser(userId, candidate.id);
    if (current.version) versioned.push(candidate.id);
  }
  return versioned.length === 1 && versioned[0] === skillId;
}

function explicitlyDeclined(taskText: string, skillId: string, skillName: string): boolean {
  const names = [skillId, skillName.trim()].filter(Boolean)
    .map((value) => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
  if (!names.length) return false;
  const denied = '(?:不要|不许|禁止|先别|暂不|请勿|do not|don\'t)';
  const action = '(?:改|修改|编辑|更新|重写|change|edit|update|rewrite)';
  return names.some((name) => new RegExp(`${denied}[^。；;\\n]{0,24}${action}[^。；;\\n]{0,24}${name}`, 'i').test(taskText)
    || new RegExp(`${denied}[^。；;\\n]{0,24}${name}[^。；;\\n]{0,24}${action}`, 'i').test(taskText));
}

/** Reuse the original skill owner's named/unique-deictic and scoped veto
 * semantics. Host source/hash/grant checks are a separate shared boundary. */
export async function assertSkillTaskTarget(userId:string,host:CognitionEditHost,target:{id:string;name:string}):Promise<void>{
  const missing=requiresUserInstruction(host);if(missing)throw new Error(missing);
  const taskText=String(host.taskText||'');
  if(!mentionsSkill(taskText,target.id,target.name) && !await deicticTargetMatches(userId,taskText,target.id))
    throw new Error('用户没有点名这个技能，也没有唯一可识别的「这个技能/这条链路」；先向用户确认要修改的技能名称');
  if(explicitlyDeclined(taskText,target.id,target.name))throw new Error('用户明确表示不要修改这个技能');
}

function resolveNextContent(before: string, input: CognitionSkillEditInput): string | { reason: string } {
  const hasPatch = input.find !== undefined || input.replace !== undefined;
  if (input.content !== undefined && hasPatch) return { reason: 'content 与 find/replace 只能二选一' };
  if (input.content === undefined && !hasPatch) return { reason: '需要 content 或 find/replace' };
  if (input.content !== undefined) {
    if (input.content.length > MAX_FILE_CHARS) return { reason: '正文超过大小上限' };
    return input.content;
  }
  const find = String(input.find ?? '');
  const replace = String(input.replace ?? '');
  if (!find) return { reason: 'find 不能为空' };
  if (find.length > MAX_FILE_CHARS || replace.length > MAX_FILE_CHARS) return { reason: '补丁超过大小上限' };
  const first = before.indexOf(find);
  if (first < 0) return { reason: 'find 在目标文件中不存在' };
  if (before.indexOf(find, first + find.length) >= 0) return { reason: 'find 在目标文件中不唯一，请提供更长片段' };
  const after = before.slice(0, first) + replace + before.slice(first + find.length);
  if (after.length > MAX_FILE_CHARS) return { reason: '正文超过大小上限' };
  return after;
}

export async function editCognitionSkill(
  userId: string,
  host: CognitionEditHost,
  input: CognitionSkillEditInput,
): Promise<CognitionSkillEditResult> {
  if (!safeId(userId) || !safeId(input.skillId)) return blocked(String(input.skillId || ''), '无效的技能引用');
  const missingInstruction = requiresUserInstruction(host);
  if (missingInstruction) return blocked(input.skillId, missingInstruction);

  const skill = await getCustomSkillForUser(userId, input.skillId);
  if (!skill?.dir) return blocked(input.skillId, '技能不存在或不是自建技能；系统自带技能只读，不能修改');
  const meta = readSkillCognitionMetaForUser(userId, input.skillId);
  if (!meta.cognitionOwned) {
    return blocked(input.skillId, '这是普通自建技能，尚未纳入认知；请先在认知资产中纳入为认知技能');
  }
  let instruction:Awaited<ReturnType<typeof captureHostTaskAction>>;
  try {
    await assertSkillTaskTarget(userId,host,{id:input.skillId,name:skill.name});
    instruction=await captureHostTaskAction(userId,host,{id:input.skillId,name:skill.name,home:'skill'});
  } catch(error) { return blocked(input.skillId,error instanceof Error?error.message:'task_action_not_instructed'); }

  if (input.delete) {
    if ((input.mode || 'apply_if_authorized') !== 'apply_if_authorized') {
      return blocked(input.skillId, '删除不可预览；用户明确要求时才能执行');
    }
    await assertHostTaskAction(userId,instruction);
    await assertSkillTaskTarget(userId,host,{id:input.skillId,name:(await getCustomSkillForUser(userId,input.skillId))?.name||skill.name});
    await unmarkSkillCognitionForUser(userId, input.skillId);
    await assertHostTaskAction(userId,instruction);
    await assertSkillTaskTarget(userId,host,{id:input.skillId,name:(await getCustomSkillForUser(userId,input.skillId))?.name||skill.name});
    const deleted = await deleteCustomSkillForUser(userId, input.skillId);
    return deleted
      ? { status: 'applied', skillId: input.skillId, reason: '技能包已物理删除（含版本，不可恢复）' }
      : blocked(input.skillId, '技能包删除失败');
  }

  const file = (input.file || 'SKILL.md').trim();
  if (!PATCHABLE_FILE.test(file)) {
    return blocked(input.skillId, '只能修改 SKILL.md 或 references/*.md');
  }
  const target = path.resolve(skill.dir, file);
  const relative = path.relative(skill.dir, target);
  if (relative.startsWith('..') || path.isAbsolute(relative)) {
    return blocked(input.skillId, '目标文件越出技能目录');
  }
  let before: string;
  try {
    before = fs.readFileSync(target, 'utf8');
  } catch {
    return blocked(input.skillId, `目标文件不存在：${file}`);
  }

  if (input.expectedVersion?.trim()) {
    const envelope = await readSkillVersionEnvelope(userId, input.skillId);
    const current = envelope.records.find((record) => record.revisionId === envelope.currentRevisionId);
    const requested = input.expectedVersion.trim();
    const matched = current && (current.revisionId === requested || current.version === requested);
    if (!matched) {
      return blocked(input.skillId, `技能版本不匹配；当前版本 ${current?.version || '无版本记录'}，请求 ${requested}`);
    }
  }

  const next = resolveNextContent(before, input);
  if (typeof next !== 'string') return blocked(input.skillId, next.reason);
  if (next === before) return blocked(input.skillId, '补丁没有产生实际改动');

  if (input.mode === 'propose') {
    return {
      status: 'preview', skillId: input.skillId, file,
      preview: next.length > MAX_PREVIEW_CHARS ? `${next.slice(0, MAX_PREVIEW_CHARS)}\n…` : next,
    };
  }

  const baseRevision=(await readSkillVersionEnvelope(userId,input.skillId)).currentRevisionId;
  const baseHash=createHash('sha256').update(before).digest('hex');
  const finalGuard=async(phase:'before_swap'|'after_swap')=>{
    await assertHostTaskAction(userId,instruction);
    await assertSkillTaskTarget(userId,host,{id:input.skillId,name:(await getCustomSkillForUser(userId,input.skillId))?.name||skill.name});
    const current=fs.readFileSync(path.join(skill.dir!,file),'utf8');
    if(phase==='before_swap' && (createHash('sha256').update(current).digest('hex')!==baseHash || (await readSkillVersionEnvelope(userId,input.skillId)).currentRevisionId!==baseRevision))throw new Error('base_version_conflict');
    // after_swap owns the new tree; never compare it to the old live baseline.
  };
  const written = await writeSkillFileForEditCheckedForUser(userId, input.skillId, file, next, finalGuard);
  if (!written.ok) {
    const violations = (written.report?.violations || [])
      .filter((row) => row.level === 'EXTREME')
      .map((row) => row.rule)
      .slice(0, 5);
    return blocked(input.skillId, violations.length
      ? `技能结构/质量校验未通过：${violations.join(', ')}`
      : `技能文件写入失败：${written.reason || 'quality_rejected'}`);
  }

  const envelope = await readSkillVersionEnvelope(userId, input.skillId).catch(() => undefined);
  const current = envelope?.records.find((record) => record.revisionId === envelope.currentRevisionId);
  log.info('cognition skill edited in task', {
    userId, skillId: input.skillId, file,
    ...(current ? { version: current.version, revisionId: current.revisionId } : {}),
  });
  return {
    status: 'applied', skillId: input.skillId, file,
    ...(current ? { version: current.version, revisionId: current.revisionId } : {}),
  };
}
