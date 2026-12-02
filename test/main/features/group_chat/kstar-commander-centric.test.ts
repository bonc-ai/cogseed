import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

const modelCalls = vi.hoisted(() => [] as Array<{ sessionId: string; message: string; toolNames: string[] }>);
const commanderBehavior = vi.hoisted(() => ({
  /** 模型自判结果：true = 本回合第一条动作调 kstar_task open（任务形消息）。 */
  openTask: true,
}));

vi.mock('../../../../src/main/logger', () => ({
  createLogger: () => ({ debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }),
}));
vi.mock('../../../../src/main/model/client', () => ({
  async *streamChatWithModel(opts: any) {
    const toolNames = (opts.extraTools || []).map((tool: any) => tool.name);
    modelCalls.push({ sessionId: opts.sessionId, message: opts.message, toolNames });
    opts.onResolvedRuntime?.({
      providerId: 'test-provider',
      modelId: 'test-model',
      profileId: 'test-profile',
      entryId: 'test-entry',
      toolNames: ['read_file', ...toolNames],
    });
    // 模型自判任务分量：任务形消息的第一条动作是 kstar_task open，
    // 其余（问候/闲聊）不调用——判定属于主回复本身。
    const kstarTask = (opts.extraTools || []).find((tool: any) => tool.name === 'kstar_task');
    if (commanderBehavior.openTask && kstarTask) {
      await kstarTask.execute({ action: 'open', goal: String(opts.message || '').slice(0, 200) });
    }
    yield { type: 'final', text: 'Commander 正常回复' };
    yield { type: 'done' };
  },
  async chatWithModel() { return { ok: true, text: '', error: '', aborted: false }; },
  abortActiveSessionsForConversation: vi.fn(() => 0),
  hasActiveSession: vi.fn(() => true),
}));

let tmpDir: string;
let previousWorkspaceRoot: string | undefined;
let previousFlag: string | undefined;
const cids: string[] = [];

beforeEach(async () => {
  vi.resetModules();
  modelCalls.length = 0;
  commanderBehavior.openTask = true;
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cogseed-kstar-commander-centric-'));
  previousWorkspaceRoot = process.env.COGSEED_WORKSPACE_ROOT;
  previousFlag = process.env.COGSEED_COMMANDER_CENTRIC_KSTAR;
  process.env.COGSEED_WORKSPACE_ROOT = tmpDir;
  process.env.COGSEED_COMMANDER_CENTRIC_KSTAR = '1';
  const users = await import('../../../../src/main/features/users');
  users.activateUser('user-a');
});

afterEach(async () => {
  const groupChat = await import('../../../../src/main/features/group_chat');
  for (const cid of cids.splice(0)) await groupChat.dropConv('user-a', cid).catch(() => undefined);
  if (previousWorkspaceRoot === undefined) delete process.env.COGSEED_WORKSPACE_ROOT;
  else process.env.COGSEED_WORKSPACE_ROOT = previousWorkspaceRoot;
  if (previousFlag === undefined) delete process.env.COGSEED_COMMANDER_CENTRIC_KSTAR;
  else process.env.COGSEED_COMMANDER_CENTRIC_KSTAR = previousFlag;
  fs.rmSync(tmpDir, { recursive: true, force: true });
  vi.restoreAllMocks();
  vi.resetModules();
});

function newCid(): string {
  const cid = `cid-${Math.random().toString(16).slice(2, 10)}`;
  cids.push(cid);
  return cid;
}

async function waitForQuiescent(bus: typeof import('../../../../src/main/features/group_chat/bus'), cid: string) {
  const deadline = Date.now() + 4_000;
  while (Date.now() < deadline) {
    if (bus.isQuiescent('user-a', cid)) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error(`conversation did not quiesce: ${cid}`);
}

function recordFiles(collection: 'tasks' | 'requirements'): string[] {
  const dir = path.join(tmpDir, 'user-a', 'cloud', 'kstar', collection);
  try { return fs.readdirSync(dir).filter((name) => name.endsWith('.json')); } catch { return []; }
}

function forecastFiles(): string[] {
  const dir = path.join(tmpDir, 'user-a', 'cloud', 'recall', 'records', 'world-model-forecasts');
  try { return fs.readdirSync(dir).filter((name) => name.endsWith('.json')); } catch { return []; }
}

function projectionFiles(): string[] {
  const dir = path.join(tmpDir, 'user-a', 'cloud', 'recall', 'records', 'projections');
  try { return fs.readdirSync(dir).filter((name) => name.endsWith('.json')); } catch { return []; }
}

describe('Model-judged task routing (kstar_task in the Commander turn)', () => {
  it.each(['你好', '谢谢', '好的', '？！', '👍'])(
    '%s reaches Commander and writes no KStar records',
    async (text) => {
      // 轻量交互零成本路径：确定性过滤拦截，模型自身也不调 kstar_task。
      commanderBehavior.openTask = false;
      const cid = newCid();
      const bus = await import('../../../../src/main/features/group_chat/bus');
      const groupChat = await import('../../../../src/main/features/group_chat');
      const store = await import('../../../../src/main/features/kstar/requirement-store');
      bus.subscribe('user-a', cid, () => undefined);

      await bus.enqueue({ uid: 'user-a', cid, fromActorId: 'user', text });
      await waitForQuiescent(bus, cid);

      expect(modelCalls).toHaveLength(1);
      expect(modelCalls[0].message).toContain(text);
      expect(await groupChat.readMessages('user-a', cid)).toContainEqual(expect.objectContaining({
        from: 'commander',
        text: 'Commander 正常回复',
      }));
      expect(await store.readConversationTaskState('user-a', cid)).toBeNull();
      expect(recordFiles('tasks')).toEqual([]);
      expect(recordFiles('requirements')).toEqual([]);
      expect(projectionFiles()).toEqual([]);
      expect(forecastFiles()).toEqual([]);
    },
  );

  it('exposes kstar_task (not kstar_control) to the Commander tool surface', async () => {
    const cid = newCid();
    const bus = await import('../../../../src/main/features/group_chat/bus');
    bus.subscribe('user-a', cid, () => undefined);

    await bus.enqueue({ uid: 'user-a', cid, fromActorId: 'user', text: '你好，帮我修复登录问题' });
    await waitForQuiescent(bus, cid);

    expect(modelCalls).toHaveLength(1);
    expect(modelCalls[0].toolNames).toContain('kstar_task');
    expect(modelCalls[0].toolNames).not.toContain('kstar_control');
  });

  it('ordinary task execution completes without a shared-cognition KSTAR forecast', async () => {
    const cid = newCid();
    const bus = await import('../../../../src/main/features/group_chat/bus');
    const store = await import('../../../../src/main/features/kstar/requirement-store');
    bus.subscribe('user-a', cid, () => undefined);

    await bus.enqueue({ uid: 'user-a', cid, fromActorId: 'user', text: '帮我修复登录问题' });
    await waitForQuiescent(bus, cid);
    await vi.waitFor(() => expect(forecastFiles()).toHaveLength(0), { timeout: 4_000 });

    expect(modelCalls).toHaveLength(1);
    // Commander 自判任务分量：mock 模型的第一条动作是 kstar_task open，
    // 任务/投影在回合内建立；预测仍由环内产生，宿主不预生成。
    expect(modelCalls[0].toolNames).toContain('kstar_task');
    const taskState = await store.readConversationTaskState('user-a', cid);
    expect(taskState?.currentTaskId).toMatch(/^kst-/);
    expect(taskState?.currentRequirementId).toMatch(/^ksreq-/);
    const requirement = await store.readKstarRequirement('user-a', taskState!.currentRequirementId!);
    // Projection is tracked; prediction is produced inside the task loop after
    // thinking starts, so no host forecast record or skipped marker is written
    // before dispatch.
    expect(requirement?.projectionId).toBeTruthy();
    expect(requirement?.forecastId).toBeUndefined();
    expect(requirement?.forecastStatus).toBeUndefined();
    expect(recordFiles('tasks')).toHaveLength(1);
    expect(recordFiles('requirements')).toHaveLength(1);
    expect(projectionFiles()).toHaveLength(1);
    expect(forecastFiles()).toHaveLength(0);
    expect(modelCalls[0].toolNames.length).toBeGreaterThan(0);
  });

  it('does not mutate an existing Task when Commander makes no control call', async () => {
    const cid = newCid();
    const bus = await import('../../../../src/main/features/group_chat/bus');
    const store = await import('../../../../src/main/features/kstar/requirement-store');
    const task = store.createKstarTaskRecord('user-a', { conversationId: cid, title: 'Existing task' });
    const requirement = store.createKstarRequirementRecord('user-a', {
      taskId: task.id,
      conversationId: cid,
      userMessageIds: ['msg-existing'],
      title: 'Existing requirement',
      goalText: 'Keep this state unchanged',
    });
    task.requirementIds = [requirement.id];
    task.currentRequirementId = requirement.id;
    await store.replaceKstarTask('user-a', task);
    await store.replaceKstarRequirement('user-a', requirement);
    await store.writeConversationTaskState('user-a', {
      ...store.createInitialConversationTaskState('user-a', cid),
      currentTaskId: task.id,
      currentRequirementId: requirement.id,
    });
    const beforeTask = fs.readFileSync(path.join(tmpDir, 'user-a', 'cloud', 'kstar', 'tasks', `${task.id}.json`), 'utf8');
    const beforeRequirement = fs.readFileSync(path.join(tmpDir, 'user-a', 'cloud', 'kstar', 'requirements', `${requirement.id}.json`), 'utf8');

    bus.subscribe('user-a', cid, () => undefined);
    // 问候是轻量交互：模型自判不调 kstar_task，已有任务纹丝不动。
    commanderBehavior.openTask = false;
    await bus.enqueue({ uid: 'user-a', cid, fromActorId: 'user', text: '谢谢' });
    await waitForQuiescent(bus, cid);

    expect(modelCalls).toHaveLength(1);
    expect(fs.readFileSync(path.join(tmpDir, 'user-a', 'cloud', 'kstar', 'tasks', `${task.id}.json`), 'utf8')).toBe(beforeTask);
    expect(fs.readFileSync(path.join(tmpDir, 'user-a', 'cloud', 'kstar', 'requirements', `${requirement.id}.json`), 'utf8')).toBe(beforeRequirement);
  });

  it('tags Commander review replies as host-internal (system_kind kstar_review) so the UI hides them', async () => {
    const cid = newCid();
    const bus = await import('../../../../src/main/features/group_chat/bus');
    const groupChat = await import('../../../../src/main/features/group_chat');
    bus.subscribe('user-a', cid, () => undefined);

    // The closure flow enqueues a commander-authored <kstar-review> reply;
    // it must be persisted (closure parses it) but tagged as internal so the
    // renderer never shows it as a user-facing bubble.
    await bus.enqueue({
      uid: 'user-a',
      cid,
      fromActorId: 'commander',
      text: '<kstar-review>{"outcome":"met_expected","attribution":"unclear","deltaR":0,"deltaA":0,"reason":"done","confidence":0.9}</kstar-review>',
    });
    await waitForQuiescent(bus, cid);

    const messages = await groupChat.readMessages('user-a', cid);
    const review = messages.find((m) => String(m.text).includes('<kstar-review>'));
    expect(review).toBeTruthy();
    expect(review!.system_kind).toBe('kstar_review');
  });
});
