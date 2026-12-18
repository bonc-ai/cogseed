/**
 * Automation tasks — `isDue` boundary semantics for the 4 schedule types.
 *
 * Locks the contract the in-process scheduler relies on:
 *   - one_time: fires once when `now >= at`, never again after `last_run_at`
 *   - daily: fires when today's HH:MM boundary is crossed AND we haven't
 *     fired since that boundary
 *   - weekly: same as daily, gated on `now.getDay() === weekday`
 *   - monthly: same as daily, gated on `now.getDate() === target` where
 *     target = min(day, lastDayOfThisMonth) so day=31 falls back to the
 *     last day in shorter months
 *
 * Pure time math — no IO involved — keeping coverage tight on the seam the
 * scheduler tick uses every 30s.
 */

import { afterEach, beforeEach, describe, it, expect, vi } from 'vitest';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { setTimeout as ioDeadline } from 'node:timers/promises';
import {
  autoTaskAttachmentsDir,
  autoTaskDir,
  autoTaskConfigFile,
  chatAttachmentDir,
  projectAutoTaskAttachmentsDir,
  projectAutoTaskConfigFile,
  projectBindingsFile,
  projectChatAttachmentDir,
  projectMetaFile,
  userLocalRoot,
  userRoot,
} from '../../../src/main/paths';
import {
  createTask,
  deleteAttachment,
  applyAutoTaskContainerFromCommander,
  extractAutoTaskContainers,
  getCurrentDevice,
  getTask,
  isDue,
  listAttachments,
  listTasks,
  nextDueAtForTest,
  runTaskNow,
  setTaskEnabled,
  stopScheduler,
  subscribeFires,
  updateTask,
  uploadAttachment,
  _buildSeedTextForTest,
  _onTimerFireForTest,
  reconcilePersonalBotRoutineRuns,
  replayMissedRoutineRun,
  _setMarkRanFailureForTest,
  type AutoTask,
  type Schedule,
} from '../../../src/main/features/auto_tasks';
import { setCurrentLang, setCurrentUiLang } from '../../../src/main/i18n';
import { _setDeviceFingerprintForTests } from '../../../src/main/util/device';

// S5：执行前复查动态引入 template_refs；用可变表模拟本机就绪状态（未列出 = ready）。
const previewRefStates = vi.hoisted(() => new Map<string, string>());
vi.mock('../../../src/main/features/template_refs', () => ({
  resolveTemplateRequirements: (
    _uid: string,
    refs: Array<{ kind: string; id: string }>,
    connectors: string[],
  ) => ({
    items: refs.map((ref) => ({ ref, state: previewRefStates.get(`${ref.kind}:${ref.id}`) ?? 'ready' })),
    connectors: connectors.map((t) => ({ connector_type: t, state: previewRefStates.get(`connector:${t}`) ?? 'ready' })),
  }),
}));

const a3Power = vi.hoisted(()=>({listeners:new Set<()=>void>()}));
vi.mock('electron',()=>({powerMonitor:{on:(_event:string,fn:()=>void)=>{a3Power.listeners.add(fn);},removeListener:(_event:string,fn:()=>void)=>{a3Power.listeners.delete(fn);}},app:{getVersion:()=> '1.5.0'}}));

const autoRuntime = vi.hoisted(() => ({
  createConversation: vi.fn(),
  deleteConversation: vi.fn(),
  send: vi.fn(),
  getAgentForChatDispatch: vi.fn(),
  getAgentDispatchPolicy: vi.fn(),
  isAgentChatDispatchable: vi.fn(),
}));

vi.mock('../../../src/main/features/chats', () => ({
  createConversation: autoRuntime.createConversation,
  deleteConversation: autoRuntime.deleteConversation,
}));

vi.mock('../../../src/main/features/group_chat', () => ({
  send: autoRuntime.send,
  _readSubmitClaimStrict: async () => null,
}));

vi.mock('../../../src/main/features/agents', () => ({
  listAgentsForUser: async ()=>[{agent_id:'a3-owner',source:'custom',name:'A3 owner',enabled:true}],
  isCliAgent:()=>false,isP3394GatewayAgent:()=>false,
  getAgentForChatDispatch: autoRuntime.getAgentForChatDispatch,
  getAgentDispatchPolicy: autoRuntime.getAgentDispatchPolicy,
  isAgentChatDispatchable: autoRuntime.isAgentChatDispatchable,
}));

const dispatchRuntime = vi.hoisted(() => ({
  assembleBriefingText: vi.fn(),
  dispatchToFeishuHome: vi.fn(),
  dispatchBriefingTouchpoint: vi.fn(),
}));

vi.mock('../../../src/main/features/personal_context/feishu-dispatch', () => ({
  assembleBriefingText: dispatchRuntime.assembleBriefingText,
  dispatchToFeishuHome: dispatchRuntime.dispatchToFeishuHome,
  dispatchBriefingTouchpoint: dispatchRuntime.dispatchBriefingTouchpoint,
}));

const TEST_UID = 'auto-unit-user';

function makeTask(schedule: Schedule, overrides: Partial<AutoTask> = {}): AutoTask {
  return {
    id: 'at_00000001',
    enabled: true,
    content: 'hello',
    schedule,
    created_at: '2026-01-01T00:00:00.000Z',
    updated_at: '2026-01-01T00:00:00.000Z',
    ...overrides,
  };
}

function writeProject(uid: string, projectId: string, agentIds: string[] = []) {
  const now = '2026-01-01T00:00:00';
  fs.mkdirSync(path.dirname(projectMetaFile(uid, projectId)), { recursive: true });
  fs.writeFileSync(projectMetaFile(uid, projectId), JSON.stringify({
    project_id: projectId,
    name: 'Scoped project',
    owner_uid: uid,
    created_at: now,
    updated_at: now,
  }));
  fs.writeFileSync(projectBindingsFile(uid, projectId), JSON.stringify({
    agents: agentIds,
    skills: [],
  }));
}

beforeEach(() => {
  stopScheduler();
  _setMarkRanFailureForTest(null);
  vi.useRealTimers();
  fs.rmSync(userRoot(TEST_UID), { recursive: true, force: true });
  autoRuntime.createConversation.mockReset();
  autoRuntime.deleteConversation.mockReset();
  autoRuntime.send.mockReset();
  autoRuntime.getAgentForChatDispatch.mockReset();
  autoRuntime.getAgentDispatchPolicy.mockReset();
  autoRuntime.isAgentChatDispatchable.mockReset();
  autoRuntime.createConversation.mockResolvedValue({ conversation_id: 'cid_auto' });
  autoRuntime.deleteConversation.mockResolvedValue(true);
  autoRuntime.send.mockResolvedValue({ ok: true });
  autoRuntime.getAgentForChatDispatch.mockImplementation(async (_uid: string, agentId: string) => ({ agent_id: agentId, enabled: true, source:'custom', name:'A3 owner' }));
  autoRuntime.getAgentDispatchPolicy.mockImplementation(async (_uid: string, agentId: string) => (
    autoRuntime.getAgentForChatDispatch(_uid, agentId)
  ));
  autoRuntime.isAgentChatDispatchable.mockImplementation((agent: { enabled?: boolean; interaction_mode?: string } | null) => (
    !!agent && agent.enabled !== false && agent.interaction_mode !== 'management_only'
  ));
});

afterEach(() => {
  stopScheduler();
  _setMarkRanFailureForTest(null);
  vi.useRealTimers();
  setCurrentLang('en');
  setCurrentUiLang('zh');
  fs.rmSync(userRoot(TEST_UID), { recursive: true, force: true });
});

describe('seed text composition', () => {
  it('expands skill and connector chips instead of emitting raw i18n keys', () => {
    setCurrentLang('zh');
    const task = makeTask(
      { type: 'daily', hour: 9, minute: 0 },
      {
        content: '查看 CogSeed 项目最近 24h 新增的 issue。包括新建和回复。',
        recipient: { kind: 'agent', id: 'agent_codex', name: 'Codex' },
        skill: { id: 'deep-research', name: '深度研究' },
        connector: { id: 'github', name: 'GitHub' },
      },
    );
    const text = _buildSeedTextForTest(task);
    expect(text).toBe('自动任务「at_00000001」：本条由计划任务自动发送，不是用户此刻的输入。\n\n'
        + '@Codex 使用 GitHub 连接器：使用 深度研究 技能：查看 CogSeed 项目最近 24h 新增的 issue。包括新建和回复。');
    expect(text).not.toContain('connectors.use_prefix');
    expect(text).not.toContain('skills.use_prefix');
  });

  it('preserves ordered text with multiple inline skills and connectors', () => {
    setCurrentLang('zh');
    const task = makeTask(
      { type: 'daily', hour: 9, minute: 0 },
      {
        content: '鸟 水电费',
        skill: { id: 'brand-research', name: 'brand-research' },
        connector: { id: 'github', name: 'GitHub' },
        message_parts: [
          { type: 'use', kind: 'skill', id: 'brand-research', name: 'brand-research' },
          { type: 'text', text: ' 鸟 ' },
          { type: 'use', kind: 'skill', id: 'content-writer', name: 'content-writer' },
          { type: 'text', text: ' 水电费 ' },
          { type: 'use', kind: 'connector', id: 'github', name: 'GitHub' },
        ],
      },
    );

    expect(_buildSeedTextForTest(task)).toBe(
      '自动任务「at_00000001」：本条由计划任务自动发送，不是用户此刻的输入。\n\n'
      + 'brand-research 技能 鸟 content-writer 技能 水电费 GitHub 连接器',
    );
  });
});

describe('seed text composition › fire framing', () => {
  it('states the schedule origin with the task title', () => {
    setCurrentLang('zh');
    const named = makeTask({ type: 'daily', hour: 9, minute: 0 }, { title: '每日构建检查', content: '检查构建' });
    expect(_buildSeedTextForTest(named)).toBe(
      '自动任务「每日构建检查」：本条由计划任务自动发送，不是用户此刻的输入。\n\n检查构建',
    );
    // 无标题时回退到任务 id，来源行永远不空
    const anonymous = makeTask({ type: 'daily', hour: 9, minute: 0 }, { content: '检查构建' });
    expect(_buildSeedTextForTest(anonymous)).toContain('「at_00000001」');
  });

  it('carries no timestamp, so identical fires stay identical', () => {
    setCurrentLang('zh');
    const task = makeTask({ type: 'daily', hour: 9, minute: 0 }, { title: 't', content: 'c' });
    expect(_buildSeedTextForTest(task)).toBe(_buildSeedTextForTest({ ...task }));
    expect(_buildSeedTextForTest(task)).not.toMatch(/\d{2}:\d{2}/);
  });
});

describe('task CRUD normalization', () => {
  it('rejects management-only recipients for global and project automation', async () => {
    autoRuntime.getAgentForChatDispatch.mockResolvedValue({
      agent_id: 'expense-agent',
      enabled: true,
      interaction_mode: 'management_only',
    });

    const global = await createTask(TEST_UID, {
      id: 'at_10101010',
      content: 'run reimbursement automation',
      recipient: { kind: 'agent', id: 'expense-agent', name: 'Expense Workbench' },
      schedule: { type: 'daily', hour: 9, minute: 0 },
    });
    expect(global).toEqual({ ok: false, error: 'invalid_recipient' });

    writeProject(TEST_UID, 'p_auto_management', ['expense-agent']);
    const project = await createTask(TEST_UID, {
      id: 'at_11110000',
      content: 'run project reimbursement automation',
      project_id: 'p_auto_management',
      recipient: { kind: 'agent', id: 'expense-agent', name: 'Expense Workbench' },
      schedule: { type: 'daily', hour: 9, minute: 0 },
    });
    expect(project).toEqual({ ok: false, error: 'invalid_recipient' });
  });

  it('normalizes drafts and clears optional fields on update', async () => {
    const created = await createTask(TEST_UID, {
      id: 'at_11111111',
      title: '  Project report  ',
      content: '  run the report  ',
      project_id: 'p_auto_project',
      attachments: ['brief.md', '', 42 as any],
      recipient: { kind: 'agent', id: 'agent_a', name: 'Agent A' },
      skill: { id: 'skill_a', name: 'Skill A' },
      connector: { id: 'connector_a', name: 'Connector A' },
      schedule: { type: 'daily', hour: 9, minute: 0 },
    });
    expect(created.ok).toBe(true);
    if (!created.ok) return;
    expect(created.task.content).toBe('run the report');
    expect(created.task.title).toBe('Project report');
    expect(created.task.project_id).toBe('p_auto_project');
    expect(created.task.attachments).toEqual(['brief.md']);

    const updated = await updateTask(TEST_UID, 'at_11111111', {
      title: '   ',
      project_id: null,
      attachments: [],
      skill: null as any,
      connector: null as any,
      schedule: { type: 'monthly', day: 31, hour: 10, minute: 30 },
      content: '  updated  ',
    });
    expect(updated.ok).toBe(true);
    if (!updated.ok) return;
    expect(updated.task.content).toBe('updated');
    expect(updated.task.title).toBeUndefined();
    expect(updated.task.project_id).toBeUndefined();
    expect(updated.task.attachments).toBeUndefined();
    expect(updated.task.skill).toBeUndefined();
    expect(updated.task.connector).toBeUndefined();
    expect(updated.task.schedule).toEqual({ type: 'monthly', day: 31, hour: 10, minute: 30 });
    expect(await listTasks(TEST_UID, { projectId: null })).toHaveLength(1);
  });

  it('persists ordered message parts and derives clean legacy content', async () => {
    const messageParts = [
      { type: 'use' as const, kind: 'skill' as const, id: 'brand-research', name: 'Brand Research' },
      { type: 'text' as const, text: ' bird ' },
      { type: 'use' as const, kind: 'skill' as const, id: 'content-writer', name: 'Content Writer' },
      { type: 'text' as const, text: '  utility bill ' },
      { type: 'use' as const, kind: 'connector' as const, id: 'github', name: 'GitHub' },
    ];
    const created = await createTask(TEST_UID, {
      id: 'at_14141414',
      content: 'stale fallback text',
      message_parts: messageParts,
      skill: { id: 'brand-research', name: 'Brand Research' },
      connector: { id: 'github', name: 'GitHub' },
      schedule: { type: 'daily', hour: 9, minute: 0 },
    });

    expect(created.ok).toBe(true);
    if (!created.ok) return;
    expect(created.task.content).toBe('bird utility bill');
    expect(created.task.message_parts).toEqual(messageParts);
    expect((await getTask(TEST_UID, 'at_14141414'))?.message_parts).toEqual(messageParts);

    const metadataOnly = await updateTask(TEST_UID, 'at_14141414', { title: 'Renamed' });
    expect(metadataOnly.ok && metadataOnly.task.message_parts).toEqual(messageParts);

    const legacyMessageEdit = await updateTask(TEST_UID, 'at_14141414', {
      content: 'edited by a legacy client',
    });
    expect(legacyMessageEdit.ok && legacyMessageEdit.task.content).toBe('edited by a legacy client');
    expect(legacyMessageEdit.ok && legacyMessageEdit.task.message_parts).toBeUndefined();
  });

  it('preserves the assigned device on ordinary edits and explicitly rebinds to the current device', async () => {
    const created = await createTask(TEST_UID, {
      id: 'at_16161616',
      content: 'run on the assigned device',
      schedule: { type: 'daily', hour: 9, minute: 0 },
    });
    expect(created.ok).toBe(true);
    if (!created.ok) return;

    const remoteTask = {
      ...created.task,
      device_id: '11:22:33:44:55:66',
      device_name: 'Remote workstation',
    };
    fs.writeFileSync(autoTaskConfigFile(TEST_UID, remoteTask.id), JSON.stringify(remoteTask));

    const ordinaryEdit = await updateTask(TEST_UID, remoteTask.id, { title: 'Still remote' });
    expect(ordinaryEdit.ok).toBe(true);
    if (!ordinaryEdit.ok) return;
    expect(ordinaryEdit.task.device_id).toBe(remoteTask.device_id);
    expect(ordinaryEdit.task.device_name).toBe(remoteTask.device_name);

    const rebound = await updateTask(TEST_UID, remoteTask.id, { run_on_current_device: true });
    expect(rebound.ok).toBe(true);
    if (!rebound.ok) return;
    const current = getCurrentDevice();
    expect(rebound.task.device_id).toBe(current.id || undefined);
    expect(rebound.task.device_name).toBe(current.name);
    expect((await getTask(TEST_UID, remoteTask.id))?.device_id).toBe(current.id || undefined);
    expect((await getTask(TEST_UID, remoteTask.id))?.device_name).toBe(current.name);
  });

  it('does not clear an existing device binding when the current device has no stable id', async () => {
    _setDeviceFingerprintForTests({ id: '', name: 'No stable NIC' });
    try {
      const created = await createTask(TEST_UID, {
        id: 'at_17171717',
        content: 'run on the assigned device',
        schedule: { type: 'daily', hour: 9, minute: 0 },
      });
      expect(created.ok).toBe(true);
      if (!created.ok) return;

      const remoteTask = {
        ...created.task,
        device_id: '11:22:33:44:55:66',
        device_name: 'Remote workstation',
      };
      fs.writeFileSync(autoTaskConfigFile(TEST_UID, remoteTask.id), JSON.stringify(remoteTask));

      const rebound = await updateTask(TEST_UID, remoteTask.id, { run_on_current_device: true });
      expect(rebound.ok).toBe(true);
      if (!rebound.ok) return;
      expect(rebound.task.device_id).toBe(remoteTask.device_id);
      expect(rebound.task.device_name).toBe(remoteTask.device_name);
    } finally {
      _setDeviceFingerprintForTests(null);
    }
  });

  it('continues to read legacy configs without message parts', async () => {
    const config = {
      id: 'at_15151515',
      enabled: true,
      content: 'legacy task',
      skill: { id: 'reader', name: 'Reader' },
      connector: { id: 'github', name: 'GitHub' },
      schedule: { type: 'daily', hour: 9, minute: 0 },
      created_at: '2026-01-01T00:00:00.000Z',
      updated_at: '2026-01-01T00:00:00.000Z',
    };
    fs.mkdirSync(path.dirname(autoTaskConfigFile(TEST_UID, config.id)), { recursive: true });
    fs.writeFileSync(autoTaskConfigFile(TEST_UID, config.id), JSON.stringify(config));

    expect(await getTask(TEST_UID, config.id)).toEqual(config);
  });

  it('rejects project-scoped tasks whose recipient agent is not bound to the project', async () => {
    writeProject(TEST_UID, 'p_auto_scoped', ['agent_allowed']);

    const denied = await createTask(TEST_UID, {
      id: 'at_12121212',
      content: 'run project automation',
      project_id: 'p_auto_scoped',
      recipient: { kind: 'agent', id: 'agent_denied', name: 'Denied' },
      schedule: { type: 'daily', hour: 9, minute: 0 },
    });
    expect(denied).toEqual({ ok: false, error: 'invalid_recipient' });

    const allowed = await createTask(TEST_UID, {
      id: 'at_13131313',
      content: 'run project automation',
      project_id: 'p_auto_scoped',
      recipient: { kind: 'agent', id: 'agent_allowed', name: 'Allowed' },
      schedule: { type: 'daily', hour: 9, minute: 0 },
    });
    expect(allowed.ok).toBe(true);

    const updated = await updateTask(TEST_UID, 'at_13131313', {
      recipient: { kind: 'agent', id: 'agent_denied', name: 'Denied' },
    });
    expect(updated).toEqual({ ok: false, error: 'invalid_recipient' });
  });

  it('rejects invalid drafts and ignores malformed on-disk configs', async () => {
    expect((await createTask(TEST_UID, {
      id: 'not-safe',
      content: 'hello',
      schedule: { type: 'daily', hour: 9, minute: 0 },
    })).ok).toBe(false);
    expect((await createTask(TEST_UID, {
      id: 'at_22222222',
      content: 'hello',
      recipient: { kind: 'agent', id: 'agent_a', name: '' },
      schedule: { type: 'daily', hour: 9, minute: 0 },
    })).ok).toBe(false);
    expect((await createTask(TEST_UID, {
      id: 'at_33333333',
      content: 'hello',
      schedule: { type: 'monthly', day: 0, hour: 9, minute: 0 },
    })).ok).toBe(false);
    expect(await createTask(TEST_UID, {
      id: 'at_34343434',
      content: 'hello',
      message_parts: [{ type: 'text', text: 'hello' }],
      schedule: { type: 'daily', hour: 9, minute: 0 },
    })).toEqual({ ok: false, error: 'invalid_message_parts' });

    fs.mkdirSync(path.dirname(autoTaskConfigFile(TEST_UID, 'at_44444444')), { recursive: true });
    fs.writeFileSync(autoTaskConfigFile(TEST_UID, 'at_44444444'), JSON.stringify({
      id: 'at_44444444',
      enabled: true,
      content: 'bad schedule',
      schedule: { type: 'weekly', weekday: 9, hour: 9, minute: 0 },
      created_at: '2026-01-01T00:00:00.000Z',
      updated_at: '2026-01-01T00:00:00.000Z',
    }));
    expect(await getTask(TEST_UID, 'at_44444444')).toBeNull();
    expect(await listTasks(TEST_UID)).toEqual([]);
  });
});

describe('commander auto-task container', () => {
  it('extracts and applies create, update, disable, and delete containers', async () => {
    const createdBlock = [
      '<auto-task>',
      '<action>create</action>',
      '<title>Morning review</title>',
      '<content>Summarize yesterday and plan today.</content>',
      '<schedule>{"type":"daily","hour":9,"minute":0}</schedule>',
      '<recipient>{"kind":"commander"}</recipient>',
      '</auto-task>',
    ].join('\n');
    const createExtract = extractAutoTaskContainers(`done\n${createdBlock}\nvisible`);
    expect(createExtract.cleanText).toBe('done\n\nvisible');
    expect(createExtract.containers).toHaveLength(1);

    const created = await applyAutoTaskContainerFromCommander(TEST_UID, createExtract.containers[0]);
    expect(created.ok).toBe(true);
    expect(created.kind).toBe('created');
    expect(created.task?.title).toBe('Morning review');
    expect(created.task?.schedule).toEqual({ type: 'daily', hour: 9, minute: 0 });

    const taskId = created.taskId!;
    const updateExtract = extractAutoTaskContainers([
      '<auto-task>',
      '<action>update</action>',
      `<task_id>${taskId}</task_id>`,
      '<schedule>{"type":"weekly","weekday":5,"hour":10,"minute":30}</schedule>',
      '<skill>{"id":"research","name":"Research"}</skill>',
      '</auto-task>',
    ].join('\n'));
    const updated = await applyAutoTaskContainerFromCommander(TEST_UID, updateExtract.containers[0]);
    expect(updated.ok).toBe(true);
    expect(updated.kind).toBe('updated');
    expect(updated.task?.schedule).toEqual({ type: 'weekly', weekday: 5, hour: 10, minute: 30 });
    expect(updated.task?.skill).toEqual({ id: 'research', name: 'Research' });

    const disabled = await applyAutoTaskContainerFromCommander(TEST_UID, {
      action: 'disable',
      taskId,
      updates: {},
    });
    expect(disabled.ok).toBe(true);
    expect(disabled.kind).toBe('disabled');
    expect(disabled.task?.enabled).toBe(false);

    const deleted = await applyAutoTaskContainerFromCommander(TEST_UID, {
      action: 'delete',
      taskId,
      updates: {},
    });
    expect(deleted.ok).toBe(true);
    expect(deleted.kind).toBe('deleted');
    expect(await getTask(TEST_UID, taskId)).toBeNull();
  });

  it('stages current conversation attachments referenced by a container', async () => {
    const sourceCid = 'cid_auto_source';
    const sourceDir = chatAttachmentDir(TEST_UID, sourceCid);
    fs.mkdirSync(sourceDir, { recursive: true });
    fs.writeFileSync(path.join(sourceDir, 'brief.md'), 'brief body');

    const extracted = extractAutoTaskContainers([
      '<auto-task>',
      '<action>create</action>',
      '<content>Use the attached brief every morning.</content>',
      '<schedule>{"type":"daily","hour":8,"minute":0}</schedule>',
      '<attachments>["brief.md"]</attachments>',
      '</auto-task>',
    ].join('\n'));
    const created = await applyAutoTaskContainerFromCommander(TEST_UID, extracted.containers[0], {
      sourceAttachmentCid: sourceCid,
    });

    expect(created.ok).toBe(true);
    const taskId = created.taskId!;
    expect(created.task?.attachments).toEqual(['brief.md']);
    expect(fs.readFileSync(path.join(autoTaskAttachmentsDir(TEST_UID, taskId), 'brief.md'), 'utf8')).toBe('brief body');
  });

  it('does not extract literal auto-task examples in non-xml code fences or inline mentions', () => {
    const fenced = 'Format:\n```\n<auto-task><action>delete</action></auto-task>\n```\nreal text';
    expect(extractAutoTaskContainers(fenced).containers).toEqual([]);
    const inline = 'Use `<auto-task>` after reading the system skill.';
    expect(extractAutoTaskContainers(inline).containers).toEqual([]);
  });
});

describe('attachments', () => {
  it('sanitizes uploaded names, filters non-files, and deletes by sanitized name', async () => {
    const taskId = 'at_55555555';
    expect((await uploadAttachment(TEST_UID, taskId, '.env', Buffer.from('secret'))).ok).toBe(false);
    expect((await uploadAttachment(TEST_UID, 'bad-id', 'brief.md', Buffer.from('brief'))).ok).toBe(false);

    const nested = await uploadAttachment(TEST_UID, taskId, 'nested\\brief.md', Buffer.from('nested'));
    // Directory components are discarded with the same semantics on every host.
    expect(nested).toEqual({ ok: true, name: 'brief.md' });
    const browserFakePath = await uploadAttachment(
      TEST_UID,
      taskId,
      'C:\\fakepath\\windows-brief.md',
      Buffer.from('windows'),
    );
    expect(browserFakePath).toEqual({ ok: true, name: 'windows-brief.md' });
    const escaped = await uploadAttachment(TEST_UID, taskId, '../escape.md', Buffer.from('escape'));
    expect(escaped).toEqual({ ok: true, name: 'escape.md' });

    const dir = autoTaskAttachmentsDir(TEST_UID, taskId);
    fs.writeFileSync(path.join(dir, '.DS_Store'), 'metadata');
    fs.mkdirSync(path.join(dir, 'not-a-file'));
    expect((await listAttachments(TEST_UID, taskId)).sort()).toEqual([
      'brief.md',
      'escape.md',
      'windows-brief.md',
    ]);

    expect((await deleteAttachment(TEST_UID, taskId, '../escape.md')).ok).toBe(true);
    expect(fs.existsSync(path.join(dir, 'escape.md'))).toBe(false);
    expect((await deleteAttachment(TEST_UID, taskId, 'nested\\brief.md')).ok).toBe(true);
    expect(fs.existsSync(path.join(dir, 'brief.md'))).toBe(false);
    expect(await listAttachments(TEST_UID, 'bad-id')).toEqual([]);
  });

  it('adopts config-less draft attachments when creating a project task', async () => {
    const projectId = 'p_auto_draft';
    const taskId = 'at_56565656';
    writeProject(TEST_UID, projectId);

    expect((await uploadAttachment(TEST_UID, taskId, 'brief.md', Buffer.from('draft brief'))).ok).toBe(true);
    const created = await createTask(TEST_UID, {
      id: taskId,
      content: 'use the project brief',
      project_id: projectId,
      attachments: ['brief.md'],
      schedule: { type: 'daily', hour: 9, minute: 0 },
    });

    expect(created.ok).toBe(true);
    expect(fs.existsSync(projectAutoTaskConfigFile(TEST_UID, projectId, taskId))).toBe(true);
    expect(fs.readFileSync(path.join(projectAutoTaskAttachmentsDir(TEST_UID, projectId, taskId), 'brief.md'), 'utf8'))
      .toBe('draft brief');
    expect(fs.existsSync(autoTaskDir(TEST_UID, taskId))).toBe(false);
  });
});

describe('manual automation dispatch', () => {
  const taskId = 'at_abc01234';
  const schedule: Schedule = { type: 'one_time', at: '2026-05-22T10:00:00.000Z' };
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-05-22T09:00:00.000Z'));
    dispatchRuntime.dispatchToFeishuHome.mockReset();
    dispatchRuntime.dispatchToFeishuHome.mockResolvedValue({ ok: true });
  });

  it('runs a paused project task with its saved chips and attachments, leaving its one-time schedule intact', async () => {
    writeProject(TEST_UID, 'p_manual', ['agent_codex']);
    await uploadAttachment(TEST_UID, taskId, 'brief.md', Buffer.from('manual brief'));
    await createTask(TEST_UID, {
      id: taskId, enabled: false, title: 'Manual test', content: 'read the brief',
      project_id: 'p_manual', attachments: ['brief.md'],
      recipient: { kind: 'agent', id: 'agent_codex', name: 'Codex' },
      message_parts: [
        { type: 'use', kind: 'skill', id: 'research', name: 'Research' },
        { type: 'text', text: ' read the brief' },
      ],
      schedule,
    });
    setCurrentUiLang('en');
    expect(await runTaskNow(TEST_UID, taskId)).toEqual({ ok: true, cid: 'cid_auto' });
    expect(autoRuntime.createConversation).toHaveBeenCalledWith(TEST_UID, expect.objectContaining({
      title: 'Manual test', projectId: 'p_manual', originAutoTaskId: taskId,
    }));
    expect(autoRuntime.send).toHaveBeenCalledWith(expect.objectContaining({
      userId: TEST_UID, cid: 'cid_auto',
      text: expect.stringContaining('@Codex Research skill read the brief'), attachments: ['brief.md'],
      recipient_agent_id: 'agent_codex', recipient_origin: 'user_selection',
    }));
    expect(fs.readFileSync(path.join(projectChatAttachmentDir(TEST_UID, 'p_manual', 'cid_auto'), 'brief.md'), 'utf8'))
      .toBe('manual brief');
    const saved = await getTask(TEST_UID, taskId);
    expect(saved).toMatchObject({ enabled: false, schedule, last_manual_run_at: '2026-05-22T09:00:00.000Z' });
    expect(saved?.last_run_at).toBeUndefined();
  });

  it('does not consume an enabled one-time task or change the next due time', async () => {
    await createTask(TEST_UID, { id: taskId, content: 'hello', schedule });
    const before = nextDueAtForTest((await getTask(TEST_UID, taskId))!, new Date());
    await runTaskNow(TEST_UID, taskId);
    const saved = (await getTask(TEST_UID, taskId))!;
    expect(saved.enabled).toBe(true);
    expect(nextDueAtForTest(saved, new Date())).toEqual(before);
    vi.setSystemTime(new Date(schedule.at));
    await _onTimerFireForTest(TEST_UID, taskId);
    expect(autoRuntime.send).toHaveBeenCalledTimes(2);
    expect((await getTask(TEST_UID, taskId))?.enabled).toBe(false);
  });

  it('keeps recurring schedule baselines unchanged', async () => {
    await createTask(TEST_UID, { id: taskId, content: 'hello', schedule: { type: 'daily', hour: 10, minute: 0 } });
    const before = nextDueAtForTest((await getTask(TEST_UID, taskId))!, new Date());
    await runTaskNow(TEST_UID, taskId);
    expect(nextDueAtForTest((await getTask(TEST_UID, taskId))!, new Date())).toEqual(before);
    expect((await getTask(TEST_UID, taskId))?.last_run_at).toBeUndefined();
  });

  it('rejects invalid, missing, other-user, and other-device tasks before dispatch', async () => {
    expect(await runTaskNow(TEST_UID, '../bad')).toEqual({ ok: false, error: 'invalid_id' });
    expect(await runTaskNow(TEST_UID, taskId)).toEqual({ ok: false, error: 'not_found' });
    await createTask(TEST_UID, { id: taskId, content: 'hello', schedule });
    expect(await runTaskNow('another-user', taskId)).toEqual({ ok: false, error: 'not_found' });
    const saved = (await getTask(TEST_UID, taskId))!;
    fs.writeFileSync(autoTaskConfigFile(TEST_UID, taskId), JSON.stringify({ ...saved, device_id: 'another-device' }));
    expect(await runTaskNow(TEST_UID, taskId)).toEqual({ ok: false, error: 'device_mismatch' });
    expect(autoRuntime.createConversation).not.toHaveBeenCalled();
  });

  it('blocks repeat clicks, then permits a new run after the first dispatch settles', async () => {
    await createTask(TEST_UID, { id: taskId, content: 'hello', schedule });
    let release!: (result: { ok: true }) => void;
    autoRuntime.send.mockImplementationOnce(() => new Promise((resolve) => { release = resolve; }));
    const first = runTaskNow(TEST_UID, taskId);
    await vi.waitFor(() => expect(autoRuntime.send).toHaveBeenCalledTimes(1));
    expect(await runTaskNow(TEST_UID, taskId)).toEqual({ ok: false, error: 'already_running' });
    release({ ok: true });
    await first;
    expect(await runTaskNow(TEST_UID, taskId)).toEqual({ ok: true, cid: 'cid_auto' });
    expect(autoRuntime.send).toHaveBeenCalledTimes(2);
  });

  it('waits for a manual dispatch before running a due scheduled boundary', async () => {
    await createTask(TEST_UID, { id: taskId, content: 'hello', schedule });
    let release!: (result: { ok: true }) => void;
    autoRuntime.send.mockImplementationOnce(() => new Promise((resolve) => { release = resolve; }));
    const first = runTaskNow(TEST_UID, taskId);
    await vi.waitFor(() => expect(autoRuntime.send).toHaveBeenCalledTimes(1));
    vi.setSystemTime(new Date(schedule.at));
    const scheduled = _onTimerFireForTest(TEST_UID, taskId);
    expect(autoRuntime.send).toHaveBeenCalledTimes(1);
    release({ ok: true });
    await Promise.all([first, scheduled]);
    expect(autoRuntime.send).toHaveBeenCalledTimes(2);
    expect((await getTask(TEST_UID, taskId))?.enabled).toBe(false);
  });

  it('rolls back a failed dispatch, leaves no manual receipt, and allows retry', async () => {
    await createTask(TEST_UID, { id: taskId, content: 'hello', schedule });
    autoRuntime.send.mockResolvedValueOnce({ ok: false, error: 'failed' });
    expect(await runTaskNow(TEST_UID, taskId)).toEqual({ ok: false, error: 'send_not_ok' });
    expect(autoRuntime.deleteConversation).toHaveBeenCalledWith(TEST_UID, 'cid_auto', null);
    expect((await getTask(TEST_UID, taskId))?.last_manual_run_at).toBeUndefined();
    expect(await runTaskNow(TEST_UID, taskId)).toEqual({ ok: true, cid: 'cid_auto' });
  });

  it('returns recipient and conversation-creation failures to the caller', async () => {
    await createTask(TEST_UID, { id: taskId, content: 'hello', schedule,
      recipient: { kind: 'agent', id: 'agent_codex', name: 'Codex' } });
    autoRuntime.isAgentChatDispatchable.mockReturnValueOnce(false);
    expect(await runTaskNow(TEST_UID, taskId)).toEqual({ ok: false, error: 'recipient_unavailable' });
    autoRuntime.createConversation.mockRejectedValueOnce(new Error('disk unavailable'));
    expect(await runTaskNow(TEST_UID, taskId)).toEqual({ ok: false, error: 'conv_create_failed' });
    expect(autoRuntime.send).not.toHaveBeenCalled();
  });

  it('uses independent messaging idempotency keys for each manual run and the scheduled run', async () => {
    await createTask(TEST_UID, { id: taskId, content: 'hello', schedule,
      recipient: { kind: 'messaging', instanceId: 'instance', recipient: 'owner' } });
    expect(await runTaskNow(TEST_UID, taskId)).toEqual({ ok: true });
    expect(await runTaskNow(TEST_UID, taskId)).toEqual({ ok: true });
    vi.setSystemTime(new Date(schedule.at));
    await _onTimerFireForTest(TEST_UID, taskId);
    const keys = dispatchRuntime.dispatchToFeishuHome.mock.calls.map((args) => args[1].sourceKey);
    expect(keys).toHaveLength(3);
    expect(new Set(keys).size).toBe(3);
    expect(keys[0]).toMatch(/^auto-task:at_abc01234:manual:/);
    expect(keys[2]).toBe('auto-task:at_abc01234:2026-05-22');
    expect(autoRuntime.createConversation).not.toHaveBeenCalled();
  });
});

describe('scheduler dispatch', () => {
  it('rejects a legacy management-only recipient before creating a conversation', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-05-22T09:00:00.000Z'));
    const taskId = 'at_56560000';
    const config = makeTask(
      { type: 'one_time', at: '2026-05-22T08:59:00.000Z' },
      {
        id: taskId,
        recipient: { kind: 'agent', id: 'expense-agent', name: 'Expense Workbench' },
      },
    );
    fs.mkdirSync(path.dirname(autoTaskConfigFile(TEST_UID, taskId)), { recursive: true });
    fs.writeFileSync(autoTaskConfigFile(TEST_UID, taskId), JSON.stringify(config));
    autoRuntime.getAgentForChatDispatch.mockResolvedValue({
      agent_id: 'expense-agent',
      enabled: true,
      interaction_mode: 'management_only',
    });
    autoRuntime.isAgentChatDispatchable.mockReturnValue(false);
    const events: any[] = [];
    const unsubscribe = subscribeFires((event) => events.push(event));

    await _onTimerFireForTest(TEST_UID, taskId);
    unsubscribe();

    expect(autoRuntime.createConversation).not.toHaveBeenCalled();
    expect(autoRuntime.send).not.toHaveBeenCalled();
    expect(events).toContainEqual(expect.objectContaining({
      type: 'fire_failed',
      task_id: taskId,
      error_code: 'recipient_unavailable',
    }));
  });

  it('fires a due one-time task, copies attachments, emits an event, and disables the task', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-05-22T09:00:00.000Z'));

    const events: any[] = [];
    const unsubscribe = subscribeFires((ev) => events.push(ev));
    const taskId = 'at_66666666';
    writeProject(TEST_UID, 'p_auto_project', ['agent_codex']);
    await uploadAttachment(TEST_UID, taskId, '../brief.md', Buffer.from('brief'));

    const created = await createTask(TEST_UID, {
      id: taskId,
      title: 'Morning run',
      content: 'send the morning report',
      project_id: 'p_auto_project',
      attachments: ['brief.md', 'missing.md'],
      recipient: { kind: 'agent', id: 'agent_codex', name: 'Codex' },
      schedule: { type: 'one_time', at: '2026-05-22T08:59:00.000Z' },
    });
    expect(created.ok).toBe(true);

    await _onTimerFireForTest(TEST_UID, taskId);
    unsubscribe();

    expect(autoRuntime.createConversation).toHaveBeenCalledWith(TEST_UID, {
      kind: 'normal',
      title: 'Morning run',
      projectId: 'p_auto_project',
      originAutoTaskId: taskId,
    });
    expect(autoRuntime.send).toHaveBeenCalledWith({
      userId: TEST_UID,
      cid: 'cid_auto',
      text: expect.stringContaining('@Codex send the morning report'),
      recipient_agent_id: 'agent_codex',
      recipient_origin: 'user_selection',
      attachments: ['brief.md'],
    });
    expect(autoRuntime.deleteConversation).not.toHaveBeenCalled();
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ type: 'conv_created', cid: 'cid_auto', task_id: taskId });
    expect(events[0].duration_ms).toEqual(expect.any(Number));
    expect(fs.readFileSync(path.join(projectChatAttachmentDir(TEST_UID, 'p_auto_project', 'cid_auto'), 'brief.md'), 'utf8')).toBe('brief');

    const task = await getTask(TEST_UID, taskId);
    expect(task?.enabled).toBe(false);
    expect(task?.last_run_at).toBe('2026-05-22T09:00:00.000Z');
  });

  it('rolls back the empty conversation and emits a failure fire event when dispatch fails', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-05-22T09:00:00.000Z'));
    autoRuntime.send.mockResolvedValue({ ok: false, error: 'model unavailable' });

    const events: any[] = [];
    const unsubscribe = subscribeFires((ev) => events.push(ev));
    const taskId = 'at_77777777';
    const created = await createTask(TEST_UID, {
      id: taskId,
      content: 'run once',
      schedule: { type: 'one_time', at: '2026-05-22T08:59:00.000Z' },
    });
    expect(created.ok).toBe(true);

    await _onTimerFireForTest(TEST_UID, taskId);
    unsubscribe();

    expect(autoRuntime.createConversation).toHaveBeenCalledTimes(1);
    expect(autoRuntime.deleteConversation).toHaveBeenCalledWith(TEST_UID, 'cid_auto', null);
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      type: 'fire_failed',
      cid: 'cid_auto',
      task_id: taskId,
      error_code: 'send_not_ok',
    });
    expect(events[0].duration_ms).toEqual(expect.any(Number));
    const task = await getTask(TEST_UID, taskId);
    expect(task?.enabled).toBe(false);
    expect(task?.last_run_at).toBe('2026-05-22T09:00:00.000Z');
  });

  it('claims a due boundary so concurrent schedulers cannot double-fire it', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(2026, 4, 22, 8, 30, 0));
    autoRuntime.createConversation
      .mockResolvedValueOnce({ conversation_id: 'cid_auto_1' })
      .mockResolvedValueOnce({ conversation_id: 'cid_auto_2' });

    const taskId = 'at_88888888';
    const created = await createTask(TEST_UID, {
      id: taskId,
      content: 'daily run',
      schedule: { type: 'daily', hour: 9, minute: 0 },
    });
    expect(created.ok).toBe(true);

    vi.setSystemTime(new Date(2026, 4, 22, 9, 0, 0));
    await Promise.all([
      _onTimerFireForTest(TEST_UID, taskId),
      _onTimerFireForTest(TEST_UID, taskId),
    ]);

    expect(autoRuntime.createConversation).toHaveBeenCalledTimes(1);
    expect(autoRuntime.send).toHaveBeenCalledTimes(1);
    let task = await getTask(TEST_UID, taskId);
    expect(task?.last_run_at).toBe(new Date(2026, 4, 22, 9, 0, 0).toISOString());

    vi.setSystemTime(new Date(2026, 4, 23, 9, 0, 0));
    await _onTimerFireForTest(TEST_UID, taskId);

    expect(autoRuntime.createConversation).toHaveBeenCalledTimes(2);
    expect(autoRuntime.send).toHaveBeenCalledTimes(2);
    task = await getTask(TEST_UID, taskId);
    expect(task?.last_run_at).toBe(new Date(2026, 4, 23, 9, 0, 0).toISOString());
  });

  it('releases a claim and retries when marking last_run_at fails before dispatch', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(2026, 4, 22, 8, 30, 0));

    const taskId = 'at_99999999';
    const created = await createTask(TEST_UID, {
      id: taskId,
      content: 'daily retry',
      schedule: { type: 'daily', hour: 9, minute: 0 },
    });
    expect(created.ok).toBe(true);
    stopScheduler();

    vi.setSystemTime(new Date(2026, 4, 22, 9, 0, 0));
    const boundary = new Date(2026, 4, 22, 9, 0, 0);
    const claimFile = path.join(userLocalRoot(TEST_UID), 'auto_task_claims', taskId, `${boundary.getTime()}.json`);

    _setMarkRanFailureForTest(new Error('injected persistence failure'));
    await _onTimerFireForTest(TEST_UID, taskId);
    _setMarkRanFailureForTest(null);

    expect(autoRuntime.createConversation).not.toHaveBeenCalled();
    expect(autoRuntime.send).not.toHaveBeenCalled();
    expect(fs.existsSync(claimFile)).toBe(false);
    let task = await getTask(TEST_UID, taskId);
    expect(task?.last_run_at).toBeUndefined();

    stopScheduler();
    await _onTimerFireForTest(TEST_UID, taskId);

    expect(autoRuntime.createConversation).toHaveBeenCalledTimes(1);
    expect(autoRuntime.send).toHaveBeenCalledTimes(1);
    expect(fs.existsSync(claimFile)).toBe(true);
    task = await getTask(TEST_UID, taskId);
    expect(task?.last_run_at).toBe(boundary.toISOString());
  });
});

describe('isDue: one_time', () => {
  it('fires when now >= at and no prior run', () => {
    const task = makeTask({ type: 'one_time', at: '2026-05-22T09:00:00.000Z' });
    expect(isDue(task, new Date('2026-05-22T09:00:00.000Z'), null)).toBe(true);
    expect(isDue(task, new Date('2026-05-22T09:00:30.000Z'), null)).toBe(true);
  });

  it('does not fire before `at`', () => {
    const task = makeTask({ type: 'one_time', at: '2026-05-22T09:00:00.000Z' });
    expect(isDue(task, new Date('2026-05-22T08:59:00.000Z'), null)).toBe(false);
  });

  it('never re-fires after a prior run', () => {
    const task = makeTask({ type: 'one_time', at: '2026-05-22T09:00:00.000Z' });
    const lastRun = new Date('2026-05-22T09:00:30.000Z');
    expect(isDue(task, new Date('2026-05-22T09:01:00.000Z'), lastRun)).toBe(false);
    expect(isDue(task, new Date('2026-05-23T09:00:00.000Z'), lastRun)).toBe(false);
  });

  it('disabled task does not fire even when due', () => {
    const task = makeTask({ type: 'one_time', at: '2026-05-22T09:00:00.000Z' }, { enabled: false });
    expect(isDue(task, new Date('2026-05-22T09:00:00.000Z'), null)).toBe(false);
  });
});

describe('isDue: daily', () => {
  // Use local-time fixed values: the boundary is computed in local time by
  // _crossedTodayBoundary. Build Date objects via Date(year, m, d, h, m).
  const sched: Schedule = { type: 'daily', hour: 9, minute: 0 };

  it('fires at the boundary on first run', () => {
    const task = makeTask(sched);
    const now = new Date(2026, 4, 22, 9, 0, 0); // local 09:00
    expect(isDue(task, now, null)).toBe(true);
  });

  it('does not fire before the boundary', () => {
    const task = makeTask(sched);
    const now = new Date(2026, 4, 22, 8, 59, 0);
    expect(isDue(task, now, null)).toBe(false);
  });

  it('does not re-fire after firing past the boundary', () => {
    const task = makeTask(sched);
    const now = new Date(2026, 4, 22, 9, 30, 0);
    const lastRun = new Date(2026, 4, 22, 9, 0, 30); // already ran at boundary
    expect(isDue(task, now, lastRun)).toBe(false);
  });

  it('fires the next day after the new boundary is crossed', () => {
    const task = makeTask(sched);
    const now = new Date(2026, 4, 23, 9, 0, 0);
    const lastRun = new Date(2026, 4, 22, 9, 0, 30);
    expect(isDue(task, now, lastRun)).toBe(true);
  });
});

describe('scheduler next due: recurring creation baseline', () => {
  it('does not schedule disabled tasks or completed one-time tasks', () => {
    const now = new Date(2026, 4, 27, 8, 30, 0);
    expect(nextDueAtForTest(
      makeTask({ type: 'daily', hour: 9, minute: 0 }, { enabled: false }),
      now,
    )).toBeNull();
    expect(nextDueAtForTest(
      makeTask(
        { type: 'one_time', at: new Date(2026, 4, 27, 9, 0, 0).toISOString() },
        { last_run_at: new Date(2026, 4, 27, 9, 0, 1).toISOString() },
      ),
      now,
    )).toBeNull();
  });

  it('does not immediately run a daily task created after today boundary', () => {
    const task = makeTask(
      { type: 'daily', hour: 9, minute: 0 },
      {
        created_at: new Date(2026, 4, 27, 20, 7, 50).toISOString(),
        updated_at: new Date(2026, 4, 27, 20, 7, 50).toISOString(),
      },
    );
    const now = new Date(2026, 4, 27, 20, 7, 51);
    const next = nextDueAtForTest(task, now);
    expect(next?.getFullYear()).toBe(2026);
    expect(next?.getMonth()).toBe(4);
    expect(next?.getDate()).toBe(28);
    expect(next?.getHours()).toBe(9);
    expect(next?.getMinutes()).toBe(0);
  });

  it('still runs a daily task created before today boundary at the boundary', () => {
    const task = makeTask(
      { type: 'daily', hour: 9, minute: 0 },
      {
        created_at: new Date(2026, 4, 27, 8, 30, 0).toISOString(),
        updated_at: new Date(2026, 4, 27, 8, 30, 0).toISOString(),
      },
    );
    const now = new Date(2026, 4, 27, 8, 30, 1);
    const next = nextDueAtForTest(task, now);
    expect(next?.getDate()).toBe(27);
    expect(next?.getHours()).toBe(9);
    expect(next?.getMinutes()).toBe(0);
  });

  it('projects weekly tasks to the matching weekday and then the next week after a run', () => {
    const task = makeTask(
      { type: 'weekly', weekday: 5, hour: 9, minute: 0 },
      {
        created_at: new Date(2026, 4, 18, 8, 0, 0).toISOString(), // Monday
        updated_at: new Date(2026, 4, 18, 8, 0, 0).toISOString(),
      },
    );
    const next = nextDueAtForTest(task, new Date(2026, 4, 18, 10, 0, 0));
    expect(next?.getDay()).toBe(5);
    expect(next?.getDate()).toBe(22);
    expect(next?.getHours()).toBe(9);

    const afterRun = nextDueAtForTest(
      { ...task, last_run_at: new Date(2026, 4, 22, 9, 0, 1).toISOString() },
      new Date(2026, 4, 22, 10, 0, 0),
    );
    expect(afterRun?.getDate()).toBe(29);
    expect(afterRun?.getHours()).toBe(9);
  });

  it('projects day=31 monthly tasks to the next month last day after a run', () => {
    const task = makeTask(
      { type: 'monthly', day: 31, hour: 9, minute: 0 },
      {
        created_at: new Date(2026, 0, 31, 8, 0, 0).toISOString(),
        updated_at: new Date(2026, 0, 31, 8, 0, 0).toISOString(),
        last_run_at: new Date(2026, 0, 31, 9, 0, 1).toISOString(),
      },
    );
    const next = nextDueAtForTest(task, new Date(2026, 0, 31, 10, 0, 0));
    expect(next?.getMonth()).toBe(1);
    expect(next?.getDate()).toBe(28);
    expect(next?.getHours()).toBe(9);
  });
});

describe('isDue: weekly', () => {
  const sched: Schedule = { type: 'weekly', weekday: 5, hour: 18, minute: 15 }; // Friday 18:15

  it('does not fire on a non-matching weekday', () => {
    const task = makeTask(sched);
    const monday = new Date(2026, 4, 18, 18, 15, 0); // 2026-05-18 was a Monday
    expect(isDue(task, monday, null)).toBe(false);
  });

  it('fires on the matching weekday past the boundary', () => {
    const task = makeTask(sched);
    const friday = new Date(2026, 4, 22, 18, 15, 0); // 2026-05-22 is a Friday
    expect(friday.getDay()).toBe(5);
    expect(isDue(task, friday, null)).toBe(true);
  });

  it('does not fire on the matching weekday before the boundary', () => {
    const task = makeTask(sched);
    const fridayMorning = new Date(2026, 4, 22, 9, 0, 0);
    expect(isDue(task, fridayMorning, null)).toBe(false);
  });
});

describe('isDue: monthly', () => {
  it('fires on the specified day of month past the boundary', () => {
    const task = makeTask({ type: 'monthly', day: 15, hour: 12, minute: 0 });
    const now = new Date(2026, 4, 15, 12, 0, 0);
    expect(isDue(task, now, null)).toBe(true);
  });

  it('does not fire on the wrong day of month', () => {
    const task = makeTask({ type: 'monthly', day: 15, hour: 12, minute: 0 });
    const now = new Date(2026, 4, 14, 12, 0, 0);
    expect(isDue(task, now, null)).toBe(false);
  });

  it('day=31 falls back to last day of shorter months', () => {
    const task = makeTask({ type: 'monthly', day: 31, hour: 9, minute: 0 });
    // April 2026 has 30 days. Last day is the 30th.
    const apr30 = new Date(2026, 3, 30, 9, 0, 0);
    expect(isDue(task, apr30, null)).toBe(true);
    // April 29 should NOT fire.
    const apr29 = new Date(2026, 3, 29, 9, 0, 0);
    expect(isDue(task, apr29, null)).toBe(false);
  });

  it('day=31 fires on the 31st of months that have one', () => {
    const task = makeTask({ type: 'monthly', day: 31, hour: 9, minute: 0 });
    const may31 = new Date(2026, 4, 31, 9, 0, 0);
    expect(isDue(task, may31, null)).toBe(true);
  });

  it('day=31 falls back to Feb 28 (non-leap year)', () => {
    const task = makeTask({ type: 'monthly', day: 31, hour: 9, minute: 0 });
    // 2026 is not a leap year → Feb has 28 days.
    const feb28 = new Date(2026, 1, 28, 9, 0, 0);
    expect(isDue(task, feb28, null)).toBe(true);
  });

  it('does not re-fire after firing past the boundary on the same day', () => {
    const task = makeTask({ type: 'monthly', day: 15, hour: 12, minute: 0 });
    const now = new Date(2026, 4, 15, 12, 30, 0);
    const lastRun = new Date(2026, 4, 15, 12, 0, 30);
    expect(isDue(task, now, lastRun)).toBe(false);
  });
});

describe('auto_tasks › messaging recipient（方案 A：主页会话投递）', () => {
  beforeEach(() => {
    dispatchRuntime.dispatchToFeishuHome.mockReset();
    dispatchRuntime.assembleBriefingText.mockReset();
    dispatchRuntime.dispatchBriefingTouchpoint.mockReset();
    dispatchRuntime.dispatchToFeishuHome.mockResolvedValue({ ok: true });
    dispatchRuntime.dispatchBriefingTouchpoint.mockResolvedValue({ ok: true });
    dispatchRuntime.assembleBriefingText.mockResolvedValue('【今日简报】降级：暂无已接入数据');
  });

  it('普通 messaging 任务 fire：走主页会话投递、不建 PC 会话、发 delivered 事件', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-05-22T09:00:00.000Z'));
    const events: any[] = [];
    const unsubscribe = subscribeFires((ev) => events.push(ev));
    const taskId = 'at_a1b2c3d1';
    const created = await createTask(TEST_UID, {
      id: taskId,
      title: 'Push to owner',
      content: 'hello from auto task',
      recipient: { kind: 'messaging', instanceId: 'inst_feishu_1', recipient: 'owner' },
      schedule: { type: 'one_time', at: '2026-05-22T08:59:00.000Z' },
    });
    expect(created.ok).toBe(true);

    await _onTimerFireForTest(TEST_UID, taskId);
    unsubscribe();

    expect(dispatchRuntime.dispatchToFeishuHome).toHaveBeenCalledWith(TEST_UID, {
      instanceId: 'inst_feishu_1',
      text: expect.stringContaining('hello from auto task'),
      sourceKey: 'auto-task:at_a1b2c3d1:2026-05-22',
    });
    expect(dispatchRuntime.assembleBriefingText).not.toHaveBeenCalled();
    expect(autoRuntime.createConversation).not.toHaveBeenCalled();
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ type: 'delivered', task_id: taskId });
    const task = await getTask(TEST_UID, taskId);
    expect(task?.enabled).toBe(false);
  });

  it('简报任务 fire：assembleBriefingText 组装文本后投递，幂等键 briefing 前缀', async () => {
    vi.useFakeTimers();
    // daily 任务无 last_run_at 时 baseline=created_at：创建须在 08:00 边界前
    // （本地时区），触发须在边界后，否则 _crossedTodayBoundary 不判定到期。
    vi.setSystemTime(new Date('2026-05-21T09:00:00.000Z'));
    const events: any[] = [];
    const unsubscribe = subscribeFires((ev) => events.push(ev));
    const taskId = 'at_a1b2c3d2';
    const created = await createTask(TEST_UID, {
      id: taskId,
      title: 'Daily briefing',
      content: 'unused content',
      briefing: true,
      recipient: { kind: 'messaging', instanceId: 'inst_feishu_1', recipient: 'owner' },
      schedule: { type: 'daily', hour: 8, minute: 0 },
    });
    expect(created.ok).toBe(true);
    vi.setSystemTime(new Date('2026-05-22T09:00:00.000Z'));

    await _onTimerFireForTest(TEST_UID, taskId);
    unsubscribe();

    expect(dispatchRuntime.assembleBriefingText).toHaveBeenCalledWith(TEST_UID);
    // 简报走触达点管线（可交互卡片），不再走文本直发。
    expect(dispatchRuntime.dispatchBriefingTouchpoint).toHaveBeenCalledWith(TEST_UID, {
      instanceId: 'inst_feishu_1',
      text: '【今日简报】降级：暂无已接入数据',
      sourceKey: 'briefing:at_a1b2c3d2:2026-05-22',
    });
    expect(dispatchRuntime.dispatchToFeishuHome).not.toHaveBeenCalled();
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ type: 'delivered', task_id: taskId });
  });

  it('投递失败：发 fire_failed 事件并透传错误码，不建 PC 会话', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-05-22T09:00:00.000Z'));
    dispatchRuntime.dispatchToFeishuHome.mockResolvedValue({
      ok: false, code: 'owner_missing', error: '该实例未配置归属人',
    });
    const events: any[] = [];
    const unsubscribe = subscribeFires((ev) => events.push(ev));
    const taskId = 'at_a1b2c3d3';
    const created = await createTask(TEST_UID, {
      id: taskId,
      content: 'hello',
      recipient: { kind: 'messaging', instanceId: 'inst_feishu_1', recipient: 'owner' },
      schedule: { type: 'one_time', at: '2026-05-22T08:59:00.000Z' },
    });
    expect(created.ok).toBe(true);

    await _onTimerFireForTest(TEST_UID, taskId);
    unsubscribe();

    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      type: 'fire_failed',
      task_id: taskId,
      error_code: 'owner_missing',
    });
    expect(events[0].cid).toBeUndefined();
    expect(autoRuntime.createConversation).not.toHaveBeenCalled();
    expect(autoRuntime.deleteConversation).not.toHaveBeenCalled();
  });

  it('recipient 必须为 owner（拒绝任意会话目标，收窄攻击面）', async () => {
    const created = await createTask(TEST_UID, {
      id: 'at_a1b2c3d4',
      content: 'hello',
      recipient: { kind: 'messaging', instanceId: 'inst_1', recipient: 'some_chat_id' },
      schedule: { type: 'one_time', at: '2026-05-22T08:59:00.000Z' },
    });
    expect(created).toEqual({ ok: false, error: 'invalid_recipient' });
  });

  it('向后兼容：commander 任务仍走既有 PC 会话路径', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-05-22T09:00:00.000Z'));
    autoRuntime.createConversation.mockResolvedValue({ conversation_id: 'cid_compat' });
    autoRuntime.send.mockResolvedValue({ ok: true });
    const events: any[] = [];
    const unsubscribe = subscribeFires((ev) => events.push(ev));
    const taskId = 'at_a1b2c3d5';
    const created = await createTask(TEST_UID, {
      id: taskId,
      content: 'legacy commander task',
      recipient: { kind: 'commander' },
      schedule: { type: 'one_time', at: '2026-05-22T08:59:00.000Z' },
    });
    expect(created.ok).toBe(true);

    await _onTimerFireForTest(TEST_UID, taskId);
    unsubscribe();

    expect(autoRuntime.createConversation).toHaveBeenCalledTimes(1);
    expect(autoRuntime.send).toHaveBeenCalledWith({
      userId: TEST_UID,
      cid: 'cid_compat',
      text: expect.stringContaining('legacy commander task'),
    });
    expect(dispatchRuntime.dispatchToFeishuHome).not.toHaveBeenCalled();
    expect(events[0]).toMatchObject({ type: 'conv_created', task_id: taskId });
  });
});

describe('auto_tasks › 模板任务（S5）', () => {
  const origin = { template_id: 'task-tpl-b', version: '1.0.0', request_id: 'req_tpl_0001' };

  it('returns the existing task when the same request_id is created twice', async () => {
    const first = await createTask(TEST_UID, {
      id: 'at_aaa00001', content: 'x', enabled: false,
      schedule: { type: 'daily', hour: 9, minute: 0 }, template_origin: origin,
    });
    const second = await createTask(TEST_UID, {
      id: 'at_aaa00002', content: 'y', enabled: false,
      schedule: { type: 'daily', hour: 9, minute: 0 }, template_origin: origin,
    });
    expect(first.ok).toBe(true);
    expect(second).toMatchObject({ ok: true, task: { id: 'at_aaa00001' } });
    expect(await listTasks(TEST_UID)).toHaveLength(1);
  });

  it('rejects a template one-time task whose time has passed, when creating and when enabling', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-05-22T12:00:00.000Z'));
    const created = await createTask(TEST_UID, {
      id: 'at_aaa00003', content: 'x', enabled: false,
      schedule: { type: 'one_time', at: '2026-05-22T10:00:00.000Z' }, template_origin: origin,
    });
    expect(created).toMatchObject({ ok: false, error: 'one_time_expired' });

    const future = await createTask(TEST_UID, {
      id: 'at_aaa00004', content: 'x', enabled: false,
      schedule: { type: 'one_time', at: '2026-05-22T18:00:00.000Z' },
      template_origin: { ...origin, request_id: 'req_tpl_0002' },
    });
    expect(future.ok).toBe(true);
    vi.setSystemTime(new Date('2026-05-22T19:00:00.000Z'));
    expect(await setTaskEnabled(TEST_UID, 'at_aaa00004', true))
      .toMatchObject({ ok: false, error: 'one_time_expired' });
    vi.useRealTimers();
  });

  it('starts a re-enabled weekly template task at the next occurrence, not right away', async () => {
    vi.useFakeTimers();
    // 2026-05-18 周一创建并停用，2026-05-22 周五过了当周时间点才启用。
    vi.setSystemTime(new Date('2026-05-18T08:00:00.000Z'));
    await createTask(TEST_UID, {
      id: 'at_aaa00005', content: 'x', enabled: false,
      schedule: { type: 'weekly', weekday: 1, hour: 10, minute: 0 }, template_origin: origin,
    });
    vi.setSystemTime(new Date('2026-05-22T12:00:00.000Z'));
    expect(await setTaskEnabled(TEST_UID, 'at_aaa00005', true)).toMatchObject({ ok: true });
    const now = new Date('2026-05-22T12:00:00.000Z');
    const saved = (await getTask(TEST_UID, 'at_aaa00005'))!;
    expect(typeof saved.enabled_at).toBe('string');
    const next = nextDueAtForTest(saved, now);
    expect(next && next.getTime()).toBeGreaterThan(now.getTime());
    vi.useRealTimers();
  });

  it('keeps the hand-made catch-up behavior unchanged when re-enabled', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-05-18T08:00:00.000Z'));
    // 用「当天已过的整点」当调度时间，避免测试依赖本机时区。
    const reEnableAt = new Date('2026-05-22T12:00:00.000Z');
    await createTask(TEST_UID, {
      id: 'at_aaa00006', content: 'x', enabled: false,
      schedule: { type: 'daily', hour: reEnableAt.getHours(), minute: 0 },
    });
    vi.setSystemTime(reEnableAt);
    await setTaskEnabled(TEST_UID, 'at_aaa00006', true);
    const now = reEnableAt;
    const saved = (await getTask(TEST_UID, 'at_aaa00006'))!;
    expect(saved.enabled_at).toBeUndefined();
    const next = nextDueAtForTest(saved, now);
    expect(next && next.getTime()).toBeLessThanOrEqual(now.getTime());
    vi.useRealTimers();
  });

  it('ignores template_origin and requirements written through the commander container', async () => {
    const { containers } = extractAutoTaskContainers([
      '<auto-task>',
      '<action>create</action><content>hi</content>',
      '<schedule>{"type":"daily","hour":9,"minute":0}</schedule>',
      '<template_origin>{"template_id":"t","version":"1","request_id":"r"}</template_origin>',
      '<requirements>{"skills":[]}</requirements>',
      '</auto-task>',
    ].join(''));
    const res = await applyAutoTaskContainerFromCommander(TEST_UID, containers[0]);
    expect(res.ok).toBe(true);
    expect(res.task?.template_origin).toBeUndefined();
    expect(res.task?.requirements).toBeUndefined();
  });

  it('rejects content over the 8000 limit instead of truncating it', async () => {
    const res = await createTask(TEST_UID, {
      id: 'at_aaa00007', content: 'x'.repeat(8001), enabled: false,
      schedule: { type: 'daily', hour: 9, minute: 0 },
      template_origin: { ...origin, request_id: 'req_tpl_0003' },
    });
    expect(res).toMatchObject({ ok: false, error: 'invalid_content' });
    expect(await getTask(TEST_UID, 'at_aaa00007')).toBeNull();
  });
});

describe('auto_tasks › 模板任务执行前复查（S5 / US3）', () => {
  // 依赖是否就绪由 previewRefStates 控制（照 spaces.test.ts 的模板引用桩）。
  const missingSkillKey = 'skill:aaaaaaaaaaa1';
  const readyRef = { source: 'builtin' as const, kind: 'role_template' as const, id: 'student' };
  const hubSkill = { source: 'hub' as const, kind: 'skill' as const, id: 'aaaaaaaaaaa1' };
  const origin = { template_id: 'task-tpl-b', version: '1.0.0', request_id: 'req_guard_0001' };

  // 到点时间取「触发那一刻的整点」，否则边界在建任务之前就过去了，根本不会 due。
  const fireHour = (at: Date) => at.getHours();

  function templateTask(over: Record<string, unknown> = {}, hour = new Date().getHours()) {
    return {
      id: 'at_cccc0001', content: 'x', enabled: true,
      schedule: { type: 'daily' as const, hour, minute: 0 },
      template_origin: origin,
      requirements: { skills: [hubSkill], connector_types: [] as string[] },
      ...over,
    };
  }

  it('skips the run, records last_skip and keeps the task enabled when a requirement is missing', async () => {
    vi.useFakeTimers();
    const fireAt = new Date('2026-05-22T12:00:00.000Z');
    vi.setSystemTime(new Date(fireAt.getTime() - 60_000));
    await createTask(TEST_UID, templateTask({}, fireHour(fireAt)));
    previewRefStates.set(missingSkillKey, 'needs_fetch');
    const events: any[] = [];
    const unsub = subscribeFires((ev) => events.push(ev));

    vi.setSystemTime(fireAt);
    await _onTimerFireForTest(TEST_UID, 'at_cccc0001');
    unsub();

    const saved = (await getTask(TEST_UID, 'at_cccc0001'))!;
    expect(saved.enabled).toBe(true);
    expect(saved.last_run_at).toBeUndefined();
    expect(saved.last_skip).toMatchObject({ reason: 'requirements_not_ready' });
    expect(saved.last_skip?.items?.map((i) => [i.ref.kind, i.ref.id]))
      .toEqual([['skill', 'aaaaaaaaaaa1']]);
    expect(autoRuntime.send).not.toHaveBeenCalled();
    expect(autoRuntime.createConversation).not.toHaveBeenCalled();
    // 不改派：收件人保持原样，不会被换成主智能体。
    expect(saved.recipient).toBeUndefined();
    expect(events.map((e) => e.type)).toContain('fire_skipped');
    vi.useRealTimers();
  });

  it('runs at the next occurrence once the requirement is ready and clears last_skip', async () => {
    vi.useFakeTimers();
    const fireAt = new Date('2026-05-22T12:00:00.000Z');
    vi.setSystemTime(new Date(fireAt.getTime() - 60_000));
    previewRefStates.set(missingSkillKey, 'needs_fetch');
    await createTask(TEST_UID, templateTask({ id: 'at_cccc0002' }, fireHour(fireAt)));

    vi.setSystemTime(fireAt);
    await _onTimerFireForTest(TEST_UID, 'at_cccc0002');
    expect((await getTask(TEST_UID, 'at_cccc0002'))?.last_skip).toBeTruthy();

    // 依赖补齐（换成随包智能体，本机就绪）后，下一个时间点正常执行。
    previewRefStates.delete(missingSkillKey);
    await updateTask(TEST_UID, 'at_cccc0002', {
      requirements: { agent: readyRef, skills: [], connector_types: [] },
      enabled: false,
    });
    await setTaskEnabled(TEST_UID, 'at_cccc0002', true);
    const next = new Date('2026-05-23T12:00:00.000Z');
    vi.setSystemTime(next);
    await _onTimerFireForTest(TEST_UID, 'at_cccc0002');

    const saved = (await getTask(TEST_UID, 'at_cccc0002'))!;
    expect(saved.last_skip).toBeUndefined();
    expect(typeof saved.last_run_at).toBe('string');
    expect(autoRuntime.send).toHaveBeenCalled();
    vi.useRealTimers();
  });

  it('rejects manual run and enable with the missing items', async () => {
    previewRefStates.set(missingSkillKey, 'needs_fetch');
    await createTask(TEST_UID, templateTask({ id: 'at_cccc0003', enabled: false }));
    await expect(runTaskNow(TEST_UID, 'at_cccc0003')).resolves.toMatchObject({
      ok: false, error: 'requirements_not_ready',
    });
    const run = await runTaskNow(TEST_UID, 'at_cccc0003');
    expect(run).toMatchObject({ error: 'requirements_not_ready' });
    if (!run.ok) expect(run.items?.[0]?.ref.id).toBe('aaaaaaaaaaa1');

    await expect(setTaskEnabled(TEST_UID, 'at_cccc0003', true)).resolves.toMatchObject({
      ok: false, error: 'requirements_not_ready',
    });
  });

  it('ignores legacy task-template connector requirements because connector access follows the execution Agent', async () => {
    previewRefStates.set('connector:tencent-meeting', 'missing');
    await createTask(TEST_UID, templateTask({
      id: 'at_cccc0005',
      enabled: false,
      requirements: { skills: [], connector_types: ['tencent-meeting'] },
    }));

    await expect(runTaskNow(TEST_UID, 'at_cccc0005')).resolves.toMatchObject({ ok: true });
    expect(autoRuntime.send).toHaveBeenCalledTimes(1);
  });

  it('leaves tasks without requirements untouched', async () => {
    vi.useFakeTimers();
    const fireAt = new Date('2026-05-22T12:00:00.000Z');
    vi.setSystemTime(new Date(fireAt.getTime() - 60_000));
    await createTask(TEST_UID, {
      id: 'at_cccc0004', content: 'x', enabled: true,
      schedule: { type: 'daily', hour: fireHour(fireAt), minute: 0 },
    });
    vi.setSystemTime(fireAt);
    await _onTimerFireForTest(TEST_UID, 'at_cccc0004');
    const saved = (await getTask(TEST_UID, 'at_cccc0004'))!;
    expect(saved.last_skip).toBeUndefined();
    expect(typeof saved.last_run_at).toBe('string');
    vi.useRealTimers();
  });
});

describe('auto_tasks › personal Bot routine admission and recovery', () => {
  const recipient = { kind: 'agent' as const, id: 'a3-owner', name: 'A3 owner' };
  const timezone = Intl.DateTimeFormat().resolvedOptions().timeZone;
  const at = new Date(2026, 4, 18, 10).toISOString();
  const schedule = { type: 'weekly' as const, weekday: 1, hour: 10, minute: 0 };
  const draft = { recipient, content: 'personal bot routine', schedule };
  const personal = { agentId: recipient.id, timezone, missed_run_policy: 'run_once' as const };

  beforeEach(async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(2026, 4, 18, 9));
    (await import('../../../src/main/features/users')).activateUser(TEST_UID);
  });

  async function enabledRoutine(policy: 'run_once' | 'skip' = 'run_once') {
    const made = await createTask(TEST_UID, {
      ...draft, personal_bot: { ...personal, background_confirmed: true, missed_run_policy: policy },
    });
    if (!made.ok) throw new Error(made.error);
    expect(made.task.enabled).toBe(false);
    const enabled = await setTaskEnabled(TEST_UID, made.task.id, true);
    if (!enabled.ok) throw new Error(enabled.error);
    return enabled.task;
  }

  it('keeps a personal Bot routine config only when it is valid', async () => {
    for (const invalid of [{ timezone: 'Mars/Olympus' }, { agentId: '../escape' }]) {
      expect(await createTask(TEST_UID, { ...draft, personal_bot: { ...personal, ...invalid } }))
        .toEqual({ ok: false, error: 'invalid_personal_bot' });
    }
    expect(await createTask(TEST_UID, { ...draft, personal_bot: { ...personal, agentId: 'wrong-owner' } }))
      .toEqual({ ok: false, error: 'routine_scope_unavailable' });

    const created = await createTask(TEST_UID, { ...draft, personal_bot: personal });
    if (!created.ok) throw new Error(created.error);
    const { personalBotRoutineConfigFingerprint } = await import('../../../src/main/features/personal_bot_routine_dispatch');
    expect(created.task.enabled).toBe(false);
    expect((await getTask(TEST_UID, created.task.id))?.personal_bot).toEqual({
      ...personal, control: { generation: 1, configFingerprint: personalBotRoutineConfigFingerprint(created.task) },
    });

    const plain = await createTask(TEST_UID, { content: 'plain automation', schedule });
    if (!plain.ok) throw new Error(plain.error);
    expect((await getTask(TEST_UID, plain.task.id))?.personal_bot).toBeUndefined();
  });

  it('lets a personal Bot routine fire, then refuses the same trigger point again', async () => {
    vi.useFakeTimers();
    const tz = Intl.DateTimeFormat().resolvedOptions().timeZone;
    const at = '2026-05-20T10:00:00.000Z';
    vi.setSystemTime(new Date('2026-05-20T09:00:00.000Z'));
    (await import('../../../src/main/features/users')).activateUser(TEST_UID);
    const ledger = await import('../../../src/main/features/personal_bot_routine_runs');
    const dispatcher = await import('../../../src/main/features/personal_bot_routine_dispatch');
    const auto = await import('../../../src/main/features/auto_tasks');
    const dispatches: Array<import('../../../src/main/features/personal_bot_routine_runs').RoutineRunV2> = [];
    vi.spyOn(dispatcher, 'dispatchPersonalBotRoutineRun').mockImplementation(async (uid, id, key) => {
      const row = await ledger.readRoutineRunV2(uid, id, key);
      if (!row) throw new Error('missing real reservation');
      dispatches.push(row);
      return { ok: false, runKey: key, error: 'synthetic effect refused; no admission proof' };
    });
    try {
      const created = await createTask(TEST_UID, {
        id: 'at_ab000009',
        content: 'personal bot weekly routine',
        recipient: { kind: 'agent', id: 'a3-owner', name: 'A3 owner' },
        schedule: { type: 'one_time' as const, at },
        personal_bot: { agentId: 'a3-owner', timezone: tz, background_confirmed: true },
      } as any);
      expect(created.ok).toBe(true);
      expect(created.ok && created.task.enabled).toBe(false);
      expect((await setTaskEnabled(TEST_UID, 'at_ab000009', true)).ok).toBe(true);
      auto.startScheduler();
      await auto.rescheduleAllForActiveUser();

      vi.setSystemTime(new Date(at));
      await _onTimerFireForTest(TEST_UID, 'at_ab000009');
      expect(dispatches).toHaveLength(1);
      expect(dispatches[0]).toMatchObject({
        schemaVersion: 2,
        source: 'normal_schedule',
        phase: 'reserved',
        trigger: { kind: 'time', plannedAtUtc: at },
      });

      // Occupying the same trigger point out-of-band must stop any second reservation
      // and a repeat timer fire must never dispatch again.
      const rerun = await ledger.reserveRoutineRun(TEST_UID, {
        routineId: 'at_ab000009', plannedAtUtc: at, source: 'normal_schedule',
      });
      expect(rerun).toMatchObject({ ok: false, reason: 'already_reserved' });
      await _onTimerFireForTest(TEST_UID, 'at_ab000009');
      expect(dispatches).toHaveLength(1);
      const runs = await ledger.listRoutineRuns(TEST_UID, 'at_ab000009');
      expect(runs).toHaveLength(1);
      expect(runs[0]).toMatchObject({ status: 'reserved', plannedAtUtc: at });
    } finally {
      stopScheduler();
      vi.restoreAllMocks();
      vi.useRealTimers();
    }
  });

  it('parks a routine dispatch it cannot prove, and never re-dispatches it', async () => {
    const task = await enabledRoutine();
    const { generation, configFingerprint } = task.personal_bot!.control!;
    const ledger = await import('../../../src/main/features/personal_bot_routine_runs');
    const trigger = { kind: 'time' as const, plannedAtUtc: at };
    const runKey = ledger.routineTriggerKey(trigger);
    vi.setSystemTime(new Date(at));
    const reserved = await ledger.reserveRoutineRunV2(TEST_UID, {
      schemaVersion: 2, routineId: task.id, trigger, runKey, generation, configFingerprint,
      source: 'normal_schedule', phase: 'reserved', recordedAt: at,
    });
    if (!reserved.ok) throw new Error(reserved.reason);
    // The process lost the conversation creation acknowledgement before it
    // could bind a receipt. Recovery must only inspect the original identity.
    await ledger.transitionRoutineRunV2(TEST_UID, task.id, runKey, reserved.run.revision, { phase: 'creating_conversation' });
    expect(await reconcilePersonalBotRoutineRuns(TEST_UID))
      .toMatchObject({ checked: 1, awaiting: 1, resolved: 0, completed: 0 });
    const parked = await ledger.readRoutineRunV2(TEST_UID, task.id, runKey);
    expect(parked).toMatchObject({
      phase: 'awaiting_reconciliation', intendedConversationId: reserved.run.intendedConversationId,
      submitRequestId: reserved.run.submitRequestId, reason: 'exact_receipt_unavailable',
    });
    const auto = await import('../../../src/main/features/auto_tasks');
    auto.startScheduler();
    await auto.rescheduleAllForActiveUser();
    expect((await getTask(TEST_UID, task.id))?.personal_bot?.control?.handledThroughUtc).toBe(at);
    expect(await ledger.readRoutineRunV2(TEST_UID, task.id, runKey)).toEqual(parked);
    expect(autoRuntime.createConversation).not.toHaveBeenCalled();
    expect(autoRuntime.send).not.toHaveBeenCalled();
  });

  it('replays one missed trigger point and refuses the second attempt', async () => {
    vi.useFakeTimers();
    const tz = Intl.DateTimeFormat().resolvedOptions().timeZone;
    const missed = new Date(2026, 4, 18, 10, 0).toISOString();
    vi.setSystemTime(new Date(2026, 4, 18, 9, 0));
    (await import('../../../src/main/features/users')).activateUser(TEST_UID);
    const ledger = await import('../../../src/main/features/personal_bot_routine_runs');
    const dispatcher = await import('../../../src/main/features/personal_bot_routine_dispatch');
    const dispatches: Array<import('../../../src/main/features/personal_bot_routine_runs').RoutineRunV2> = [];
    vi.spyOn(dispatcher, 'dispatchPersonalBotRoutineRun').mockImplementation(async (uid, id, key) => {
      const row = await ledger.readRoutineRunV2(uid, id, key);
      if (!row) throw new Error('missing real reservation');
      dispatches.push(row);
      return { ok: true, runKey: key, cid: row.intendedConversationId };
    });
    try {
      const created = await createTask(TEST_UID, {
        id: 'at_ab000011',
        content: 'personal bot weekly routine',
        recipient: { kind: 'agent', id: 'a3-owner', name: 'A3 owner' },
        schedule: { type: 'weekly' as const, weekday: 1, hour: 10, minute: 0 },
        personal_bot: { agentId: 'a3-owner', timezone: tz, missed_run_policy: 'run_once' },
      } as any);
      expect(created.ok).toBe(true);
      expect((await setTaskEnabled(TEST_UID, 'at_ab000011', true)).ok).toBe(true);

      vi.setSystemTime(new Date(2026, 4, 18, 11, 0));
      const first = await replayMissedRoutineRun(TEST_UID, 'at_ab000011', missed);
      expect(first.ok).toBe(true);
      expect(dispatches).toHaveLength(1);
      expect(dispatches[0]).toMatchObject({
        schemaVersion: 2,
        source: 'manual_replay',
        phase: 'reserved',
        trigger: { kind: 'time', plannedAtUtc: missed },
      });

      const key = ledger.routineTriggerKey({ kind: 'time', plannedAtUtc: missed });
      expect(await ledger.readRoutineRunV2(TEST_UID, 'at_ab000011', key))
        .toMatchObject({ schemaVersion: 2, phase: 'reserved', source: 'manual_replay' });

      const second = await replayMissedRoutineRun(TEST_UID, 'at_ab000011', missed);
      expect(second).toMatchObject({ ok: false, error: 'already_dispatched' });
      expect(dispatches).toHaveLength(1);
    } finally {
      vi.restoreAllMocks();
      vi.useRealTimers();
    }
  });

  it('refuses a replay when the routine policy is skip or the routine is paused', async () => {
    const skip = await enabledRoutine('skip');
    const paused = await enabledRoutine();
    expect(await setTaskEnabled(TEST_UID, paused.id, false)).toMatchObject({ ok: true, task: { enabled: false } });
    vi.setSystemTime(new Date(2026, 4, 18, 11));
    expect(await replayMissedRoutineRun(TEST_UID, skip.id, at))
      .toMatchObject({ ok: false, error: 'missed_policy_skip' });
    expect(await replayMissedRoutineRun(TEST_UID, paused.id, at))
      .toMatchObject({ ok: false, error: 'disabled' });
    expect(autoRuntime.send).not.toHaveBeenCalled();
    expect((await (await import('../../../src/main/features/personal_bot_routine_runs')).readRoutineLedger(TEST_UID)).runs)
      .toEqual([]);
  });
});


describe('A3 routine control and missed policy',()=>{
 const monday=()=>new Date(2026,10,23,8,0),thursday=()=>new Date(2026,10,26,10,0);
 let dispatches:Array<import('../../../src/main/features/personal_bot_routine_runs').RoutineRunV2>;
 beforeEach(async()=>{
  vi.useFakeTimers();vi.setSystemTime(monday());(await import('../../../src/main/features/users')).activateUser(TEST_UID);dispatches=[];
  const dispatcher=await import('../../../src/main/features/personal_bot_routine_dispatch');
  vi.spyOn(dispatcher,'dispatchPersonalBotRoutineRun').mockImplementation(async(uid,id,key)=>{
   const row=await (await import('../../../src/main/features/personal_bot_routine_runs')).readRoutineRunV2(uid,id,key);if(!row)throw new Error('missing real reservation');dispatches.push(row);
   return {ok:false,runKey:key,error:'synthetic effect refused; no admission proof'};
  });
 });
 afterEach(()=>{vi.restoreAllMocks();});
 async function make(policy:'skip'|'run_once'|'ask'='skip',schedule:Schedule={type:'daily',hour:9,minute:0}){
  const r=await createTask(TEST_UID,{enabled:true,content:'A3 actual control',recipient:{kind:'agent',id:'a3-owner',name:'A3 owner'},schedule,personal_bot:{agentId:'a3-owner',timezone:Intl.DateTimeFormat().resolvedOptions().timeZone,missed_run_policy:policy,background_confirmed:true}});if(!r.ok)throw new Error(r.error);return r.task;
 }
 const wake=async()=>{const a=await import('../../../src/main/features/auto_tasks');a.startScheduler();await a.rescheduleAllForActiveUser();};
 const rows=async(id:string)=>(await (await import('../../../src/main/features/personal_bot_routine_runs')).readRoutineLedger(TEST_UID)).runs.filter(r=>r.routineId===id);
 it('creates paused unforgeable control, preserves metadata and advances only execution generations',async()=>{
  const t=await make();expect(t.enabled).toBe(false);expect(t.personal_bot!.control?.generation).toBe(1);
  let r=await setTaskEnabled(TEST_UID,t.id,true);expect(r.ok).toBe(true);if(!r.ok)return;expect(r.task.personal_bot!.control?.generation).toBe(2);
  const same=await setTaskEnabled(TEST_UID,t.id,true);expect(same.ok&&same.task.personal_bot!.control).toEqual(r.task.personal_bot!.control);
  const metadata=await updateTask(TEST_UID,t.id,{title:'metadata'});expect(metadata.ok&&metadata.task.personal_bot!.control).toEqual(r.task.personal_bot!.control);
  const edit=await updateTask(TEST_UID,t.id,{content:'changed execution'});expect(edit.ok&&edit.task.personal_bot!.control?.generation).toBe(3);
  await setTaskEnabled(TEST_UID,t.id,false);r=await setTaskEnabled(TEST_UID,t.id,true);expect(r.ok&&r.task.personal_bot!.control?.generation).toBe(4);
  const removed=await updateTask(TEST_UID,t.id,{personal_bot:null});expect(removed.ok&&removed.task.enabled).toBe(false);expect(removed.ok&&removed.task.personal_bot).toBeUndefined();
 });
 it('adopts legacy only by explicit enable and rejects unknown grants without discarding them',async()=>{
  const t=await make(),file=autoTaskConfigFile(TEST_UID,t.id),legacy={...t,enabled:true,personal_bot:{...t.personal_bot}};delete legacy.personal_bot.control;fs.writeFileSync(file,JSON.stringify(legacy));const before=fs.readFileSync(file);
  await wake();expect(fs.readFileSync(file).equals(before)).toBe(true);expect(dispatches).toEqual([]);
  const adopted=await setTaskEnabled(TEST_UID,t.id,true);expect(adopted.ok&&adopted.task.personal_bot!.control?.generation).toBe(1);
  const current=(await getTask(TEST_UID,t.id))!;current.personal_bot!.grant_refs=['unknown-grant'];fs.writeFileSync(file,JSON.stringify(current));const grantBytes=fs.readFileSync(file);
  expect(await setTaskEnabled(TEST_UID,t.id,true)).toMatchObject({ok:false,error:'routine_grants_unsupported'});expect(await updateTask(TEST_UID,t.id,{content:'new execution'})).toMatchObject({ok:false,error:'routine_grants_unsupported'});expect(fs.readFileSync(file).equals(grantBytes)).toBe(true);
 });
 it.each(['skip','run_once','ask'] as const)('classifies latest missed %s once with durable cursor and compact older range',async policy=>{
  const t=await make(policy);await setTaskEnabled(TEST_UID,t.id,true);await wake();vi.setSystemTime(thursday());await (await import('../../../src/main/features/auto_tasks')).rescheduleAllForActiveUser();
  const at=new Date(2026,10,26,9,0).toISOString(),list=await rows(t.id);expect(list).toHaveLength(1);expect(list[0]).toMatchObject({schemaVersion:2,trigger:{kind:'time',plannedAtUtc:at},source:'resume_catchup',phase:policy==='ask'?'waiting_decision':policy==='skip'?'skipped':'reserved'});
  expect(dispatches.map(r=>r.trigger)).toEqual(policy==='run_once'?[{kind:'time',plannedAtUtc:at}]:[]);
  const task=(await getTask(TEST_UID,t.id))!;expect(task.personal_bot!.control?.handledThroughUtc).toBe(at);expect(task.personal_bot!.control?.olderSkippedRange).toMatchObject({beforeUtc:at});expect(task.last_run_at).toBeUndefined();
  await (await import('../../../src/main/features/auto_tasks')).rescheduleAllForActiveUser();expect(await rows(t.id)).toHaveLength(1);expect(dispatches).toHaveLength(policy==='run_once'?1:0);
 });
 it('retains one-time ask enabled but disarmed and confirms same waiting key equal to cursor once',async()=>{
  const at=new Date(2026,10,23,9).toISOString(),t=await make('ask',{type:'one_time',at});await setTaskEnabled(TEST_UID,t.id,true);await wake();vi.setSystemTime(new Date(2026,10,23,10));await (await import('../../../src/main/features/auto_tasks')).rescheduleAllForActiveUser();
  const row=(await rows(t.id))[0];expect(row,JSON.stringify({task:await getTask(TEST_UID,t.id),rows:await rows(t.id)})).toMatchObject({phase:'waiting_decision'});expect((await getTask(TEST_UID,t.id))!.enabled).toBe(true);await vi.advanceTimersByTimeAsync(86400000);expect(dispatches).toEqual([]);expect(await rows(t.id)).toHaveLength(1);
  const results=await Promise.all([replayMissedRoutineRun(TEST_UID,t.id,at),replayMissedRoutineRun(TEST_UID,t.id,at)]);expect(dispatches).toHaveLength(1);expect(results.some(r=>!r.ok&&r.error==='already_dispatched')).toBe(true);expect((await rows(t.id))[0]).toMatchObject({runKey:'["time","'+at+'"]',decisionConfirmation:{kind:'ask_once'}});
 });
 it('uses caller trial identity without time cursor consumption and rejects arbitrary replay',async()=>{
  const t=await make('run_once'),a=await import('../../../src/main/features/auto_tasks');
  expect(await a.runTaskNow(TEST_UID,t.id)).toMatchObject({ok:false,error:'trial_request_id_required'});
  await a.runTaskNow(TEST_UID,t.id,{requestId:'trial-stable'});await a.runTaskNow(TEST_UID,t.id,{requestId:'trial-stable'});expect(dispatches).toHaveLength(1);expect((await rows(t.id))[0]).toMatchObject({trigger:{kind:'trial',requestId:'trial-stable'}});expect((await getTask(TEST_UID,t.id))!.personal_bot!.control?.handledThroughUtc).toBeUndefined();
  await setTaskEnabled(TEST_UID,t.id,true);expect(await replayMissedRoutineRun(TEST_UID,t.id,new Date(2026,10,24,9).toISOString())).toMatchObject({ok:false,error:'invalid_replay_point'});
 });
 it('uses exact captured normal timer boundary, no last_run/one-time consumption from ok/cid only',async()=>{
  const at=new Date(2026,10,23,9).toISOString(),t=await make('run_once',{type:'one_time',at});await setTaskEnabled(TEST_UID,t.id,true);await wake();vi.setSystemTime(new Date(at));await _onTimerFireForTest(TEST_UID,t.id);
  expect(dispatches).toHaveLength(1);expect(dispatches[0]).toMatchObject({source:'normal_schedule',trigger:{kind:'time',plannedAtUtc:at}});const current=(await getTask(TEST_UID,t.id))!;expect(current.last_run_at).toBeUndefined();expect(current.enabled).toBe(true);
 });
 it('coalesces start/resume work, detaches listener at stop and fences account callbacks',async()=>{
  const t=await make('run_once');await setTaskEnabled(TEST_UID,t.id,true);const a=await import('../../../src/main/features/auto_tasks');a.startScheduler();a.startScheduler();await a.rescheduleAllForActiveUser();expect(a3Power.listeners.size).toBe(1);
  vi.setSystemTime(thursday());await Promise.all([a.rescheduleAllForActiveUser(),a.rescheduleAllForActiveUser()]);expect(dispatches).toHaveLength(1);
  a.stopScheduler();expect(a3Power.listeners.size).toBe(0);await vi.advanceTimersByTimeAsync(86400000);await a.rescheduleAllForActiveUser();expect(dispatches).toHaveLength(1);
 });
 it('preserves ledger-before-cursor uncertainty and never dispatches after a lost reserve acknowledgement',async()=>{
  const t=await make('run_once');await setTaskEnabled(TEST_UID,t.id,true);await wake();vi.setSystemTime(thursday());
  const l=await import('../../../src/main/features/personal_bot_routine_runs'),reserve=l.reserveRoutineRunV2;let hit=false;
  const spy=vi.spyOn(l,'reserveRoutineRunV2').mockImplementation(async(...args)=>{const result=await reserve(...args);if(result.ok&&!hit){hit=true;throw new Error('after durable reservation, before cursor');}return result;});
  await expect((await import('../../../src/main/features/auto_tasks')).rescheduleAllForActiveUser()).rejects.toThrow('after durable');spy.mockRestore();
  expect(hit).toBe(true);expect(await rows(t.id)).toHaveLength(1);expect((await getTask(TEST_UID,t.id))?.personal_bot?.control?.handledThroughUtc).toBeUndefined();expect(dispatches).toEqual([]);
  await (await import('../../../src/main/features/auto_tasks')).rescheduleAllForActiveUser();expect((await getTask(TEST_UID,t.id))?.personal_bot?.control?.handledThroughUtc).toBe(new Date(2026,10,26,9).toISOString());expect(dispatches).toEqual([]);expect(await rows(t.id)).toHaveLength(1);
 });
 it('refuses a late cursor and dispatch when generation edits after actual ledger persistence',async()=>{
  const t=await make('run_once');await setTaskEnabled(TEST_UID,t.id,true);await wake();vi.setSystemTime(thursday());
  const l=await import('../../../src/main/features/personal_bot_routine_runs'),reserve=l.reserveRoutineRunV2;let hit=false;
  vi.spyOn(l,'reserveRoutineRunV2').mockImplementation(async(...args)=>{const result=await reserve(...args);if(result.ok&&!hit){hit=true;expect((await updateTask(TEST_UID,t.id,{content:'new generation'})).ok).toBe(true);}return result;});
  await (await import('../../../src/main/features/auto_tasks')).rescheduleAllForActiveUser();expect(hit).toBe(true);const task=(await getTask(TEST_UID,t.id))!;expect(task.personal_bot?.control?.generation).toBe(3);expect(task.personal_bot?.control?.handledThroughUtc).toBeUndefined();expect(dispatches).toEqual([]);
 });
 it('rejects wrong device, timezone and inaccessible scope without mutating original control',async()=>{
  const t=await make('ask');await setTaskEnabled(TEST_UID,t.id,true);await wake();vi.setSystemTime(thursday());await (await import('../../../src/main/features/auto_tasks')).rescheduleAllForActiveUser();
  const file=autoTaskConfigFile(TEST_UID,t.id),bytes=fs.readFileSync(file),saved=JSON.parse(bytes.toString());
  for(const patch of [{device_id:'other-machine'},{personal_bot:{...saved.personal_bot,timezone:'Pacific/Honolulu'}}]){
   fs.writeFileSync(file,JSON.stringify({...saved,...patch}));const before=fs.readFileSync(file);expect((await runTaskNow(TEST_UID,t.id,{requestId:'blocked-trial'})).ok).toBe(false);expect((await replayMissedRoutineRun(TEST_UID,t.id,new Date(2026,10,26,9).toISOString())).ok).toBe(false);expect(fs.readFileSync(file).equals(before)).toBe(true);
  }fs.writeFileSync(file,bytes);
  expect((await updateTask(TEST_UID,t.id,{personal_bot:{...saved.personal_bot,space_id:'missing-space'}})).ok).toBe(false);expect(fs.readFileSync(file).equals(bytes)).toBe(true);expect(dispatches).toEqual([]);
 });
 it('does not autoplay legacy metadata, accept injected control or revive stale ask after edit/disable',async()=>{
  const t=await make('ask'),file=autoTaskConfigFile(TEST_UID,t.id),legacy={...t,enabled:true,personal_bot:{...t.personal_bot}};delete legacy.personal_bot.control;fs.writeFileSync(file,JSON.stringify(legacy));
  const metadata=await updateTask(TEST_UID,t.id,{title:'legacy metadata'});expect(metadata.ok&&metadata.task.personal_bot?.control).toBeUndefined();
  await setTaskEnabled(TEST_UID,t.id,true);await wake();vi.setSystemTime(thursday());await (await import('../../../src/main/features/auto_tasks')).rescheduleAllForActiveUser();const waiting=(await rows(t.id))[0];
  await setTaskEnabled(TEST_UID,t.id,false);expect((await replayMissedRoutineRun(TEST_UID,t.id,new Date(2026,10,26,9).toISOString())).ok).toBe(false);
  await setTaskEnabled(TEST_UID,t.id,true);expect((await replayMissedRoutineRun(TEST_UID,t.id,new Date(2026,10,26,9).toISOString())).ok).toBe(false);expect((await rows(t.id))[0]).toEqual(waiting);expect(dispatches).toEqual([]);
  const created=await createTask(TEST_UID,{content:'draft injection',recipient:{kind:'agent',id:'a3-owner',name:'Owner'},schedule:{type:'daily',hour:9,minute:0},personal_bot:{agentId:'a3-owner',timezone:Intl.DateTimeFormat().resolvedOptions().timeZone,control:{generation:999,configFingerprint:'f'.repeat(64)}} as unknown as import('../../../src/main/features/auto_tasks').TaskDraft});expect(created.ok&&created.task.personal_bot?.control?.generation).toBe(1);
 });
 it('keeps ordinary schedule execution on its original route',async()=>{
  const ordinary=await createTask(TEST_UID,{content:'ordinary',schedule:{type:'one_time',at:new Date(2026,10,23,9).toISOString()}});
  if(!ordinary.ok)throw new Error(ordinary.error);expect(ordinary.task.enabled).toBe(true);vi.setSystemTime(new Date(2026,10,23,9));await _onTimerFireForTest(TEST_UID,ordinary.task.id);expect(autoRuntime.createConversation).toHaveBeenCalledTimes(1);expect(autoRuntime.send).toHaveBeenCalledTimes(1);expect((await getTask(TEST_UID,ordinary.task.id))?.enabled).toBe(false);expect(dispatches).toEqual([]);
 });

 it('rejects old captured callbacks after stop/account change and preserves trial/time disjoint keys',async()=>{
  const t=await make('run_once');await setTaskEnabled(TEST_UID,t.id,true);const timers=vi.spyOn(globalThis,'setTimeout');await wake();
  const registered=timers.mock.calls.filter(c=>c[1]===3600000).at(-1);expect(registered).toBeTruthy();const callback=registered![0] as ()=>Promise<void>;
  const a=await import('../../../src/main/features/auto_tasks');a.stopScheduler();await wake();vi.setSystemTime(new Date(2026,10,23,9));
  await callback();expect(dispatches).toEqual([]);await runTaskNow(TEST_UID,t.id,{requestId:'trial-at-time'});expect(dispatches).toHaveLength(1);expect((await getTask(TEST_UID,t.id))?.personal_bot?.control?.handledThroughUtc).toBeUndefined();
  await _onTimerFireForTest(TEST_UID,t.id);expect(dispatches.map(r=>r.trigger.kind)).toEqual(['trial','time']);
  (await import('../../../src/main/features/users')).activateUser('different-synthetic-account');vi.setSystemTime(thursday());await callback();expect(dispatches).toHaveLength(2);
 });
 it('classifies the latest missed point rather than an ancient capped timer target',async()=>{
  const t=await make('ask');await setTaskEnabled(TEST_UID,t.id,true);await wake();vi.setSystemTime(thursday());await _onTimerFireForTest(TEST_UID,t.id);
  expect(dispatches).toEqual([]);expect(await rows(t.id)).toMatchObject([{source:'resume_catchup',phase:'waiting_decision',trigger:{kind:'time',plannedAtUtc:new Date(2026,10,26,9).toISOString()}}]);
 });
 it('fences an execution edit while asynchronous scope lookup is pending',async()=>{
  const t=await make('run_once');await setTaskEnabled(TEST_UID,t.id,true);await wake();vi.setSystemTime(thursday());
  const d=await import('../../../src/main/features/personal_bot_routine_dispatch'),validate=d.validatePersonalBotRoutineTask;let entered!:()=>void,release!:()=>void,once=false;
  const reached=new Promise<void>(r=>entered=r),held=new Promise<void>(r=>release=r);
  vi.spyOn(d,'validatePersonalBotRoutineTask').mockImplementation(async(...args)=>{const current=await validate(...args);if(!once){once=true;entered();await held;}return current;});
  const waking=(await import('../../../src/main/features/auto_tasks')).rescheduleAllForActiveUser();await reached;expect((await updateTask(TEST_UID,t.id,{content:'edited during lookup'})).ok).toBe(true);release();await waking;expect(dispatches).toEqual([]);expect((await getTask(TEST_UID,t.id))?.personal_bot?.control?.handledThroughUtc).toBeUndefined();
 });
 it('advances generation on host device/timezone rebind and rejects corrupt control without repair',async()=>{
  const t=await make(),file=autoTaskConfigFile(TEST_UID,t.id);await setTaskEnabled(TEST_UID,t.id,true);const task=(await getTask(TEST_UID,t.id))!;
  fs.writeFileSync(file,JSON.stringify({...task,device_id:'previous-machine',personal_bot:{...task.personal_bot,timezone:'Pacific/Honolulu'}}));
  const rebound=await updateTask(TEST_UID,t.id,{run_on_current_device:true,personal_bot:{...task.personal_bot!,timezone:Intl.DateTimeFormat().resolvedOptions().timeZone}});expect(rebound.ok&&rebound.task.personal_bot?.control?.generation).toBe(3);
  const valid=(await getTask(TEST_UID,t.id))!;fs.writeFileSync(file,JSON.stringify({...valid,personal_bot:{...valid.personal_bot,control:{...valid.personal_bot!.control,generation:'corrupt'}}}));const bytes=fs.readFileSync(file);
  expect((await setTaskEnabled(TEST_UID,t.id,true)).ok).toBe(false);expect(fs.readFileSync(file).equals(bytes)).toBe(true);
 });

 it('requires caller trial intent if ordinary task becomes personal between run-now reads',async()=>{
  const created=await createTask(TEST_UID,{content:'ordinary before conversion',schedule:{type:'daily',hour:9,minute:0}});if(!created.ok)throw new Error(created.error);
  const storage=await import('../../../src/main/storage'),read=storage.readJson;let changed=false;
  vi.spyOn(storage,'readJson').mockImplementation(async(...args)=>{
   const value=await read(...args);
   if(!changed&&String(args[0])===autoTaskConfigFile(TEST_UID,created.task.id)){
    changed=true;const converted=await updateTask(TEST_UID,created.task.id,{enabled:true,recipient:{kind:'agent',id:'a3-owner',name:'Owner'},personal_bot:{agentId:'a3-owner',timezone:Intl.DateTimeFormat().resolvedOptions().timeZone}});expect(converted.ok).toBe(true);
   }return value;
  });
  expect(await runTaskNow(TEST_UID,created.task.id)).toMatchObject({ok:false,error:'trial_request_id_required'});expect(changed).toBe(true);expect(dispatches).toEqual([]);expect(await rows(created.task.id)).toEqual([]);
 });

 it('keeps ordinary timers live while personal receipt reconciliation is pending',async()=>{
  const t=await make('ask');await setTaskEnabled(TEST_UID,t.id,true);await runTaskNow(TEST_UID,t.id,{requestId:'ordinary-order-trial'});
  const ordinary=await createTask(TEST_UID,{content:'ordinary during personal lookup',schedule:{type:'one_time',at:new Date(2026,10,23,9).toISOString()}});expect(ordinary.ok).toBe(true);
  const d=await import('../../../src/main/features/personal_bot_routine_dispatch'),reconcile=d.reconcilePersonalBotRoutineRun;let entered!:()=>void,release!:()=>void,once=false;
  const reached=new Promise<void>(r=>entered=r),held=new Promise<void>(r=>release=r);
  vi.spyOn(d,'reconcilePersonalBotRoutineRun').mockImplementation(async(...args)=>{if(!once){once=true;entered();await held;}return reconcile(...args);});
  let sent!:()=>void;const delivered=new Promise<void>(r=>sent=r);
  const unsubscribe=subscribeFires(event=>{if(ordinary.ok&&event.task_id===ordinary.task.id&&event.type==='conv_created')sent();});
  const a=await import('../../../src/main/features/auto_tasks');a.startScheduler();const waking=a.rescheduleAllForActiveUser();await reached;
  try{await vi.advanceTimersByTimeAsync(3600000);await delivered;expect(autoRuntime.send).toHaveBeenCalledTimes(1);}finally{unsubscribe();release();await waking;}
 });

 describe('A3 SPEC revision',()=>{
  it('rejects rollback replay discovery and hides candidate behind durable handled cursor',async()=>{
   const t=await make('run_once');await setTaskEnabled(TEST_UID,t.id,true);await wake();vi.setSystemTime(thursday());
   const a=await import('../../../src/main/features/auto_tasks');await a.rescheduleAllForActiveUser();
   const file=autoTaskConfigFile(TEST_UID,t.id),before=fs.readFileSync(file),existing=await rows(t.id);expect(existing).toHaveLength(1);expect(dispatches).toHaveLength(1);
   vi.setSystemTime(new Date(2026,10,25,10));const at=new Date(2026,10,25,9).toISOString();
   const candidate=await a.personalBotReplayCandidate(TEST_UID,t.id),result=await a.replayMissedRoutineRun(TEST_UID,t.id,at);
   expect({candidate,result,rows:await rows(t.id),attempts:dispatches.length,unchangedConfig:fs.readFileSync(file).equals(before)}).toMatchObject({candidate:null,result:{ok:false,error:'invalid_replay_point'},rows:existing,attempts:1,unchangedConfig:true});
   expect(await rows(t.id)).toHaveLength(1);
  });
  it('rechecks fresh cursor after ledger lock wait without holding the config queue',async()=>{
   const t=await make('run_once');await setTaskEnabled(TEST_UID,t.id,true);await wake();
   const a=await import('../../../src/main/features/auto_tasks'),l=await import('../../../src/main/features/personal_bot_routine_runs'),reserve=l.reserveRoutineRunV2;
   let persisted!:()=>void,releaseCursor!:()=>void,manualReached!:()=>void;
   const durable=new Promise<void>(r=>persisted=r),cursorHeld=new Promise<void>(r=>releaseCursor=r),manual=new Promise<void>(r=>manualReached=r);
   vi.spyOn(l,'reserveRoutineRunV2').mockImplementation(async(...args)=>{
    if(args[1].source==='manual_replay')manualReached();
    const result=await reserve(...args);if(result.ok&&args[1].source==='resume_catchup'){persisted();await cursorHeld;}return result;
   });
   vi.setSystemTime(thursday());const waking=a.rescheduleAllForActiveUser();await durable;
   const locks=await import('../../../src/main/util/locks'),file=(await import('../../../src/main/paths')).userPersonalBotRoutineRunsFile(TEST_UID);
   let lockEntered!:()=>void,releaseLedger!:()=>void;const entered=new Promise<void>(r=>lockEntered=r),held=new Promise<void>(r=>releaseLedger=r);
   const lock=locks.fileEditLock(file).runExclusive(async()=>{lockEntered();await held;});await entered;
   vi.setSystemTime(new Date(2026,10,25,10));const replay=a.replayMissedRoutineRun(TEST_UID,t.id,new Date(2026,10,25,9).toISOString());
   try{await manual;releaseCursor();await waking;expect((await getTask(TEST_UID,t.id))?.personal_bot?.control?.handledThroughUtc).toBe(new Date(2026,10,26,9).toISOString());}
   finally{releaseCursor();releaseLedger();await lock;}
   expect(await replay).toMatchObject({ok:false,error:'invalid_replay_point'});expect(await rows(t.id)).toHaveLength(1);expect(dispatches).toHaveLength(1);
  });
  const corruptControls:Array<[string,(control:NonNullable<AutoTask['personal_bot']>['control'])=>unknown]>=[
   ['null',()=>null],['false',()=>false],['zero',()=>0],['empty',()=>''],['array',()=>[]],
   ['fingerprint array',c=>({...c,configFingerprint:['a'.repeat(64)]})],['fingerprint number',c=>({...c,configFingerprint:123})],
   ['generation string',c=>({...c,generation:'1'})],['range null',c=>({...c,olderSkippedRange:null})],
   ['range false',c=>({...c,olderSkippedRange:false})],['range zero',c=>({...c,olderSkippedRange:0})],['range empty',c=>({...c,olderSkippedRange:''})],
   ['range array',c=>({...c,olderSkippedRange:[]})],['range missing bound',c=>({...c,olderSkippedRange:{afterUtc:'2026-11-20T00:00:00.000Z'}})],
   ['noncanonical UTC',c=>({...c,handledThroughUtc:'2026-11-20T00:00:00Z'})],
  ];
  it.each(corruptControls)('refuses present corrupt control %s without repair or byte changes',async(_name,corrupt)=>{
   const t=await make(),file=autoTaskConfigFile(TEST_UID,t.id);fs.writeFileSync(file,JSON.stringify({...t,personal_bot:{...t.personal_bot,control:corrupt(t.personal_bot!.control)}}));const bytes=fs.readFileSync(file);
   const enable=await setTaskEnabled(TEST_UID,t.id,true),afterEnable=fs.readFileSync(file),edit=await updateTask(TEST_UID,t.id,{title:'metadata must not repair'});
   expect({enable:enable.ok,edit:edit.ok,enableBytes:afterEnable.equals(bytes),editBytes:fs.readFileSync(file).equals(bytes),attempts:dispatches.length}).toEqual({enable:false,edit:false,enableBytes:true,editBytes:true,attempts:0});
  });
  it('still adopts truly absent legacy control only on explicit enable',async()=>{
   const t=await make(),file=autoTaskConfigFile(TEST_UID,t.id),legacy={...t,personal_bot:{...t.personal_bot}};delete legacy.personal_bot.control;fs.writeFileSync(file,JSON.stringify(legacy));
   const metadata=await updateTask(TEST_UID,t.id,{title:'legacy remains absent'});expect(metadata.ok&&metadata.task.personal_bot?.control).toBeUndefined();
   const enabled=await setTaskEnabled(TEST_UID,t.id,true);expect(enabled.ok&&enabled.task.personal_bot?.control?.generation).toBe(1);expect(dispatches).toEqual([]);
  });
 });

 describe('A3 pending refresh revision',()=>{
  const otherUid='auto-pending-other';
  const releases:Array<()=>void>=[],pending:Array<Promise<unknown>>=[];
  function gate(){let enter!:()=>void,release!:()=>void;const entered=new Promise<void>(r=>enter=r),held=new Promise<void>(r=>release=r);releases.push(release);return {enter,release,entered,held};}
  async function observed(promise:Promise<unknown>):Promise<boolean>{const controller=new AbortController();try{return await Promise.race([promise.then(()=>true),ioDeadline(1000,false,{signal:controller.signal})]);}finally{controller.abort();}}
  function track(promise:Promise<void>){const state={done:false,promise:promise.then(()=>{state.done=true;})};pending.push(state.promise);return state;}
  async function archived(uid:string,hour:number){
   const a=await import('../../../src/main/features/auto_tasks'),recycle=await import('../../../src/main/features/recycle_bin');
   const made=await a.createTask(uid,{content:'actual restored ordinary '+hour,schedule:{type:'one_time',at:new Date(2026,10,23,hour).toISOString()}});if(!made.ok)throw new Error(made.error);
   const batch=await recycle.createAppRecycleBatchForAutoTask(uid,made.task.id);if(!batch)throw new Error('actual archive missing');expect((await a.deleteTask(uid,made.task.id)).ok).toBe(true);expect(await a.getTask(uid,made.task.id)).toBeNull();
   return {task:made.task,restore:async()=>{const result=await recycle.restoreRecycleBatch(uid,batch.id);expect(result.failed_paths).toEqual([]);expect(result.restored_paths).toContain('cloud/auto_tasks/'+made.task.id+'/config.json');}};
  }
  async function personal(uid=TEST_UID){
   const a=await import('../../../src/main/features/auto_tasks');
   const made=await a.createTask(uid,{content:'paused personal read boundary',recipient:{kind:'agent',id:'a3-owner',name:'A3 owner'},schedule:{type:'daily',hour:11,minute:0},personal_bot:{agentId:'a3-owner',timezone:Intl.DateTimeFormat().resolvedOptions().timeZone}});if(!made.ok)throw new Error(made.error);
   await a.runTaskNow(uid,made.task.id,{requestId:'pending-refresh-proof'});return made.task;
  }
  afterEach(async()=>{const a=await import('../../../src/main/features/auto_tasks');a.stopScheduler();for(const release of releases.splice(0))release();await Promise.allSettled(pending.splice(0));fs.rmSync(userRoot(otherUid),{recursive:true,force:true});vi.restoreAllMocks();});
  it('refreshes a real restored enabled ordinary task before its caller resolves',async()=>{
   const a=await import('../../../src/main/features/auto_tasks');await personal();const ordinary=await archived(TEST_UID,9),first=gate(),trailing=gate();
   const d=await import('../../../src/main/features/personal_bot_routine_dispatch'),reconcile=d.reconcilePersonalBotRoutineRun;let passes=0;
   vi.spyOn(d,'reconcilePersonalBotRoutineRun').mockImplementation(async(...args)=>{const g=[first,trailing][passes++];if(g){g.enter();await g.held;}return reconcile(...args);});
   a.startScheduler();expect(await observed(first.entered)).toBe(true);await ordinary.restore();const refresh=track(a.rescheduleAllForActiveUser());first.release();
   expect(await observed(trailing.entered)).toBe(true);expect(refresh.done).toBe(false);
   let done!:()=>void;const fired=new Promise<void>(r=>done=r),unsubscribe=a.subscribeFires(e=>{if(e.task_id===ordinary.task.id&&e.type==='conv_created')done();});
   try{await vi.advanceTimersByTimeAsync(3600000);expect(await observed(fired)).toBe(true);await ioDeadline(0);expect(refresh.done).toBe(false);}finally{unsubscribe();trailing.release();}
   expect(await observed(refresh.promise)).toBe(true);
   expect(autoRuntime.send).toHaveBeenCalledTimes(1);expect(autoRuntime.send.mock.calls[0][0].userId).toBe(TEST_UID);expect((await a.getTask(TEST_UID,ordinary.task.id))?.enabled).toBe(false);
  });
  it('retains a second materialization request during its trailing pass and awaits both',async()=>{
   const a=await import('../../../src/main/features/auto_tasks');await personal();const one=await archived(TEST_UID,9),two=await archived(TEST_UID,10),gates=[gate(),gate(),gate()];
   const d=await import('../../../src/main/features/personal_bot_routine_dispatch'),reconcile=d.reconcilePersonalBotRoutineRun;let passes=0,active=0,max=0;
   vi.spyOn(d,'reconcilePersonalBotRoutineRun').mockImplementation(async(...args)=>{active++;max=Math.max(max,active);const g=gates[passes++];try{if(g){g.enter();await g.held;}return await reconcile(...args);}finally{active--;}});
   a.startScheduler();expect(await observed(gates[0].entered)).toBe(true);await one.restore();const first=track(a.rescheduleAllForActiveUser());gates[0].release();expect(await observed(gates[1].entered)).toBe(true);
   await two.restore();const second=track(a.rescheduleAllForActiveUser());expect(first.done||second.done).toBe(false);gates[1].release();expect(await observed(gates[2].entered)).toBe(true);expect(first.done||second.done).toBe(false);
   gates[2].release();expect(await observed(Promise.all([first.promise,second.promise]))).toBe(true);expect(passes).toBe(3);expect(max).toBe(1);
   const ids=new Set<string>();let done!:()=>void;const fired=new Promise<void>(r=>done=r),unsubscribe=a.subscribeFires(e=>{if(e.type==='conv_created'&&[one.task.id,two.task.id].includes(e.task_id)){ids.add(e.task_id);if(ids.size===2)done();}});
   try{await vi.advanceTimersByTimeAsync(7200000);expect(await observed(fired)).toBe(true);await ioDeadline(0);}finally{unsubscribe();}expect(autoRuntime.send).toHaveBeenCalledTimes(2);
   for(const restored of [one,two])expect((await a.getTask(TEST_UID,restored.task.id))?.enabled).toBe(false);
  });
  it('does not let an old account owner clear the new owner and cancels stopped trailing work',async()=>{
   const a=await import('../../../src/main/features/auto_tasks'),users=await import('../../../src/main/features/users');await personal();
   users.activateUser(otherUid);await personal(otherUid);const ordinary=await archived(otherUid,9);users.activateUser(TEST_UID);
   const old=gate(),fresh=gate(),trailing=gate(),d=await import('../../../src/main/features/personal_bot_routine_dispatch'),reconcile=d.reconcilePersonalBotRoutineRun;let oldReads=0,newReads=0,active=0,max=0;
   vi.spyOn(d,'reconcilePersonalBotRoutineRun').mockImplementation(async(...args)=>{if(args[0]===TEST_UID){oldReads++;old.enter();await old.held;return reconcile(...args);}active++;max=Math.max(max,active);const g=[fresh,trailing][newReads++];try{if(g){g.enter();await g.held;}return await reconcile(...args);}finally{active--;}});
   a.startScheduler();expect(await observed(old.entered)).toBe(true);const oldWait=track(a.rescheduleAllForActiveUser());users.activateUser(otherUid);const freshWait=track(a.rescheduleAllForActiveUser());expect(await observed(fresh.entered)).toBe(true);
   old.release();expect(await observed(oldWait.promise)).toBe(true);expect(freshWait.done).toBe(false);await ordinary.restore();const again=track(a.rescheduleAllForActiveUser());fresh.release();expect(await observed(trailing.entered)).toBe(true);expect(freshWait.done||again.done).toBe(false);
   const stopWait=track(a.rescheduleAllForActiveUser());a.stopScheduler();trailing.release();expect(await observed(Promise.all([freshWait.promise,again.promise,stopWait.promise]))).toBe(true);await vi.advanceTimersByTimeAsync(3600000);await ioDeadline(0);
   expect(oldReads).toBe(1);expect(newReads).toBe(2);expect(max).toBe(1);expect(autoRuntime.send).not.toHaveBeenCalled();
  });
 });

});


describe('A3 listener lifecycle revision',()=>{
 const otherUid='auto-listener-other';
 let currentAuto:typeof import('../../../src/main/features/auto_tasks')|undefined;
 const releases:Array<()=>void>=[];
 function defaultElectron(){return {powerMonitor:{on:(_event:string,fn:()=>void)=>a3Power.listeners.add(fn),removeListener:(_event:string,fn:()=>void)=>a3Power.listeners.delete(fn)},app:{getVersion:()=> '1.5.0'}};}
 function delayElectron(){
  const listeners=new Set<()=>void>();
  const powerMonitor={on:vi.fn((_event:string,fn:()=>void)=>{listeners.add(fn);}),removeListener:vi.fn((_event:string,fn:()=>void)=>{listeners.delete(fn);})};
  let enter!:()=>void,release!:()=>void,loaded!:()=>void;const entered=new Promise<void>(r=>enter=r),held=new Promise<void>(r=>release=r),settled=new Promise<void>(r=>loaded=r);
  releases.push(release);
  vi.doMock('electron',async()=>{enter();await held;loaded();return {powerMonitor,app:{getVersion:()=> '1.5.0'}};});
  return {listeners,powerMonitor,entered,release,settled};
 }
 beforeEach(async()=>{
  vi.useFakeTimers();vi.setSystemTime(new Date(2026,10,23,8));
  vi.doMock('electron',defaultElectron);vi.resetModules();currentAuto=await import('../../../src/main/features/auto_tasks');
  (await import('../../../src/main/features/users')).activateUser(TEST_UID);
  fs.rmSync(userRoot(otherUid),{recursive:true,force:true});
 });
 afterEach(async()=>{
  currentAuto?.stopScheduler();for(const release of releases.splice(0))release();
  await vi.dynamicImportSettled();vi.doMock('electron',defaultElectron);vi.restoreAllMocks();
  fs.rmSync(userRoot(otherUid),{recursive:true,force:true});currentAuto=undefined;
 });
 it('attaches one resume listener after account wake changes while its module import is held',async()=>{
  const a=currentAuto!,held=delayElectron();a.startScheduler();await held.entered;
  const users=await import('../../../src/main/features/users');users.activateUser(otherUid);
  const made=await a.createTask(otherUid,{content:'current account ordinary timer',schedule:{type:'one_time',at:new Date(2026,10,23,9).toISOString()}});if(!made.ok)throw new Error(made.error);
  await a.rescheduleAllForActiveUser();held.release();await held.settled;await vi.dynamicImportSettled();
  expect(held.listeners.size).toBe(1);expect(held.powerMonitor.on).toHaveBeenCalledTimes(1);
  let resolve!:()=>void;const delivered=new Promise<void>(r=>resolve=r);const unsubscribe=a.subscribeFires(e=>{if(e.task_id===made.task.id&&e.type==='conv_created')resolve();});
  try{
   vi.setSystemTime(new Date(2026,10,23,9));for(const listener of held.listeners)listener();await a.rescheduleAllForActiveUser();await vi.advanceTimersByTimeAsync(0);await delivered;
   expect(autoRuntime.send).toHaveBeenCalledTimes(1);expect(autoRuntime.send.mock.calls[0][0].userId).toBe(otherUid);
  }finally{unsubscribe();}
  a.stopScheduler();expect(held.listeners.size).toBe(0);expect(held.powerMonitor.removeListener).toHaveBeenCalledTimes(1);
  expect(held.powerMonitor.removeListener.mock.calls[0][1]).toBe(held.powerMonitor.on.mock.calls[0][1]);
 });
 it('does not duplicate the listener when stop and restart share a pending module import',async()=>{
  const a=currentAuto!,held=delayElectron();a.startScheduler();await held.entered;
  a.stopScheduler();a.startScheduler();held.release();await held.settled;await vi.dynamicImportSettled();a.startScheduler();
  expect(held.listeners.size).toBe(1);expect(held.powerMonitor.on).toHaveBeenCalledTimes(1);
  a.stopScheduler();expect(held.listeners.size).toBe(0);expect(held.powerMonitor.removeListener).toHaveBeenCalledTimes(1);
  expect(held.powerMonitor.removeListener.mock.calls[0][1]).toBe(held.powerMonitor.on.mock.calls[0][1]);
 });
 it('does not attach a stopped pending start and attaches the next start exactly once',async()=>{
  const a=currentAuto!,held=delayElectron();a.startScheduler();await held.entered;a.stopScheduler();
  held.release();await held.settled;await vi.dynamicImportSettled();expect(held.listeners.size).toBe(0);expect(held.powerMonitor.on).not.toHaveBeenCalled();
  a.startScheduler();await vi.dynamicImportSettled();expect(held.listeners.size).toBe(1);expect(held.powerMonitor.on).toHaveBeenCalledTimes(1);
  a.stopScheduler();expect(held.listeners.size).toBe(0);expect(held.powerMonitor.removeListener).toHaveBeenCalledTimes(1);
 });

});
