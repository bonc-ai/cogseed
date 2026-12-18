import {describe,it,expect} from 'vitest';
import {TurnActivityTracker} from '../../../../src/main/features/group_chat/coordinator_activity';
describe('C exact bounded background coordinator lease',()=>{
 it('holds only the exact background call to its original deadline; unrelated normal tool retains idle abort',()=>{
  const t=new TurnActivityTracker(0);t.observe({kind:'tool_start',callId:'original',tool:'dispatch_to'},0);
  t.observe({kind:'background_wait',callId:'original',deadline:3600000} as any,100);
  expect(t.evaluate(1800000)).toEqual({kind:'none'});expect(t.evaluate(3599999)).toEqual({kind:'none'});expect(t.evaluate(3600000)).toMatchObject({kind:'abort',reason:'tool_idle'});
  const sibling=new TurnActivityTracker(0);sibling.observe({kind:'tool_start',callId:'bg',tool:'dispatch_to'},0);sibling.observe({kind:'background_wait',callId:'bg',deadline:3600000} as any,0);sibling.observe({kind:'tool_start',callId:'ordinary',tool:'read_file'},0);expect(sibling.evaluate(120000)).toMatchObject({kind:'abort',reason:'tool_idle'});
 });
 it('bounds direct external agent-idle only while original lease exists; generic heartbeat/invalid deadline cannot hold work',()=>{
  const direct=new TurnActivityTracker(0);direct.observe({kind:'background_wait',callId:'original-child',deadline:3600000} as any,0);expect(direct.evaluate(1800000)).toEqual({kind:'none'});expect(direct.evaluate(3600000)).toMatchObject({kind:'abort',reason:'agent_idle'});
  for(const deadline of [Infinity,NaN,-1,3600001]){const bad=new TurnActivityTracker(0);bad.observe({kind:'background_wait',callId:'bad',deadline} as any,0);expect(bad.evaluate(480000)).toMatchObject({kind:'abort'});}
  direct.observe({kind:'terminal'},1800001);expect(direct.evaluate(4000000)).toEqual({kind:'none'});
 });
});
