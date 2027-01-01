/** B1 plumbing only: the fake owned consumer is NOT original bus settlement proof. */
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as os from 'node:os';
import * as http from 'node:http';
import { WebSocket } from 'ws';
import { P3394WebSocketChannel } from '../../../../src/main/features/p3394_bridge/websocket-channel';
import { beforeEach, afterEach, describe, it, expect, vi } from 'vitest';
const local = vi.hoisted(() => ({ root: '' }));
vi.mock('../../../../src/main/paths', () => ({ userLocalRoot: (uid: string) => `${local.root}/users/${uid}/local` }));
import { P3394OutboundHub, type P3394BackgroundResultInput, type P3394OutboundHubDeps } from '../../../../src/main/features/p3394_bridge/outbound-hub';
import { P3394HttpChannel } from '../../../../src/main/features/p3394_bridge/http-channel';
import { P3394BridgeKernel } from '../../../../src/main/features/p3394_bridge/bridge';
import { P3394BridgeExecutor } from '../../../../src/main/features/p3394_bridge/executor';
import { P3394InMemoryRuntimeAdapter } from '../../../../src/main/features/p3394_bridge/runtime-adapter';
import { buildP3394BridgeManifest } from '../../../../src/main/features/p3394_bridge/manifest';
import * as jobs from '../../../../src/main/features/p3394_bridge/background-job-store';
import * as outbox from '../../../../src/main/features/p3394_bridge/outbound-outbox';
import type { P3394Envelope } from '../../../../src/main/features/p3394_bridge/envelope';
import { parseBackgroundFinished } from '../../../../src/main/features/p3394_bridge/background-jobs';

const binding = { uid: 'b1-user', cid: 'c1', actorId: 'external', turnId: 't1', executionId: 'e1', sourceMessageId: 'source1', nested: true };
const request = (): P3394Envelope => ({ spec_version: 'p3394/1.0', message_id: 'm1', session_id: 's1', task_id: 'task1', kind: 'task', performative: 'request', sender: { agent_id: 'host' }, recipients: [{ agent_id: 'peer' }], payload: { parts: [{ type: 'text', text: 'fixture' }] }, idempotency_key: 'i1' });
function frame(phase: 'accepted' | 'finished' = 'finished'): P3394Envelope {
  return { ...request(), message_id: `m-${phase}`, idempotency_key: `i-${phase}`, reply_to: 'm1', sender: { agent_id: 'peer' }, recipients: [{ agent_id: 'host' }], kind: 'message', performative: 'inform', extensions: { background: { phase, job_id: 'bg-peer-task1', ...(phase === 'finished' ? { outcome: 'completed', summary: 'fixture result' } : {}) } } };
}
function receipt(input:P3394BackgroundResultInput) {const {job}=input;return {status:'delivered' as const,job_id:job.job_id,hostBinding:job.hostBinding!,outboundWire:job.outboundWire!,result:input.result,resultWire:job.resultWire!};}
function deferred<T = void>() { let resolve!: (value: T) => void; let reject!: (error: Error) => void; const promise = new Promise<T>((a,b) => { resolve=a; reject=b; }); return { promise, resolve, reject }; }
function manifest(id: string) { const result = buildP3394BridgeManifest({ agent_id: id, name: id, description_zh: '', description_en: '', workflow: '', category: 'general' } as never); if (!result.ok) throw new Error(result.error.message); return result.manifest; }
let peer: http.Server, endpoint: string, uid: string, sent: P3394Envelope[], hubs: P3394OutboundHub[], channels: Array<{close():Promise<void>}>, savedEnv: Array<string | undefined>;
let sink: ReturnType<typeof vi.fn>, legacy: ReturnType<typeof vi.fn>;
beforeEach(async () => {
  local.root = fs.mkdtempSync(path.join(os.tmpdir(), 'b1-owned-'));
  savedEnv = [process.env.COGSEED_VARIANT_BASE_DIR, process.env.COGSEED_RUNTIME_VARIANT];
  process.env.COGSEED_VARIANT_BASE_DIR = local.root; process.env.COGSEED_RUNTIME_VARIANT = 'cogseed';
  uid = binding.uid; sent=[]; hubs=[]; channels=[]; sink=vi.fn(async (_uid:string,input:P3394BackgroundResultInput) => receipt(input)); legacy=vi.fn(async () => 'delivered' as const);
  peer = http.createServer((req,res) => { if (req.method === 'GET') { res.end(JSON.stringify({ ok: true, manifest: manifest('peer') })); return; } let body=''; req.on('data', c=>{body+=c;}); req.on('end',()=>{ sent.push(JSON.parse(body).envelope); res.end(JSON.stringify({ ok:true })); }); });
  await new Promise<void>(resolve => peer.listen(0,'127.0.0.1',resolve)); endpoint=`http://127.0.0.1:${(peer.address() as {port:number}).port}`;
});
afterEach(async () => {
  vi.restoreAllMocks();
  for (const channel of channels) await channel.close();
  for (const hub of hubs) await hub.close();
  peer.closeAllConnections(); await new Promise<void>(resolve=>peer.close(()=>resolve()));
  ['COGSEED_VARIANT_BASE_DIR','COGSEED_RUNTIME_VARIANT'].forEach((key,i)=>{if(savedEnv[i]===undefined) delete process.env[key]; else process.env[key]=savedEnv[i];});
  fs.rmSync(local.root,{recursive:true,force:true});
});
function hubFor(extra: Record<string, unknown> = {}) {
  const hub=new P3394OutboundHub({listPeers:()=>[{identity:{agent_id:'peer'},manifest:manifest('peer'),endpoints:[endpoint]} as never], userId:()=>uid, conversationIdFor:()=> 'wrong-derived-cid', deliverBackgroundResult:legacy, deliverOwnedBackgroundResult:sink, ...extra } as P3394OutboundHubDeps); hubs.push(hub); return hub;
}
async function inbound(hub: P3394OutboundHub) {
  const bridge=new P3394BridgeKernel(); for (const id of ['host','peer','evil']) bridge.registry.register({identity:{agent_id:id,display_name:id},manifest:manifest(id)});
  const runtime=new P3394InMemoryRuntimeAdapter(); const opened=vi.spyOn(runtime,'openSession'), delivered=vi.spyOn(runtime,'deliver');
  const executor=new P3394BridgeExecutor({bridge,runtime,outboundHub:hub});
  const channel=new P3394HttpChannel('b1-inbound',{listen:{host:'127.0.0.1',port:0},authToken:'fixture-token'}); channels.push(channel);
  const outcomes: unknown[]=[];
  // Same return/await boundary as app-wiring: no fake executor/hub underneath.
  channel.subscribe(async envelope=>{const result=executor.execute(envelope); outcomes.push(result); if(result.ok) await (result as typeof result & {completion?:Promise<void>}).completion; return result;});
  await channel.listen();
  const port=(channel as unknown as {server:http.Server}).server.address() as {port:number};
  const post=(envelope:P3394Envelope)=>new Promise<number>((resolve,reject)=>{const req=http.request({host:'127.0.0.1',port:port.port,path:'/p3394/envelope',method:'POST',headers:{Authorization:'Bearer fixture-token','Content-Type':'application/json'}},res=>{res.resume();res.on('end',()=>resolve(res.statusCode!));});req.on('error',reject);req.end(JSON.stringify({envelope}));});
  return {post,executor,channel,opened,delivered,outcomes};
}
async function accept(hub:P3394OutboundHub, post:(e:P3394Envelope)=>Promise<number>, bound=true) {
  const pending=hub.sendAndWait('peer',request(),undefined,bound?{hostBinding:binding}:{}); void pending.catch(()=>{});
  await vi.waitFor(()=>expect(sent).toHaveLength(1),{interval:5}); expect(await post(frame('accepted'))).toBe(200); await vi.waitFor(()=>expect(hub.isSessionBusy('s1')).toBe(false),{interval:5,timeout:500}); await pending;
}
function bytes() {return [jobs.backgroundJobsFile(binding.uid),outbox.outboxFilePath()].map(file=>fs.existsSync(file)?fs.readFileSync(file,'utf8'):null);}

describe('B1 actual HTTP ACK and owned durable identity',()=>{
  it('H3 nonce replay retains FIRST receipt across actual fresh HTTP admission and concurrent callbacks', async () => {
    const hub = hubFor(), io = await inbound(hub); await accept(hub, io.post);
    const first = frame(); first.message_id = 'msg-bg-finished-first';
    first.idempotency_key = 'idem-bg-finished-bg-peer-task1';
    sink.mockRejectedValueOnce(new Error('retained before original settlement acknowledgment'));
    expect(await io.post(first)).toBeGreaterThanOrEqual(400);
    const retained = jobs.getBackgroundJob(uid, 'bg-peer-task1')!;
    expect(retained.resultWire).toEqual({ message_id: first.message_id, idempotency_key: first.idempotency_key });
    await hub.close();
    const fresh = hubFor(), again = await inbound(fresh), gate = deferred();
    sink.mockImplementation(async (_uid: string, input: P3394BackgroundResultInput) => {
      expect(input.job.resultWire).toEqual(retained.resultWire);
      expect(input.envelope!.message_id).not.toBe(retained.resultWire!.message_id);
      await gate.promise; return receipt(input);
    });
    let acknowledgments = 0;
    const a = again.post({ ...first, message_id: 'msg-bg-finished-second' }).then(s => { acknowledgments++; return s; });
    const b = again.post({ ...first, message_id: 'msg-bg-finished-third' }).then(s => { acknowledgments++; return s; });
    try {
      await vi.waitFor(() => expect(sink).toHaveBeenCalledTimes(2), { interval: 5 });
      expect(acknowledgments).toBe(0);
    } finally { gate.resolve(); }
    expect(await a).toBe(200); expect(await b).toBe(200);
    expect(again.outcomes.at(-1)).toMatchObject({ receipt: { replay: true }, executed: false });
    expect(jobs.getBackgroundJob(uid, 'bg-peer-task1')!).toMatchObject({ state: 'delivered', resultWire: retained.resultWire, result: retained.result });
    const durable = bytes();
    expect(await again.post({ ...first, message_id: 'msg-bg-finished-fourth' })).toBe(200);
    expect(bytes()[0]).toEqual(durable[0]); expect(outbox.outboxBackgroundResultDelivered('bg-peer-task1')).toBe(true);
    expect(sink).toHaveBeenCalledTimes(2); expect(sent).toHaveLength(1);
    expect(again.opened).not.toHaveBeenCalled(); expect(again.delivered).not.toHaveBeenCalled(); expect(legacy).not.toHaveBeenCalled();
  });
  it.each(['result', 'idempotency', 'peer', 'session', 'task', 'reply_to', 'recipient', 'account'] as const)('H3 nonce replay keeps exact retained %s conflict closed at kernel replay too', async kind => {
    const hub = hubFor(), io = await inbound(hub); await accept(hub, io.post);
    const first = frame(); first.idempotency_key = 'idem-bg-finished-bg-peer-task1';
    sink.mockRejectedValueOnce(new Error('retained original'));
    expect(await io.post(first)).toBeGreaterThanOrEqual(400);
    const bad = structuredClone(first); bad.message_id = 'new-nonce';
    if (kind === 'result') (bad.extensions!.background as Record<string, unknown>).summary = 'different canonical result';
    if (kind === 'idempotency') bad.idempotency_key += '-different';
    if (kind === 'peer') bad.sender.agent_id = 'evil';
    if (kind === 'session') bad.session_id = 'other-session';
    if (kind === 'task') bad.task_id = 'other-task';
    if (kind === 'reply_to') bad.reply_to = 'other-wire';
    if (kind === 'recipient') bad.recipients = [{ agent_id: 'evil' }];
    if (kind === 'account') uid = 'other-account';
    const before = bytes();
    expect(await io.post(bad)).toBeGreaterThanOrEqual(400);
    expect(bytes()).toEqual(before); expect(sink).toHaveBeenCalledTimes(1);
    expect(jobs.getBackgroundJob('other-account', 'bg-peer-task1')).toBeUndefined();
    expect(io.opened).not.toHaveBeenCalled(); expect(io.delivered).not.toHaveBeenCalled(); expect(legacy).not.toHaveBeenCalled();
  });
  it('H3 incoming nonce is never replacement consumer receipt authority', async () => {
    const hub = hubFor(), io = await inbound(hub); await accept(hub, io.post);
    const first = frame(); sink.mockRejectedValueOnce(new Error('retain first'));
    expect(await io.post(first)).toBeGreaterThanOrEqual(400);
    const retained = jobs.getBackgroundJob(uid, 'bg-peer-task1')!;
    sink.mockImplementation(async (_uid: string, input: P3394BackgroundResultInput) => ({ ...receipt(input), resultWire: {
      message_id: input.envelope!.message_id, idempotency_key: input.envelope!.idempotency_key,
    } }));
    const before = bytes();
    expect(await io.post({ ...first, message_id: 'replacement-nonce' })).toBeGreaterThanOrEqual(400);
    expect(sink).toHaveBeenCalledTimes(2); expect(bytes()).toEqual(before);
    expect(jobs.getBackgroundJob(uid, 'bg-peer-task1')!).toMatchObject({ state: 'finished', resultWire: retained.resultWire });
    expect(outbox.outboxBackgroundResultDelivered('bg-peer-task1')).toBe(false);
  });
  it('H3 same UID account generation change across sink await cannot ACK or mark delivered', async () => {
    let generation = 0;
    const captureAccountGuard = () => { const captured = generation; return () => { if (captured !== generation) throw new Error('account generation changed'); }; };
    const hub = hubFor({ captureAccountGuard }), io = await inbound(hub); await accept(hub, io.post);
    const gate = deferred(); sink.mockImplementationOnce(async (_uid: string, input: P3394BackgroundResultInput) => { await gate.promise; return receipt(input); });
    const response = io.post(frame());
    await vi.waitFor(() => expect(sink).toHaveBeenCalledTimes(1), { interval: 5 });
    generation++; gate.resolve();
    expect(await response).toBeGreaterThanOrEqual(400);
    expect(jobs.getBackgroundJob(uid, 'bg-peer-task1')!.state).toBe('finished');
    expect(outbox.outboxBackgroundResultDelivered('bg-peer-task1')).toBe(false);
    expect(await io.post(frame())).toBe(200); expect(sink).toHaveBeenCalledTimes(2);
  });

  it('phase1 persists exact actual outbox binding and original wire before acceptance',async()=>{
    const hub=hubFor(), io=await inbound(hub); await accept(hub,io.post);
    const record=outbox.outboxListRecords().find(row=>row.message_id==='m1')!;
    const job=jobs.getBackgroundJob(uid,'bg-peer-task1')!;
    expect(job.hostBinding).toEqual(record.hostBinding); expect(job.conversation_id).toBe(record.hostBinding!.cid);
    expect(job).toMatchObject({outboundWire:{message_id:record.message_id,session_id:record.envelope.session_id,task_id:record.envelope.task_id,sender_id:record.envelope.sender.agent_id,recipient_ids:record.envelope.recipients.map(r=>r.agent_id)}});
    expect(JSON.stringify(sent[0])).not.toContain('hostBinding');
  });
  it('holds actual wire ACK for async sink; failure retains result, same kernel replay retries, reload dedupes',async()=>{
    const hub=hubFor(),io=await inbound(hub); await accept(hub,io.post);
    const gate=deferred(); sink.mockImplementationOnce(async(_uid:string,input:P3394BackgroundResultInput)=>{await gate.promise;return receipt(input);});
    let acknowledged=false; const response=io.post(frame()).then(status=>{acknowledged=true;return status;});
    await vi.waitFor(()=>expect(sink).toHaveBeenCalledTimes(1),{interval:5});
    await new Promise(resolve=>setTimeout(resolve,25)); expect(acknowledged).toBe(false);
    expect(jobs.getBackgroundJob(uid,'bg-peer-task1')).toMatchObject({state:'finished',result:{outcome:'completed'}});
    gate.reject(new Error('fixture durable consumer write failed')); expect(await response).toBeGreaterThanOrEqual(400);
    expect(jobs.getBackgroundJob(uid,'bg-peer-task1')!.state).toBe('finished'); expect(outbox.outboxBackgroundResultDelivered('bg-peer-task1')).toBe(false);
    expect(await io.post(frame())).toBe(200); expect(io.outcomes.at(-1)).toMatchObject({receipt:{replay:true}}); expect(sink).toHaveBeenCalledTimes(2);
    expect(jobs.getBackgroundJob(uid,'bg-peer-task1')!.state).toBe('delivered'); expect(outbox.outboxBackgroundResultDelivered('bg-peer-task1')).toBe(true);
    await hub.close(); const fresh=hubFor(), again=await inbound(fresh); expect(await again.post(frame())).toBe(200); expect(sink).toHaveBeenCalledTimes(2);
    expect(io.opened).not.toHaveBeenCalled();expect(io.delivered).not.toHaveBeenCalled();expect(again.opened).not.toHaveBeenCalled();expect(legacy).not.toHaveBeenCalled();
  });
  it('reload after retained failure reconsults persisted outcome, concurrent duplicates share one consumer',async()=>{
    const hub=hubFor(),io=await inbound(hub); await accept(hub,io.post); sink.mockRejectedValueOnce(new Error('write failed')); expect(await io.post(frame())).toBeGreaterThanOrEqual(400);
    await hub.close(); const fresh=hubFor(),again=await inbound(fresh),gate=deferred();sink.mockImplementation(async(_uid:string,input:P3394BackgroundResultInput)=>{await gate.promise;return receipt(input);});
    const a=again.post(frame()),b=again.post(frame()); await vi.waitFor(()=>expect(sink).toHaveBeenCalledTimes(2),{interval:5});gate.resolve();expect(await a).toBe(200);expect(await b).toBe(200);expect(sink).toHaveBeenCalledTimes(2);
  });
  it('no owned consumer fails closed without standalone projection',async()=>{
    const hub=hubFor({deliverOwnedBackgroundResult:undefined}),io=await inbound(hub);await accept(hub,io.post);expect(await io.post(frame())).toBeGreaterThanOrEqual(400); expect(legacy).not.toHaveBeenCalled();expect(jobs.getBackgroundJob(uid,'bg-peer-task1')!.state).toBe('finished');
  });
  it.each(['peer','session','task','reply_to','recipients','result','job','malformed','account','quarantine','declared-proof','terminal-wire'] as const)('rejects conflicting %s without mutation/adoption/runtime',async kind=>{
    const hub=hubFor(),io=await inbound(hub);await accept(hub,io.post);expect(await io.post(frame())).toBe(200);
    const bad=frame(); bad.message_id+='-bad';bad.idempotency_key+='-bad';
    if(kind==='peer') bad.sender.agent_id='evil'; if(kind==='session') bad.session_id='wrong';if(kind==='task')bad.task_id='wrong';if(kind==='reply_to')bad.reply_to='wrong';if(kind==='recipients')bad.recipients=[{agent_id:'evil'}];
    if(kind==='result') (bad.extensions!.background as Record<string,unknown>).summary='conflict';if(kind==='job') (bad.extensions!.background as Record<string,unknown>).job_id='bg-other';if(kind==='malformed') (bad.extensions!.background as Record<string,unknown>).outcome='nonsense';if(kind==='account')uid='other-account';
    if(kind==='declared-proof') bad.extensions!.hostBinding={};
    if(kind==='quarantine'){const file=jobs.backgroundJobsFile(binding.uid), raw=JSON.parse(fs.readFileSync(file,'utf8'));raw.jobs[0].hostBinding={};fs.writeFileSync(file,JSON.stringify(raw));}
    const before=bytes();expect(await io.post(bad)).toBeGreaterThanOrEqual(400);expect(bytes()).toEqual(before);expect(jobs.getBackgroundJob('other-account','bg-peer-task1')).toBeUndefined();expect(sink).toHaveBeenCalledTimes(1);expect(legacy).not.toHaveBeenCalled();expect(io.opened).not.toHaveBeenCalled();
  });
  it('known other-account outbox prevents missing-job legacy adoption',async()=>{
    const hub=hubFor(),io=await inbound(hub);await accept(hub,io.post);uid='switched';expect(await io.post(frame())).toBeGreaterThanOrEqual(400);expect(jobs.getBackgroundJob(uid,'bg-peer-task1')).toBeUndefined();expect(legacy).not.toHaveBeenCalled();
  });
  it.each([
    ['ASCII trim', 'task1', ' bg-peer-task1 ', 'bg-peer-task1'],
    ['tabs/newlines', 'task1', '\tbg-peer-task1\n', 'bg-peer-task1'],
    ['Unicode trim', 'task1', '\uFEFF\u00A0bg-peer-task1\u00A0', 'bg-peer-task1'],
    ['trim before 160 cap', 'task1', ' '.repeat(170) + 'bg-peer-task1' + ' '.repeat(170), 'bg-peer-task1'],
    ['maximum valid id', 't'.repeat(115), ' \tbg-peer-' + 't'.repeat(115) + '\n', 'bg-peer-' + 't'.repeat(115)],
    ['one beyond valid maximum', 't'.repeat(115), 'bg-peer-' + 't'.repeat(116), null],
    ['160 cap rejected lookalike', 't'.repeat(115), 'bg-peer-' + 't'.repeat(195), null],
    ['array rejected lookalike', 'task1', ['bg-peer-task1'], null],
  ] as const)('QUALITY P1 parser identity cannot downgrade bound work: %s', async (_label, originalTask, rawJobId, canonicalJobId) => {
    const hub = hubFor(), io = await inbound(hub);
    const original = request(); original.task_id = originalTask;
    const originalJobId = 'bg-peer-' + originalTask;
    const pending = hub.sendAndWait('peer', original, undefined, { hostBinding: binding }); void pending.catch(() => {});
    await vi.waitFor(() => expect(sent).toHaveLength(1), { interval: 5 });
    const accepted = frame('accepted'); accepted.task_id = originalTask;
    (accepted.extensions!.background as Record<string, unknown>).job_id = originalJobId;
    expect(await io.post(accepted)).toBe(200); await pending;
    uid = 'switched';
    const bad = frame(); bad.reply_to = 'nonexistent-original'; bad.session_id = 's2'; bad.task_id = 'hostile-task';
    (bad.extensions!.background as Record<string, unknown>).job_id = rawJobId;
    const parsed = parseBackgroundFinished(bad.extensions!.background);
    if (canonicalJobId === null) expect(parsed).toBeNull();
    else expect(parsed!.job_id).toBe(canonicalJobId);
    const before = bytes();
    expect(await io.post(bad)).toBeGreaterThanOrEqual(400);
    expect(bytes()).toEqual(before);
    expect(jobs.loadBackgroundJobs(uid)).toEqual([]);
    expect(sink).not.toHaveBeenCalled(); expect(legacy).not.toHaveBeenCalled();
    expect(io.opened).not.toHaveBeenCalled(); expect(io.delivered).not.toHaveBeenCalled();
  });
  it('QUALITY P2 actual retained-job replay with multiple outbox snapshots needs no remote sender', async () => {
    const hub = hubFor(), io = await inbound(hub); await accept(hub, io.post);
    const otherRequest = { ...request(), message_id: 'other-message', session_id: 'other-session', task_id: 'other-task', idempotency_key: 'other-id' };
    const otherPending = hub.sendAndWait('peer', otherRequest, undefined, { hostBinding: { ...binding, turnId: 'other-turn', executionId: 'other-execution' } });
    void otherPending.catch(() => {});
    await vi.waitFor(() => expect(sent).toHaveLength(2), { interval: 5 });
    expect(await io.post({ ...otherRequest, message_id: 'other-reply', idempotency_key: 'other-reply-id', reply_to: 'other-message', kind: 'message', performative: 'inform', sender: { agent_id: 'peer' }, recipients: [{ agent_id: 'host' }] })).toBe(200);
    await otherPending;
    const origins = outbox.outboxListRecords();
    expect(origins).toHaveLength(2); expect(origins.every(row => !!row.hostBinding)).toBe(true);
    sink.mockRejectedValueOnce(new Error('retain terminal before restart'));
    expect(await io.post(frame())).toBeGreaterThanOrEqual(400);
    const retained = jobs.getBackgroundJob(uid, 'bg-peer-task1')!;
    expect(retained).toMatchObject({ state: 'finished', result: { outcome: 'completed' } });
    await hub.close(); sink.mockClear();
    const fresh = hubFor();
    const replay = await fresh.replayBackgroundJobs();
    expect(replay).toMatchObject({ replayed: 1, delivered: 1 });
    expect(sink).toHaveBeenCalledTimes(1);
    const [owner, input] = sink.mock.calls[0];
    expect(owner).toBe(binding.uid); expect(input.envelope).toBeUndefined();
    expect(input.job.outboundWire).toEqual(retained.outboundWire);
    expect(jobs.getBackgroundJob(uid, 'bg-peer-task1')!.state).toBe('delivered');
    expect(outbox.outboxBackgroundResultDelivered('bg-peer-task1')).toBe(true);
    expect(legacy).not.toHaveBeenCalled(); expect(io.opened).not.toHaveBeenCalled(); expect(io.delivered).not.toHaveBeenCalled();
  });
  it.each(['switched-account', 'current-account'] as const)('SPEC P1 combined reply/session mismatch cannot downgrade known bound job: %s', async account => {
    const hub = hubFor(), io = await inbound(hub);
    await accept(hub, io.post);
    if (account === 'switched-account') uid = 'switched';
    else fs.unlinkSync(jobs.backgroundJobsFile(uid));
    const bad = frame();
    bad.reply_to = 'nonexistent-original';
    bad.session_id = 's2';
    const before = bytes();
    expect(await io.post(bad)).toBeGreaterThanOrEqual(400);
    expect(bytes()).toEqual(before);
    expect(jobs.getBackgroundJob(uid, 'bg-peer-task1')).toBeUndefined();
    expect(sink).not.toHaveBeenCalled();
    expect(legacy).not.toHaveBeenCalled();
    expect(io.opened).not.toHaveBeenCalled();
    expect(io.delivered).not.toHaveBeenCalled();
  });
  it('SPEC P1 unrelated bound outbox is no authority or blanket ban for truly unbound legacy', async () => {
    const hub = hubFor(), io = await inbound(hub);
    await accept(hub, io.post);
    uid = 'switched';
    const unbound = frame();
    unbound.session_id = 'legacy-session';
    unbound.task_id = 'legacy-task';
    unbound.reply_to = 'legacy-original';
    (unbound.extensions!.background as Record<string, unknown>).job_id = 'bg-peer-legacy-task';
    expect(await io.post(unbound)).toBe(200);
    await hub.flushBackgroundDeliveries();
    expect(legacy).toHaveBeenCalledTimes(1);
    expect(sink).not.toHaveBeenCalled();
    expect(jobs.getBackgroundJob(uid, 'bg-peer-legacy-task')!.state).toBe('delivered');
    expect(jobs.getBackgroundJob(uid, 'bg-peer-task1')).toBeUndefined();
    expect(jobs.getBackgroundJob(binding.uid, 'bg-peer-task1')!.state).toBe('pending');
  });
  it('missing current job reconstructs only from exact current LOCAL outbox proof',async()=>{
    const hub=hubFor(),io=await inbound(hub);await accept(hub,io.post);fs.unlinkSync(jobs.backgroundJobsFile(uid));expect(await io.post(frame())).toBe(200);const record=outbox.outboxListRecords()[0];expect(jobs.getBackgroundJob(uid,'bg-peer-task1')!.hostBinding).toEqual(record.hostBinding);expect(legacy).not.toHaveBeenCalled();
  });
  it.each(['store','marker'] as const)('bound phase1 %s failure rejects HTTP and original waiter as uncertain, no resend',async kind=>{
    const hub=hubFor(),io=await inbound(hub);const pending=hub.sendAndWait('peer',request(),undefined,{hostBinding:binding});const rejected=pending.catch(error=>error);await vi.waitFor(()=>expect(sent).toHaveLength(1),{interval:5});
    if(kind==='store')vi.spyOn(jobs,'putBackgroundJob').mockImplementationOnce(()=>{throw new Error('disk');});else vi.spyOn(outbox,'outboxMarkCompleted').mockImplementationOnce(()=>{throw new Error('marker');});
    expect(await io.post(frame('accepted'))).toBeGreaterThanOrEqual(400);expect(await rejected).toMatchObject({deliveryPhase:'uncertain'});expect(hub.isSessionBusy('s1')).toBe(false);expect(outbox.outboxListForReplay()).toEqual([]);expect(sent).toHaveLength(1);
  });
  it('bound watchdog cannot timeout or project a same-id job after account switch',async()=>{
    const hub=hubFor({backgroundJobDeadlineMs:30}),io=await inbound(hub);await accept(hub,io.post);const original=jobs.getBackgroundJob(uid,'bg-peer-task1')!;const {hostBinding:_binding,outboundWire:_wire,...legacyJob}=original;uid='switched';jobs.putBackgroundJob(uid,{...legacyJob,conversation_id:'legacy-cid'});const file=jobs.backgroundJobsFile(uid),before=fs.readFileSync(file,'utf8');await new Promise(resolve=>setTimeout(resolve,50));await hub.flushBackgroundDeliveries();expect(fs.readFileSync(file,'utf8')).toBe(before);expect(legacy).not.toHaveBeenCalled();expect(sink).not.toHaveBeenCalled();
  });
  it('bound deadline never invokes successful consumer or standalone projection',async()=>{
    const hub=hubFor({backgroundJobDeadlineMs:1}),io=await inbound(hub);await accept(hub,io.post);await new Promise(resolve=>setTimeout(resolve,20));await hub.flushBackgroundDeliveries();expect(sink).not.toHaveBeenCalled();expect(legacy).not.toHaveBeenCalled();expect(outbox.outboxBackgroundResultDelivered('bg-peer-task1')).toBe(false);
  });
  it('unrelated invalid binding is no delivery authority and cannot turn bound job into legacy',async()=>{
    const hub=hubFor(),io=await inbound(hub);await accept(hub,io.post);fs.appendFileSync(outbox.outboxFilePath(),JSON.stringify({kind:'envelope',message_id:'unrelated',peer:'evil',hostBinding:{},envelope:{...request(),message_id:'unrelated'}})+'\n');expect(await io.post(frame())).toBe(200);expect(sink).toHaveBeenCalledTimes(1);expect(legacy).not.toHaveBeenCalled();
  });
  it('truly unbound legacy async delivery still retries and sync generic executor remains synchronous',async()=>{
    const hub = hubFor({ backgroundRetryDelayMs: () => 1 }), io = await inbound(hub);
    await accept(hub, io.post, false);
    // Hold the first write until the real HTTP ACK arrives. Otherwise the retry
    // can finish while the client is still reading the ACK.
    const first = deferred();
    legacy.mockImplementationOnce(async () => {
      await first.promise;
      throw new Error('temporary');
    });
    try {
      expect(await io.post(frame())).toBe(200);
      expect(legacy).toHaveBeenCalledTimes(1);
      expect(sink).not.toHaveBeenCalled();
    } finally {
      first.resolve();
    }
    await hub.flushBackgroundDeliveries();
    expect(legacy).toHaveBeenCalledTimes(1);
    expect(jobs.getBackgroundJob(uid, 'bg-peer-task1')).toMatchObject({
      state: 'finished', attempts: 1, last_error: 'temporary',
    });
    await vi.waitFor(() => expect(legacy).toHaveBeenCalledTimes(2), { interval: 5 });
    await hub.flushBackgroundDeliveries();
    expect(jobs.getBackgroundJob(uid, 'bg-peer-task1')!.state).toBe('delivered');
    expect(sink).not.toHaveBeenCalled();
    const duplicate = io.executor.execute(frame('accepted'));
    expect(duplicate).not.toBeInstanceOf(Promise);
    expect(duplicate.ok).toBe(true);
  });
  it('declared local proof with missing binding cannot become legacy even without outbox',async()=>{
    const hub=hubFor(),io=await inbound(hub);await accept(hub,io.post);const file=jobs.backgroundJobsFile(uid),raw=JSON.parse(fs.readFileSync(file,'utf8'));delete raw.jobs[0].hostBinding;fs.writeFileSync(file,JSON.stringify(raw));fs.unlinkSync(outbox.outboxFilePath());const before=bytes();expect(await io.post(frame())).toBeGreaterThanOrEqual(400);expect(bytes()).toEqual(before);expect(legacy).not.toHaveBeenCalled();
  });
  it.each(['peer','task','reply_to','account','malformed'] as const)('bound phase1 rejects %s without runtime or orphaning waiter',async kind=>{
    const hub=hubFor(),io=await inbound(hub);const pending=hub.sendAndWait('peer',request(),undefined,{hostBinding:binding});void pending.catch(()=>{});await vi.waitFor(()=>expect(sent).toHaveLength(1),{interval:5});const bad=frame('accepted');if(kind==='peer')bad.sender.agent_id='evil';if(kind==='task')bad.task_id='wrong';if(kind==='reply_to')bad.reply_to='wrong';if(kind==='account')uid='switched';if(kind==='malformed')(bad.extensions!.background as Record<string,unknown>).job_id='invalid';const before=bytes();expect(await io.post(bad)).toBeGreaterThanOrEqual(400);expect(hub.isSessionBusy('s1')).toBe(true);expect(bytes()).toEqual(before);expect(io.opened).not.toHaveBeenCalled();
  });
  it('shared awaited listener contract preserves WebSocket ACK failure',async()=>{
    const channel=new P3394WebSocketChannel('b1-ws',{listen:{host:'127.0.0.1',port:0},authToken:'fixture-token'});channels.push(channel);
    const gate=deferred();let called=false;channel.subscribe(async()=>{called=true;await gate.promise;return {ok:false,error:{message:'declined'}};});await channel.listen();
    const port=((channel as unknown as {httpChannel:{server:http.Server}}).httpChannel.server.address() as {port:number}).port;
    const socket=new WebSocket(`ws://127.0.0.1:${port}/p3394/ws`,{headers:{Authorization:'Bearer fixture-token'}});await new Promise<void>((resolve,reject)=>{socket.once('open',resolve);socket.once('error',reject);});
    let ack:unknown;const received=new Promise<void>(resolve=>socket.once('message',data=>{ack=JSON.parse(String(data));resolve();}));
    try {socket.send(JSON.stringify({envelope:frame()}));await vi.waitFor(()=>expect(called).toBe(true),{interval:5});gate.resolve();await received;expect(ack).toMatchObject({ok:false});}finally{gate.resolve();socket.terminate();}
  });
  it('owned acceptance replay after persistence failure cannot become unconditional green',async()=>{
    const hub=hubFor(),io=await inbound(hub);const pending=hub.sendAndWait('peer',request(),undefined,{hostBinding:binding});void pending.catch(()=>{});await vi.waitFor(()=>expect(sent).toHaveLength(1),{interval:5});
    vi.spyOn(jobs,'putBackgroundJob').mockImplementationOnce(()=>{throw new Error('disk');});expect(await io.post(frame('accepted'))).toBeGreaterThanOrEqual(400);
    const before=bytes();expect(await io.post(frame('accepted'))).toBeGreaterThanOrEqual(400);expect(bytes()).toEqual(before);expect(sent).toHaveLength(1);
  });
  it('terminal frame cannot bypass app completion through peer-forward metadata',async()=>{
    // Runtime contract rejects a terminal envelope asking for a new forwarding leg.
    const hub=hubFor(),io=await inbound(hub);await accept(hub,io.post);const bad=frame();bad.extensions!.forward_to='evil';const before=bytes();expect(await io.post(bad)).toBeGreaterThanOrEqual(400);expect(bytes()).toEqual(before);expect(sink).not.toHaveBeenCalled();
  });
  it.each(['account','stop','receipt'] as const)('consumer awaited %s change never creates delivered evidence',async kind=>{
    const hub=hubFor(),io=await inbound(hub);await accept(hub,io.post);const gate=deferred();sink.mockImplementation(async(user:string,input:P3394BackgroundResultInput)=>{await gate.promise;const result=receipt(input);if(kind==='receipt')result.hostBinding={...result.hostBinding,executionId:'wrong'};return result;});
    const response=io.post(frame());await vi.waitFor(()=>expect(sink).toHaveBeenCalledTimes(1),{interval:5});if(kind==='account')uid='switched';if(kind==='stop')outbox.outboxMarkCancelled('m1');gate.resolve();expect(await response).toBeGreaterThanOrEqual(400);expect(jobs.getBackgroundJob(binding.uid,'bg-peer-task1')!.state).toBe('finished');expect(outbox.outboxBackgroundResultDelivered('bg-peer-task1')).toBe(false);
  });
  it('global legacy delivered marker is never owned execution authority',async()=>{
    const hub=hubFor(),io=await inbound(hub);await accept(hub,io.post);outbox.outboxMarkBackgroundResultDelivered('bg-peer-task1');sink.mockRejectedValueOnce(new Error('durable consumer failure'));expect(await io.post(frame())).toBeGreaterThanOrEqual(400);expect(sink).toHaveBeenCalledTimes(1);expect(jobs.getBackgroundJob(uid,'bg-peer-task1')!.state).toBe('finished');
  });
  it('marker failure after owned callback retries marker without repeating consumer',async()=>{
    const hub=hubFor(),io=await inbound(hub);await accept(hub,io.post);vi.spyOn(outbox,'outboxMarkBackgroundResultDelivered').mockImplementationOnce(()=>{throw new Error('marker disk');});expect(await io.post(frame())).toBeGreaterThanOrEqual(400);expect(jobs.getBackgroundJob(uid,'bg-peer-task1')!.state).toBe('delivered');expect(await io.post(frame())).toBe(200);expect(sink).toHaveBeenCalledTimes(1);
  });
  it.each(['returned','throw','reject'] as const)('HTTP observes generic listener %s failure without unhandled rejection',async mode=>{
    const io=await inbound(hubFor());io.channel.subscribe(()=>{if(mode==='throw')throw new Error('sync');if(mode==='reject')return Promise.reject(new Error('async'));return {ok:false,error:{message:'declined'}};});const e=frame('accepted');expect(await io.post(e)).toBeGreaterThanOrEqual(400);
  });
});

it.each(['abort','expiry'])('H3c SPEC held actual pre-send authorization cannot wire after %s retires its original waiter',async mode=>{
  const {P3394OutboundClient}=await import('../../../../src/main/features/p3394_bridge/outbound');
  const sending=vi.spyOn(P3394OutboundClient.prototype,'send');
  const entered=deferred(),release=deferred(),returned=deferred(),releaseReplacement=deferred(),controller=new AbortController();
  const hub=hubFor({replyTimeoutMs:mode==='expiry'?250:5000});
  const pending=hub.sendAndWait('peer',request(),undefined,{hostBinding:binding,signal:controller.signal,authorizeBeforeSend:async()=>{entered.resolve();await release.promise;returned.resolve();return()=>{};}});
  const outcome=pending.then(()=>({resolved:true}),error=>({error}));
  await entered.promise;
  if(mode==='abort')controller.abort();
  const stopped=await outcome;expect(stopped).toHaveProperty('error');
  const before=outbox.outboxFindHostExecution(binding)!.status;
  if(mode==='expiry'){
    // A new waiter in the same session must never receive the old one's wire
    // or cancellation. Its own authorization remains deliberately held.
    const replacement=hub.sendAndWait('peer',{...request(),message_id:'replacement',idempotency_key:'replacement-id',task_id:'replacement-task'},undefined,{hostBinding:{...binding,executionId:'replacement',turnId:'replacement'},authorizeBeforeSend:async()=>{await releaseReplacement.promise;throw new Error('fixture replacement not sent');}});
    void replacement.catch(()=>{});
  }
  release.resolve();await returned.promise;await new Promise<void>(resolve=>setImmediate(resolve));
  expect(sending).not.toHaveBeenCalled();expect(sent).toHaveLength(0);
  expect(outbox.outboxFindHostExecution(binding)!.status).toBe(before);
  releaseReplacement.resolve();
});

it('C managed lost original live terminal waiter rejects machine unknown instead of known failure',async()=>{
 const hub=hubFor(),io=await inbound(hub);
 const pending=hub.sendAndWait('peer',request(),undefined,{hostBinding:binding,terminalBackground:async()=>{}});void pending.catch(()=>{});
 await vi.waitFor(()=>expect(sent).toHaveLength(1),{interval:5});expect(await io.post(frame('accepted'))).toBe(200);
 const lost=frame();lost.extensions!.background={phase:'finished',job_id:'bg-peer-task1',outcome:'timeout',error:{code:'p3394_execution_uncertain',message:'original background executor is unavailable after gateway restart'}};
 await io.post(lost);
 await expect(pending).rejects.toMatchObject({deliveryPhase:'uncertain',message:expect.stringContaining('original background executor')});
 expect(jobs.getBackgroundJob(uid,'bg-peer-task1')!.result).toEqual(lost.extensions!.background);expect(sent).toHaveLength(1);expect(legacy).not.toHaveBeenCalled();
});
