import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { randomBytes } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

let root: string;
let priorRoot: string | undefined;

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'ontology-md-in-loop-'));
  priorRoot = process.env.COGSEED_WORKSPACE_ROOT;
  process.env.COGSEED_WORKSPACE_ROOT = root;
  vi.resetModules();
});

afterEach(() => {
  if (priorRoot === undefined) delete process.env.COGSEED_WORKSPACE_ROOT;
  else process.env.COGSEED_WORKSPACE_ROOT = priorRoot;
  fs.rmSync(root, { recursive: true, force: true });
});

describe('Harness Loop in-loop pointers, status, and direct ONTOLOGY.md editing', () => {
  it('surfaces L1.5 on-demand rule pointers from ONTOLOGY.md while excluding standing and owner_only rules', async () => {
    const uid = `u-ontmd-tools-${randomBytes(4).toString('hex')}`;
    const { createOntologyMd, mutateOntologyMd } = await import('../../../../src/main/features/cognition/ontology-md/store');
    const { prepareCognitionBeforeTurn } = await import('../../../../src/main/features/cognition/harness/cognition-harness');
    const { createOntologyTools } = await import('../../../../src/main/model/core-agent/ontology-tools');
    await createOntologyMd(uid, { id: 'personal', title: '个人本体', scope: 'personal', access: 'task' });
    await mutateOntologyMd(uid, 'personal', {
      kind: 'upsertRule',
      title: '默认白话中文',
      body: '每次对话默认白话中文回复。',
    });
    await mutateOntologyMd(uid, 'personal', {
      kind: 'upsertRule',
      title: '周报风险置顶',
      condition: '整理研发周报时',
      body: '整理周报时，将阻塞和未验证风险放在第一段。关联 [[研发周报]]。',
    });
    await mutateOntologyMd(uid, 'personal', {
      kind: 'upsertEntity',
      name: '研发周报',
      entityType: '交付物',
      summary: '每周团队进展同步文档',
    });
    await createOntologyMd(uid, { id: 'secret', title: '私密本体', scope: 'personal', access: 'owner_only' });
    await mutateOntologyMd(uid, 'secret', {
      kind: 'upsertRule',
      title: '周报私密备忘',
      condition: '整理周报时',
      body: '私密周报规则，不得泄露。',
    });

    const before = { userId: uid, cid: 'weekly-report', fromUser: true, markdownOnly: true };
    const res = await prepareCognitionBeforeTurn({ ...before, turnText: '帮我写一份这周的研发周报' });
    const recordId = /md-rule:personal:[^\s;)]+/.exec(res.rulePointerBlock)?.[0] || '';
    expect(res.pointerCount).toBe(1);
    expect(recordId).toMatch(/^md-rule:personal:r_[0-9a-f]{8}$/);
    expect(res.rulePointerBlock).toContain(recordId);
    // Standing rules are already injected in L1; owner_only must never leak.
    expect(res.rulePointerBlock).not.toContain('默认白话中文');
    expect(res.promptAppend).not.toContain('周报私密备忘');

    // The emitted pointer recordId is directly readable via cognition_ontology_query.
    const [queryTool] = createOntologyTools({ userId: uid });
    const ruleRead = JSON.parse((await queryTool.execute({ recordId })).content as string);
    expect(ruleRead.source).toBe('ontology-md');
    expect(ruleRead.title).toBe('周报风险置顶');
    expect(ruleRead.body).toContain('阻塞和未验证风险');

    const unrelated = await prepareCognitionBeforeTurn({ ...before, turnText: '无关寒暄' });
    expect(unrelated.pointerCount).toBe(0);
  });

  it('reports live ONTOLOGY.md inventory inside read_cognition_status', async () => {
    const uid = `u-ontmd-tools-${randomBytes(4).toString('hex')}`;
    const { createOntologyMd, mutateOntologyMd } = await import('../../../../src/main/features/cognition/ontology-md/store');
    const { createCognitionStatusTools } = await import('../../../../src/main/model/core-agent/cognition-status-tools');
    await createOntologyMd(uid, { id: 'personal', title: '个人本体', scope: 'personal', access: 'task' });
    await mutateOntologyMd(uid, 'personal', {
      kind: 'upsertRule',
      title: '代码提交先审范围',
      body: '提交代码前必须核对变更范围。',
    });
    await mutateOntologyMd(uid, 'personal', {
      kind: 'upsertConcept',
      name: ' Harness Loop',
      description: 'Agent 核心运行环',
      boundary: '区分运行环钩子与业务 CRUD',
    });

    const [statusTool] = createCognitionStatusTools({ userId: uid });
    const res = JSON.parse((await statusTool.execute({ sections: ['assets'] })).content as string);
    expect(res.sections.assets.ontology.source).toBe('ontology-md');
    expect(res.sections.assets.ontology.counts.rules).toBe(1);
    expect(res.sections.assets.ontology.counts.concepts).toBeGreaterThanOrEqual(1);
    expect(res.sections.assets.ontology.modules[0].id).toBe('md:personal');
  });

  it('previews, creates, edits, and rolls back only from an owned turn and host approval', async () => {
    const uid = `u-ontmd-tools-${randomBytes(4).toString('hex')}`;
    const cid = 'conv-inloop';
    const { activateUser } = await import('../../../../src/main/features/users');
    const { createConversation } = await import('../../../../src/main/features/chats');
    const { appendJsonlAtomic } = await import('../../../../src/main/storage');
    const { conversationMessageFile } = await import('../../../../src/main/util/project-layout');
    const { mutateOntologyMd, readOntologyMd } = await import('../../../../src/main/features/cognition/ontology-md/store');
    const { respondInteraction, setInteractionBroadcast } = await import('../../../../src/main/features/chat_events/interaction-hub');
    const { createCognitionCreateTools } = await import('../../../../src/main/model/core-agent/cognition-create-tools');
    const { createCognitionEditTools } = await import('../../../../src/main/model/core-agent/cognition-edit-tools');
    activateUser(uid);
    await createConversation(uid, { conversationId: cid, title: 'Synthetic Markdown tool conversation', kind: 'normal' });
    const messageFile = conversationMessageFile(uid, cid);
    const receipts: Array<import('../../../../src/main/model/client').CognitionSaveReceipt> = [];
    const addInstruction = async (mid: string, taskText: string) => {
      await appendJsonlAtomic(messageFile, { id: mid, from: 'user', to: ['commander'], text: taskText, ts: new Date().toISOString() });
      return { userId: uid, cid, turnId: `turn-${mid}`, sourceMessageId: mid, sourceMessageFromUser: true, taskText,
        onCognitionSaveReceipt: (receipt: import('../../../../src/main/model/client').CognitionSaveReceipt) => { receipts.push(receipt); },
      };
    };
    const detail: string[] = [];
    let decide = async () => 'allow';
    setInteractionBroadcast((owner, event) => {
      const request = event as { type: string; interactionId: string; detail: string };
      if (owner === uid && request.type === 'chat.interaction.requested') {
        detail.push(request.detail);
        void decide().then(decision => respondInteraction(request.interactionId, { decision }));
      }
    });
    const createTool = createCognitionCreateTools(await addInstruction('create-doc', '创建接口规范本体'))[0];
    const createInput = {
      target: 'ontology',
      reason: '新建本体',
      ontologyMd: { operation: 'create_ontology', ontologyId: 'interface-guide', title: '接口规范' },
    };
    const document = () => readOntologyMd(uid, 'interface-guide');
    try {
      expect(JSON.parse((await createTool.execute({ ...createInput, mode: 'propose' })).content as string).status).toBe('preview');
      expect(document()).toBeNull();
      expect(detail).toEqual([]);
      expect(receipts).toEqual([]);
      expect(JSON.parse((await createTool.execute(createInput)).content as string)).toMatchObject({
        status: 'applied', ontologyId: 'interface-guide', version: 1,
      });
      const addTool = createCognitionCreateTools(await addInstruction('remember-rule', '请在接口规范中记住接口说明先给示例'))[0];
      const add = { target: 'ontology', reason: '新增规则', ontologyMd: {
        operation: 'upsert_rule', ontologyId: 'interface-guide', expectedVersion: 1,
        title: '接口说明先给示例', body: '讲解接口设计时先给最小可运行示例。',
      } };
      expect(JSON.parse((await addTool.execute(add)).content as string)).toMatchObject({ status: 'applied', version: 2 });
      expect(detail[1]).toContain('讲解接口设计时先给最小可运行示例。');
      expect((await addTool.execute({ ...add, ontologyMd: { ...add.ontologyMd, expectedVersion: 2 } })).isError).toBe(true);

      const edit = { reason: '补充入参边界', ontologyMd: {
        operation: 'edit_markdown', ontologyId: 'interface-guide', expectedVersion: 2,
        find: '讲解接口设计时先给最小可运行示例。', replace: '讲解接口设计时先给最小可运行示例，并标明入参边界。',
      } };
      const editTool = createCognitionEditTools(await addInstruction('update-rule', '请修改接口规范，补充入参边界'))[0];
      expect(JSON.parse((await editTool.execute(edit)).content as string)).toMatchObject({ status: 'applied', version: 3 });
      expect(document()?.raw).toContain('标明入参边界');
      expect(receipts).toHaveLength(3);
      expect(receipts[2]).toMatchObject({
        target: 'ontology', id: 'md:interface-guide', outcome: 'ontology-saved', version: 3,
        mdRollback: { ontologyId: 'interface-guide', targetVersion: 2, appliedVersion: 3 },
      });
      expect(detail[2]).toContain(edit.ontologyMd.find);
      expect(detail[2]).toContain(edit.ontologyMd.replace);

      const rollback = { reason: '回退接口规范', ontologyMd: {
        operation: 'rollback', ontologyId: 'interface-guide', expectedVersion: 3, targetVersion: 2,
      } };
      const rollbackTool = createCognitionEditTools(await addInstruction('rollback-rule', '请回退接口规范到第二版'))[0];
      decide = async () => 'deny';
      expect((await rollbackTool.execute(rollback)).isError).toBe(true);
      expect(document()?.parsed.meta.version).toBe(3);
      expect(receipts).toHaveLength(3);
      decide = async () => 'allow';
      expect(JSON.parse((await rollbackTool.execute(rollback)).content as string)).toMatchObject({ status: 'applied', version: 4 });
      expect(document()?.raw).not.toContain('标明入参边界');

      // A different writer can win while the user considers the prompt.
      decide = async () => {
        await mutateOntologyMd(uid, 'interface-guide', { kind: 'upsertConcept', name: '入参', description: '输入参数' });
        return 'allow';
      };
      expect((await editTool.execute({ ...edit, ontologyMd: { ...edit.ontologyMd, expectedVersion: 4 } })).isError).toBe(true);
      expect(document()?.parsed.meta.version).toBe(5);
      expect(document()?.raw).not.toContain('标明入参边界');

      // Revoking the owned source while the dialog is open closes the write.
      decide = async () => {
        fs.rmSync(messageFile);
        return 'allow';
      };
      expect((await editTool.execute({ ...edit, ontologyMd: { ...edit.ontologyMd, expectedVersion: 5 } })).isError).toBe(true);
      expect(document()?.parsed.meta.version).toBe(5);
    } finally {
      setInteractionBroadcast(null);
    }
  });

  it('renders bounded rule pointer lines with moduleMoreCount annotation', async () => {
    const { renderRulePointerLines } = await import('../../../../src/main/features/cognition/ontology-md/rule-pointers');
    const rendered = renderRulePointerLines({
      pointers: [
        {
          recordId: 'md-rule:personal:r1',
          moduleId: 'personal',
          title: '周报风险置顶',
          strength: 'default',
          match: 'condition',
          score: 5,
          applicableWhen: ['整理研发周报时'],
          forbiddenWhen: [],
          moduleMoreCount: 2,
        },
      ],
    });
    expect(rendered).toContain('周报风险置顶');
    expect(rendered).toContain('recordId: md-rule:personal:r1');
    expect(rendered).toContain('+2 more in module');
    expect(rendered).toContain('applies_when: 整理研发周报时');
  });

  it('returns structured target confirmation when user asks to remember preferences without naming a title, blocks duplicates, and versions single-rule edits', async () => {
    const uid = `u-ontmd-guided-${randomBytes(4).toString('hex')}`;
    const cid = 'conv-guided-save';
    const { activateUser } = await import('../../../../src/main/features/users');
    const { createConversation } = await import('../../../../src/main/features/chats');
    const { appendJsonlAtomic } = await import('../../../../src/main/storage');
    const { conversationMessageFile } = await import('../../../../src/main/util/project-layout');
    const { listOntologiesMd, readOntologyMd, readOntologyMdVersion } = await import('../../../../src/main/features/cognition/ontology-md/store');
    const { respondInteraction, setInteractionBroadcast } = await import('../../../../src/main/features/chat_events/interaction-hub');
    const { createCognitionCreateTools } = await import('../../../../src/main/model/core-agent/cognition-create-tools');
    const { createCognitionEditTools } = await import('../../../../src/main/model/core-agent/cognition-edit-tools');
    const { createOntologyTools } = await import('../../../../src/main/model/core-agent/ontology-tools');

    activateUser(uid);
    await createConversation(uid, { conversationId: cid, title: 'Preference save conversation', kind: 'normal' });
    const messageFile = conversationMessageFile(uid, cid);
    const receipts: Array<import('../../../../src/main/model/client').CognitionSaveReceipt> = [];
    const makeHost = async (mid: string, taskText: string) => {
      await appendJsonlAtomic(messageFile, { id: mid, from: 'user', to: ['commander'], text: taskText, ts: new Date().toISOString() });
      return {
        userId: uid,
        cid,
        turnId: `turn-${mid}`,
        sourceMessageId: mid,
        sourceMessageFromUser: true,
        taskText,
        onCognitionSaveReceipt: (receipt: import('../../../../src/main/model/client').CognitionSaveReceipt) => { receipts.push(receipt); },
      };
    };

    let decision: 'allow' | 'deny' = 'allow';
    setInteractionBroadcast((owner, event) => {
      const request = event as { type: string; interactionId: string };
      if (owner === uid && request.type === 'chat.interaction.requested') {
        void Promise.resolve(decision).then(d => respondInteraction(request.interactionId, { decision: d }));
      }
    });

    try {
      // 1. User says "把这四项偏好记住" without giving an ontology title -> blocked with structured confirmation payload.
      const unnamedCreate = createCognitionCreateTools(await makeHost('m-unnamed', '把这四项偏好记住'))[0];
      const blockedRes = await unnamedCreate.execute({
        target: 'ontology',
        reason: '保存四项汇报偏好',
        ontologyMd: { operation: 'create_ontology', title: '工作量汇报规则', description: '日常工作量汇总输出口径' },
      });
      expect(blockedRes.isError).toBe(true);
      const blockedPayload = JSON.parse(blockedRes.content as string);
      expect(blockedPayload).toMatchObject({
        status: 'blocked',
        code: 'target_confirmation_required',
        confirmationRequired: {
          suggestedTitle: '工作量汇报规则',
          operation: 'create_ontology',
          scope: 'personal',
          access: 'task',
          sourceMessageId: 'm-unnamed',
        },
      });
      expect(blockedPayload.confirmationRequired.promptQuestion).toContain('工作量汇报规则');
      expect(blockedPayload.confirmationRequired.requiredAction).toContain('策略笔记');
      expect(listOntologiesMd(uid)).toHaveLength(0);
      expect(receipts).toHaveLength(0);

      // 2. Denied host confirmation never returns applied or writes anything.
      const confirmedHost = await makeHost('m-confirmed', '好的，把这四项偏好保存为「工作量汇报规则」');
      const confirmedCreate = createCognitionCreateTools(confirmedHost)[0];
      decision = 'deny';
      const deniedRes = await confirmedCreate.execute({
        target: 'ontology',
        reason: '用户确认保存为工作量汇报规则',
        ontologyMd: { operation: 'create_ontology', title: '工作量汇报规则', description: '日常工作量汇总输出口径' },
      });
      expect(deniedRes.isError).toBe(true);
      expect(JSON.parse(deniedRes.content as string)).toMatchObject({ status: 'blocked', code: 'not_authorized' });
      expect(listOntologiesMd(uid)).toHaveLength(0);
      expect(receipts).toHaveLength(0);

      // 3. Approved host confirmation creates the ontology + saves all 4 rules atomically in one call.
      decision = 'allow';
      const fourRules = [
        { title: '顶部结论与三数字', condition: '整理团队工作量汇报页面时', body: '顶部放一句话结论与三个数字：总人数、总工时、材料覆盖范围。' },
        { title: '工时排序口径', condition: '整理团队工作量汇报页面时', body: '默认按总工时降序排列，未获取统一置后。' },
        { title: '缺值灰格标注', condition: '整理团队工作量汇报页面时', body: '缺日报统一显示灰色“未获取”，不得写成 0 h。' },
        { title: '深浅版式与展开', condition: '整理团队工作量汇报页面时', body: '深色标题带搭配浅色表格，支持逐人逐日展开明细。' },
      ];
      const createdRes = JSON.parse((await confirmedCreate.execute({
        target: 'ontology',
        reason: '用户确认保存为工作量汇报规则',
        ontologyMd: { operation: 'create_ontology', title: '工作量汇报规则', description: '日常工作量汇总输出口径', rules: fourRules },
      })).content as string);
      expect(createdRes).toMatchObject({ status: 'applied', version: 1, ruleCount: 4 });
      const ontologyId = createdRes.ontologyId as string;

      // 4. Repeating the create request in another message does NOT create a duplicate ontology.
      const dupCreate = createCognitionCreateTools(await makeHost('m-repeat', '把偏好再保存为「工作量汇报规则」'))[0];
      const dupRes = await dupCreate.execute({
        target: 'ontology',
        reason: '重复提交测试',
        ontologyMd: { operation: 'create_ontology', title: '工作量汇报规则' },
      });
      expect(dupRes.isError).toBe(true);
      expect(JSON.parse(dupRes.content as string)).toMatchObject({
        status: 'blocked',
        code: 'duplicate_ontology_title',
        existingOntologyId: ontologyId,
        existingVersion: 1,
      });
      expect(listOntologiesMd(uid)).toHaveLength(1);

      // 5. Updating only the sorting rule produces v2, keeps the other 3 rules unchanged, and keeps v1 readable.
      const editTool = createCognitionEditTools(await makeHost('m-edit-sort', '把「工作量汇报规则」里的工时排序口径改为按姓名升序，未获取置后'))[0];
      const edited = JSON.parse((await editTool.execute({
        reason: '仅调整排序规则',
        ontologyMd: {
          operation: 'upsert_rule',
          ontologyId,
          expectedVersion: 1,
          title: '工时排序口径',
          condition: '整理团队工作量汇报页面时',
          body: '默认按姓名升序排列，未获取统一置后。',
        },
      })).content as string);
      expect(edited).toMatchObject({ status: 'applied', ontologyId, version: 2, previousVersion: 1 });

      const latest = readOntologyMd(uid, ontologyId)!;
      expect(latest.parsed.rules).toHaveLength(4);
      expect(latest.parsed.rules.find(r => r.title === '工时排序口径')?.body).toContain('按姓名升序');
      expect(latest.parsed.rules.find(r => r.title === '顶部结论与三数字')?.body).toContain('三个数字');
      expect(latest.parsed.rules.find(r => r.title === '缺值灰格标注')?.body).toContain('未获取');
      expect(latest.parsed.rules.find(r => r.title === '深浅版式与展开')?.body).toContain('逐人逐日展开');
      const v1Raw = readOntologyMdVersion(uid, ontologyId, 1);
      expect(v1Raw).toContain('按总工时降序排列');

      // Readable back via cognition_ontology_query with scope and version.
      const [queryTool] = createOntologyTools({ userId: uid });
      const readBack = JSON.parse((await queryTool.execute({ recordId: `md:${ontologyId}` })).content as string);
      expect(readBack).toMatchObject({ id: ontologyId, version: 2, scope: 'personal' });
    } finally {
      setInteractionBroadcast(null);
    }
  });

  it('blocks conversational owner_only, allows Personal BOT cross-space personal creation, collapses single-step confirmation, and humanizes preview/summary text', async () => {
    const uid = `u-ontmd-loop-${randomBytes(4).toString('hex')}`;
    const { activateUser } = await import('../../../../src/main/features/users');
    const { createPersonalAssistantForUser } = await import('../../../../src/main/features/agents');
    const { createSpace } = await import('../../../../src/main/features/spaces');
    const { createConversation } = await import('../../../../src/main/features/chats');
    const { appendJsonlAtomic } = await import('../../../../src/main/storage');
    const { conversationMessageFile } = await import('../../../../src/main/util/project-layout');
    const { listOntologiesMd, readOntologyMd } = await import('../../../../src/main/features/cognition/ontology-md/store');
    const { respondInteraction, setInteractionBroadcast } = await import('../../../../src/main/features/chat_events/interaction-hub');
    const { ontologyMdToolSchema } = await import('../../../../src/main/model/core-agent/ontology-md-tool-input');
    const { createCognitionCreateTools } = await import('../../../../src/main/model/core-agent/cognition-create-tools');
    const { createCognitionEditTools } = await import('../../../../src/main/model/core-agent/cognition-edit-tools');
    const { createOntologyTools } = await import('../../../../src/main/model/core-agent/ontology-tools');
    type OntologyMdLoopHost = import('../../../../src/main/features/cognition/ontology-md/edit-service').OntologyMdLoopHost;

    // Tool schema clearly explains task vs owner_only.
    const schema = ontologyMdToolSchema(true);
    expect(schema.properties.access.description).toContain('task');
    expect(schema.properties.access.description).toContain('owner_only');

    activateUser(uid);
    const bot = await createPersonalAssistantForUser(uid, { name: '个人助手', instructions: 'Test bot.' });
    expect(bot?.agent_id).toBeTruthy();
    const spaceRes = await createSpace(uid, { name: '研发协作空间', extra_agents: [bot!.agent_id] });
    expect(spaceRes.ok).toBe(true);
    const space = spaceRes.ok ? spaceRes.space : null;
    expect(space?.space_id).toBeTruthy();
    const otherSpaceRes = await createSpace(uid, { name: '另一工作空间', extra_agents: [bot!.agent_id] });
    expect(otherSpaceRes.ok).toBe(true);
    const otherSpace = otherSpaceRes.ok ? otherSpaceRes.space : null;

    const botCid = 'conv-pbot-ws';
    await createConversation(uid, {
      conversationId: botCid,
      title: 'Personal BOT Workspace Chat',
      kind: 'normal',
      spaceId: space!.space_id,
      personalBotAgentId: bot!.agent_id,
    });
    const botMsgFile = conversationMessageFile(uid, botCid);

    const plainWsCid = 'conv-plain-ws';
    await createConversation(uid, {
      conversationId: plainWsCid,
      title: 'Non-personal-bot Workspace Chat',
      kind: 'normal',
      spaceId: space!.space_id,
    });
    const plainWsMsgFile = conversationMessageFile(uid, plainWsCid);

    const makeBotHost = async (mid: string, taskText: string, overrides: Partial<OntologyMdLoopHost> = {}): Promise<OntologyMdLoopHost> => {
      await appendJsonlAtomic(botMsgFile, { id: mid, from: 'user', to: [bot!.agent_id], text: taskText, ts: new Date().toISOString() });
      return {
        userId: uid,
        cid: botCid,
        turnId: `turn-${mid}`,
        sourceMessageId: mid,
        sourceMessageFromUser: true,
        taskText,
        allowOwnerOnly: false,
        singleStepConfirmation: true,
        ...overrides,
      };
    };

    const modalDetails: string[] = [];
    let decision: 'allow' | 'deny' = 'allow';
    setInteractionBroadcast((owner, event) => {
      const req = event as { type: string; interactionId: string; detail: string };
      if (owner === uid && req.type === 'chat.interaction.requested') {
        modalDetails.push(req.detail);
        void Promise.resolve(decision).then(d => respondInteraction(req.interactionId, { decision: d }));
      }
    });

    try {
      // 1. allowOwnerOnly: false blocks conversational owner_only creation with a clear hint to use access: "task".
      const ownerOnlyTool = createCognitionCreateTools(await makeBotHost('m-owner-only', '把这些偏好记住'))[0];
      const ownerOnlyRes = await ownerOnlyTool.execute({
        target: 'ontology',
        reason: '尝试保存为仅本人可见',
        ontologyMd: { operation: 'create_ontology', title: '私密偏好', access: 'owner_only' },
      });
      expect(ownerOnlyRes.isError).toBe(true);
      const ownerOnlyPayload = JSON.parse(ownerOnlyRes.content as string);
      expect(ownerOnlyPayload).toMatchObject({ status: 'blocked', code: 'not_authorized' });
      expect(ownerOnlyPayload.reason).toContain('task');
      expect(modalDetails).toHaveLength(0);
      expect(listOntologiesMd(uid)).toHaveLength(0);

      // 2. Cross-space escalation to another workspace or project is strictly blocked.
      const escalateTool = createCognitionCreateTools(await makeBotHost('m-escalate', '把偏好保存到别处'))[0];
      const otherWsRes = await escalateTool.execute({
        target: 'ontology',
        reason: '跨工作空间越权尝试',
        ontologyMd: { operation: 'create_ontology', title: '越权本体', scope: 'workspace', scopeId: otherSpace!.space_id },
      });
      expect(otherWsRes.isError).toBe(true);
      expect(JSON.parse(otherWsRes.content as string)).toMatchObject({ status: 'blocked', code: 'not_authorized' });

      const otherProjRes = await escalateTool.execute({
        target: 'ontology',
        reason: '跨项目越权尝试',
        ontologyMd: { operation: 'create_ontology', title: '越权项目本体', scope: 'project', scopeId: 'proj-forbidden' },
      });
      expect(otherProjRes.isError).toBe(true);
      expect(JSON.parse(otherProjRes.content as string)).toMatchObject({ status: 'blocked', code: 'not_authorized' });

      const personalWithScopeIdRes = await escalateTool.execute({
        target: 'ontology',
        reason: '个人范围夹带 scopeId',
        ontologyMd: { operation: 'create_ontology', title: '非法个人本体', scope: 'personal', scopeId: otherSpace!.space_id },
      });
      expect(personalWithScopeIdRes.isError).toBe(true);
      expect(JSON.parse(personalWithScopeIdRes.content as string)).toMatchObject({ status: 'blocked', code: 'not_authorized' });

      // 3. Non-personal-bot workspace conversation CANNOT create scope: 'personal'.
      await appendJsonlAtomic(plainWsMsgFile, { id: 'm-plain-ws', from: 'user', to: ['commander'], text: '记住个人偏好', ts: new Date().toISOString() });
      const plainHost: OntologyMdLoopHost = {
        userId: uid,
        cid: plainWsCid,
        turnId: 'turn-plain-ws',
        sourceMessageId: 'm-plain-ws',
        sourceMessageFromUser: true,
        taskText: '记住个人偏好',
        allowOwnerOnly: false,
        singleStepConfirmation: true,
      };
      const plainWsTool = createCognitionCreateTools(plainHost)[0];
      const plainPersonalRes = await plainWsTool.execute({
        target: 'ontology',
        reason: '非个人助手跨空间创建个人本体',
        ontologyMd: { operation: 'create_ontology', title: '普通会话个人本体', scope: 'personal' },
      });
      expect(plainPersonalRes.isError).toBe(true);
      expect(JSON.parse(plainPersonalRes.content as string)).toMatchObject({ status: 'blocked', code: 'not_authorized' });
      expect(modalDetails).toHaveLength(0);

      // 4. Single-step confirmation on workspace create: user does NOT name title -> goes straight to single modal with humanized workspace name, no raw IDs.
      decision = 'deny';
      const wsCreateTool = createCognitionCreateTools(await makeBotHost('m-ws-create', '把这些汇报偏好记住'))[0];
      const wsCreateInput = {
        target: 'ontology',
        reason: '保存当前空间汇报偏好',
        ontologyMd: {
          operation: 'create_ontology',
          title: '空间汇报规范',
          description: '当前工作空间汇报输出口径',
          rules: [{ title: '结论先行', body: '汇报开头先放核心结论。' }],
        },
      };
      const deniedWs = await wsCreateTool.execute(wsCreateInput);
      expect(deniedWs.isError).toBe(true);
      expect(JSON.parse(deniedWs.content as string)).toMatchObject({ status: 'blocked', code: 'not_authorized' });
      expect(modalDetails).toHaveLength(1);
      expect(modalDetails[0]).toContain('空间汇报规范');
      expect(modalDetails[0]).toContain('仅当前工作空间「研发协作空间」生效');
      expect(modalDetails[0]).toContain('允许助手读取');
      expect(modalDetails[0]).toContain('结论先行');
      expect(modalDetails[0]).not.toContain(space!.space_id);
      expect(modalDetails[0]).not.toMatch(/\bont-[0-9a-f]+\b/);
      expect(modalDetails[0]).not.toContain('owner_only');
      expect(modalDetails[0]).not.toMatch(/\bworkspace\b/);
      expect(listOntologiesMd(uid)).toHaveLength(0);

      decision = 'allow';
      const createdWs = JSON.parse((await wsCreateTool.execute(wsCreateInput)).content as string);
      expect(createdWs).toMatchObject({ status: 'applied', version: 1, ruleCount: 1 });
      const wsOntId = createdWs.ontologyId as string;
      expect(readOntologyMd(uid, wsOntId)?.parsed.meta).toMatchObject({
        scope: 'workspace',
        scopeId: space!.space_id,
        access: 'task',
      });

      // 5. Personal BOT workspace conversation CAN create scope: 'personal' (access: 'task'), gated by single confirmation showing personal cross-workspace label.
      const personalCreateTool = createCognitionCreateTools(await makeBotHost('m-personal-cross', '把这条通用偏好跨工作空间记住'))[0];
      const createdPersonal = JSON.parse((await personalCreateTool.execute({
        target: 'ontology',
        reason: '保存跨空间通用写作偏好',
        ontologyMd: {
          operation: 'create_ontology',
          title: '跨空间写作偏好',
          scope: 'personal',
          access: 'task',
          rules: [{ title: '简洁白话', body: '所有回复使用简洁白话中文。' }],
        },
      })).content as string);
      expect(createdPersonal).toMatchObject({ status: 'applied', version: 1, ruleCount: 1 });
      const personalDetail = modalDetails[modalDetails.length - 1];
      expect(personalDetail).toContain('跨空间写作偏好');
      expect(personalDetail).toContain('个人通用（跨所有工作空间生效）');
      expect(personalDetail).toContain('允许助手读取');
      expect(personalDetail).not.toContain(space!.space_id);
      const personalOntId = createdPersonal.ontologyId as string;
      const personalDoc = readOntologyMd(uid, personalOntId)!;
      expect(personalDoc.parsed.meta.scope).toBe('personal');
      expect(personalDoc.parsed.meta.scopeId).toBeUndefined();
      expect(personalDoc.parsed.meta.access).toBe('task');

      // Immediately readable in a different workspace via cognition_ontology_query!
      const [otherWsQueryTool] = createOntologyTools({
        userId: uid,
        context: { workspaceId: otherSpace!.space_id, resolvedWorkspaceId: otherSpace!.space_id },
      });
      const crossRead = JSON.parse((await otherWsQueryTool.execute({ recordId: `md:${personalOntId}` })).content as string);
      expect(crossRead).toMatchObject({ id: personalOntId, scope: 'personal', title: '跨空间写作偏好' });

      // 6. Single-step upsert_rule without naming rule/ontology title in taskText -> single modal, humanized heading & applied summary (no raw ID / ONTOLOGY.md).
      const editTool = createCognitionEditTools(await makeBotHost('m-ws-upsert', '把这条补充进去'))[0];
      const upserted = JSON.parse((await editTool.execute({
        reason: '补充风险提示规则',
        ontologyMd: {
          operation: 'upsert_rule',
          ontologyId: wsOntId,
          expectedVersion: 1,
          title: '风险优先标注',
          body: '存在阻塞风险时在摘要第一行标出。',
        },
      })).content as string);
      expect(upserted).toMatchObject({ status: 'applied', ontologyId: wsOntId, version: 2, previousVersion: 1 });
      expect(upserted.summary).toContain('「空间汇报规范」');
      expect(upserted.summary).not.toContain(wsOntId);
      expect(upserted.summary).not.toContain('ONTOLOGY.md');
      const upsertDetail = modalDetails[modalDetails.length - 1];
      expect(upsertDetail).toContain('「空间汇报规范」');
      expect(upsertDetail).toContain('仅当前工作空间「研发协作空间」生效');
      expect(upsertDetail).toContain('允许助手读取');
      expect(upsertDetail).not.toContain(space!.space_id);
      expect(upsertDetail).not.toContain(wsOntId);
    } finally {
      setInteractionBroadcast(null);
    }
  });
});
