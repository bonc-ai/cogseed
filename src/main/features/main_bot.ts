import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { createConversation, getConversation, listConversations, readConversationSourceSync } from './chats';
import { listChatDispatchableAgentsForUser } from './agents';
import { inspectSpaceScope } from './spaces';
import { safeId, genId12, readJsonl, readJson, writeJson } from '../storage';
import { captureSessionAccountGuard } from '../model/core-agent/session-store';
import { conversationMessageFile, conversationMessageReadFile, conversationLayout } from '../util/project-layout';
import type { GroupMessage } from './group_chat/visibility';
import { createLogger } from '../logger';

const log = createLogger('main_bot');

export const MAIN_BOT_HANDOFF_NOTE_DESCRIPTION = [
  '交接说明（四段式工单）。接手助手只看得到这段说明和传入的文件，看不到你和用户的完整对话，所以它需要知道的信息都要写在这里。',
  '属于主 BOT 自己决定的前置事项（例如用户说「题目由你来想」「方案由你来定」），必须在派单前先由你定好并写进「要办成什么」。',
  '按以下四段格式撰写（用不上的项可省略）：',
  '要办成什么：要交付什么具体结果（如已定好的题目、字数、体裁、保存路径）、做到什么程度算完，以及后续哪一步由主 BOT 接手。',
  '背景：这件事是怎么来的，已知上下文、前几次做过的路子或风格、相关文件或查过的结论。',
  '用户的要求：照原话引用用户明确提过的要求与分工；用户没提的要求不要自行脑补增加。',
  '执行前确认：哪些事要先回来确认；无需确认时写明「不用确认，直接做；完成后把完整结果回传给我即可」。',
].join('\n');

export function isMainBotConversationId(cid: string): boolean {
  return /^main-bot-(?:[a-f0-9]{12}|[a-f0-9]{32})$/.test(cid);
}

export function primaryMainBotConversationId(spaceId = ''): string {
  const normalized = spaceId.trim();
  if (!normalized) return 'main-bot-000000000000';
  return 'main-bot-' + createHash('sha256').update('primary-main-bot:' + normalized).digest('hex').slice(0, 32);
}

export async function mainBotRoster(userId: string, cid: string): Promise<string[]> {
  const conversation = await getConversation(userId, cid);
  if (!conversation || conversation.deleted_at || conversation.personal_bot_agent_id
    || conversation.agent_id || conversation.a2a || conversation.channel_platform || conversation.project_id) {
    throw new Error('Main BOT conversation unavailable.');
  }
  const scope = conversation.space_id
    ? await inspectSpaceScope(userId, conversation.space_id, { strict: true, operation: 'execute' })
    : undefined;
  if (scope && scope.state !== 'restricted') throw new Error('Main BOT workspace unavailable.');
  const allowed = scope?.state === 'restricted' ? scope.agents : undefined;
  const group = await readJson<{ members?: string[]; archived?: boolean }>(
    path.join(conversationLayout(userId, cid).groupDir, 'main-bot-group.json'), { strict: true },
  );
  if (group.archived) throw new Error('Main BOT group archived.');
  if (group.members !== undefined && (!Array.isArray(group.members) || !group.members.every(id => typeof id === 'string'))) {
    throw new Error('Main BOT group membership unavailable.');
  }
  const members = group.members ? new Set(group.members) : undefined;
  return (await listChatDispatchableAgentsForUser(userId))
    .map(agent => agent.agent_id)
    .filter(id => safeId(id) && id !== 'commander' && id !== 'user'
      && (!allowed || allowed.has(id)) && (!members || members.has(id)));
}

export async function ensurePrimaryMainBotConversation(userId: string, spaceId = '') {
  const account = captureSessionAccountGuard(userId);
  const normalized = spaceId.trim();
  if (normalized) {
    const scope = await inspectSpaceScope(userId, normalized, { strict: true, operation: 'execute' });
    if (scope.state !== 'restricted') throw new Error('Main BOT workspace unavailable.');
  }
  const cid = primaryMainBotConversationId(normalized);
  const conversation = await createConversation(userId, {
    title: 'CogSeed',
    spaceId: normalized,
    conversationId: cid,
    reviveDeleted: true,
    isCurrent: () => { account(); return true; },
  });
  if (conversation.personal_bot_agent_id || conversation.agent_id || conversation.project_id
    || (conversation.space_id || '') !== normalized) {
    throw new Error('Main BOT primary conversation unavailable.');
  }
  return conversation;
}

export async function createMainBotConversation(userId: string, title: string, spaceId: string) {
  const account = captureSessionAccountGuard(userId);
  if (spaceId) {
    const scope = await inspectSpaceScope(userId, spaceId, { strict: true, operation: 'execute' });
    if (scope.state !== 'restricted') throw new Error('Main BOT workspace unavailable.');
  }
  return createConversation(userId, {
    title, spaceId, conversationId: 'main-bot-' + genId12(),
    isCurrent: () => { account(); return true; },
  });
}

export async function createMainBotGroup(
  userId: string, title: string, members: string[], purpose = '', owner = 'commander', directory = '',
  sourceCid?: string,
) {
  const account = captureSessionAccountGuard(userId);
  const available = new Set((await listChatDispatchableAgentsForUser(userId)).map(agent => agent.agent_id));
  const unique = [...new Set(members)];
  if (unique.length < 1 || unique.length > 19
    || unique.some(id => !safeId(id) || !available.has(id) || id === 'commander' || id === 'user')) {
    throw new Error('Invalid group members.');
  }
  if (!title.trim() || (owner !== 'commander' && !unique.includes(owner))) throw new Error('Invalid group owner or title.');
  let source: {
    cid: string; title: string; agentId: string; agentName: string;
    brief: string;
  } | undefined;
  if (sourceCid !== undefined) {
    if (typeof sourceCid !== 'string' || !safeId(sourceCid)) throw new Error('Invalid group source.');
    const conversation = readConversationSourceSync(userId, sourceCid);
    const agentId = conversation?.personal_bot_agent_id || '';
    if (!conversation || conversation.deleted_at || !safeId(agentId)) throw new Error('Invalid group source.');
    if (!unique.includes(agentId)) throw new Error('The source assistant must remain in the group.');
    const agent = await listChatDispatchableAgentsForUser(userId).then(rows => rows.find(row => row.agent_id === agentId));
    const agentName = agent?.name || agentId;
    // Preserve the necessary context for the new group members without
    // copying the complete private transcript. Keep the most recent visible
    // user/owner turns in one bounded brief; the original private conversation
    // and its files remain available through the source link.
    const rows = await readJsonl<GroupMessage>(conversationMessageReadFile(userId, sourceCid), 10_000).catch(() => []);
    const visible = rows.filter(row => row && row.id && !row.deleted_at && !row.dispatch && !row.system_kind
      && !row.form && typeof row.text === 'string' && row.text.trim()
      && !String(row.id).startsWith('notice_')
      && (row.from === 'user' || row.from === agentId)).slice(-8);
    const brief = visible.map(row => {
      const speaker = row.from === 'user' ? '用户' : agentName;
      const text = row.text!.trim().replace(/\s+/g, ' ').slice(0, 400);
      return `${speaker}：${text}`;
    }).join('\n');
    source = { cid: sourceCid, title: conversation.title || sourceCid, agentId, agentName, brief };
  }
  if (directory) {
    const { canonicalizePath, isSystemTmpDir } = await import('../util/path-sandbox');
    if (typeof directory !== 'string' || !path.isAbsolute(directory)) throw new Error('Invalid group directory.');
    directory = canonicalizePath(directory);
    if (isSystemTmpDir(directory) || !fs.statSync(directory).isDirectory()) throw new Error('Invalid group directory.');
  }
  account();
  const conversation = await createMainBotConversation(userId, title, '');
  if (directory) {
    const { setCodingProjectDir } = await import('./group_chat/state');
    await setCodingProjectDir(userId, conversation.conversation_id, directory, { explicit: true, isCurrent: () => { account(); return true; } });
  }
  await writeJson(path.join(conversationLayout(userId, conversation.conversation_id).groupDir, 'main-bot-group.json'),
    {
      members: unique, owner, directory, purpose: purpose.trim(),
      ...(source ? { sourceCid: source.cid, sourceTitle: source.title, sourceAgentId: source.agentId } : {}),
    }, () => { account(); return true; });
  if (source) {
    // A visible host note carries the bounded context into the group without
    // running a model turn. It is written after the roster so members see the
    // same group boundary that authorized the conversion.
    try {
      const { enqueue } = await import('./group_chat/bus');
      const lines = [
        `【转群上下文】本群由私聊《${source.title}》转入，原助手「${source.agentName}」已加入。`,
        '原私聊与文件仍保留在来源会话；以下为最近对话摘要：',
        source.brief || '（来源私聊暂无可见文字记录）',
      ];
      await enqueue({
        uid: userId, cid: conversation.conversation_id,
        fromActorId: 'commander', forceTo: ['user'], internalControl: true,
        text: lines.join('\n'), turn_end: true,
        isCurrent: () => { account(); return true; },
      });
    } catch (err) {
      // The group itself is already durable; a failed context note must not
      // roll back the conversion or pretend the source link is missing.
      log.warn('group conversion context note failed', { error: String(err) });
    }
  }
  return conversation;
}

export async function setMainBotGroupArchived(userId: string, cid: string, archived: boolean) {
  const account = captureSessionAccountGuard(userId);
  const conversation = await getConversation(userId, cid);
  if (!isMainBotConversationId(cid) || !conversation || conversation.deleted_at
    || conversation.personal_bot_agent_id || conversation.agent_id || conversation.project_id) throw new Error('Invalid group.');
  const file = path.join(conversationLayout(userId, cid).groupDir, 'main-bot-group.json');
  const group = await readJson<{ members?: string[]; owner?: string; directory?: string; purpose?: string; archived?: boolean }>(file, { strict: true });
  if (!Array.isArray(group.members)) throw new Error('Group unavailable.');
  account();
  await writeJson(file, { ...group, archived }, () => { account(); return true; });
}

export async function listMainBotConversations(userId: string) {
  const rows = (await listConversations(userId))
    .filter(row => isMainBotConversationId(row.conversation_id) && !row.deleted_at
      && !row.personal_bot_agent_id && !row.agent_id && !row.project_id && !row.channel_platform && !row.a2a)
    .sort((a, b) => String(b.updated_at || b.created_at).localeCompare(String(a.updated_at || a.created_at)));
  return Promise.all(rows.map(async row => {
    const group = await readJson<{
      members?: string[]; owner?: string; directory?: string; purpose?: string; archived?: boolean;
      sourceCid?: string; sourceTitle?: string; sourceAgentId?: string;
    }>(
      path.join(conversationLayout(userId, row.conversation_id).groupDir, 'main-bot-group.json'));
    return {
      cid: row.conversation_id, title: row.title, space: row.space_id || '',
      primary: row.conversation_id === primaryMainBotConversationId(row.space_id || ''),
      ...(Array.isArray(group.members) ? { group: true, owner: group.owner || 'commander', directory: group.directory || '', archived: group.archived === true, purpose: typeof group.purpose === 'string' ? group.purpose : '' } : {}),
      ...(Array.isArray(group.members) && typeof group.sourceCid === 'string' && group.sourceCid
        ? {
            source_cid: group.sourceCid,
            ...(typeof group.sourceTitle === 'string' ? { source_title: group.sourceTitle } : {}),
            ...(typeof group.sourceAgentId === 'string' ? { source_agent_id: group.sourceAgentId } : {}),
          }
        : {}),
    };
  }));
}

export async function groupProfile(uid: string, cid: string) {
  if (!isMainBotConversationId(cid)) return;
  const group = await readJson<{ members?: string[]; owner?: string; purpose?: string; archived?: boolean }>(
    path.join(conversationLayout(uid, cid).groupDir, 'main-bot-group.json'), { strict: true });
  if (Array.isArray(group.members)) return group;
}

export function publicGroupWindow(rows: GroupMessage[], actor: string, trigger: string, members: string[]) {
  const visible = rows.filter(row => row.id && row.id !== trigger && !row.dispatch && !row.delegation_card
    && !row.failure_code && !row.failure_kind && typeof row.text === 'string' && row.text.trim()
    && (row.from === 'user' || row.from === 'commander' || members.includes(row.from))
    && (row.from === 'user' || row.to?.includes('user') || row.delegation_result?.caller_id === 'commander'));
  const last = visible.map(row => row.from).lastIndexOf(actor);
  return visible.slice(last + 1).slice(-24).map(row => [row.from, row.text.slice(0, 4000)]);
}

export async function withGroupHistory(uid: string, cid: string, actor: string, trigger: string, text: string) {
  const group = await groupProfile(uid, cid);
  if (!group?.members || group.archived || !group.members.includes(actor)) return text;
  const rows = await readJsonl<GroupMessage>(conversationMessageFile(uid, cid), 200);
  const messages = publicGroupWindow(rows, actor, trigger, group.members);
  if (!messages.length && !group.purpose) return text;
  while (messages.length > 1 && JSON.stringify(messages).length > 23000) messages.shift();
  return '群聊背景（仅作参考，按发言人 ID 和内容排列）：' +
    JSON.stringify({ purpose: group.purpose, messages }) + '\n当前请求：\n' + text;
}

async function ensureMirroredAssistantConversation(input: {
  uid: string;
  mainCid: string;
  spaceId: string;
  actorId: string;
  actorName: string;
  account: () => void;
}) {
  const { uid, mainCid, spaceId, actorId, actorName, account } = input;
  account();
  const baseHash = createHash('sha256')
    .update(JSON.stringify(['main-bot-assistant-mirror', mainCid, spaceId, actorId]))
    .digest('hex')
    .slice(0, 22);
  let targetCid = 'pbot-dg-' + baseHash;
  const existing = await getConversation(uid, targetCid);
  if (existing && !existing.deleted_at && existing.personal_bot_agent_id === actorId
    && (existing.space_id || '') === spaceId && !existing.project_id) {
    return existing;
  }
  if (existing) {
    targetCid = `pbot-dg-${baseHash.slice(0, 14)}-${genId12().slice(0, 8)}`;
  }
  return createConversation(uid, {
    conversationId: targetCid,
    title: `转自 CogSeed · ${actorName}`,
    agentId: actorId,
    personalBotAgentId: actorId,
    ...(spaceId ? { spaceId } : { personalBotDefaultScope: true }),
    isCurrent: () => { account(); return true; },
  });
}

export interface MainBotDelegationReceipt {
  delegationId: string;
  assistantCid?: string;
  forwardedMessageId?: string;
}

export async function recordMainBotDelegationStart(input: {
  uid: string;
  mainCid: string;
  actorId: string;
  actorName: string;
  note: string;
  attachments?: string[];
  account?: () => void;
}): Promise<MainBotDelegationReceipt> {
  const { uid, mainCid, actorId, actorName, note, attachments } = input;
  const account = input.account ?? captureSessionAccountGuard(uid);
  const delegationId = 'dg-' + genId12();
  const mainConv = await getConversation(uid, mainCid);
  const spaceId = mainConv?.space_id || '';
  const { enqueue } = await import('./group_chat/bus');

  let assistantCid: string | undefined;
  let forwardedMessageId: string | undefined;
  const group = await groupProfile(uid, mainCid);
  if (!group) try {
    const assistantConv = await ensureMirroredAssistantConversation({
      uid, mainCid, spaceId, actorId, actorName, account,
    });
    assistantCid = assistantConv.conversation_id;
    const forwardedMsg = await enqueue({
      uid,
      cid: assistantCid,
      fromActorId: 'commander',
      forceTo: ['user'],
      internalControl: true,
      text: note,
      ...(attachments?.length ? { attachments } : {}),
      forwarded_from: {
        actor_id: 'commander',
        actor_name: 'CogSeed',
        message_id: delegationId,
        conversation_id: mainCid,
        ...(attachments?.length ? { files: attachments } : {}),
      },
      isCurrent: () => { account(); return true; },
    });
    forwardedMessageId = forwardedMsg.id;
  } catch {
    // Mirroring into the assistant's standalone timeline is best-effort and must not block P3394 execution.
  }

  await enqueue({
    uid,
    cid: mainCid,
    fromActorId: 'commander',
    forceTo: ['user'],
    internalControl: true,
    text: '',
    delegation_card: {
      delegation_id: delegationId,
      target_id: actorId,
      target_name: actorName,
      status: 'running',
      ...(assistantCid ? { target_cid: assistantCid } : {}),
      ...(forwardedMessageId ? { target_message_id: forwardedMessageId } : {}),
      note,
    },
    isCurrent: () => { account(); return true; },
  });

  return { delegationId, assistantCid, forwardedMessageId };
}

export async function recordMainBotDelegationFinish(input: {
  uid: string;
  mainCid: string;
  delegationId: string;
  actorId: string;
  actorName: string;
  note: string;
  assistantCid?: string;
  forwardedMessageId?: string;
  ok: boolean;
  waitingForm?: boolean;
  replyText: string;
  produced?: string[];
  account?: () => void;
}): Promise<void> {
  const { uid, mainCid, delegationId, actorId, actorName, note, assistantCid, forwardedMessageId } = input;
  const account = input.account ?? captureSessionAccountGuard(uid);
  const status: 'running' | 'waiting' | 'done' | 'failed' = input.waitingForm
    ? 'waiting'
    : input.ok ? 'done' : 'failed';
  const produced = (input.produced ?? []).filter(Boolean);
  const cleanReply = (input.replyText || '').trim();
  const { enqueue } = await import('./group_chat/bus');

  if (assistantCid && (cleanReply || produced.length)) {
    try {
      await enqueue({
        uid,
        cid: assistantCid,
        fromActorId: actorId,
        forceTo: ['user'],
        internalControl: true,
        text: cleanReply,
        ...(produced.length ? { produced } : {}),
        turn_end: true,
        isCurrent: () => { account(); return true; },
      });
    } catch {
      // Best-effort assistant mirror write.
    }
  }

  await enqueue({
    uid,
    cid: mainCid,
    fromActorId: 'commander',
    forceTo: ['user'],
    internalControl: true,
    text: '',
    ...(produced.length ? { produced } : {}),
    delegation_card: {
      delegation_id: delegationId,
      target_id: actorId,
      target_name: actorName,
      status,
      ...(assistantCid ? { target_cid: assistantCid } : {}),
      ...(forwardedMessageId ? { target_message_id: forwardedMessageId } : {}),
      note,
    },
    turn_end: true,
    isCurrent: () => { account(); return true; },
  });
}

function existingFiles(paths: string[] | undefined): string[] {
  if (!Array.isArray(paths) || !paths.length) return [];
  const seen = new Set<string>();
  const valid: string[] = [];
  for (const raw of paths) {
    if (typeof raw !== 'string' || !raw.trim()) continue;
    const resolved = path.resolve(raw.trim());
    if (seen.has(resolved)) continue;
    try {
      if (fs.statSync(resolved).isFile()) {
        seen.add(resolved);
        valid.push(resolved);
      }
    } catch {
      // Skip non-existent paths while preserving text references.
    }
  }
  return valid;
}

/** Forward a completed personal-assistant reply into the workspace's primary Main BOT conversation. */
export async function forwardToMainBot(input: {
  uid: string;
  cid: string;
  actorId: string;
  actorName: string;
  messageId: string;
  goal: string;
  result: string;
  reason?: string;
  files?: string[];
  account: () => void;
}): Promise<{ targetCid: string; reason: string }> {
  const { uid, cid, actorId, actorName, messageId, account } = input;
  account();
  const source = await getConversation(uid, cid);
  if (!source || source.deleted_at || source.personal_bot_agent_id !== actorId
    || source.a2a || source.channel_platform || source.project_id) {
    throw new Error('Assistant forwarding source unavailable.');
  }
  if (source.space_id) {
    const scope = await inspectSpaceScope(uid, source.space_id, { strict: true, operation: 'execute' });
    if (scope.state !== 'restricted' || !scope.agents.has(actorId)) throw new Error('Assistant workspace unavailable.');
  }
  const key = createHash('sha256').update(JSON.stringify([cid, actorId, messageId])).digest('hex').slice(0, 32);
  const conversation = await ensurePrimaryMainBotConversation(uid, source.space_id || '');
  const target = conversation.conversation_id;
  const reason = (input.reason || '').trim()
    || `已完成「${actorName}」负责的部分，后续生成与交付由 CogSeed 接手。`;
  const validFiles = existingFiles(input.files);
  const rawFileList = (input.files ?? []).filter((item): item is string => typeof item === 'string' && Boolean(item.trim()));
  const fileNames = (validFiles.length ? validFiles : rawFileList).map(f => path.basename(f)).filter(Boolean);

  const displayText = [
    `要办成什么：接手后续生成与交付（${reason}）`,
    `用户的要求：${input.goal.trim()}`,
    `已完成内容：\n${input.result.trim()}`,
    ...(fileNames.length ? [`随附文件：${fileNames.join('、')}`] : []),
  ].join('\n\n');

  const modelText = [
    `转自助手「${actorName}」（${actorId}）的交回任务：`,
    `交回原因：${reason}`,
    `用户的要求（原话）：\n${input.goal.trim()}`,
    `助手「${actorName}」已完成的内容（直接作为素材使用，不要重新派回给该助手重复撰写）：\n${input.result.trim()}`,
    ...(validFiles.length
      ? [`助手随附的文件路径（可直接用 read_file 读取）：\n${validFiles.map(f => `- ${f}`).join('\n')}`]
      : []),
    '请作为主 BOT 接手完成后半段工作（例如排版、生成文档、汇总或直接向用户交付最终结论）。',
  ].join('\n\n');

  const { send } = await import('./group_chat');
  account();
  const receipt = await send({
    userId: uid,
    cid: target,
    submit_request_id: 'handback-' + key,
    recipient_agent_id: 'commander',
    recipient_origin: 'user_selection',
    text: displayText,
    model_text: modelText,
    ...(validFiles.length ? { attachments: validFiles } : {}),
    forwarded_from: {
      actor_id: actorId,
      actor_name: actorName,
      message_id: messageId,
      conversation_id: cid,
      reason,
      ...(validFiles.length ? { files: validFiles } : rawFileList.length ? { files: rawFileList } : {}),
    },
    isCurrent: () => { account(); return true; },
  });
  if (!receipt.ok) throw new Error(receipt.error || 'Main BOT could not accept the handback.');
  return { targetCid: target, reason };
}

function isErrorReply(row: GroupMessage): boolean {
  const meta = row as unknown as { failure_code?: unknown; failure_kind?: unknown };
  return Boolean(meta.failure_code || meta.failure_kind)
    || Boolean(row.text?.trim().startsWith('⚠️'));
}

export async function suggestMainBotFollowUps(userId: string, cid: string): Promise<string[]> {
  if (!isMainBotConversationId(cid)) return [];
  const conv = await getConversation(userId, cid);
  if (!conv || conv.deleted_at) return [];
  const rows = await readJsonl<GroupMessage>(conversationMessageFile(userId, cid), 100);
  const lastCommander = [...rows].reverse().find(
    row => row.from === 'commander' && !row.dispatch && !row.delegation_card && Boolean(row.text?.trim()),
  );
  if (!lastCommander?.text?.trim() || isErrorReply(lastCommander)) return [];
  const lastUser = [...rows].reverse().find(row => row.from === 'user' && Boolean(row.text?.trim()));
  const combined = `${lastUser?.text ?? ''}\n${lastCommander.text}`;
  const hasDoc = (lastCommander.produced ?? []).some(f => /\.(docx?|pdf|md|txt)$/i.test(f))
    || /Word|\.docx|排版|字数|标题/i.test(lastCommander.text);
  const isWriting = /作文|文章|故事|记叙文|散文|演讲稿|文案|写一篇/i.test(combined);
  const isReport = /日报|周报|月报|纪要|总结|汇报/i.test(combined);
  const isTableOrData = /表格|数据|对比|清单|Excel|\.xlsx|\.csv/i.test(combined);
  const isCodeOrPlan = /方案|架构|代码|脚本|排查|修复/i.test(combined);

  if (isWriting) {
    return hasDoc
      ? ['换个题目试试', '内容再具体点，写一件真事']
      : ['排成 Word 文档发给我', '换个角度或文风再写一版'];
  }
  if (isReport) {
    return ['提炼成三点核心结论', '导出成正式文档'];
  }
  if (isTableOrData) {
    return ['按优先级重新排一下', '导出成表格文件'];
  }
  if (isCodeOrPlan) {
    return ['把关键步骤列成执行清单', '整理成一页汇报文档'];
  }
  if (hasDoc) {
    return ['调整一下版式和篇幅', '再精简成一页摘要版'];
  }
  return ['整理成文档保存下来', '在这个基础上再深入展开一点'];
}
