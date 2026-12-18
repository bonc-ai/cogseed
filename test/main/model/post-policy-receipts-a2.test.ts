import { describe, expect, it } from 'vitest';
import { createPostPolicyObserver } from '../../../src/main/model/core-agent/client';

describe('A2 awaited raw post-policy observer', () => {
  it('awaits exact canonical event before advancing the generator, binding only actual execute context', async () => {
    const captured: any[] = []; let release!: () => void; let committed = false;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const observer = createPostPolicyObserver('gconv-parent', async value => { captured.push(value); await gate; });
    const tool: any = { name: 'dispatch_to', async execute() { return { content: 'PRE-policy' }; } };
    const wrapped = observer.wrapTools([tool])[0];
    await wrapped.execute({}, { invocation: { toolUseId: 'real', toolName: 'dispatch_to', sessionId: 'gconv-parent', turnId: 7 }, state: { invocation: { toolUseId: 'fake' } } } as any);
    async function* events(): AsyncGenerator<any> {
      yield { type: 'tool_end', id: 'real', name: 'dispatch_to', result: 'POST-policy capped/spilled', isError: false };
      committed = true;
    }
    const stream = observer.events(events()); const pending = stream.next();
    await Promise.resolve(); await Promise.resolve();
    expect(committed).toBe(false); expect(captured).toEqual([{ invocation: { toolUseId: 'real', toolName: 'dispatch_to', sessionId: 'gconv-parent', turnId: 7 }, result: { content: 'POST-policy capped/spilled', isError: false } }]);
    release(); await pending; expect(committed).toBe(false); await stream.next(); expect(committed).toBe(true);
  });
  it('never retains model-only/unexecuted ids; preserves absent canonical fields; write failures propagate before commit', async () => {
    const captured: any[] = []; const observer = createPostPolicyObserver('gconv-parent', async value => { captured.push(value); throw new Error('durable write failed'); });
    const wrapped = observer.wrapTools([{ name: 'dispatch_to', execute: async () => ({ content: 'before' }) } as any])[0];
    await wrapped.execute({}, { invocation: { toolUseId: 'real', toolName: 'dispatch_to', sessionId: 'gconv-parent', turnId: 2 } } as any);
    let committed = false;
    async function* events(): AsyncGenerator<any> { yield { type: 'tool_end', id: 'fake', name: 'dispatch_to', result: 'forged' }; yield { type: 'tool_end', id: 'real', name: 'dispatch_to', result: 'canonical', execution: { status: 'unknown' } }; committed = true; }
    const stream = observer.events(events()); await stream.next(); await expect(stream.next()).rejects.toThrow('durable write failed');
    expect(committed).toBe(false); expect(captured).toHaveLength(1); expect(captured[0].result).not.toHaveProperty('isError');
  });
});

// Actual Main raw-event consumer + real SDK runner and local fake provider.
// No network, credentials, application launch or SDK source changes.
import { vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
async function mainFixture(mode: 'cap'|'unknown'|'retained'|'write-failure'|'cached'|'missing-active'|'validation-failure'|'account-switch') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(),'a2-main-')); const old = process.env.COGSEED_WORKSPACE_ROOT;
  process.env.COGSEED_WORKSPACE_ROOT = dir; vi.resetModules();
  const uid = 'a2-main-user'; const sid = `gconv-main-${mode}`;
  (await import('../../../src/main/features/users')).activateUser(uid);
  const sessions = await import('../../../src/main/model/core-agent/session-store');
  const file = sessions.resolveSessionPath(uid,sid);
  const sdk = await import('../../../src/core-agent/src/index');
  const { AgentRunner } = sdk;
  const { ProviderRegistry } = await import('../../../src/core-agent/src/providers/registry');
  const { createConfig } = await import('../../../src/core-agent/src/config/loader');
  const { capToolResult } = await import('../../../src/main/util/tool-result-cap');
  let providerCalls = 0; const receipts: any[] = []; const builds: any[] = [];
  if (['retained','cached','missing-active','validation-failure','account-switch'].includes(mode)) {
    const seed = new sdk.PersistentSession({ sessionFile:file });
    seed.beginUserTurn([{type:'text',text:'original user request'}]);
    seed.addMessage('assistant',[{type:'tool_use',id:'actual-call',name:'dispatch_to',input:{}}]);
    if (mode === 'missing-active') seed.completeActiveTurn();
    if (mode === 'cached') await sessions.getSession(sid);
  }
  vi.doMock('../../../src/main/model/core-agent/runner', () => ({
    buildRunner: async (params: any) => {
      builds.push(params);
      const session = await sessions.getSession(params.sessionId,params.retainedToolResults !== undefined ? {userId:uid,retainedToolResults:params.retainedToolResults}:undefined);
      const providers = new ProviderRegistry();
      providers.registerFactory('fixture',() => ({ id:'fixture',name:'fixture',validateAuth:async () => true,
        complete:async () => { throw new Error('stream fixture only'); },
        async *stream() {
          const calls = providerCalls++;
          yield {type:'message_start'};
          yield {type:'message_end',content: calls === 0 && !['retained','cached','missing-active','validation-failure','account-switch'].includes(mode)
            ? [{type:'tool_use',id:'actual-call',name:'dispatch_to',input:{}}] : [{type:'text',text:'finished'}],
            stopReason:calls === 0 && !['retained','cached','missing-active','validation-failure','account-switch'].includes(mode) ? 'tool_use':'end_turn',usage:{},model:'fixture'};
        },
      }));
      const runner = new AgentRunner({config:createConfig({agent:{defaultProvider:'fixture',defaultModel:'fixture'}}),providers,session,tools:params.extraTools,
        transformToolResult:(name: string,result: any,ctx: any) => capToolResult(name,result,ctx,{maxInlineTokens:30,toolResultsDir:path.join(dir,'spills')}) });
      return {runner,providerId:'fixture',modelId:'fixture',resolvedSystemPrompt:'fixture',toolDefs:[],skillDisplayNameById:new Map(),agentDisplayNameById:new Map()};
    },
  }));
  const client = await import('../../../src/main/model/core-agent/client');
  const retained = [{toolUseId:'actual-call',toolName:'dispatch_to',turnId:1,result:{content:'exact retained payload',isError:false}}];
  const options:any = {userId:uid,sessionId:sid,message:'continue',
    extraTools:[{name:'dispatch_to',description:'local fixture',inputSchema:{type:'object'},execute:async () => mode === 'unknown'
      ? {content:'pre-policy unknown text',execution:{outcome:'unknown',reasonCode:'connector_dispatch_unconfirmed'}} : {content:'producer output '.repeat(1000)}}],
    onCanonicalToolResult:async (r: any) => {
      expect(fs.readFileSync(file,'utf8')).not.toContain('"type":"tool_result"');
      receipts.push(r);
      if (mode === 'write-failure') throw new Error('fixture durable write failure');
    },
    ...(['retained','cached','missing-active','validation-failure','account-switch'].includes(mode) ? {retainedToolResults:retained,resumeActiveTurn:true,requiredActiveTurnId:1}:{}),
  };
  if (mode === 'validation-failure') options.validateRetainedToolResults = async () => { throw new Error('feature claim validation failed'); };
  if (mode === 'account-switch') options.validateRetainedToolResults = async () => {
    const users = await import('../../../src/main/features/users'); users.activateUser('other-account'); sessions._evictAll(); users.activateUser(uid); sessions._evictAll();
  };
  const before = fs.existsSync(file) ? fs.readFileSync(file,'utf8'):'';
  const events:any[]=[];
  try {
    for await (const event of client.streamChatWithModel(options)) events.push(event);
    return { receipts,builds,events,providerCalls,before,raw:fs.readFileSync(file,'utf8'),retained };
  } finally {
    sessions._evictAll(); vi.doUnmock('../../../src/main/model/core-agent/runner'); process.env.COGSEED_WORKSPACE_ROOT = old; fs.rmSync(dir,{recursive:true,force:true});
  }
}
describe('A2 actual Main post-policy and strict initial load', () => {
  it.each(['cap','unknown'] as const)('retains SDK canonical %s result exactly before commit', async mode => {
    const result = await mainFixture(mode); expect(result.receipts).toHaveLength(1);
    const receipt = result.receipts[0];
    const stored = result.raw.trim().split('\n').map(l => JSON.parse(l)).flatMap(m => m.content).find(b => b.type === 'tool_result');
    expect(stored).toEqual({type:'tool_result',toolUseId:'actual-call',...receipt.result});
    expect(receipt.invocation).toMatchObject({toolUseId:'actual-call',toolName:'dispatch_to',turnId:1});
    if (mode === 'cap') expect(receipt.result.content).not.toBe('producer output '.repeat(1000));
    else { expect(receipt.result.content).not.toBe('pre-policy unknown text'); expect(receipt.result.execution.outcome).toBe('unknown'); }
  });
  it('surfaces callback write failure and leaves original tool_use unhealed/uncommitted', async () => {
    const r = await mainFixture('write-failure'); expect(r.events.some(e => e.type === 'error')).toBe(true);
    expect(r.raw).not.toContain('"type":"tool_result"'); expect(r.raw).not.toContain('[interrupted:');
  });
  it('forwards the exact full retained batch before default load and resumes original SDK turn', async () => {
    const r = await mainFixture('retained'); expect(r.builds[0].retainedToolResults).toEqual(r.retained);
    expect(r.events.some(e => e.type === 'error')).toBe(false); expect(r.raw).not.toContain('[interrupted:');
    expect(r.raw.match(/original user request/g)).toHaveLength(1);
  });
  it.each(['cached','missing-active'] as const)('fails closed before provider for %s original session', async mode => {
    const r = await mainFixture(mode); expect(r.providerCalls).toBe(0); expect(r.events.some(e => e.type === 'error')).toBe(true);
    if (mode === 'cached') expect(r.raw).toBe(r.before);
  });
});

describe('A2 Main strict preparation barriers', () => {
  it.each(['validation-failure','account-switch'] as const)('does not construct or heal the original session after %s', async mode => {
    const r=await mainFixture(mode); expect(r.providerCalls).toBe(0); expect(r.builds).toHaveLength(0);
    expect(r.events.some(e => e.type === 'error')).toBe(true); expect(r.raw).toBe(r.before);
  });
});
