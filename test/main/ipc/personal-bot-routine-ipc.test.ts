import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import * as vm from 'node:vm';
import { drainMainRuntimeForTest } from '../../helpers/drain-main-runtime';

vi.mock('../../../src/main/logger', () => ({
  createLogger: () => ({ debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }),
}));

const native = vi.hoisted(() => ({ calls: [] as string[], controllers: [] as Array<{shutdown(): Promise<void>}> }));
vi.mock('../../../src/main/model/client', () => ({
  async *streamChatWithModel() { throw new Error('A4 forbids model calls'); },
  async chatWithModel() { throw new Error('A4 forbids model calls'); },
  abortActiveSessionsForConversation: () => 0, hasActiveSession: () => false,
}));
let tmpDir: string;
let prevWs: string | undefined;
const TEST_UID = 'u1';
const ROUTINE = 'at_ab0000aa';

beforeEach(async () => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cogseed-pb-ipc-'));
  prevWs = process.env.COGSEED_WORKSPACE_ROOT;
  process.env.COGSEED_WORKSPACE_ROOT = tmpDir;
  vi.resetModules();
  native.calls = []; native.controllers = [];
  vi.doMock('../../../src/main/features/cogseed_backend/runtime-controller', async importOriginal => {
    const actual = await importOriginal<typeof import('../../../src/main/features/cogseed_backend/runtime-controller')>();
    const runtime: import('../../../src/main/features/cogseed_runtime').CogSeedAgentRuntimeFacade = {
      async *run(_uid, input) {
        native.calls.push(input.request_id!);
        yield {type:'result',request_id:input.request_id,runtime_session_id:input.runtime_session_id,status:'completed',text:'A4 inert transport receipt.'};
      }, async shutdown() {},
    };
    const controller = actual.createCogSeedRuntimeController({runtime,runtimeHealthWatchdog:false});
    native.controllers.push(controller); return {...actual,cogseedRuntimeController:controller};
  });
  const users = await import('../../../src/main/features/users');
  users.activateUser(TEST_UID);
});

afterEach(async () => {
  await Promise.all(native.controllers.map(c => c.shutdown()));
  const bus = await import('../../../src/main/features/group_chat/bus');
  for (const c of await (await import('../../../src/main/features/chats')).listConversations(TEST_UID)) await bus.dropConv(TEST_UID,c.conversation_id);
  vi.doUnmock('../../../src/main/features/cogseed_backend/runtime-controller');
  vi.restoreAllMocks();
  await drainMainRuntimeForTest();
  process.env.COGSEED_WORKSPACE_ROOT = prevWs;
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

async function loadHandlers() {
  const { invokeHandlers } = await import('../../../src/main/ipc/personal-bot');
  const ctx = { userId: TEST_UID } as any;
  return { invokeHandlers, ctx };
}

describe('personal_bot IPC — routine ledger', () => {
  it('rejects malformed background approval before invoking task mutation', async () => {
    const { setAutoTaskEnabled } = await import('../../../src/main/ipc/auto-task-toggle');
    const write = vi.spyOn(await import('../../../src/main/features/auto_tasks'), 'setTaskEnabled');
    const consent = { agentId: 'owner', background: true, generation: 1, missed: 'skip' };
    for (const invalid of [null, [], { ...consent, background: 'true' }, { ...consent, generation: 0 },
      { ...consent, generation: 1.5 }, { ...consent, agentId: '' }, { ...consent, missed: 'always' }]) {
      await expect(setAutoTaskEnabled({ taskId: ROUTINE, enabled: true, consent: invalid }, { userId: TEST_UID }))
        .rejects.toThrow('invalid routine confirmation');
    }
    await expect(setAutoTaskEnabled({ taskId: ROUTINE, enabled: false, consent }, { userId: TEST_UID }))
      .rejects.toThrow('invalid routine confirmation');
    await expect(setAutoTaskEnabled({ taskId: ROUTINE, enabled: 'false' }, { userId: TEST_UID }))
      .rejects.toThrow('invalid enabled');
    expect(write).not.toHaveBeenCalled();
  });
  it('lists the trigger points of one routine', async () => {
    const ledger = await import('../../../src/main/features/personal_bot_routine_runs');
    await ledger.reserveRoutineRun(TEST_UID, {
      routineId: ROUTINE, plannedAtUtc: '2026-11-16T01:00:00.000Z', source: 'normal_schedule',
    });
    await ledger.reserveRoutineRun(TEST_UID, {
      routineId: ROUTINE, plannedAtUtc: '2026-11-23T01:00:00.000Z', source: 'normal_schedule',
    });

    const { invokeHandlers, ctx } = await loadHandlers();
    const result = await invokeHandlers['personal_bot.routine_runs']({ routineId: ROUTINE }, ctx) as any;
    expect(result.routineId).toBe(ROUTINE);
    expect(result.runs.map((run: any) => run.plannedAtUtc)).toEqual([
      '2026-11-23T01:00:00.000Z',
      '2026-11-16T01:00:00.000Z',
    ]);
  });

  it('returns no rows without a routine id instead of guessing one', async () => {
    const { invokeHandlers, ctx } = await loadHandlers();
    expect(await invokeHandlers['personal_bot.routine_runs']({}, ctx)).toEqual({ routineId: '', runs: [] });
  });

  it('parks an unprovable dispatch when reconciled by hand and sends nothing', async () => {
    const ledger = await import('../../../src/main/features/personal_bot_routine_runs');
    await ledger.reserveRoutineRun(TEST_UID, {
      routineId: ROUTINE, plannedAtUtc: '2026-11-23T01:00:00.000Z', source: 'normal_schedule',
    });
    const { invokeHandlers, ctx } = await loadHandlers();
    const result = await invokeHandlers['personal_bot.reconcile_routine']({ routineId: ROUTINE }, ctx) as any;
    expect(result).toMatchObject({ checked: 1, awaiting: 1 });
    // V1 orphan history has no exact original proof. Retain stored bytes;
    // only the current projection is unknown, never upgrade by same-CID.
    const [run] = await ledger.listRoutineRuns(TEST_UID, ROUTINE);
    expect(run.status).toBe('reserved');
    expect(result.resolved).toBe(0);
    const read = await invokeHandlers['personal_bot.routine_runs']({routineId:ROUTINE},ctx) as any;
    expect(read.runs[0].phase).toBe('awaiting_reconciliation');
  });

  it('rejects reconcile without a routine id', async () => {
    const { invokeHandlers, ctx } = await loadHandlers();
    await expect(invokeHandlers['personal_bot.reconcile_routine']({}, ctx)).rejects.toThrow();
  });
});

async function preparedA4() {
  const paths = await import('../../../src/main/paths'), agentId = 'a4-assistant';
  fs.mkdirSync(paths.agentDir(TEST_UID,agentId),{recursive:true});
  fs.writeFileSync(paths.agentDefinitionFile(TEST_UID,agentId),JSON.stringify({agent_id:agentId,name:'A4 assistant',workflow:'Return synthetic text.',created_at:'t',updated_at:'t'}));
  const auto = await import('../../../src/main/features/auto_tasks');
  const made = await auto.createTask(TEST_UID,{enabled:false,content:'A4 bounded fixture',recipient:{kind:'agent',id:agentId,name:'A4 assistant'},schedule:{type:'daily',hour:9,minute:0},personal_bot:{agentId,timezone:Intl.DateTimeFormat().resolvedOptions().timeZone}});
  if (!made.ok) throw new Error(made.error);
  return {auto,task:made.task,agentId,...await loadHandlers(),ledger:await import('../../../src/main/features/personal_bot_routine_runs'),dispatch:await import('../../../src/main/features/personal_bot_routine_dispatch')};
}
async function settleA4(cid:string) {
  const bus=await import('../../../src/main/features/group_chat/bus');
  for(let i=0;i<500;i++){if(bus.isQuiescent(TEST_UID,cid))return;await new Promise(r=>setTimeout(r,10));}
  throw new Error('inert A4 controller did not settle');
}
describe('A4 routine entry and receipts', () => {
  it('reports known orphan rows and corruption separately, clamps reads, and never sends on reconciliation', async () => {
    const ledger=await import('../../../src/main/features/personal_bot_routine_runs');
    await ledger.reserveRoutineRun(TEST_UID,{routineId:ROUTINE,plannedAtUtc:'2026-11-23T01:00:00.000Z',source:'normal_schedule'});
    const file=path.join(tmpDir,TEST_UID,'local/personal_bot/routine-runs.jsonl');
    fs.appendFileSync(file,'{broken\n');
    const {invokeHandlers,ctx}=await loadHandlers();
    const send=vi.spyOn(await import('../../../src/main/features/group_chat'),'send');
    const result=await invokeHandlers['personal_bot.routine_runs']({routineId:ROUTINE,limit:9999},ctx) as any;
    expect(result.runs).toHaveLength(1);expect(result.issues).toHaveLength(1);
    expect(result.runs[0].phase).toBe('awaiting_reconciliation');
    await expect(invokeHandlers['personal_bot.reconcile_routine']({routineId:ROUTINE},ctx)).rejects.toThrow('routine_ledger_unreadable');
    expect(send).not.toHaveBeenCalled();
  });
  it('distinguishes missing ledger from unreadable ledger instead of an empty success', async () => {
    const {invokeHandlers,ctx}=await loadHandlers();
    expect(await invokeHandlers['personal_bot.routine_runs']({routineId:ROUTINE},ctx)).toMatchObject({runs:[],issues:[]});
    const file=path.join(tmpDir,TEST_UID,'local/personal_bot/routine-runs.jsonl');fs.mkdirSync(file,{recursive:true});
    await expect(invokeHandlers['personal_bot.routine_runs']({routineId:ROUTINE},ctx)).rejects.toThrow();
  });
  it('projects the exact native root among same-CID tasks and forgets unreadable current terminal proof without rewriting history', async () => {
    const f=await preparedA4();const first=await f.auto.runTaskNow(TEST_UID,f.task.id,{requestId:'req-a4-trial'});
    expect(first.ok).toBe(true);if(!first.ok||!first.cid)throw new Error('missing original CID');await settleA4(first.cid);
    let row=(await f.ledger.readRoutineLedger(TEST_UID)).runs.find(r=>r.schemaVersion===2)!;
    if(row.schemaVersion!==2)throw new Error('expected v2');
    row=await f.dispatch.reconcilePersonalBotRoutineRun(TEST_UID,f.task.id,row.runKey);
    await vi.waitFor(async () => {
      row = await f.dispatch.reconcilePersonalBotRoutineRun(TEST_UID, f.task.id, row.runKey);
      expect(row).toMatchObject({ phase: 'completed', rootTaskId: expect.any(String) });
    }, { timeout: 5000, interval: 20 });
    const exactRootTaskId=row.rootTaskId;
    // Older terminal receipts may retain a reason from an earlier unavailable read.
    row=await f.ledger.transitionRoutineRunV2(TEST_UID,f.task.id,row.runKey,row.revision,{reason:'exact_receipt_unavailable'});
    const receiptFile=(await import('../../../src/main/paths')).userPersonalBotRoutineRunsFile(TEST_UID);
    const originalBytes=fs.readFileSync(receiptFile);
    const chat = await import('../../../src/main/features/group_chat');
    // A regular turn after a finished native routine is owned by the bound group-chat root.
    const transport = vi.spyOn(await import('../../../src/main/model/client'), 'streamChatWithModel')
      .mockImplementationOnce(async function* () {
        yield {type: 'final' as const, text: 'Second synthetic reply <agent-result status="success" />'};
        yield {type: 'done' as const};
      });
    const second = await chat.send({ userId: TEST_UID, cid: first.cid, text: 'second task', submit_request_id: 'req-a4-other' });
    expect(second, JSON.stringify(second)).toMatchObject({ ok: true });
    const claim = await chat._readSubmitClaimStrict(TEST_UID, first.cid, 'req-a4-other');
    expect(claim).toMatchObject({ state: 'accepted' });
    const tasks = await import('../../../src/main/features/cogseed_backend/task-store');
    await settleA4(first.cid);
    expect(transport).toHaveBeenCalledTimes(1);
    await vi.waitFor(async () => {
      const root = await tasks.readCogSeedTaskByRequestId(TEST_UID, 'req-groupchat-run-' + claim!.run_id);
      expect(root).toMatchObject({ conversationId: first.cid, executionKind: 'group-chat', status: 'completed' });
      expect(root!.taskId).not.toBe(exactRootTaskId);
    }, { timeout: 5000, interval: 20 });
    const send = vi.spyOn(chat, 'send');
    expect((await tasks.listCogSeedTasks(TEST_UID)).filter(t => t.conversationId === first.cid).length).toBeGreaterThan(1);
    let read=await f.invokeHandlers['personal_bot.routine_runs']({routineId:f.task.id},f.ctx) as any;
    expect(read.runs[0]).toMatchObject({rootTaskId:exactRootTaskId,phase:'completed',executionStatus:'completed'});
    expect(read.runs[0].reason).toBeUndefined();
    expect(fs.readFileSync(receiptFile)).toEqual(originalBytes);
    await tasks.updateCogSeedTask(TEST_UID,exactRootTaskId!,t=>({...t,status:'waiting_user'}));
    read=await f.invokeHandlers['personal_bot.routine_runs']({routineId:f.task.id},f.ctx) as any;
    expect(read.runs[0]).toMatchObject({phase:'dispatched',executionStatus:'waiting_user',rootTaskId:exactRootTaskId});
    const strict=vi.spyOn(tasks,'readCogSeedTaskByRequestIdStrict').mockRejectedValue(new Error('unreadable exact receipt'));
    read=await f.invokeHandlers['personal_bot.routine_runs']({routineId:f.task.id},f.ctx) as any;
    const projectedUnknown=read.runs[0];expect(projectedUnknown.phase).toBe('awaiting_reconciliation');expect(projectedUnknown.executionStatus).toBeUndefined();expect(projectedUnknown.rootTaskId).toBeUndefined();expect(projectedUnknown.lastKnownPhase).toBe('completed');
    expect(projectedUnknown.reason).toBe('exact_receipt_unavailable');
    expect(await f.invokeHandlers['personal_bot.reconcile_routine']({routineId:f.task.id},f.ctx)).toMatchObject({checked:1,awaiting:1,resolved:0});
    expect((await f.ledger.readRoutineRunV2(TEST_UID,f.task.id,row.runKey))?.phase).toBe('completed');expect(send).not.toHaveBeenCalled();strict.mockRestore();
  });
  it('keeps unsupported grants and rejects stale replay identity before dispatch',async()=>{
    const f=await preparedA4();
    const denied=await f.auto.updateTask(TEST_UID,f.task.id,{enabled:true,personal_bot:{...f.task.personal_bot!,grant_refs:['unknown-existing-grant']}});
    expect(denied).toMatchObject({ok:false,error:'routine_grants_unsupported'});
    const replay=await f.invokeHandlers['personal_bot.replay_routine']({routineId:f.task.id,plannedAtUtc:new Date().toISOString(),generation:999,runKey:'["time","wrong"]'},f.ctx) as any;
    expect(replay).toMatchObject({ok:false});expect(native.calls).toEqual([]);
  });
  it('uses the actual runNow IPC handler to preserve personal intent and ordinary payloads',async()=>{
    const f=await preparedA4();
    const source=fs.readFileSync(path.resolve(__dirname,'../../../src/main/ipc/index.ts'),'utf8');
    const start=source.indexOf("'autoTasks.runNow': async (");
    const handler=source.slice(start+"'autoTasks.runNow': ".length,source.indexOf('\n  },',start)+4);
    const invoke=vm.runInNewContext('('+handler+')',{autoTasks:f.auto});
    await expect(invoke({taskId:f.task.id,requestId:'invalid request id'},f.ctx)).rejects.toThrow('invalid requestId');
    const first=await invoke({taskId:f.task.id,requestId:'req-a4-public'},f.ctx);expect(first.ok).toBe(true);await settleA4(first.cid);
    const send=vi.spyOn(await import('../../../src/main/features/group_chat'),'send');
    const trialAttempt1={requestId:'req-a4-public'},trialAttempt2={requestId:'req-a4-public'};
    expect(trialAttempt2.requestId).toBe(trialAttempt1.requestId);
    await invoke({taskId:f.task.id,...trialAttempt2},f.ctx);expect(send).not.toHaveBeenCalled();
    expect((await f.ledger.readRoutineLedger(TEST_UID)).runs.filter(r=>r.routineId===f.task.id)).toHaveLength(1);
  });
  it('confirms the displayed ask plan/generation, rejects stale candidates, and cannot confirm twice',async()=>{
    vi.useFakeTimers({toFake:['Date']});vi.setSystemTime(new Date(2026,10,22,8));
    try{
      const f=await preparedA4();const changed=await f.auto.updateTask(TEST_UID,f.task.id,{enabled:true,personal_bot:{...f.task.personal_bot!,missed_run_policy:'ask'}});
      if(!changed.ok)throw new Error(changed.error);const task=changed.task,c=task.personal_bot!.control!;
      vi.setSystemTime(new Date(2026,10,23,10));const at=new Date(2026,10,23,9).toISOString(),trigger={kind:'time' as const,plannedAtUtc:at},runKey=f.ledger.routineTriggerKey(trigger);
      const reserved=await f.ledger.reserveRoutineRunV2(TEST_UID,{schemaVersion:2,routineId:task.id,trigger,runKey,generation:c.generation,configFingerprint:c.configFingerprint,source:'resume_catchup',phase:'waiting_decision',recordedAt:at});expect(reserved.ok).toBe(true);
      const candidate=await f.invokeHandlers['personal_bot.replay_candidate']({routineId:task.id},f.ctx) as any;expect(candidate).toEqual({plannedAtUtc:at,runKey,generation:c.generation});
      const send=vi.spyOn(await import('../../../src/main/features/group_chat'),'send');
      expect(await f.invokeHandlers['personal_bot.replay_routine']({routineId:task.id,...candidate,generation:c.generation+1},f.ctx)).toMatchObject({ok:false,error:'stale_replay_candidate'});expect(send).not.toHaveBeenCalled();
      const accepted=await f.invokeHandlers['personal_bot.replay_routine']({routineId:task.id,...candidate},f.ctx) as any;expect(accepted.ok).toBe(true);await settleA4(accepted.cid);
      expect(await f.invokeHandlers['personal_bot.replay_routine']({routineId:task.id,...candidate},f.ctx)).toMatchObject({ok:false});expect(send).toHaveBeenCalledTimes(1);
      const summary=await f.invokeHandlers['personal_bot.routines']({agentId:f.agentId},f.ctx) as any;expect(summary.routines[0]).toMatchObject({generation:c.generation,latestRun:{runKey,rootTaskId:expect.any(String)}});
    }finally{vi.useRealTimers();}
  });
  it('opts into exact historical group roots for projection while A3 consumption remains native-only',async()=>{
    const f=await preparedA4(),trigger={kind:'trial' as const,requestId:'req-a4-group'},runKey=f.ledger.routineTriggerKey(trigger),c=f.task.personal_bot!.control!;
    const reservation=await f.ledger.reserveRoutineRunV2(TEST_UID,{schemaVersion:2,routineId:f.task.id,trigger,runKey,generation:c.generation,configFingerprint:c.configFingerprint,source:'manual_trial',phase:'reserved',recordedAt:new Date().toISOString()});if(!reservation.ok)throw new Error(reservation.reason);
    const row=reservation.run,cid=row.intendedConversationId;
    await (await import('../../../src/main/features/personal_bot')).createPersonalBotRoutineConversation(TEST_UID,{agentId:f.agentId,spaceId:null,conversationId:cid,routineId:f.task.id,title:'A4 old group fixture',isCurrent:()=>true});
    const paths=await import('../../../src/main/paths'),other='a4-peer';fs.mkdirSync(paths.agentDir(TEST_UID,other),{recursive:true});fs.writeFileSync(paths.agentDefinitionFile(TEST_UID,other),JSON.stringify({agent_id:other,name:'A4 peer',workflow:'Return bounded text.',created_at:'t',updated_at:'t'}));
    const facade=await import('../../../src/main/features/group_chat');
    expect((await facade.send({userId:TEST_UID,cid,text:f.auto.buildAutoTaskSeedText(f.task),submit_request_id:row.submitRequestId,member_agent_ids:[f.agentId,other],mention_agent_ids:[f.agentId,other]})).ok).toBe(true);await settleA4(cid);
    const claim=await facade._readSubmitClaimStrict(TEST_UID,cid,row.submitRequestId),store=await import('../../../src/main/features/cogseed_backend/task-store'),root=await store.readCogSeedTaskByRequestIdStrict(TEST_UID,'req-groupchat-run-'+claim!.run_id);
    expect(root?.executionKind).toBe('group-chat');
    let saved=row;for(const phase of ['creating_conversation','conversation_bound','submitting'] as const)saved=await f.ledger.transitionRoutineRunV2(TEST_UID,f.task.id,runKey,saved.revision,{phase});
    saved=await f.ledger.transitionRoutineRunV2(TEST_UID,f.task.id,runKey,saved.revision,{phase:'dispatched',conversationId:cid,acceptedRunId:claim!.run_id,rootRequestId:root!.requestId,rootTaskId:root!.taskId});
    expect(await f.dispatch.readPersonalBotRoutineAdmission(TEST_UID,f.task.id,runKey)).toBeNull();
    expect((await f.dispatch.readPersonalBotRoutineAdmission(TEST_UID,f.task.id,runKey,'projection'))?.row.rootTaskId).toBe(root!.taskId);
    const read=await f.invokeHandlers['personal_bot.routine_runs']({routineId:f.task.id},f.ctx) as any;expect(read.runs[0].rootTaskId).toBe(root!.taskId);
    const send=vi.spyOn(facade,'send');await f.invokeHandlers['personal_bot.reconcile_routine']({routineId:f.task.id},f.ctx);expect(send).not.toHaveBeenCalled();expect((await f.auto.getTask(TEST_UID,f.task.id))?.last_manual_run_at).toBeUndefined();
  });

});


describe('A4 corrupt-only reconciliation', () => {
  it.each(['all bad rows', 'bad row plus unrelated legal row'])('rejects %s before any effects while preserving readable history', async (shape) => {
    const ledger = await import('../../../src/main/features/personal_bot_routine_runs');
    const otherRoutine = 'at_ab0000bb';
    const file = path.join(tmpDir, TEST_UID, 'local/personal_bot/routine-runs.jsonl');
    if (shape === 'bad row plus unrelated legal row') {
      await ledger.reserveRoutineRun(TEST_UID, {
        routineId: otherRoutine, plannedAtUtc: '2026-11-23T01:00:00.000Z', source: 'normal_schedule',
      });
    } else fs.mkdirSync(path.dirname(file), {recursive:true});
    fs.appendFileSync(file, '{broken\n');
    const before = fs.readFileSync(file);
    const {invokeHandlers, ctx} = await loadHandlers();
    const dispatch = vi.spyOn(await import('../../../src/main/features/personal_bot_routine_dispatch'), 'dispatchPersonalBotRoutineRun');
    const send = vi.spyOn(await import('../../../src/main/features/group_chat'), 'send');
    const create = vi.spyOn(await import('../../../src/main/features/chats'), 'createConversation');
    const result = await Promise.resolve(invokeHandlers['personal_bot.reconcile_routine']({routineId:ROUTINE}, ctx))
      .then(value => ({value, error:undefined}), error => ({value:undefined, error:error.message}));
    const read = await invokeHandlers['personal_bot.routine_runs']({routineId:ROUTINE}, ctx) as any;
    expect(read.runs).toEqual([]);
    expect(read.issues).toEqual([{line:shape === 'all bad rows' ? 1 : 2, reason:'unknown_or_invalid_row'}]);
    if (shape === 'bad row plus unrelated legal row') {
      const known = await invokeHandlers['personal_bot.routine_runs']({routineId:otherRoutine}, ctx) as any;
      expect(known.runs).toHaveLength(1);
      expect(known.runs[0]).toMatchObject({routineId:otherRoutine, plannedAtUtc:'2026-11-23T01:00:00.000Z'});
      expect(known.issues).toHaveLength(1);
    }
    expect(dispatch).not.toHaveBeenCalled();expect(create).not.toHaveBeenCalled();expect(send).not.toHaveBeenCalled();
    expect(native.calls).toEqual([]);
    expect(fs.readFileSync(file).equals(before)).toBe(true);
    expect(result.error).toBe('routine_ledger_unreadable');
    expect(result.value).toBeUndefined();
  });
});
