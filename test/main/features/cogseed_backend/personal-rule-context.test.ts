import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { drainMainRuntimeForTest } from '../../../helpers/drain-main-runtime';

const { getConversation, inspectSpaceScope } = vi.hoisted(() => ({
  getConversation: vi.fn(), inspectSpaceScope: vi.fn(),
}));
vi.mock('../../../../src/main/features/chats', async importOriginal => ({
  ...await importOriginal<typeof import('../../../../src/main/features/chats')>(), getConversation,
}));
vi.mock('../../../../src/main/features/spaces', async importOriginal => ({
  ...await importOriginal<typeof import('../../../../src/main/features/spaces')>(), inspectSpaceScope,
}));
vi.mock('../../../../src/main/features/agents', async importOriginal => {
  const agents = ['alpha', 'beta'].map(agent_id => ({ agent_id, name: agent_id, description_en: '',
    description_zh: '', source: 'custom', enabled: true }));
  return {
    ...await importOriginal<typeof import('../../../../src/main/features/agents')>(),
    listAgentsForUser: async () => agents,
    getAgentDispatchPolicy: async () => ({ enabled: true }),
    getAgentForChatDispatch: async (_uid: string, id: string) => agents.find(agent => agent.agent_id === id),
  };
});

const user = 'rules-owner';
const cid = 'thread-a';
const context = { agentId: 'alpha', workspaceId: 'space-a', resolvedWorkspaceId: 'space-a',
  taskText: 'write release audit', purpose: 'write release audit' };
const confirmation = { agentId: 'alpha', conversationId: cid, assetId: 'md-rule:manual:Release',
  assetVersion: '2', purpose: 'release audit' };
const body = 'Check-the-lighthouse-unique-078';
let root: string;
let previous: string | undefined;

beforeEach(async () => {
  previous = process.env.COGSEED_WORKSPACE_ROOT;
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'personal-rule-context-'));
  process.env.COGSEED_WORKSPACE_ROOT = root;
  vi.resetModules();
  getConversation.mockImplementation(async (_uid: string, id: string) => ({
    conversation_id: id, kind: 'task', personal_bot_agent_id: id === 'thread-beta' ? 'beta' : 'alpha',
    space_id: id === 'thread-b' ? 'space-b' : 'space-a',
  }));
  inspectSpaceScope.mockResolvedValue({ state: 'restricted', agents: new Set(['alpha', 'beta']), skills: new Set() });
  (await import('../../../../src/main/features/users')).activateUser(user);
  const store = await import('../../../../src/main/features/cognition/ontology-md/store');
  await store.createOntologyMd(user, { id: 'manual', title: 'Release policy', scope: 'workspace', scopeId: 'space-a' });
  await store.mutateOntologyMd(user, 'manual', { kind: 'upsertRule', title: 'Release', body });
});

afterEach(async () => {
  await drainMainRuntimeForTest();
  if (previous === undefined) delete process.env.COGSEED_WORKSPACE_ROOT;
  else process.env.COGSEED_WORKSPACE_ROOT = previous;
  fs.rmSync(root, { recursive: true, force: true });
});

async function assemble(taskId: string, conversationId = cid, changes = {}) {
  const { buildRuntimeAssetContextAssembly } = await import('../../../../src/main/features/cogseed_backend/runtime-asset-context');
  const { listInjectionReceipts } = await import('../../../../src/main/features/cognition/injection-receipt');
  const result = await buildRuntimeAssetContextAssembly(user, conversationId, taskId, 'exec-' + taskId,
    { ...context, ...changes });
  await result.recordDelivery?.();
  return {
    text: result.items.map(item => item.type === 'text' ? item.content : '').join('\n'),
    receipts: (await listInjectionReceipts(user, taskId)).filter(item => item.status === 'injected'),
    assetIds: result.assetIds,
  };
}

async function beforeTurn(receiptRunId: string, agentId = 'alpha') {
  const { prepareCognitionBeforeTurn } = await import('../../../../src/main/features/cognition/harness/cognition-harness');
  return prepareCognitionBeforeTurn({
    ...context, agentId, userId: user, cid: 'thread-' + receiptRunId, fromUser: true, markdownOnly: true,
    turnText: '整理今天的日报', receiptRunId,
  });
}

describe('personal rules in real Runtime asset context', () => {
  it('routes same-session followups through the controller and receipts only accepted, non-delegated runs', async () => {
    const { confirmPersonalBotRule } = await import('../../../../src/main/features/personal_bot_rules');
    const { createCogSeedRuntimeController } = await import('../../../../src/main/features/cogseed_backend/runtime-controller');
    const { startCogSeedInteractiveFollowup } = await import('../../../../src/main/features/cogseed_backend/interactive-turn');
    const { readCogSeedTask } = await import('../../../../src/main/features/cogseed_backend/task-store');
    const { listInjectionReceipts } = await import('../../../../src/main/features/cognition/injection-receipt');
    const { readReceipt } = await import('../../../../src/main/features/p3394/context-reuse-receipt');
    const inputs = new Map<string, string>();
    const runtime = {
      async *run(_uid: string, input: { request_id: string; runtime_session_id: string; context?: unknown[] }) {
        const { request_id, runtime_session_id } = input;
        inputs.set(request_id, JSON.stringify(input.context ?? []));
        if (request_id === 'req-fail') {
          yield { type: 'event', status: 'started', request_id: 'req-wrong', runtime_session_id };
          throw new Error('synthetic startup failure');
        }
        yield { type: 'event', status: 'started', request_id, runtime_session_id };
        yield { type: 'result', status: 'completed', request_id, runtime_session_id, text: 'ready' };
      },
      async shutdown() {},
    };
    const controller = createCogSeedRuntimeController({ runtime: runtime as never, projectTaskEvent: async () => {} });
    const launch = async (requestId: string) => startCogSeedInteractiveFollowup(user, {
      requestId, conversationId: cid, agentId: 'alpha', task: context.taskText, workingDir: root,
    }, { runtimeController: controller, resolveExecutionContext: async () => ({
      agentId: 'alpha', agentName: 'Alpha', workflow: '', interactive: true, runtime: { kind: 'in_process' },
      knowhow: [], standards: [], skillList: [],
    }) });
    const settled = async (taskId: string, status = 'completed') => {
      await vi.waitFor(async () => {
        expect((await readCogSeedTask(user, taskId))?.status).toBe(status);
      }, { timeout: 5000 });
    };
    try {
      const first = await launch('req-first');
      await settled(first.taskId);
      const rule = await confirmPersonalBotRule(user, { ...confirmation, sourceTaskId: first.taskId });
      const second = await launch('req-second');
      expect(second.parentTaskId).toBe(first.taskId);
      await settled(second.taskId);
      expect(inputs.get('req-second')?.split(body)).toHaveLength(2);
      expect(await listInjectionReceipts(user, second.taskId)).toMatchObject([{ assetId: rule.assetId,
        assetVersion: '2', channel: 'runtime', messageId: 'runtime-result-' + second.executionId }]);
      expect((await readReceipt(user, 'turn-' + second.taskId)).reusedRefs).toContain(rule.assetId);
      const failure = await launch('req-fail');
      await settled(failure.taskId, 'recoverable');
      expect(inputs.get('req-fail')).toContain(body);
      expect(await listInjectionReceipts(user, failure.taskId)).toEqual([]);
      await expect(readReceipt(user, 'turn-' + failure.taskId)).rejects.toThrow('not found');
      const child = await controller.startCogSeedTask(user, { requestId: 'req-child', agentId: 'alpha',
        task: context.taskText, conversationId: cid, executionKind: 'cogseed-native', sessionId: second.sessionId,
        coordinationId: 'cogseed-coord-child', coordinationDepth: 1, parentTaskId: second.taskId });
      await settled(child.taskId);
      expect(inputs.get('req-child')).not.toContain(body);
      expect(await listInjectionReceipts(user, child.taskId)).toEqual([]);
    } finally {
      await controller.shutdown();
    }
  }, 20000);

  it.each(['personal', 'automatic'] as const)('fences stale %s rules at worker dispatch and resume, then recovers', async source => {
    const rules = await import('../../../../src/main/features/personal_bot_rules');
    const store = await import('../../../../src/main/features/cognition/ontology-md/store');
    const { createCogSeedRuntimeController } = await import('../../../../src/main/features/cogseed_backend/runtime-controller');
    const { readCogSeedTask } = await import('../../../../src/main/features/cogseed_backend/task-store');
    const { listInjectionReceipts } = await import('../../../../src/main/features/cognition/injection-receipt');
    const { listOntologyQueryReadReceipts } = await import('../../../../src/main/features/cognition/ontology-shared/query-receipt');
    const grant = source === 'personal' ? await rules.confirmPersonalBotRule(user, confirmation) : undefined;
    const other = await rules.confirmPersonalBotRule(user, { ...confirmation, agentId: 'beta', conversationId: 'thread-beta' });
    const attempted: string[] = [];
    const sent: string[] = [];
    const edit = (text: string) => store.mutateOntologyMd(user, 'manual', { kind: 'upsertRule', title: 'Release', body: text });
    const controller = createCogSeedRuntimeController({
      projectTaskEvent: async () => {},
      beforeResumeLaunch: async ({ requestId }) => {
        if (requestId === 'req-resume-stale') await edit('latest-revision');
      },
      runtime: {
        async *run(_uid, request, opts) {
          const request_id = request.request_id!, runtime_session_id = request.runtime_session_id!;
          attempted.push(JSON.stringify(request.context ?? []));
          if (request_id === 'req-start') {
            if (grant) await rules.revokePersonalBotRule(user, 'alpha', grant.ruleId);
            else await edit('next-revision');
          } else if (request_id === 'req-resume-current') {
            await rules.revokePersonalBotRule(user, 'beta', other.ruleId);
          }
          opts?.beforeDispatch?.();
          sent.push(request_id);
          yield { type: 'event', status: 'started', request_id, runtime_session_id };
          yield { type: 'result', status: 'completed', request_id, runtime_session_id, text: 'done' };
        },
        async shutdown() {},
      },
    });
    try {
      const { taskId } = await controller.startCogSeedTask(user, { requestId: 'req-start', agentId: 'alpha',
        executionKind: 'cogseed-native', task: context.taskText, conversationId: cid });
      async function expectBlocked() {
        await controller.waitForTaskTurn(user, taskId);
        expect((await readCogSeedTask(user, taskId))?.status).toBe('recoverable');
        expect(sent).toEqual([]);
        expect(await listInjectionReceipts(user, taskId)).toEqual([]);
        expect(await listOntologyQueryReadReceipts(user, taskId)).toEqual([]);
      }
      await expectBlocked();
      expect(attempted[0]).toContain(body);
      expect(attempted[0]).toContain(grant ? 'personal-bot-rules' : 'Task ontology');
      if (grant) await rules.confirmPersonalBotRule(user, confirmation);
      const resume = (requestId: string) => controller.resumeCogSeedTask(user, taskId, { requestId, continuation: context.taskText });
      await resume('req-resume-stale');
      await expectBlocked();
      expect(attempted).toHaveLength(1);
      if (grant) await rules.confirmPersonalBotRule(user, { ...confirmation, assetVersion: '3' });
      await resume('req-resume-current');
      await controller.waitForTaskTurn(user, taskId);
      expect(sent).toEqual(['req-resume-current']);
      expect(attempted[1]).toContain('latest-revision');
      expect((await readCogSeedTask(user, taskId))?.status).toBe('completed');
      if (grant) expect(await listInjectionReceipts(user, taskId)).toMatchObject([{ assetVersion: '3' }]);
      else expect(await listOntologyQueryReadReceipts(user, taskId)).toMatchObject([{ recordRefs: [{ recordVersion: 4 }] }]);
    } finally { await controller.shutdown(); }
  });

  it.each([true, false])('only checks planned pointers that survived refresh at dispatch (loaded=%s)', async loaded => {
    const rules = await import('../../../../src/main/features/personal_bot_rules');
    const { createCogSeedRuntimeController } = await import('../../../../src/main/features/cogseed_backend/runtime-controller');
    const { createCogSeedTask, readCogSeedTask } = await import('../../../../src/main/features/cogseed_backend/task-store');
    const grant = await rules.confirmPersonalBotRule(user, confirmation);
    if (!loaded) await rules.revokePersonalBotRule(user, 'alpha', grant.ruleId);
    let prepared = '', sent = false;
    const controller = createCogSeedRuntimeController({
      projectTaskEvent: async () => {},
      runtime: {
        async *run(_uid, request, opts) {
          prepared = JSON.stringify(request.context ?? []);
          if (loaded) await rules.revokePersonalBotRule(user, 'alpha', grant.ruleId);
          else await rules.confirmPersonalBotRule(user, confirmation);
          opts?.beforeDispatch?.();
          sent = true;
          yield { type: 'result', status: 'completed', request_id: request.request_id!,
            runtime_session_id: request.runtime_session_id!, text: 'done' };
        },
        async shutdown() {},
      },
    });
    try {
      const input = { requestId: 'req-plan', task: context.taskText, agentId: 'alpha', conversationId: cid,
        executionKind: 'cogseed-native' as const, executionRoute: 'joint-v1' as const };
      const { task } = await createCogSeedTask(user, { ...input, initialStatus: 'planned' });
      await controller.startPlannedCogSeedTask(user, task.taskId, { ...input, requestId: 'req-launch' });
      await controller.waitForTaskTurn(user, task.taskId);
      expect(prepared.includes(grant.assetId)).toBe(loaded);
      expect(prepared).not.toContain(body);
      expect(sent).toBe(!loaded);
      expect((await readCogSeedTask(user, task.taskId))?.status).toBe(loaded ? 'recoverable' : 'completed');
    } finally { await controller.shutdown(); }
  });

  it('rejects aliases resolving to a skill when confirming and when reusing an old reference', async () => {
    const rules = await import('../../../../src/main/features/personal_bot_rules');
    const knowledge = await import('../../../../src/main/features/cognition/cognition-asset-read');
    const { userPersonalBotRulesFile } = await import('../../../../src/main/paths');
    const file = userPersonalBotRulesFile(user, 'alpha');
    const asset = { ...confirmation, assetId: 'old-reference' };
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify({ version: 1, agentId: 'alpha', rules: [
      { ...asset, ruleId: 'old', confirmedAt: '2026-01-01' },
    ] }));
    const read = vi.spyOn(knowledge, 'readCognitionAssetRecord');
    try {
      for (const skill of [{ skillId: 'foo' }, { home: 'skill' }]) {
        read.mockResolvedValue({ id: asset.assetId, ownerId: user, title: 'foo', statement: 'private skill',
          status: 'active', version: '2', scope: 'general', type: 'skill_method', evidenceRefs: [], ...skill } as never);
        await expect(rules.confirmPersonalBotRule(user, asset)).rejects.toMatchObject({ code: 'rule_asset_unavailable' });
        expect(await assemble('blocked-skill')).toEqual({ text: '', receipts: [], assetIds: [] });
      }
    } finally { read.mockRestore(); }
  });

  it('keeps an old title-based rule revocable by its original ID after confirming the anchor', async () => {
    const rules = await import('../../../../src/main/features/personal_bot_rules');
    const store = await import('../../../../src/main/features/cognition/ontology-md/store');
    const { userPersonalBotRulesFile } = await import('../../../../src/main/paths');
    const file = userPersonalBotRulesFile(user, 'alpha');
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify({ version: 1, agentId: 'alpha', rules: [
      { ...confirmation, ruleId: 'old-title', confirmedAt: '2026-01-01' },
    ] }));
    const assetId = 'md-rule:manual:' + store.readOntologyMd(user, 'manual')!.parsed.rules[0].anchorId;
    expect(await rules.confirmPersonalBotRule(user, { ...confirmation, assetId })).toMatchObject({ ruleId: 'old-title', assetId });
    expect(await rules.listPersonalBotRules(user, 'alpha')).toHaveLength(1);
    expect(await rules.revokePersonalBotRule(user, 'alpha', 'old-title')).toBe(true);
    expect(await assemble('after-revoke')).toEqual({ text: '', receipts: [], assetIds: [] });
  });

  it('requires a unique current rule and live conversation and space authority', async () => {
    const rules = await import('../../../../src/main/features/personal_bot_rules');
    const store = await import('../../../../src/main/features/cognition/ontology-md/store');
    const doc = store.readOntologyMd(user, 'manual')!;
    for (const change of [{ assetId: 'md-rule:manual:missing' }, { conversationId: 'thread-b' },
      { conversationId: 'thread-beta' }, { conversationId: undefined }]) {
      await expect(rules.confirmPersonalBotRule(user, { ...confirmation, ...change })).rejects.toThrow();
    }
    const rule = await rules.confirmPersonalBotRule(user, confirmation);
    expect(rule.assetId).toBe('md-rule:manual:' + doc.parsed.rules[0].anchorId);
    const { userPersonalBotRulesFile } = await import('../../../../src/main/paths');
    expect(fs.readFileSync(userPersonalBotRulesFile(user, 'alpha'), 'utf8')).not.toContain(body);
    expect(await rules.confirmPersonalBotRule(user, { ...confirmation, assetId: rule.assetId })).toMatchObject({ ruleId: rule.ruleId });
    const loaded = await assemble('next', 'thread-new');
    expect(loaded.text).toContain(body);
    expect(loaded.receipts).toMatchObject([{ assetId: rule.assetId, assetVersion: '2', taskRunId: 'next',
      messageId: 'runtime-result-exec-next', channel: 'runtime', projectionId: 'personal-bot-rules' }]);
    for (const [task, thread, change] of [
      ['other-agent', 'thread-beta', { agentId: 'beta' }], ['wrong-agent', cid, { agentId: 'beta' }],
      ['other-space', 'thread-b', { workspaceId: 'space-b', resolvedWorkspaceId: 'space-b' }],
      ['unknown-space', cid, { workspaceId: undefined }], ['task-mismatch', cid, { taskText: 'schedule a picnic' }],
    ] as const) {
      expect(await assemble(task, thread, change)).toEqual({ text: '', receipts: [], assetIds: [] });
    }
    inspectSpaceScope.mockResolvedValueOnce({ state: 'restricted', agents: new Set(['beta']) });
    expect(await assemble('agent-removed')).toEqual({ text: '', receipts: [], assetIds: [] });
    await store.mutateOntologyMd(user, 'manual', { kind: 'upsertRule', title: 'Release', body: 'changed' });
    expect(await assemble('new-version')).toEqual({ text: '', receipts: [], assetIds: [] });
    expect(await rules.listPersonalBotRules(user, 'alpha')).toMatchObject([{ versionChanged: true }]);
    await expect(rules.confirmPersonalBotRule(user, confirmation)).rejects.toMatchObject({ code: 'rule_version_changed' });
    await store.mutateOntologyMd(user, 'manual', { kind: 'updateMeta', access: 'owner_only' });
    await expect(rules.confirmPersonalBotRule(user, { ...confirmation, assetVersion: '4' })).rejects.toMatchObject({ code: 'rule_asset_unavailable' });
    expect(await assemble('owner-only')).toEqual({ text: '', receipts: [], assetIds: [] });
  });

  it('keeps pins independent, deduplicates standing guidance, and stops after both revocations', async () => {
    const rules = await import('../../../../src/main/features/personal_bot_rules');
    const pinnedContext = await import('../../../../src/main/features/cognition/pinned-context');
    const layout = await import('../../../../src/main/util/project-layout');
    const storage = await import('../../../../src/main/storage');
    const preparedPin = await pinnedContext.prepareComposerPins(user, {
      cid,
      agentId: 'alpha',
      runId: 'user-attach-a',
      messageId: 'message-a',
      requestId: 'req-attach-a',
      assetIds: [confirmation.assetId],
    });
    await preparedPin.stage(() => true);
    const pinId = preparedPin.receipt.projectionId;
    const file = layout.conversationMessageFile(user, cid);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    await storage.appendJsonlAtomic(file, {
      id: 'message-a',
      from: 'user',
      action_request_id: 'req-attach-a',
      run_id: 'user-attach-a',
      projection_receipt: preparedPin.receipt,
    });
    expect(await pinnedContext.listConversationPinnedAssets(user, cid)).toMatchObject([{ title: 'Release', version: '2' }]);
    expect((await assemble('pin-only')).text).toContain(body);
    const rule = await rules.confirmPersonalBotRule(user, confirmation);
    const both = await assemble('both');
    expect(both.receipts).toMatchObject([{ projectionId: pinId, assetId: rule.assetId }]);
    const { buildRuntimeOntologyContext } = await import('../../../../src/main/features/cogseed_backend/runtime-asset-context');
    const automatic = await buildRuntimeOntologyContext(user, 'both', { ...context, injectedAssetIds: both.assetIds });
    expect([both.text, ...automatic.map(item => item.type === 'text' ? item.content : '')].join('\n').split(body)).toHaveLength(2);
    await pinnedContext.revokePinnedContext(user, pinId);
    expect((await assemble('rule-only')).receipts).toMatchObject([{ projectionId: 'personal-bot-rules' }]);
    const previousTurn = await beforeTurn('daily');
    expect(previousTurn.standingBlock).toContain(body);
    await rules.revokePersonalBotRule(user, 'alpha', rule.ruleId);
    expect(previousTurn.assertCurrent).toThrow('read proof input changed');
    vi.resetModules();
    expect(await assemble('neither')).toEqual({ text: '', receipts: [], assetIds: [] });
    const fresh = await beforeTurn('fresh');
    expect(fresh.promptAppend).not.toContain(body);
    expect(fresh.standingItems).toEqual([]);
    const { listOntologyQueryReadReceipts } = await import('../../../../src/main/features/cognition/ontology-shared/query-receipt');
    expect(await listOntologyQueryReadReceipts(user, 'fresh')).toEqual([]);
    expect(await listOntologyQueryReadReceipts(user, 'daily')).toMatchObject([
      { recordRefs: [{ recordId: rule.assetId, recordVersion: 2 }] },
    ]);
    expect((await beforeTurn('beta', 'beta')).standingBlock).toContain(body);
  });

  it('keeps unrelated rules and requires a live confirmation after a version change', async () => {
    const rules = await import('../../../../src/main/features/personal_bot_rules');
    const store = await import('../../../../src/main/features/cognition/ontology-md/store');
    const old = await rules.confirmPersonalBotRule(user, { ...confirmation, purpose: '日报' });
    await store.mutateOntologyMd(user, 'manual', { kind: 'upsertRule', title: 'Other', body: 'Independent guidance' });
    const stale = await beforeTurn('stale');
    expect(stale.standingItems.map(item => item.title)).toEqual(['Other']);
    expect(stale.promptAppend).not.toContain(body);
    const current = await rules.confirmPersonalBotRule(user, {
      ...confirmation, purpose: '日报', sourceTaskId: 'new-source', assetVersion: '3',
    });
    await rules.revokePersonalBotRule(user, 'alpha', old.ruleId);
    expect((await beforeTurn('current')).standingBlock).toContain(body);
    await rules.revokePersonalBotRule(user, 'alpha', current.ruleId);
    expect((await beforeTurn('revoked')).standingItems.map(item => item.title)).toEqual(['Other']);
  });

  it('rejects ambiguous titles and skips oversized blocks without a success receipt', async () => {
    const rules = await import('../../../../src/main/features/personal_bot_rules');
    const store = await import('../../../../src/main/features/cognition/ontology-md/store');
    const doc = store.readOntologyMd(user, 'manual')!;
    const duplicate = await store.saveOntologyMd(user, 'manual', doc.raw.replace(body, body + '\n\n### Release\nDifferent'));
    expect(duplicate.parsed.rules).toHaveLength(2);
    await expect(rules.confirmPersonalBotRule(user, { ...confirmation, assetVersion: '3' }))
      .rejects.toMatchObject({ code: 'rule_asset_unavailable' });
    for (const id of ['one', 'two']) {
      await store.createOntologyMd(user, { id, title: id });
      const edited = await store.mutateOntologyMd(user, id, { kind: 'upsertRule', title: id, body: id.repeat(3000) });
      await rules.confirmPersonalBotRule(user, { ...confirmation, assetId: 'md-rule:' + id + ':' + edited.parsed.rules[0].anchorId });
    }
    const bounded = await assemble('budget');
    expect(bounded.receipts).toHaveLength(1);
    expect(bounded.text).toContain('one'.repeat(3000));
    expect(bounded.text).not.toContain('two'.repeat(3000));
  });
});
