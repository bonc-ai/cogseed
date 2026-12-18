import { it, expect } from 'vitest';
import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import path from 'node:path';
const requireCjs=createRequire(import.meta.url);
it('shows actual current work below the production message summary while collapsed at desktop and narrow widths',()=>{
  const env={...process.env};delete env.ELECTRON_RUN_AS_NODE;
  const r=spawnSync(requireCjs('electron'),[path.join(__dirname,'fixtures/chat-stream-replay-page.cjs'),'--current-status'],{env,encoding:'utf8',timeout:30000,killSignal:'SIGKILL'});
  expect(r.status,`${r.stdout}\n${r.stderr}`).toBe(0);
  const report=JSON.parse(r.stdout.trim().split('\n').at(-1)!);
  expect(report).toMatchObject({ok:true,currentStatus:true,executionRequests:0,forbidden:[]});
  expect(report.scenarios.map((x:any)=>x.width)).toEqual([1280,600]);
  console.info('Current-work production page:',JSON.stringify(report));
},35000);
