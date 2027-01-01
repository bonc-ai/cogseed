import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

const UID = 'u-w03-direct-delivery';

let tmpDir = '';
let previousWorkspace: string | undefined;
let messageSequence = 0;
let conversationSequence = 0;

beforeEach(async () => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cogseed-w03-direct-delivery-'));
  previousWorkspace = process.env.COGSEED_WORKSPACE_ROOT;
  process.env.COGSEED_WORKSPACE_ROOT = tmpDir;
  vi.resetModules();
  (await import('../../../../src/main/features/users')).activateUser(UID);
});

afterEach(() => {
  if (previousWorkspace === undefined) delete process.env.COGSEED_WORKSPACE_ROOT;
  else process.env.COGSEED_WORKSPACE_ROOT = previousWorkspace;
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

async function createEnv(text: string, agents: string[] = ['agent-a']) {
  const chats = await import('../../../../src/main/features/chats');
  const store = await import('../../../../src/main/features/group_chat/run_store');
  const direct = await import('../../../../src/main/features/group_chat/direct-delivery');
  const { conversationLayout } = await import('../../../../src/main/util/project-layout');
  const cid = (await chats.createConversation(UID, {
    title: `W03 direct delivery ${++conversationSequence}`,
  })).conversation_id;
  const file = conversationLayout(UID, cid).messageFile;
  const run = await store.createRun({
    uid: UID,
    cid,
    submittedText: text,
    memberAgentIds: agents,
    mentionAgentIds: agents,
    directDelivery: true,
  });
  expect(run).not.toBeNull();
  const append = async (row: Record<string, unknown>) => {
    const record = {
      id: `w03-message-${++messageSequence}`,
      ts: new Date().toISOString(),
      from: agents[0],
      to: ['user'],
      text: '',
      turn_end: true,
      run_id: run!.run_id,
      ...row,
    };
    await (await import('../../../../src/main/storage')).appendJsonlAtomic(file, record);
    return record;
  };
  const dispatch = async (agentId: string, turnId: string) => {
    await store.recordRunDispatch(UID, cid, run!.run_id, agentId, turnId);
  };
  const finish = async (agentId: string, turnId: string) => {
    await dispatch(agentId, turnId);
    await store.recordRunActorTerminal(UID, cid, run!.run_id, agentId, {
      terminal: 'done', messages: 1, artifacts: [],
    });
  };
  return { cid, file, run: run!, store, direct, append, dispatch, finish };
}

describe('group_chat › direct delivery evidence (W03)', () => {
  it('persists an artifact-only result without synthesizing an empty-reply caption', async () => {
    const env = await createEnv('Deliver a design');
    const { onTurnFinished } = await import('../../../../src/main/features/group_chat/plan_executor');
    const outcome = await onTurnFinished(UID, env.cid, {
      actor: { id: 'agent-a', kind: 'agent' }, finalText: '', produced: [], hasArtifacts: true,
      activityEvents: 1, errText: null, aborted: false,
    });
    expect(outcome).toMatchObject({ kind: 'persist', text: '' });
    await env.finish('agent-a', 'art');
    await env.append({ ...outcome, turn_id: 'art', artifacts: [{ id: 'design' }] });
    expect((await env.store.finalizeRun(UID, env.cid, env.run.run_id))?.status).toBe('completed');
  });

  it('rejects a persisted empty-reply placeholder while retaining evidence on an artifact-only row', async () => {
    const env = await createEnv('请分别交付', ['agent-a', 'agent-b']);
    await env.finish('agent-a', 'turn-a');
    await env.finish('agent-b', 'turn-b');
    await env.append({ turn_id: 'turn-a', text: ' (no reply) ' });
    await env.append({ from: 'agent-b', turn_id: 'turn-b', text: '(no reply)', artifacts: [{ id: 'design' }] });
    const result = await env.store.finalizeRun(UID, env.cid, env.run.run_id);
    expect(result?.status).toBe('blocked');
    expect(result?.summary?.missing).toEqual([{ agent_id: 'agent-a', reason: 'direct_delivery_missing' }]);
    expect(result?.summary?.contributed).toMatchObject([{ agent_id: 'agent-b' }]);
  });

  it('W03-01 同一 turn 的跨页重复不因最新页凑齐人数而提前成功，两条来源都保留', async () => {
    const env = await createEnv('请两位分别给出结论', ['agent-a', 'agent-b']);
    await env.finish('agent-a', 'turn-a');
    await env.finish('agent-b', 'turn-b');
    const oldA = await env.append({
      id: 'w03-a-old', from: 'agent-a', turn_id: 'turn-a', text: '旧的冲突交付',
    });
    for (let index = 0; index < 300; index += 1) {
      await env.append({
        id: `w03-filler-${index}`, run_id: 'other-run', from: 'other-actor',
        turn_id: 'other-turn', text: `其他运行记录 ${index}`,
      });
    }
    const deliveryB = await env.append({
      id: 'w03-b-delivery', from: 'agent-b', turn_id: 'turn-b', text: 'B 的终态结果',
    });
    const newA = await env.append({
      id: 'w03-a-new', from: 'agent-a', turn_id: 'turn-a', text: 'A 的更新的终态结果',
    });

    const before = await env.store.readRun(UID, env.cid, env.run.run_id);
    expect(before?.status).toBe('running');
    const inspection = await env.direct.inspectDirectDeliveries({
      messageFile: env.file,
      runId: env.run.run_id,
      snapshot: before!.input_snapshot,
      actors: before!.actors.filter((actor) => actor.terminal === 'done'),
    });
    const checkA = inspection.checks.find((check) => check.agent_id === 'agent-a');
    expect(checkA).toMatchObject({ outcome: 'duplicate', delivery_count: 2, acknowledged: false });
    // 从最新页向文件开头读取，先遇到新交付，再遇到被 300 条记录隔开的旧交付。
    expect(checkA?.message_ids).toEqual([newA.id, oldA.id]);
    expect(checkA?.message_ids).toContain(oldA.id);
    expect(checkA?.message_ids).toContain(newA.id);

    const finalized = await env.store.finalizeRun(UID, env.cid, env.run.run_id);
    expect(finalized?.status).toBe('blocked');
    expect(finalized?.actors.find((actor) => actor.agent_id === 'agent-a')).toMatchObject({
      terminal: 'blocked', reason: 'direct_delivery_duplicate',
    });
    expect(finalized?.actors.find((actor) => actor.agent_id === 'agent-b')).toMatchObject({
      terminal: 'done',
    });
    expect(finalized?.summary?.missing).toContainEqual({
      agent_id: 'agent-a', reason: 'direct_delivery_duplicate',
    });
    expect(finalized?.summary?.contributed).not.toContainEqual(expect.objectContaining({ agent_id: 'agent-a' }));
    // 两条互相冲突的交付仍都在输入文件中，均有 id 可溯源。
    const rows = fs.readFileSync(env.file, 'utf8').trim().split('\n').map((line) => JSON.parse(line));
    expect(rows.find((row) => row.id === oldA.id)?.text).toBe('旧的冲突交付');
    expect(rows.find((row) => row.id === deliveryB.id)?.text).toBe('B 的终态结果');
    expect(rows.find((row) => row.id === newA.id)?.text).toBe('A 的更新的终态结果');
    expect(await env.store.readRun(UID, env.cid, env.run.run_id)).toEqual(finalized);
  });

  it('W03-02 只认最后一次 dispatched turn；旧结果不能抵新失败，表单保持等待', async () => {
    const failed = await createEnv('请给出结论', ['agent-a']);
    await failed.dispatch('agent-a', 'turn-old');
    await failed.append({
      id: 'w03-old-success', from: 'agent-a', turn_id: 'turn-old', text: '旧 turn 的成功结果',
    });
    await failed.dispatch('agent-a', 'turn-new');
    await failed.append({
      id: 'w03-new-failure', from: 'agent-a', turn_id: 'turn-new', text: '这一轮只失败',
      failure_kind: 'runtime', failure_code: 'runtime_failed', terminal_status: 'failed',
    });
    await failed.store.recordRunActorTerminal(UID, failed.cid, failed.run.run_id, 'agent-a', {
      terminal: 'done', messages: 1, artifacts: [],
    });

    const failedBefore = await failed.store.readRun(UID, failed.cid, failed.run.run_id);
    const failedCheck = await failed.direct.inspectDirectDeliveries({
      messageFile: failed.file,
      runId: failed.run.run_id,
      snapshot: failedBefore!.input_snapshot,
      actors: failedBefore!.actors,
    });
    expect(failedCheck.checks[0]).toMatchObject({ outcome: 'missing', delivery_count: 0 });
    const failedFinal = await failed.store.finalizeRun(UID, failed.cid, failed.run.run_id);
    expect(failedFinal?.status).toBe('blocked');
    expect(failedFinal?.actors[0]).toMatchObject({
      terminal: 'blocked', reason: 'direct_delivery_missing',
    });
    expect(failedFinal?.summary?.contributed).toEqual([]);

    const waiting = await createEnv('请给出结论', ['agent-a']);
    await waiting.dispatch('agent-a', 'turn-old');
    await waiting.append({
      id: 'w03-old-before-form', from: 'agent-a', turn_id: 'turn-old', text: '旧 turn 的结果',
    });
    await waiting.dispatch('agent-a', 'turn-new');
    await waiting.append({
      id: 'w03-form', from: 'agent-a', turn_id: 'turn-new', text: '',
      form: { form_id: 'form-1', agent_id: 'agent-a', fields: [] },
      terminal_status: 'waiting_input',
    });
    await waiting.store.recordRunActorTerminal(UID, waiting.cid, waiting.run.run_id, 'agent-a', {
      terminal: 'blocked', reason: 'waiting_user', messages: 1, artifacts: [],
    });
    const waitingBefore = await waiting.store.readRun(UID, waiting.cid, waiting.run.run_id);
    const waitingCheck = await waiting.direct.inspectDirectDeliveries({
      messageFile: waiting.file,
      runId: waiting.run.run_id,
      snapshot: waitingBefore!.input_snapshot,
      actors: waitingBefore!.actors,
    });
    expect(waitingCheck.checks[0]).toMatchObject({ outcome: 'missing', delivery_count: 0 });
    const waitingFinal = await waiting.store.finalizeRun(UID, waiting.cid, waiting.run.run_id);
    expect(waitingFinal?.status).not.toBe('completed');
    expect(waitingFinal?.actors[0]).toMatchObject({
      terminal: 'blocked', reason: 'waiting_user',
    });
    expect(waitingFinal?.summary?.missing).toContainEqual({
      agent_id: 'agent-a', reason: 'waiting_user',
    });
    expect(waitingFinal?.summary?.contributed).toEqual([]);
  });

  it('W03-03 合法草稿、有效产物与正文是交付；空结构或已删记录不是，重读一致', async () => {
    const valid = await createEnv('请交付', ['agent-a', 'agent-b', 'agent-c', 'agent-d']);
    await valid.finish('agent-a', 'turn-draft');
    await valid.finish('agent-b', 'turn-file');
    await valid.finish('agent-c', 'turn-artifact');
    await valid.finish('agent-d', 'turn-text');
    await valid.append({
      id: 'w03-valid-draft', from: 'agent-a', turn_id: 'turn-draft', text: '',
      creation_draft: {
        kind: 'assistant', name: '草案助手', description: '供确认的创建草稿', instructions: '先确认再使用。',
      },
    });
    const reportFile = path.join(tmpDir, 'report.md');
    fs.writeFileSync(reportFile, '# report\n', 'utf8');
    await valid.append({
      id: 'w03-valid-file', from: 'agent-b', turn_id: 'turn-file', text: '', produced: [reportFile],
    });
    await valid.append({
      id: 'w03-valid-artifact', from: 'agent-c', turn_id: 'turn-artifact', text: '',
      artifacts: [{ id: 'artifact-1', title: '已持久产物', agent_id: 'agent-c' }],
    });
    await valid.append({
      id: 'w03-valid-text', from: 'agent-d', turn_id: 'turn-text', text: '只需正文的交付',
    });
    const validFinal = await valid.store.finalizeRun(UID, valid.cid, valid.run.run_id);
    expect(validFinal?.status).toBe('completed');
    expect(validFinal?.summary?.missing).toEqual([]);
    expect(validFinal?.summary?.contributed.map((item) => item.agent_id).sort())
      .toEqual(['agent-a', 'agent-b', 'agent-c', 'agent-d']);
    expect(await valid.store.readRun(UID, valid.cid, valid.run.run_id)).toEqual(validFinal);

    const invalid = await createEnv('请交付', ['agent-a']);
    await invalid.finish('agent-a', 'turn-invalid');
    await invalid.append({
      id: 'w03-empty-draft', from: 'agent-a', turn_id: 'turn-invalid', text: '',
      creation_draft: {}, artifacts: [{}], produced: ['   '],
    });
    const invalidFinal = await invalid.store.finalizeRun(UID, invalid.cid, invalid.run.run_id);
    expect(invalidFinal?.status).not.toBe('completed');
    expect(invalidFinal?.actors[0]).toMatchObject({
      terminal: 'blocked', reason: 'direct_delivery_missing',
    });
    expect(await invalid.store.readRun(UID, invalid.cid, invalid.run.run_id)).toEqual(invalidFinal);

    const absent = await createEnv('请交付', ['agent-a']);
    await absent.finish('agent-a', 'turn-absent');
    const absentFinal = await absent.store.finalizeRun(UID, absent.cid, absent.run.run_id);
    expect(absentFinal?.status).not.toBe('completed');
    expect(absentFinal?.actors[0]).toMatchObject({
      terminal: 'blocked', reason: 'direct_delivery_missing',
    });

    const deleted = await createEnv('请交付', ['agent-a']);
    await deleted.finish('agent-a', 'turn-deleted');
    const original = await deleted.append({
      id: 'w03-deleted-delivery', from: 'agent-a', turn_id: 'turn-deleted', text: '随后被删除的有效正文',
    });
    // A compact deletion may omit both run_id and turn_id.
    await deleted.append({
      id: original.id, from: 'agent-a', text: '',
      deleted_at: new Date().toISOString(), deleted_by_user: true, _v: 1, run_id: undefined,
    });
    const deletedFinal = await deleted.store.finalizeRun(UID, deleted.cid, deleted.run.run_id);
    expect(deletedFinal?.status).not.toBe('completed');
    expect(deletedFinal?.actors[0]).toMatchObject({
      terminal: 'blocked', reason: 'direct_delivery_missing',
    });
    expect(await deleted.store.readRun(UID, deleted.cid, deleted.run.run_id)).toEqual(deletedFinal);
  });

  it('W03-04 仅有明确可选讨论可容许 group_ack 静默，且须有另一真实交付；全员静默和强制核验失败', async () => {
    const direct = await import('../../../../src/main/features/group_chat/direct-delivery');
    const snapshot = (overrides: Record<string, unknown> = {}) => ({
      direct_delivery: true as const,
      submitted_text: '请大家开放讨论一下这个方案，有补充就回复，没有补充可以跳过。',
      member_agent_ids: ['agent-a', 'agent-b'],
      mention_agent_ids: ['agent-a', 'agent-b'],
      mention_order: ['agent-a', 'agent-b'],
      external_agent_ids: [],
      attachment_ids: [],
      attachments: [],
      references: [],
      requires_sequential: false,
      ...overrides,
    }) as any;
    expect(direct.allowsGroupSilence(snapshot())).toBe(true);
    expect(direct.allowsGroupSilence(snapshot({ submitted_text: '只开放讨论，不用生成或交付文件。' }))).toBe(true);
    expect(direct.allowsGroupSilence(snapshot({ submitted_text: '请各位分别核验这个结果并回复。' }))).toBe(false);
    expect(direct.allowsGroupSilence(snapshot({ submitted_text: '请讨论后生成并交付报告。' }))).toBe(false);
    expect(direct.allowsGroupSilence(snapshot({ submitted_text: '请讨论后每位成员必须单独回答。' }))).toBe(false);
    expect(direct.allowsGroupSilence(snapshot({ requires_sequential: true }))).toBe(false);
    expect(direct.allowsGroupSilence(snapshot({ personal_bot_owner_id: 'agent-a', personal_bot_root: true }))).toBe(false);
    expect(direct.allowsGroupSilence(snapshot({ direct_delivery: false }))).toBe(false);

    const open = await createEnv('请大家开放讨论一下这个方案，有补充就回复，没有补充可以跳过。', ['agent-a', 'agent-b']);
    await open.finish('agent-a', 'turn-a');
    await open.finish('agent-b', 'turn-b');
    await open.append({
      id: 'w03-a-contribution', from: 'agent-a', turn_id: 'turn-a', text: '我的真实看法与建议',
    });
    await open.append({
      id: 'w03-b-ack', from: 'agent-b', turn_id: 'turn-b', text: '（无补充）', group_ack: true,
    });
    const openFinal = await open.store.finalizeRun(UID, open.cid, open.run.run_id);
    expect(openFinal?.status).toBe('completed');
    expect(openFinal?.summary?.missing).toEqual([]);
    expect(openFinal?.summary?.contributed).toEqual([
      { agent_id: 'agent-a', messages: 1, artifacts: [] },
    ]);
    expect(openFinal?.actors.find((actor) => actor.agent_id === 'agent-b')).toMatchObject({
      terminal: 'done', produced: { messages: 0, artifacts: [] },
    });
    expect(await open.store.readRun(UID, open.cid, open.run.run_id)).toEqual(openFinal);
    const openAgain = await open.store.finalizeRun(UID, open.cid, open.run.run_id);
    expect(openAgain?.status).toBe('completed');
    expect(openAgain?.summary).toEqual(openFinal?.summary);

    const quiet = await createEnv('请大家开放讨论一下这个方案，有补充就回复，没有补充可以跳过。', ['agent-a', 'agent-b']);
    await quiet.finish('agent-a', 'turn-a');
    await quiet.finish('agent-b', 'turn-b');
    await quiet.append({
      id: 'w03-a-ack', from: 'agent-a', turn_id: 'turn-a', text: '（无补充）', group_ack: true,
    });
    await quiet.append({
      id: 'w03-b-ack', from: 'agent-b', turn_id: 'turn-b', text: '（无补充）', group_ack: true,
    });
    const quietFinal = await quiet.store.finalizeRun(UID, quiet.cid, quiet.run.run_id);
    expect(quietFinal?.status).not.toBe('completed');
    expect(quietFinal?.summary?.contributed).toEqual([]);
    expect(quietFinal?.summary?.missing.map((item) => item.agent_id).sort())
      .toEqual(['agent-a', 'agent-b']);
    expect(quietFinal?.actors.map((actor) => actor.terminal)).toEqual(['blocked', 'blocked']);
    expect(quietFinal?.actors.map((actor) => actor.reason))
      .toEqual(['direct_delivery_missing', 'direct_delivery_missing']);

    const forced = await createEnv('请每位成员分别核验这个结果并回复。', ['agent-a', 'agent-b']);
    await forced.finish('agent-a', 'turn-a');
    await forced.finish('agent-b', 'turn-b');
    await forced.append({
      id: 'w03-force-a', from: 'agent-a', turn_id: 'turn-a', text: 'A 的核验结果',
    });
    await forced.append({
      id: 'w03-force-b-ack', from: 'agent-b', turn_id: 'turn-b', text: '（无补充）', group_ack: true,
    });
    const forcedFinal = await forced.store.finalizeRun(UID, forced.cid, forced.run.run_id);
    expect(forcedFinal?.status).not.toBe('completed');
    expect(forcedFinal?.actors.find((actor) => actor.agent_id === 'agent-b')).toMatchObject({
      terminal: 'blocked', reason: 'direct_delivery_missing',
    });
    expect(forcedFinal?.summary?.missing).toContainEqual({
      agent_id: 'agent-b', reason: 'direct_delivery_missing',
    });
    expect(forcedFinal?.summary?.contributed).toEqual([
      { agent_id: 'agent-a', messages: 1, artifacts: [] },
    ]);
  });

  it('W03-03 普通纯文本与合法草稿仍是直接交付，文件版本约束属于接力依赖', async () => {
    const plain = await createEnv('请给出结论', ['agent-a']);
    await plain.finish('agent-a', 'turn-plain');
    await plain.append({
      id: 'w03-plain-text', from: 'agent-a', turn_id: 'turn-plain', text: '普通纯文本结论',
    });
    const plainFinal = await plain.store.finalizeRun(UID, plain.cid, plain.run.run_id);
    expect(plainFinal?.status).toBe('completed');
    expect(plainFinal?.summary?.missing).toEqual([]);
    expect(plainFinal?.summary?.contributed).toEqual([
      { agent_id: 'agent-a', messages: 1, artifacts: [] },
    ]);

    const draft = await createEnv('请给出草稿', ['agent-b']);
    await draft.finish('agent-b', 'turn-draft');
    await draft.append({
      id: 'w03-valid-draft-only', from: 'agent-b', turn_id: 'turn-draft', text: '',
      creation_draft: {
        kind: 'assistant', name: '草案助手', description: '供确认的创建草稿', instructions: '先确认再使用。',
      },
    });
    const draftFinal = await draft.store.finalizeRun(UID, draft.cid, draft.run.run_id);
    expect(draftFinal?.status).toBe('completed');
    expect(draftFinal?.summary?.missing).toEqual([]);
    expect(draftFinal?.summary?.contributed).toEqual([
      { agent_id: 'agent-b', messages: 1, artifacts: [] },
    ]);
  });
});
