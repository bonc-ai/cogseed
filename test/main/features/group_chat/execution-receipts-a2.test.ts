import { beforeEach, afterEach, describe, it, expect, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
const model = vi.hoisted(() => ({ calls: [] as any[], wait: Promise.resolve() }));
vi.mock('../../../../src/main/model/client', () => ({ async *streamChatWithModel(opts: any) {
  model.calls.push(opts); await model.wait; yield { type:'final',text:'continued original task' };
} }));
const uid = 'a2-user'; const cid = 'a2-conversation'; let dir: string; let previous: string | undefined;
let store: any; let receipts: any; let collaboration: any; let sessions: any; let bridge: any;
let run: any; let root: any; let parent: any; let owner: any;
async function mainRows() { const { conversationLayout } = await import('../../../../src/main/util/project-layout'); const file = conversationLayout(uid, cid).messageFile; fs.mkdirSync(path.dirname(file), { recursive: true }); return file; }
async function append(row: any) { fs.appendFileSync(await mainRows(), JSON.stringify(row) + '\n'); }
beforeEach(async () => {
  model.calls.length = 0; model.wait = Promise.resolve();
  previous = process.env.COGSEED_WORKSPACE_ROOT; dir = fs.mkdtempSync(path.join(os.tmpdir(), 'a2-receipts-')); process.env.COGSEED_WORKSPACE_ROOT = dir; vi.resetModules();
  (await import('../../../../src/main/features/users')).activateUser(uid);
  const paths = await import('../../../../src/main/paths');
  for (const id of ['owner','child','external']) {
    const d = paths.agentDir(uid,id); fs.mkdirSync(d,{recursive:true}); fs.writeFileSync(path.join(d,'agent.json'),JSON.stringify({agent_id:id,name:id,workflow:'local fixture',created_at:'t',updated_at:'t',...(id === 'external' ? {runtime:{kind:'p3394-gateway',cli:'codex'}}:{})}));
  }
  await (await import('../../../../src/main/features/chats')).createConversation(uid,{conversationId:cid,personalBotAgentId:'owner'});
  store = await import('../../../../src/main/features/group_chat/run_store');
  collaboration = await import('../../../../src/main/features/group_chat/collaboration');
  sessions = await import('../../../../src/main/model/core-agent/session-store');
  bridge = (await import('../../../../src/main/features/cogseed_backend/group-chat-task-bridge')).groupChatTaskBridge;
  run = await store.createRun({ uid, cid, personalBotOwnerId: 'owner', submittedText: 'original request', memberAgentIds: ['owner', 'child', 'external'], externalAgentIds:['external'], mentionAgentIds: ['owner'], sourceConfigs: { owner: { model: 'frozen-model' } } });
  await append({ id: 'original-source', ts: new Date().toISOString(), from: 'user', to: ['commander'], text: 'original request', run_id: run.run_id });
  root = await bridge.startRun({ userId: uid, conversationId: cid, runId: run.run_id, sourceMessageId: 'original-source' });
  const parentTask = await bridge.startTurn({ userId: uid, conversationId: cid, runId: run.run_id, parentTaskId: root.taskId, turnId: 'original-parent-turn', sourceMessageId: 'original-source', actorId: 'commander', actorKind: 'commander' });
  parent = { toolUseId: 'native-call', toolName: 'dispatch_to', sessionId: 'gconv-a2-conversation', turnId: 1, uiTurnId: 'original-parent-turn', sourceMessageId: 'original-source', actorId: 'commander', runId: run.run_id, rootTaskId: root.taskId, observedTaskId: parentTask.taskId };
  const file = sessions.resolveSessionPath(uid, parent.sessionId); fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, JSON.stringify({ role: 'assistant', turnId: 1, content: [{ type: 'tool_use', id: 'native-call', name: 'dispatch_to', input: {} }, { type: 'tool_use', id: 'external-call', name: 'dispatch_to', input: {} }] })+'\n');
  const prepared = await collaboration.prepareNestedDispatchStep(uid, cid, { objective: 'child job', task: 'child job', actor_id: 'child', source_tool: 'dispatch_to', group_chat_run_id: run.run_id });
  await collaboration.beginWorkflowStepAttempt(uid, cid, prepared.step.id, { actor_id: 'child', actor_kind: 'agent' });
  await collaboration.startPreparedNestedDispatchStep(uid, cid, prepared.step.id);
  await store.recordRunDispatch(uid, cid, run.run_id, 'child', 'child-turn');
  const childTask = await bridge.startTurn({ userId: uid, conversationId: cid, runId: run.run_id, parentTaskId: root.taskId, turnId: 'child-turn', sourceMessageId: 'child-source', actorId: 'child', actorKind: 'agent', workflowStepId: prepared.step.id });
  owner = { uid, cid, actorId: 'child', turnId: 'child-turn', executionId: 'turn-child-turn', runId: run.run_id, rootTaskId: root.taskId, observedTaskId: childTask.taskId, workflowStepId: prepared.step.id, workflowRunId: prepared.step.run_id, workflowAttempt: 1, parentInvocation: parent, sourceMessageId: 'child-source', nested: true, outputDelivery: 'process' };
  receipts = await import('../../../../src/main/features/group_chat/execution-receipts');
});
afterEach(async () => {
  // The bus intentionally survives module reload by UID/CID. Stop this fake
  // runtime before removing its temporary store or resetting the module graph.
  const bus=await import('../../../../src/main/features/group_chat/bus');
  await bus.dropConv(uid,cid);
  sessions?._evictAll(); process.env.COGSEED_WORKSPACE_ROOT = previous;
  fs.rmSync(dir, { recursive: true, force: true });
});
async function terminal() {
  await append({ id: 'child-result', ts: new Date().toISOString(), from: 'child', to: ['user'], text: 'actual child result', run_id: run.run_id, turn_id: 'child-turn', turn_end: true, terminal_status: 'completed' });
  await collaboration.finishNestedDispatchStep(uid, cid, owner.workflowStepId, { result: 'actual child result' });
  await collaboration.finishWorkflowStepAttempt(uid, cid, owner.workflowStepId, { status: 'completed' });
  await bridge.finishTask({ userId: uid, taskId: owner.observedTaskId, status: 'completed', messageId: 'child-result' });
}
describe('A2 durable execution and continuation contracts', () => {
  it.each(['invalid pointer version', 'wrong context', 'switch during read', 'renumbered attempt'])(
    'rejects an inconsistent receipt workflow snapshot with %s before admission', async variant => {
      const storage = await import('../../../../src/main/storage');
      const paths = collaboration.collaborationPaths(uid, cid);
      const active = await storage.readJson(paths.activeFile);
      const workflowFile = paths.runFile(owner.workflowRunId);
      const before = await storage.readJson(store.runFileOf(uid, cid, run.run_id));
      if (variant === 'invalid pointer version') await storage.writeJson(paths.activeFile, { ...active, version: 2 });
      if (variant === 'wrong context') await storage.writeJson(paths.activeFile, { ...active, context_id: 'other-context' });
      if (variant === 'renumbered attempt') {
        const workflow = await storage.readJson(workflowFile);
        workflow.steps[0].attempts[0].attempt = 2;
        await storage.writeJson(workflowFile, workflow);
      }
      const read = storage.readJson;
      const spy = vi.spyOn(storage, 'readJson').mockImplementation(async (...args: Parameters<typeof read>) => {
        const row = await read(...args);
        if (variant === 'switch during read' && args[0] === workflowFile) {
          await storage.writeJson(paths.activeFile, { ...active, run_id: 'other-workflow' });
        }
        return row;
      });
      try {
        await expect(receipts.admitRunExecution(uid, owner, 'native')).rejects.toThrow(
          variant === 'renumbered attempt' ? 'raw workflow latest attempt mismatch' : 'original active workflow changed');
      } finally { spy.mockRestore(); }
      expect(await storage.readJson(store.runFileOf(uid, cid, run.run_id))).toEqual(before);
    },
  );
  it('atomically settles exact owner and counts once across concurrent replay and reload; rejects conflicting proof', async () => {
    await receipts.admitRunExecution(uid, owner, 'native'); await terminal();
    await Promise.all([receipts.settleRunExecution(uid, owner, 'child-result'), receipts.settleRunExecution(uid, owner, 'child-result')]);
    vi.resetModules(); store = await import('../../../../src/main/features/group_chat/run_store');
    expect((await store.readRun(uid, cid, run.run_id)).actors.find((a: any) => a.agent_id === 'child').produced.messages).toBe(1);
    const before = fs.readFileSync(store.runFileOf(uid, cid, run.run_id), 'utf8');
    await expect(receipts.settleRunExecution(uid, { ...owner, workflowAttempt: 2 }, 'child-result')).rejects.toThrow();
    await expect(receipts.settleRunExecution(uid, owner, 'different-result')).rejects.toThrow();
    expect(fs.readFileSync(store.runFileOf(uid, cid, run.run_id), 'utf8')).toBe(before);
  });
  it.each(['wrong-user', 'wrong-cid', 'wrong-run', 'wrong-actor', 'wrong-turn', 'wrong-execution', 'wrong-attempt', 'wrong-retry', 'stopped', 'removed', 'superseded'])('fails closed without contribution for %s', async variant => {
    await receipts.admitRunExecution(uid, owner, 'native'); await terminal();
    const input = structuredClone(owner); let user = uid;
    if (variant === 'wrong-user') user = 'other-user';
    if (variant === 'wrong-cid') input.cid = 'other-cid';
    if (variant === 'wrong-run') input.runId = 'other-run';
    if (variant === 'wrong-actor') input.actorId = 'other-actor';
    if (variant === 'wrong-turn') input.turnId = 'old-turn';
    if (variant === 'wrong-execution') input.executionId = 'old-execution';
    if (variant === 'wrong-attempt') input.workflowAttempt = 2;
    if (variant === 'wrong-retry') input.retryOperationId = 'new-retry';
    if (variant === 'stopped' || variant === 'removed') await store.stopRun(uid, cid, run.run_id, { agentIds: ['child'], terminal: variant });
    if (variant === 'superseded') await store.recordRunDispatch(uid, cid, run.run_id, 'child', 'new-turn');
    await expect(receipts.settleRunExecution(user, input, 'child-result')).rejects.toThrow();
    expect((await store.readRun(uid, cid, run.run_id)).actors.find((a: any) => a.agent_id === 'child').produced?.messages || 0).toBe(0);
  });
  it('null/swallowed or mismatched task/workflow settlement is not terminal proof; background acceptance is never native proof', async () => {
    await receipts.admitRunExecution(uid, owner, 'native');
    await expect(receipts.settleRunExecution(uid, owner, 'child-result')).rejects.toThrow();
    await terminal();
    await expect(receipts.settleRunExecution(uid, owner, 'child-result', { backgroundJobId: 'missing' })).rejects.toThrow();
  });
  it('native complete plus external pending blocks the entire original cluster without opening/healing SDK; canonical replay conflicts fail', async () => {
    await receipts.admitRunExecution(uid, owner, 'native'); await terminal(); await receipts.settleRunExecution(uid, owner, 'child-result');
    const canonical = { content: 'post-policy exact', isError: false };
    await receipts.retainRunParentResult(uid, cid, run.run_id, { invocation: { toolUseId: parent.toolUseId, toolName: parent.toolName, sessionId: parent.sessionId, turnId: parent.turnId }, result: canonical });
    const file = sessions.resolveSessionPath(uid, parent.sessionId); const before = fs.readFileSync(file, 'utf8');
    await expect(receipts.prepareRunContinuation(uid, cid, run.run_id, parent)).rejects.toThrow(/cluster|pending|unproved/i);
    expect(sessions._cacheSize()).toBe(0); expect(fs.readFileSync(file, 'utf8')).toBe(before);
    await expect(receipts.retainRunParentResult(uid, cid, run.run_id, { invocation: { toolUseId: parent.toolUseId, toolName: parent.toolName, sessionId: parent.sessionId, turnId: parent.turnId }, result: { content: 'conflict' } })).rejects.toThrow();
  });
});

async function ready() {
  await receipts.admitRunExecution(uid,owner,'native'); await terminal(); await receipts.settleRunExecution(uid,owner,'child-result');
  const file = sessions.resolveSessionPath(uid,parent.sessionId);
  const row = JSON.parse(fs.readFileSync(file,'utf8')); row.content = row.content.slice(0,1); fs.writeFileSync(file,JSON.stringify(row)+'\n');
  await receipts.retainRunParentResult(uid,cid,run.run_id,{ invocation:{ toolUseId:parent.toolUseId,toolName:parent.toolName,sessionId:parent.sessionId,turnId:parent.turnId }, result:{ content:'EXACT canonical native result',isError:false } });
  return receipts.prepareRunContinuation(uid,cid,run.run_id,parent);
}
describe('A2 existing bus internal FIFO recovery', () => {
  it('repairs a stable internal message before queue crash once, preserves original source/root/configs, and read history does not push', async () => {
    const prepared = await ready(); const claim = prepared.claim;
    const bus = await import('../../../../src/main/features/group_chat/bus');
    bus._setBeforeQueueDispatchForTest(() => { throw new Error('crash before FIFO'); });
    await expect(bus.recoverOwedRunContinuation(uid,cid,run.run_id,claim.id)).rejects.toThrow('crash before FIFO');
    const rows = fs.readFileSync(await mainRows(),'utf8').trim().split('\n').map(l => JSON.parse(l));
    expect(rows.filter(m => m.id === claim.messageId)).toHaveLength(1);
    expect(rows.find(m => m.id === claim.messageId)).toMatchObject({ from:'commander',run_id:run.run_id,to:['commander'],action_request_id:claim.id });
    expect(model.calls).toHaveLength(0);
    const { conversationLayout } = await import('../../../../src/main/util/project-layout');
    fs.rmSync(conversationLayout(uid,cid).visibilityFile('commander'),{force:true});
    bus._setBeforeQueueDispatchForTest(null);
    let release!: () => void; model.wait = new Promise(resolve => { release = resolve; });
    try {
      await bus.recoverOwedRunContinuation(uid,cid,run.run_id,claim.id);
      await vi.waitFor(() => expect(model.calls).toHaveLength(1));
      await bus.recoverOwedRunContinuation(uid,cid,run.run_id,claim.id);
      const { readSlice } = await import('../../../../src/main/features/group_chat/visibility');
      const slice = await readSlice(uid,cid,'commander'); expect(slice.filter(m => m.id === claim.messageId)).toHaveLength(1);
      await store.readRun(uid,cid,run.run_id); await readSlice(uid,cid,'commander');
      expect(model.calls).toHaveLength(1); expect(model.calls[0]).toMatchObject({ sessionId:parent.sessionId,sourceMessageId:'original-source',resumeActiveTurn:true,requiredActiveTurnId:1,retainedToolResults:prepared.retainedToolResults });
      expect((await store.readRun(uid,cid,run.run_id)).execution_ledger.continuations[0]).toMatchObject({ state:'owed',parent,inputSnapshot:run.input_snapshot,audience:['commander'] });
    } finally { release(); await vi.waitFor(() => expect(bus.isQuiescent(uid,cid)).toBe(true)); }
  });
  it.each(['wrong-account','wrong-attempt','stopped'])('does not admit %s owed internal claim', async variant => {
    const { claim } = await ready();
    if (variant === 'wrong-account') (await import('../../../../src/main/features/users')).activateUser('other-account');
    if (variant === 'wrong-attempt') {
      const file = collaboration.collaborationPaths(uid,cid).runFile(owner.workflowRunId);
      const workflow = JSON.parse(fs.readFileSync(file,'utf8')); const step = workflow.steps.find((s: any) => s.id === owner.workflowStepId);
      step.attempts.push({ ...step.attempts.at(-1),attempt:2,status:'running' }); step.status = 'running'; fs.writeFileSync(file,JSON.stringify(workflow));
    }
    if (variant === 'stopped') await store.stopRun(uid,cid,run.run_id);
    const bus = await import('../../../../src/main/features/group_chat/bus');
    await expect(bus.recoverOwedRunContinuation(uid,cid,run.run_id,claim.id)).rejects.toThrow();
    expect(model.calls).toHaveLength(0);
  });
  it('settlement-before-ACK remains durable; a settled continuation never queues again', async () => {
    const { claim } = await ready();
    const task = await bridge.startTurn({ userId:uid,conversationId:cid,runId:run.run_id,parentTaskId:root.taskId,turnId:claim.dispatchTurnId,sourceMessageId:'original-source',actorId:'commander',actorKind:'commander' });
    await append({ id:'parent-final',ts:new Date().toISOString(),from:'commander',to:['user'],text:'actual final',run_id:run.run_id,turn_id:claim.dispatchTurnId,turn_end:true,terminal_status:'completed' });
    await expect(receipts.settleRunContinuation(uid,cid,run.run_id,claim.id,task.taskId,'parent-final')).rejects.toThrow();
    await bridge.finishTask({ userId:uid,taskId:task.taskId,status:'completed',messageId:'parent-final' });
    await receipts.settleRunContinuation(uid,cid,run.run_id,claim.id,task.taskId,'parent-final');
    await receipts.settleRunContinuation(uid,cid,run.run_id,claim.id,task.taskId,'parent-final');
    const bus = await import('../../../../src/main/features/group_chat/bus');
    expect(await bus.recoverOwedRunContinuation(uid,cid,run.run_id,claim.id)).toBe('settled'); expect(model.calls).toHaveLength(0);
  });
});

async function externalOwner() {
  const step = await collaboration.prepareNestedDispatchStep(uid,cid,{objective:'external child',task:'external child',actor_id:'external',source_tool:'dispatch_to',group_chat_run_id:run.run_id});
  await collaboration.beginWorkflowStepAttempt(uid,cid,step.step.id,{actor_id:'external',actor_kind:'agent'});
  await collaboration.startPreparedNestedDispatchStep(uid,cid,step.step.id);
  await store.recordRunDispatch(uid,cid,run.run_id,'external','external-child-turn');
  const task = await bridge.startTurn({userId:uid,conversationId:cid,runId:run.run_id,parentTaskId:root.taskId,turnId:'external-child-turn',sourceMessageId:'external-child-source',actorId:'external',actorKind:'agent',workflowStepId:step.step.id});
  return {...owner,actorId:'external',turnId:'external-child-turn',executionId:'turn-external-child-turn',sourceMessageId:'external-child-source',workflowStepId:step.step.id,workflowRunId:step.step.run_id,observedTaskId:task.taskId,parentInvocation:{...parent,toolUseId:'external-call'}};
}
describe('A2 parallel cluster and durability failures', () => {
  it('retains the complete native/external cluster before strict initial reconciliation, with one original continuation and no execution replay', async () => {
    const external = await externalOwner();
    await receipts.admitRunExecution(uid,owner,'native'); await receipts.admitRunExecution(uid,external,'external');
    await terminal(); await receipts.settleRunExecution(uid,owner,'child-result');
    const retain = (o:any,content:string) => receipts.retainRunParentResult(uid,cid,run.run_id,{invocation:{toolUseId:o.parentInvocation.toolUseId,toolName:'dispatch_to',sessionId:parent.sessionId,turnId:1},result:{content,isError:false}});
    await retain(owner,'exact native post-policy');
    const file = sessions.resolveSessionPath(uid,parent.sessionId); const raw = fs.readFileSync(file,'utf8');
    await expect(receipts.prepareRunContinuation(uid,cid,run.run_id,parent)).rejects.toThrow(/pending/);
    expect(fs.readFileSync(file,'utf8')).toBe(raw); expect(sessions._cacheSize()).toBe(0);
    // Phase-1 legacy completion alone is explicitly insufficient.
    await append({id:'external-result',ts:new Date().toISOString(),from:'external',to:['user'],text:'terminal external reply',run_id:run.run_id,turn_id:external.turnId,turn_end:true,terminal_status:'completed'});
    await collaboration.finishNestedDispatchStep(uid,cid,external.workflowStepId,{result:'terminal external reply'});
    await collaboration.finishWorkflowStepAttempt(uid,cid,external.workflowStepId,{status:'completed'});
    await bridge.finishTask({userId:uid,taskId:external.observedTaskId,status:'completed',messageId:'external-result'});
    await expect(receipts.settleRunExecution(uid,external,'external-result')).rejects.toThrow(/external terminal/);
    const jobs = await import('../../../../src/main/features/p3394_bridge/background-job-store'); const now = new Date().toISOString();
    jobs.putBackgroundJob(uid,{job_id:'bg-a2-external',peer:'local-fixture-peer',reply_endpoint:'http://127.0.0.1/fixture-unused',reply_token:'fixture-token-unused',deadline:new Date(Date.now()+100000).toISOString(),state:'finished',accepted_at:now,updated_at:now,session_id:'fixture-peer-session',conversation_id:cid,hostBinding:external,result:{phase:'finished',job_id:'bg-a2-external',outcome:'completed',summary:'terminal external reply'}});
    await receipts.settleRunExecution(uid,external,'external-result',{backgroundJobId:'bg-a2-external'});
    await expect(receipts.prepareRunContinuation(uid,cid,run.run_id,parent)).rejects.toThrow(/pending|cluster/);
    await retain(external,'exact external post-policy');
    const prepared = await receipts.prepareRunContinuation(uid,cid,run.run_id,parent);
    expect(prepared.retainedToolResults.map((r:any) => r.result.content)).toEqual(['exact native post-policy','exact external post-policy']);
    expect((await receipts.prepareRunContinuation(uid,cid,run.run_id,external.parentInvocation)).claim.id).toBe(prepared.claim.id);
    const reconciled = await sessions.getSession(parent.sessionId,{userId:uid,retainedToolResults:prepared.retainedToolResults});
    expect(reconciled.getRetainedToolResultReconciliationReceipt()).toMatchObject({applied:2,alreadyPresent:0});
    expect(fs.readFileSync(file,'utf8')).not.toContain('[interrupted:');
    expect((await store.readRun(uid,cid,run.run_id)).execution_ledger.continuations).toHaveLength(1);
    expect(model.calls).toHaveLength(0);
  });
  it('parent canonical/claim persistence failures surface and cannot be mistaken for a receipt', async () => {
    const storage = await import('../../../../src/main/storage');
    await receipts.admitRunExecution(uid,owner,'native'); await terminal();
    const before = fs.readFileSync(store.runFileOf(uid,cid,run.run_id),'utf8');
    const write = vi.spyOn(storage,'writeJson').mockRejectedValueOnce(new Error('receipt write failed'));
    try { await expect(receipts.settleRunExecution(uid,owner,'child-result')).rejects.toThrow(/persistence/); }
    finally { write.mockRestore(); }
    expect(fs.readFileSync(store.runFileOf(uid,cid,run.run_id),'utf8')).toBe(before);
    expect((await store.readRun(uid,cid,run.run_id)).execution_ledger.executions[0].settlement).toBeUndefined();
  });
  it('retains exact unknown diagnosis without contribution or an automatic continuation', async () => {
    await receipts.admitRunExecution(uid,owner,'native');
    await store.recordRunActorTerminal(uid,cid,run.run_id,'child',{terminal:'failed',reason:'p3394_execution_uncertain',executionTurnId:owner.turnId});
    const actors = (await store.readRun(uid,cid,run.run_id)).actors;
    const canonical = {content:'SDK normalized unknown',isError:true,execution:{outcome:'unknown',reasonCode:'connector_dispatch_unconfirmed'}};
    await receipts.retainRunParentResult(uid,cid,run.run_id,{invocation:{toolUseId:parent.toolUseId,toolName:parent.toolName,sessionId:parent.sessionId,turnId:parent.turnId},result:canonical});
    const persisted = await store.readRun(uid,cid,run.run_id);
    expect(persisted.execution_ledger.parentResults[0].result).toEqual(canonical); expect(persisted.actors).toEqual(actors);
    await expect(receipts.prepareRunContinuation(uid,cid,run.run_id,parent)).rejects.toThrow();
    expect((await store.readRun(uid,cid,run.run_id)).execution_ledger.continuations).toEqual([]);
  });
});


describe('A2 capture ownership fences', () => {
  it.each(['missing-call','ambiguous-call','wrong-turn','wrong-account','new-attempt'])('never claims %s canonical evidence', async variant => {
    await receipts.admitRunExecution(uid,owner,'native');
    const file = sessions.resolveSessionPath(uid,parent.sessionId);
    if (variant === 'missing-call') fs.writeFileSync(file,JSON.stringify({role:'assistant',turnId:1,content:[]})+'\n');
    if (variant === 'ambiguous-call') { const row=JSON.parse(fs.readFileSync(file,'utf8')); row.content.push(row.content[0]); fs.writeFileSync(file,JSON.stringify(row)+'\n'); }
    if (variant === 'wrong-turn') { const row=JSON.parse(fs.readFileSync(file,'utf8')); row.turnId=2; fs.writeFileSync(file,JSON.stringify(row)+'\n'); }
    if (variant === 'wrong-account') (await import('../../../../src/main/features/users')).activateUser('other-account');
    if (variant === 'new-attempt') {
      const f=collaboration.collaborationPaths(uid,cid).runFile(owner.workflowRunId); const row=JSON.parse(fs.readFileSync(f,'utf8'));
      row.steps[0].attempts.push({...row.steps[0].attempts[0],attempt:2}); fs.writeFileSync(f,JSON.stringify(row));
    }
    const raw = fs.readFileSync(file,'utf8');
    await expect(receipts.retainRunParentResult(uid,cid,run.run_id,{invocation:{toolUseId:parent.toolUseId,toolName:parent.toolName,sessionId:parent.sessionId,turnId:parent.turnId},result:{content:'unproved'}})).rejects.toThrow();
    expect(fs.readFileSync(file,'utf8')).toBe(raw);
    expect((await store.readRun(uid,cid,run.run_id)).execution_ledger.parentResults).toEqual([]);
  });
});

describe('A2 final receipt boundaries', () => {
  it('preserves failures from canonical/claim writes, leaving no false durable receipt', async () => {
    await receipts.admitRunExecution(uid,owner,'native'); await terminal(); await receipts.settleRunExecution(uid,owner,'child-result');
    const file=sessions.resolveSessionPath(uid,parent.sessionId); const row=JSON.parse(fs.readFileSync(file,'utf8')); row.content=row.content.slice(0,1); fs.writeFileSync(file,JSON.stringify(row)+'\n');
    const canonical={invocation:{toolUseId:parent.toolUseId,toolName:parent.toolName,sessionId:parent.sessionId,turnId:1},result:{content:'exact canonical'}};
    const storage=await import('../../../../src/main/storage');
    let write=vi.spyOn(storage,'writeJson').mockRejectedValueOnce(new Error('canonical write failure'));
    try { await expect(receipts.retainRunParentResult(uid,cid,run.run_id,canonical)).rejects.toThrow(/persistence/); } finally { write.mockRestore(); }
    expect((await store.readRun(uid,cid,run.run_id)).execution_ledger.parentResults).toEqual([]);
    await receipts.retainRunParentResult(uid,cid,run.run_id,canonical);
    write=vi.spyOn(storage,'writeJson').mockRejectedValueOnce(new Error('claim write failure'));
    try { await expect(receipts.prepareRunContinuation(uid,cid,run.run_id,parent)).rejects.toThrow(/persistence/); } finally { write.mockRestore(); }
    expect((await store.readRun(uid,cid,run.run_id)).execution_ledger.continuations).toEqual([]);
  });
  it('settles a silent coordinator only from its actual native owner final handoff receipt', async () => {
    const {claim}=await ready();
    const coordinator=await bridge.startTurn({userId:uid,conversationId:cid,runId:run.run_id,parentTaskId:root.taskId,turnId:claim.dispatchTurnId,sourceMessageId:'original-source',actorId:'commander',actorKind:'commander'});
    const step=await collaboration.prepareNestedDispatchStep(uid,cid,{objective:'owner final',task:'owner final',actor_id:'owner',source_tool:'hand_off_to',group_chat_run_id:run.run_id});
    await collaboration.beginWorkflowStepAttempt(uid,cid,step.step.id,{actor_id:'owner',actor_kind:'agent'}); await collaboration.startPreparedNestedDispatchStep(uid,cid,step.step.id);
    await store.recordRunDispatch(uid,cid,run.run_id,'owner','final-owner-turn');
    const child=await bridge.startTurn({userId:uid,conversationId:cid,runId:run.run_id,parentTaskId:root.taskId,turnId:'final-owner-turn',sourceMessageId:'final-owner-source',actorId:'owner',actorKind:'agent',workflowStepId:step.step.id});
    const finalParent={...parent,toolUseId:'final-owner-call',toolName:'hand_off_to',uiTurnId:claim.dispatchTurnId,observedTaskId:coordinator.taskId};
    fs.appendFileSync(sessions.resolveSessionPath(uid,parent.sessionId),JSON.stringify({role:'assistant',turnId:1,content:[{type:'tool_use',id:finalParent.toolUseId,name:'hand_off_to',input:{}}]})+'\n');
    const finalOwner={...owner,actorId:'owner',turnId:'final-owner-turn',executionId:'turn-final-owner-turn',sourceMessageId:'final-owner-source',observedTaskId:child.taskId,workflowStepId:step.step.id,workflowRunId:step.step.run_id,parentInvocation:finalParent,outputDelivery:'final'};
    await receipts.admitRunExecution(uid,finalOwner,'native');
    await append({id:'owner-final',ts:new Date().toISOString(),from:'owner',to:['user'],text:'actual owner final',run_id:run.run_id,turn_id:'final-owner-turn',turn_end:true});
    await collaboration.finishNestedDispatchStep(uid,cid,step.step.id,{result:'actual owner final'}); await collaboration.finishWorkflowStepAttempt(uid,cid,step.step.id,{status:'completed'});
    await bridge.finishTask({userId:uid,taskId:child.taskId,status:'completed',messageId:'owner-final'}); await receipts.settleRunExecution(uid,finalOwner,'owner-final');
    await bridge.finishTask({userId:uid,taskId:coordinator.taskId,status:'completed'});
    await expect(receipts.settleRunContinuation(uid,cid,run.run_id,claim.id,coordinator.taskId)).rejects.toThrow();
    await store.recordPersonalBotFinalDelivery(uid,cid,run.run_id,'owner',step.step.id);
    await receipts.settleRunContinuation(uid,cid,run.run_id,claim.id,coordinator.taskId);
    expect((await store.readRun(uid,cid,run.run_id)).execution_ledger.continuations[0]).toMatchObject({state:'settled',receipt:{taskId:coordinator.taskId,messageId:'owner-final'}});
    const bus=await import('../../../../src/main/features/group_chat/bus');
    expect(await bus.recoverOwedRunContinuation(uid,cid,run.run_id,claim.id)).toBe('settled'); expect(model.calls).toHaveLength(0);
  });
});

describe('A2 queued internal FIFO identity', () => {
  it('keeps one owed continuation queued behind an unrelated native turn across duplicate admission', async () => {
    const {claim}=await ready(); const bus=await import('../../../../src/main/features/group_chat/bus');
    const state=await import('../../../../src/main/features/group_chat/state');
    await state.ensureAgentMember(uid,cid,'child','child');
    let release!:()=>void; model.wait=new Promise(resolve => { release=resolve; });
    try {
      expect(await (await import('../../../../src/main/features/agents')).getAgentForChatDispatch(uid,'child')).not.toBeNull();
      await bus.enqueue({uid,cid,fromActorId:'commander',forceTo:['child'],text:'unrelated native turn already in the existing FIFO'});
      await vi.waitFor(() => expect(model.calls).toHaveLength(1));
      expect(await bus.recoverOwedRunContinuation(uid,cid,run.run_id,claim.id)).toBe('admitted');
      expect(await bus.recoverOwedRunContinuation(uid,cid,run.run_id,claim.id)).toBe('active');
      expect(model.calls).toHaveLength(1);
      const rows=fs.readFileSync(await mainRows(),'utf8').trim().split('\n').map(l => JSON.parse(l));
      expect(rows.filter(m => m.id === claim.messageId)).toHaveLength(1);
    } finally { release(); await vi.waitFor(() => expect(bus.isQuiescent(uid,cid)).toBe(true)); }
    expect(model.calls.filter(o => o.sessionId === parent.sessionId)).toHaveLength(1);
  });
});


// Actual gateway ownership and phase-1/phase-2 classification run against
// the policy-backed SDK and outbound Hub in passive-real-bus-h2.test.ts.
async function revokeCurrentAccess(kind:string) {
  const agents=await import('../../../../src/main/features/agents'); const chats=await import('../../../../src/main/features/chats');
  if (kind === 'owner-disabled') agents.setAgentEnabledForUser(uid,'owner',false);
  if (kind === 'owner-nonnative') {
    const paths=await import('../../../../src/main/paths'); const file=path.join(paths.agentDir(uid,'owner'),'agent.json');
    const spec=JSON.parse(fs.readFileSync(file,'utf8')); spec.runtime={kind:'p3394-gateway',cli:'codex'}; fs.writeFileSync(file,JSON.stringify(spec));
    agents.invalidateAgentListCacheForUser(uid);
    expect((await agents.getAgentRuntimeSpecForUser(uid,'owner'))?.runtime?.kind).toBe('p3394-gateway');
  }
  if (kind === 'owner-retired') { const paths=await import('../../../../src/main/paths'); fs.rmSync(paths.agentDir(uid,'owner'),{recursive:true,force:true}); }
  if (kind === 'owner-rebound') await chats.updateConversation(uid,cid,{personal_bot_agent_id:'child'});
  if (kind.startsWith('space-')) {
    const spaces=await import('../../../../src/main/features/spaces');
    const created=await spaces.createSpace(uid,{name:'receipt authorization',extra_agents:['owner','child']}); if (!created.ok) throw new Error('space fixture failed');
    await chats.updateConversation(uid,cid,{space_id:created.space.space_id});
    await spaces.removeSpaceResource(uid,created.space.space_id,'agent',kind === 'space-owner-revoked' ? 'owner':'child');
  }
}
describe('A2 SPEC current owner and space authorization', () => {
  it.each(['owner-disabled','owner-nonnative','owner-retired','owner-rebound','space-owner-revoked','space-child-revoked'])('rejects authoritative settlement after %s without contributions or claim', async kind => {
    await receipts.admitRunExecution(uid,owner,'native'); await terminal();
    const before=(await store.readRun(uid,cid,run.run_id)).actors;
    await revokeCurrentAccess(kind);
    await expect(receipts.settleRunExecution(uid,owner,'child-result')).rejects.toThrow();
    const after=await store.readRun(uid,cid,run.run_id); expect(after.actors).toEqual(before);
    expect(after.execution_ledger.executions[0].settlement).toBeUndefined(); expect(after.execution_ledger.continuations).toEqual([]);
  });
  it('preserves ordinary groups without an owner marker despite a changed personal binding', async () => {
    const raw=JSON.parse(fs.readFileSync(store.runFileOf(uid,cid,run.run_id),'utf8')); delete raw.input_snapshot.personal_bot_owner_id; fs.writeFileSync(store.runFileOf(uid,cid,run.run_id),JSON.stringify(raw));
    await receipts.admitRunExecution(uid,owner,'native'); await terminal(); await revokeCurrentAccess('owner-disabled');
    await receipts.settleRunExecution(uid,owner,'child-result'); await receipts.settleRunExecution(uid,owner,'child-result');
    expect((await store.readRun(uid,cid,run.run_id)).actors.find((a:any) => a.agent_id === 'child').produced.messages).toBe(1);
  });
});

describe('A2 SPEC authorization timing and diagnostic compatibility', () => {
  it('rechecks current owner after awaited proof and before atomic settlement, leaving no contribution on revocation', async () => {
    await receipts.admitRunExecution(uid,owner,'native'); await terminal();
    const personal=await import('../../../../src/main/features/personal_bot'); const original=personal.getPersonalBotBinding; let calls=0;
    const before=fs.readFileSync(store.runFileOf(uid,cid,run.run_id),'utf8');
    const binding=vi.spyOn(personal,'getPersonalBotBinding').mockImplementation(async (...args:Parameters<typeof original>) => {
      if (++calls === 2) (await import('../../../../src/main/features/agents')).setAgentEnabledForUser(uid,'owner',false);
      return original(...args);
    });
    try { await expect(receipts.settleRunExecution(uid,owner,'child-result')).rejects.toThrow(); }
    finally { binding.mockRestore(); }
    expect(calls).toBeGreaterThanOrEqual(2); expect(fs.readFileSync(store.runFileOf(uid,cid,run.run_id),'utf8')).toBe(before);
  });
  it('still retains exact unknown metadata after owner revocation while refusing authoritative continuation', async () => {
    await receipts.admitRunExecution(uid,owner,'native');
    await store.recordRunActorTerminal(uid,cid,run.run_id,'child',{terminal:'failed',reason:'p3394_execution_uncertain',executionTurnId:owner.turnId});
    await revokeCurrentAccess('owner-disabled');
    const before=(await store.readRun(uid,cid,run.run_id)).actors;
    const result={content:'SDK normalized unknown',isError:true,execution:{outcome:'unknown',reasonCode:'connector_dispatch_unconfirmed'}};
    await receipts.retainRunParentResult(uid,cid,run.run_id,{invocation:{toolUseId:parent.toolUseId,toolName:parent.toolName,sessionId:parent.sessionId,turnId:parent.turnId},result});
    const after=await store.readRun(uid,cid,run.run_id); expect(after.actors).toEqual(before); expect(after.execution_ledger.parentResults[0].result).toEqual(result);
    await expect(receipts.prepareRunContinuation(uid,cid,run.run_id,parent)).rejects.toThrow();
    expect((await store.readRun(uid,cid,run.run_id)).execution_ledger.continuations).toEqual([]);
  });
});


describe('A2 SPEC unowned canonical no-op', () => {
  it('does not initialize a ledger or fail readback for a real persisted call with no admitted owned execution', async () => {
    const file=store.runFileOf(uid,cid,run.run_id); const before=fs.readFileSync(file,'utf8');
    await receipts.retainRunParentResult(uid,cid,run.run_id,{invocation:{toolUseId:parent.toolUseId,toolName:parent.toolName,sessionId:parent.sessionId,turnId:parent.turnId},result:{content:'unowned result'}});
    expect(fs.readFileSync(file,'utf8')).toBe(before); expect((await store.readRun(uid,cid,run.run_id)).execution_ledger).toBeUndefined();
  });
});

// Durable proof must use exact IDs across the whole stream, independently of
// the bounded UI history window. No model, transport or recovery activation.
async function appendQualityHistory(count = 225) {
  fs.appendFileSync(await mainRows(), Array.from({length:count},(_,i) => JSON.stringify({
    id:`quality-history-${i}`,from:'user',to:['commander'],text:'unrelated durable history',run_id:run.run_id,
  })).join('\n')+'\n');
}
describe('A2 QUALITY full durable message evidence', () => {
  it('admits and settles exact original source/result IDs outside the last 200 rows without recounting', async () => {
    await appendQualityHistory();
    await receipts.admitRunExecution(uid,owner,'native'); await terminal();
    await appendQualityHistory();
    await receipts.settleRunExecution(uid,owner,'child-result');
    await receipts.settleRunExecution(uid,owner,'child-result');
    const saved=await store.readRun(uid,cid,run.run_id);
    expect(saved.execution_ledger.executions[0].settlement.messageId).toBe('child-result');
    expect(saved.actors.find((a:any) => a.agent_id === 'child').produced.messages).toBe(1);
    expect(model.calls).toHaveLength(0);
  });
  it('replays an already settled continuation after its final message leaves the last 200 rows', async () => {
    const {claim}=await ready();
    const task=await bridge.startTurn({userId:uid,conversationId:cid,runId:run.run_id,parentTaskId:root.taskId,turnId:claim.dispatchTurnId,sourceMessageId:'original-source',actorId:'commander',actorKind:'commander'});
    await append({id:'quality-parent-final',from:'commander',to:['user'],text:'actual durable final',run_id:run.run_id,turn_id:claim.dispatchTurnId,turn_end:true,terminal_status:'completed'});
    await bridge.finishTask({userId:uid,taskId:task.taskId,status:'completed',messageId:'quality-parent-final'});
    await receipts.settleRunContinuation(uid,cid,run.run_id,claim.id,task.taskId,'quality-parent-final');
    await appendQualityHistory();
    const before=fs.readFileSync(store.runFileOf(uid,cid,run.run_id),'utf8');
    await receipts.settleRunContinuation(uid,cid,run.run_id,claim.id,task.taskId,'quality-parent-final');
    expect(fs.readFileSync(store.runFileOf(uid,cid,run.run_id),'utf8')).toBe(before);
    expect((await store.readRun(uid,cid,run.run_id)).execution_ledger.continuations[0]).toMatchObject({state:'settled',receipt:{taskId:task.taskId,messageId:'quality-parent-final'}});
    expect(model.calls).toHaveLength(0);
  });
  it('rejects duplicate source IDs even when one duplicate lies outside the last 200 rows', async () => {
    await appendQualityHistory();
    await append({id:'original-source',from:'user',to:['commander'],text:'duplicate identity',run_id:run.run_id});
    const before=fs.readFileSync(store.runFileOf(uid,cid,run.run_id),'utf8');
    await expect(receipts.admitRunExecution(uid,owner,'native')).rejects.toThrow(/source/);
    expect(fs.readFileSync(store.runFileOf(uid,cid,run.run_id),'utf8')).toBe(before);
  });
});
async function qualityNativeSibling() {
  const step=await collaboration.prepareNestedDispatchStep(uid,cid,{objective:'distinct native sibling',task:'distinct native sibling',actor_id:'owner',source_tool:'dispatch_to',group_chat_run_id:run.run_id});
  await collaboration.beginWorkflowStepAttempt(uid,cid,step.step.id,{actor_id:'owner',actor_kind:'agent'});
  await collaboration.startPreparedNestedDispatchStep(uid,cid,step.step.id);
  await store.recordRunDispatch(uid,cid,run.run_id,'owner','quality-sibling-turn');
  const task=await bridge.startTurn({userId:uid,conversationId:cid,runId:run.run_id,parentTaskId:root.taskId,turnId:'quality-sibling-turn',sourceMessageId:'quality-sibling-source',actorId:'owner',actorKind:'agent',workflowStepId:step.step.id});
  return {...owner,actorId:'owner',turnId:'quality-sibling-turn',executionId:'turn-quality-sibling-turn',sourceMessageId:'quality-sibling-source',workflowStepId:step.step.id,workflowRunId:step.step.run_id,observedTaskId:task.taskId,parentInvocation:{...parent,toolUseId:'external-call'}};
}
describe('A2 QUALITY distinct-owner readback interleaving', () => {
  it.each(['admission','settlement','canonical capture'])('keeps successful %s when a distinct owner persists immediately after the first lock release', async mode => {
    const sibling=await qualityNativeSibling();
    const retain=(o:any,text:string) => receipts.retainRunParentResult(uid,cid,run.run_id,{invocation:{toolUseId:o.parentInvocation.toolUseId,toolName:'dispatch_to',sessionId:parent.sessionId,turnId:parent.turnId},result:{content:text,isError:false}});
    if (mode !== 'admission') {
      await receipts.admitRunExecution(uid,owner,'native'); await receipts.admitRunExecution(uid,sibling,'native');
    }
    if (mode === 'settlement') {
      await terminal();
      await append({id:'quality-sibling-final',from:'owner',to:['user'],text:'actual sibling final',run_id:run.run_id,turn_id:sibling.turnId,turn_end:true,terminal_status:'completed'});
      await collaboration.finishNestedDispatchStep(uid,cid,sibling.workflowStepId,{result:'actual sibling final'});
      await collaboration.finishWorkflowStepAttempt(uid,cid,sibling.workflowStepId,{status:'completed'});
      await bridge.finishTask({userId:uid,taskId:sibling.observedTaskId,status:'completed',messageId:'quality-sibling-final'});
    }
    const first=() => mode === 'admission' ? receipts.admitRunExecution(uid,owner,'native') : mode === 'settlement' ? receipts.settleRunExecution(uid,owner,'child-result') : retain(owner,'exact first canonical');
    const second=() => mode === 'admission' ? receipts.admitRunExecution(uid,sibling,'native') : mode === 'settlement' ? receipts.settleRunExecution(uid,sibling,'quality-sibling-final') : retain(sibling,'exact sibling canonical');
    const original=store.updateRun; let interleaved=false;
    // Deterministic boundary: real first write/lock finishes; real distinct
    // second operation persists before the first caller receives its snapshot.
    const update=vi.spyOn(store,'updateRun').mockImplementation(async (...args:Parameters<typeof original>) => {
      const result=await original(...args);
      if (!interleaved) { interleaved=true; await second(); }
      return result;
    });
    try { await expect(first()).resolves.toBeUndefined(); } finally { update.mockRestore(); }
    expect(interleaved).toBe(true);
    const saved=await store.readRun(uid,cid,run.run_id);
    expect(saved.execution_ledger.executions.map((e:any) => e.owner.executionId)).toEqual([owner.executionId,sibling.executionId]);
    if (mode === 'settlement') {
      expect(saved.execution_ledger.executions.every((e:any) => e.settlement?.terminal === 'done')).toBe(true);
      expect(saved.actors.filter((a:any) => ['child','owner'].includes(a.agent_id)).map((a:any) => a.produced.messages)).toEqual([1,1]);
    }
    if (mode === 'canonical capture') expect(saved.execution_ledger.parentResults.map((r:any) => r.result.content)).toEqual(['exact first canonical','exact sibling canonical']);
    expect(model.calls).toHaveLength(0);
  });
});

describe('A2 QUALITY strict readback failures', () => {
  it.each(['settlement write','admission no-op'])('surfaces actual snapshot mismatch for %s instead of claiming a receipt', async mode => {
    await receipts.admitRunExecution(uid,owner,'native');
    if (mode === 'settlement write') await terminal();
    const storage=await import('../../../../src/main/storage'); const original=storage.readJson;
    const file=store.runFileOf(uid,cid,run.run_id); let reads=0;
    const read=vi.spyOn(storage,'readJson').mockImplementation(async (...args:Parameters<typeof original>) => {
      const row=await original(...args);
      if (args[0] === file && ++reads === 2 && row) {
        const corrupted=structuredClone(row) as any;
        corrupted.actors.find((a:any) => a.agent_id === 'child').produced={messages:999,artifacts:[]};
        return corrupted;
      }
      return row;
    });
    try {
      const operation=mode === 'settlement write' ? receipts.settleRunExecution(uid,owner,'child-result') : receipts.admitRunExecution(uid,owner,'native');
      await expect(operation).rejects.toThrow('execution ledger readback conflict');
      expect(reads).toBe(2);
    } finally { read.mockRestore(); }
    expect((await store.readRun(uid,cid,run.run_id)).actors.find((a:any) => a.agent_id === 'child').produced?.messages || 0).toBe(mode === 'settlement write' ? 1:0);
    expect(model.calls).toHaveLength(0);
  });
});

describe('A2 QUALITY account return boundary', () => {
  it('fails closed if the account switches after locked readback before returning the receipt', async () => {
    const original=store.updateRun;
    const update=vi.spyOn(store,'updateRun').mockImplementation(async (...args:Parameters<typeof original>) => {
      const result=await original(...args);
      (await import('../../../../src/main/features/users')).activateUser('other-account');
      return result;
    });
    try { await expect(receipts.admitRunExecution(uid,owner,'native')).rejects.toThrow(/account/i); }
    finally { update.mockRestore(); }
    expect((await store.readRun(uid,cid,run.run_id)).execution_ledger.executions[0].owner).toEqual(owner);
    expect(model.calls).toHaveLength(0);
  });
});
