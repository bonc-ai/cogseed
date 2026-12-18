/** F3a: actual hub/channel + fake peer + scratch outbox; no app/CLI/model. */
import { beforeEach, afterEach, describe, it, expect, vi } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import * as http from 'node:http';
import { sha256Hex } from '../../../../src/main/features/p3394_bridge/artifact-parts';
import { P3394OutboundHub } from '../../../../src/main/features/p3394_bridge/outbound-hub';
import * as outbox from '../../../../src/main/features/p3394_bridge/outbound-outbox';
import type { P3394Envelope } from '../../../../src/main/features/p3394_bridge/envelope';
import { P3394BridgeExecutor } from '../../../../src/main/features/p3394_bridge/executor';
import { P3394BridgeKernel } from '../../../../src/main/features/p3394_bridge/bridge';
import { buildP3394BridgeManifest } from '../../../../src/main/features/p3394_bridge/manifest';
import { P3394InMemoryRuntimeAdapter } from '../../../../src/main/features/p3394_bridge/runtime-adapter';

const binding = { uid: 'user-f3a', cid: 'c1', actorId: 'external-1', turnId: 't1', executionId: 'turn-t1', runId: 'r1',
  sourceMessageId: 'source-1', fromActorId: 'commander', nested: true, outputDelivery: 'process' as const };
const request = (): P3394Envelope => ({ spec_version:'p3394/1.0', message_id: 'm1', session_id: 's1', task_id: 'task1', kind: 'task', performative: 'request',
  sender: { agent_id: 'host' }, recipients: [{ agent_id: 'fake-peer' }], payload: { parts: [{ type: 'text', text: 'bounded fake task' }] }, idempotency_key: 'i1' });
const response = (overrides = {}): P3394Envelope => ({ ...request(), message_id: 'reply1', kind: 'message', performative: 'response',
  reply_to: 'm1', sender: { agent_id: 'fake-peer' }, recipients: [{ agent_id: 'host' }], ...overrides });
let scratch: string;
let previous: Array<string | undefined>;
let server: http.Server;
let hub: P3394OutboundHub;
let frames: P3394Envelope[];
let endpoint: string;
let dropReceipt: boolean;
let failCancel: boolean;
let failManifest: boolean;
let manifestHold: (() => void) | undefined;
let manifestSeen: boolean;
const manifest = { identity: { agent_id: 'fake-peer', display_name: 'Fake peer' }, capability_profile: {
  agent_id: 'fake-peer', runtime_kind: 'cogseed-native', capabilities: ['handle_message'], supported_performatives: ['request', 'response', 'cancel'] } };
function makeHub(uid: string | (() => string) = binding.uid, captureAccountGuard?: (uid:string)=>()=>void) {
  return new P3394OutboundHub({ listPeers: () => [{ identity: manifest.identity, aliases: [], endpoints: [endpoint],
    manifest, updated_at: 'now' } as never], userId: () => typeof uid === 'function' ? uid() : uid, replyTimeoutMs: 350, captureAccountGuard });
}
beforeEach(async () => {
  previous = [process.env.COGSEED_VARIANT_BASE_DIR, process.env.COGSEED_RUNTIME_VARIANT];
  scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'f3a-hub-'));
  process.env.COGSEED_VARIANT_BASE_DIR = scratch;
  process.env.COGSEED_RUNTIME_VARIANT = 'cogseed';
  frames = []; dropReceipt = false; failCancel = false; failManifest = false; manifestHold = undefined; manifestSeen = false;
  server = http.createServer((req, res) => {
    if (req.method === 'GET') {
      manifestSeen = true;
      const answer = () => { res.writeHead(failManifest ? 503 : 200); res.end(JSON.stringify({ ok: true, manifest })); };
      if (manifestHold) manifestHold = answer; else answer();
      return;
    }
    let raw = '';
    req.on('data', b => { raw += b; });
    req.on('end', () => {
      const frame = JSON.parse(raw).envelope;
      frames.push(frame);
      if (dropReceipt && frame.performative !== 'cancel') { req.socket.destroy(); return; }
      res.writeHead(failCancel && frame.performative === 'cancel' ? 503 : 200);
      res.end(JSON.stringify({ ok: true }));
    });
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  endpoint = 'http://127.0.0.1:' + (server.address() as { port: number }).port;
  hub = makeHub();
});
afterEach(async () => {
  manifestHold?.();
  await hub.close();
  server.closeAllConnections();
  await new Promise<void>(resolve => server.close(() => resolve()));
  ['COGSEED_VARIANT_BASE_DIR', 'COGSEED_RUNTIME_VARIANT'].forEach((key, i) => {
    if (previous[i] === undefined) delete process.env[key]; else process.env[key] = previous[i];
  });
  fs.rmSync(scratch, { recursive: true, force: true });
});
const waitFrame = (n: number) => vi.waitFor(() => expect(frames).toHaveLength(n), { timeout: 1000, interval: 5 });

describe('H2 trusted foreground retention', () => {
  it('retains actual matched terminal before resolving; survives compaction/fresh Hub without fake job or resend', async () => {
    const pending = hub.sendAndWait('fake-peer', request(), undefined, {hostBinding: binding});
    void pending.catch(() => {}); await waitFrame(1);
    const terminal = response({payload:{parts:[{type:'text',text:'original terminal'}]}});
    expect(hub.tryResolveReply(terminal)).toBe(true);
    const record = outbox.outboxFindHostExecution(binding)!;
    expect(record).toMatchObject({status:'completed', foreground:{version:1,envelope:terminal,text:'original terminal'}});
    expect((await pending).text).toBe('original terminal');
    outbox.compactOutboxFile(outbox.outboxFilePath()); await hub.close(); hub=makeHub();
    expect(outbox.outboxFindHostExecution(binding)).toEqual(record);
    expect((await hub.replayOutbox()).replayed).toBe(0); expect(frames).toHaveLength(1);
  });
  it('retains only a digest-verified inline terminal across compaction', async () => {
    const body = Buffer.from('audit 568.00');
    const file = { type: 'artifact', name: 'audit.md', uri: 'data:text/markdown;base64,' + body.toString('base64'), digest: sha256Hex(body) };
    const withFile = (extra = {}) => response({ payload: { parts: [{ type: 'text', text: 'checked' }, { ...file, ...extra }] } });
    expect(outbox.foregroundReplyMatches(withFile({ digest: '0'.repeat(64) }), request(), 'fake-peer')).toBe(false);
    expect(outbox.foregroundReplyMatches(withFile({ name: '../audit.md' }), request(), 'fake-peer')).toBe(false);
    const pending = hub.sendAndWait('fake-peer', request(), undefined, { hostBinding: binding });
    await waitFrame(1);
    expect(hub.tryResolveReply(withFile())).toBe(true);
    expect((await pending).text).toBe('checked');
    outbox.compactOutboxFile(outbox.outboxFilePath());
    expect(outbox.outboxFindHostExecution(binding)?.foreground?.envelope).toEqual(withFile());
  });
  it('parks only the disconnected managed peer without resending its original message', async () => {
    const pending = hub.sendAndWait('fake-peer', request(), undefined, { hostBinding: binding }).catch(e => e);
    await waitFrame(1);
    hub.disconnectManagedPeer('other');
    expect(hub.isSessionBusy('s1')).toBe(true);
    hub.disconnectManagedPeer('fake-peer');
    expect(await pending).toMatchObject({ deliveryPhase: 'uncertain' });
    expect(outbox.outboxListForReplay()).toEqual([]);
    expect(frames).toHaveLength(1);
  });
  it('failed terminal retention rejects bound call as unknown before success; never replays', async () => {
    const pending=hub.sendAndWait('fake-peer',request(),undefined,{hostBinding:binding}).catch(e=>e);
    await waitFrame(1);const file=outbox.outboxFilePath();fs.renameSync(file,file+'.saved');fs.mkdirSync(file);
    let caught: unknown; try {hub.tryResolveReply(response());}catch(e){caught=e;}
    const result=await pending;
    fs.rmSync(file,{recursive:true});fs.renameSync(file+'.saved',file);
    expect(caught).toMatchObject({deliveryPhase:'uncertain'});expect(result).toMatchObject({deliveryPhase:'uncertain'});
    expect(outbox.outboxFindHostExecution(binding)).not.toHaveProperty('foreground');
    expect(outbox.outboxListForReplay()).toEqual([]);expect(frames).toHaveLength(1);
  });
  it('boot UID closure cannot authorize a terminal after account generation changes',async()=>{
    await hub.close();let generation=0;hub=makeHub(binding.uid,()=>{const original=generation;return ()=>{if(generation!==original)throw new Error('account generation changed');};});
    const pending=hub.sendAndWait('fake-peer',request(),undefined,{hostBinding:binding}).catch(e=>e);await waitFrame(1);generation++;
    let error:unknown;try{hub.tryResolveReply(response());}catch(e){error=e;}
    expect(await pending).toMatchObject({deliveryPhase:'uncertain'});expect(error).toMatchObject({deliveryPhase:'uncertain'});
    expect(outbox.outboxFindHostExecution(binding)).not.toHaveProperty('foreground');
  });
  it('a streaming metadata frame cannot mint terminal proof',async()=>{
    const pending=hub.sendAndWait('fake-peer',request(),undefined,{hostBinding:binding});void pending.catch(()=>{});await waitFrame(1);
    hub.tryResolveReply(response({kind:'message',payload:{parts:[{type:'text',text:'partial'}],metadata:{stream_event:'delta'}}}));
    expect(outbox.outboxFindHostExecution(binding)).not.toHaveProperty('foreground');expect(hub.isSessionBusy('s1')).toBe(true);
    hub.tryResolveReply(response());await pending;
  });
  it('generic bound error envelopes retain ordinary reply behavior without foreground proof',async()=>{
    const pending=hub.sendAndWait('fake-peer',request(),undefined,{hostBinding:binding});void pending.catch(()=>{});await waitFrame(1);
    expect(hub.tryResolveReply(response({kind:'error',performative:'error'}))).toBe(true);expect((await pending).text).toBe('bounded fake task');expect(outbox.outboxFindHostExecution(binding)).not.toHaveProperty('foreground');
  });
  it('control ACK cannot mint terminal proof or resolve a live foreground call', async () => {
    const pending=hub.sendAndWait('fake-peer',request(),undefined,{hostBinding:binding});void pending.catch(()=>{});await waitFrame(1);
    hub.tryResolveReply(response({kind:'control',performative:'accept'}));
    expect(hub.isSessionBusy('s1')).toBe(true);expect(outbox.outboxFindHostExecution(binding)).not.toHaveProperty('foreground');
    hub.tryResolveReply(response());await pending;
  });
  it.each(['owner','peer','envelope','cancelFor'])('QUALITY mixed historical %s snapshot refuses matched terminal without weakening unknown barrier',async kind=>{
    const pending=hub.sendAndWait('fake-peer',request(),undefined,{hostBinding:binding}).catch(e=>e);await waitFrame(1);
    const file=outbox.outboxFilePath(),rows=fs.readFileSync(file,'utf8').trim().split('\n').map(l=>JSON.parse(l));const original=rows.find(e=>e.kind==='envelope');const conflicting=structuredClone(original);
    if(kind==='owner')conflicting.hostBinding.actorId='other';if(kind==='peer')conflicting.peer='other';if(kind==='envelope')conflicting.envelope.payload.parts[0].text='other';if(kind==='cancelFor')conflicting.cancelFor='';
    fs.appendFileSync(file,JSON.stringify(conflicting)+'\n');
    let error:unknown;try{hub.tryResolveReply(response());}catch(e){error=e;}
    expect(error).toMatchObject({deliveryPhase:'uncertain'});expect(await pending).toMatchObject({deliveryPhase:'uncertain'});
    expect(fs.readFileSync(file,'utf8').trim().split('\n').map(l=>JSON.parse(l)).some(e=>e.foreground)).toBe(false);expect(frames).toHaveLength(1);
  });
  it('QUALITY unbound legacy retains ordinary reply behavior',async()=>{
    const pending=hub.sendAndWait('fake-peer',request());await waitFrame(1);hub.tryResolveReply(response());expect((await pending).text).toBe('bounded fake task');
    expect(fs.readFileSync(outbox.outboxFilePath(),'utf8').trim().split('\n').map(l=>JSON.parse(l)).some(e=>e.foreground)).toBe(false);
  });

});
