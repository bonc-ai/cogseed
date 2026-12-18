import { describe, expect, it, vi } from 'vitest';
import { consumeAuthenticatedServiceIngress } from '../../../../src/main/features/p3394_bridge/service-receiver';
import { P3394BridgeKernel } from '../../../../src/main/features/p3394_bridge/bridge';
import { buildP3394BridgeManifest } from '../../../../src/main/features/p3394_bridge/manifest';
import { publicServiceAgentId } from '../../../../src/main/features/p3394_bridge/service-identity';
const pin = { id:'pin',ownerAccountId:'owner',accountId:'caller',botId:'caller-bot',applicationId:'cogseed',endpoint:'https://unused.invalid',publicKey:'fixture',contactGeneration:1,confirmedAt:'fixture' };
const target = { accountId:'owner',botId:'native',applicationId:'cogseed' };
const auth = { kind:'service-bot' as const,pin,target };
function fixture() {
  const bridge = new P3394BridgeKernel();
  for (const id of [publicServiceAgentId(pin),publicServiceAgentId(target)]) {
    const result = buildP3394BridgeManifest({ agent_id:id,name:id,description_zh:'',description_en:'',workflow:'',category:'general' } as never);
    if (!result.ok) throw new Error('fixture'); bridge.registry.register({ identity:{agent_id:id,display_name:id},manifest:result.manifest });
  }
  const order:string[]=[];
  const deps = { admit: vi.fn(wire => { order.push('kernel'); return bridge.send(wire); }), receive:vi.fn(async()=>{order.push('native');}),
    tryResolveReply:vi.fn(()=>{order.push('hub');return true;}),delegation:vi.fn(async()=>{order.push('delegation');return null;}),assertCurrent:()=>{} };
  const wire = { spec_version:'p3394/1.0',message_id:'result',session_id:'session',task_id:'task',idempotency_key:'result',kind:'message',performative:'response',
    reply_to:'original',sender:{agent_id:publicServiceAgentId(pin)},recipients:[{agent_id:publicServiceAgentId(target)}],payload:{parts:[{type:'text',text:'actual result'}]} };
  return {deps,order,wire};
}
describe('production authenticated service lane kernel-to-active-waiter seam',()=>{
  it('admits at the real kernel before an exact active hub reply; does not dispatch a private/native task',async()=>{
    const f=fixture();expect((await consumeAuthenticatedServiceIngress(f.wire as never,auth,f.deps)).ok).toBe(true);
    expect(f.order).toEqual(['kernel','hub']);expect(f.deps.receive).not.toHaveBeenCalled();expect(f.deps.delegation).not.toHaveBeenCalled();
  });
  it('keeps unmatched replies on original ownership lane and never treats request+reply_to as terminal',async()=>{
    const f=fixture();f.deps.tryResolveReply.mockReturnValue(false);
    expect((await consumeAuthenticatedServiceIngress(f.wire as never,auth,f.deps)).ok).toBe(false);
    expect(f.order).toEqual(['kernel','delegation']);expect(f.deps.receive).not.toHaveBeenCalled();
    f.order.length=0;
    expect((await consumeAuthenticatedServiceIngress({...f.wire,message_id:'other',idempotency_key:'other',performative:'request'} as never,auth,f.deps)).ok).toBe(false);
    expect(f.order).toEqual(['kernel']);
  });
  it('does not call hub or receiver after actual kernel rejection',async()=>{
    const f=fixture();expect((await consumeAuthenticatedServiceIngress({...f.wire,sender:{agent_id:'unregistered'}} as never,auth,f.deps)).ok).toBe(false);
    expect(f.order).toEqual(['kernel']);expect(f.deps.receive).not.toHaveBeenCalled();
  });
});
