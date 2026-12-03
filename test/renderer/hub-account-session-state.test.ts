import {spawnSync} from 'node:child_process';
import {createRequire} from 'node:module';
import {resolve} from 'node:path';
import {expect,it} from 'vitest';
const require=createRequire(import.meta.url);

// 结果行解析：没拿到结果就把子进程输出带进失败信息，而不是回落到 `{}`
// （Windows 上 stdout 为空会退化成 `output.checks` undefined，看不出是
// 「fixture 没产出结果」还是「断言写错」）。
function parseResult(result:any){
  const line=String(result.stdout).trim().split('\n').filter(Boolean).pop();
  expect(line,`fixture produced no JSON result\nstdout:\n${result.stdout}\nstderr:\n${result.stderr}`).toBeTruthy();
  return JSON.parse(String(line));
}

function runFixture(mode:string){
  const env={...process.env};delete env.ELECTRON_RUN_AS_NODE;
  const result=spawnSync(require('electron'),[resolve(__dirname,'fixtures/hub-account-state.cjs'),mode],{env,encoding:'utf8',timeout:45000, killSignal:'SIGKILL'});
  expect(result.status,`${result.error||''}\n${result.stdout}\n${result.stderr}`).toBe(0);
  const output=parseResult(result);
  expect(output.error).toBeUndefined();
  return output;
}

it('shows an expired cloud session as a re-login banner, not as empty device and consent lists',()=>{
  const output=runFixture('expired');
  expect(output.checks).toEqual(expect.arrayContaining([
    'banner names the expired session',
    'banner explains the recovery path',
    'expired session is not presented as signed in',
    'no empty-device claim while the read failed',
    'no empty-consent claim while the read failed',
    'relogin action is present',
    'sign-out stays reachable',
    'sign-out confirm is an in-page dialog',
  ]));
  // 出口必须是可用的：重新登录走真实 IPC，而不是死按钮。
  expect(output.requested).toContain('hub-account.start_login');
  // 取消的确认框不能变成一次退出登录。
  expect(output.requested).not.toContain('hub-account.logout');
},50000);

it('keeps a section read failure distinct from an empty list and repairs it through retry',()=>{
  const output=runFixture('partial');
  expect(output.checks).toEqual(expect.arrayContaining([
    'identity loads from the same snapshot',
    'device read failure is not drawn as an empty list',
    'failed section offers a retry',
    'retry uses the shared button',
    'retry repairs the section',
    'empty consent list keeps its empty state',
    'signed-in hero offers refresh instead of a dead manage action',
    'refresh is a shared button',
    'dead manage action is gone',
  ]));
  // 首屏 1 次 + 重试 1 次；重试必须真的回源。
  expect(output.snapshotCalls).toBeGreaterThanOrEqual(2);
},50000);
