import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

const userId = 'reception-setup-user';
let dataRoot: string;
beforeEach(async () => {
  dataRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'cold catalog '));
  vi.stubEnv('COGSEED_WORKSPACE_ROOT', dataRoot);
  vi.resetModules();
  await import('../../../src/main/paths');
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.resetModules();
  fs.rmSync(dataRoot, { recursive: true, force: true });
});

function seedCatalog() {
  const userRoot = path.join(dataRoot, userId);
  function json(file: string, value: unknown) {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify(value));
  }
  json(path.join(userRoot,'cloud/spaces/sp_owned.json'), { space_id:'sp_owned', name:'My space', instructions:'private space rules' });
  json(path.join(userRoot,'cloud/spaces/sp_broken.json'), { name:'Missing identity' });
  // A different user's space is never in this user's projection.
  json(path.join(dataRoot,'other-user/cloud/spaces/sp_other.json'), { space_id:'sp_other', name:'Other space' });
  const agent = (id: string, name: string, extra = {}) => ({ agent_id:id, name, workflow:'private workflow', ...extra });
  json(path.join(userRoot,'cloud/agents/local-dir/agent.json'), agent('local-stable','Local receiver'));
  json(path.join(userRoot,'cloud/agents/custom-duplicate/agent.json'), agent('shared-stable','Custom duplicate'));
  json(path.join(userRoot,'local/marketplace/agents/market-dir/agent.json'), agent('shared-stable','Market receiver'));
  json(path.join(userRoot,'cloud/agents/legacy/agent.json'), agent('legacy-cli','Legacy CLI',{ runtime:{ kind:'cli', cli:'codex' } }));
  json(path.join(userRoot,'cloud/agents/gateway/agent.json'), agent('gateway','Gateway',{ runtime:{ kind:'p3394-gateway', cli:'codex' } }));
  json(path.join(userRoot,'cloud/agents/disabled/agent.json'), agent('disabled','Disabled'));
  json(path.join(userRoot,'local/marketplace/agents/hub-disabled/agent.json'), agent('hub-disabled','Unavailable',{status:'disabled'}));
  // Hub can only update install metadata. agent.json stays enabled, so the only
  // disqualifying signal is `_install.json`; the owning catalog overlays it and
  // the reception projection must agree or it offers an unusable assistant.
  json(path.join(userRoot,'local/marketplace/agents/install-disabled/agent.json'), agent('install-disabled','Install disabled'));
  json(path.join(userRoot,'local/marketplace/agents/install-disabled/_install.json'), { version:'2.0.0', status:'disabled' });
  // Positive control for the same overlay: unreadable metadata must fall back to
  // agent.json (owning semantics) instead of dropping an otherwise valid agent.
  json(path.join(userRoot,'local/marketplace/agents/install-corrupt/agent.json'), agent('install-corrupt','Install corrupt metadata'));
  fs.writeFileSync(path.join(userRoot,'local/marketplace/agents/install-corrupt/_install.json'), '{not-json');
  json(path.join(userRoot,'cloud/config/component-enabled.json'), { version:1, agents:{disabled:false} });
}
function tree(dir: string, prefix = '') {
  if (!fs.existsSync(dir)) return {};
  const out: Record<string, unknown> = {};
  for (const entry of fs.readdirSync(dir, {withFileTypes:true}).sort((a,b)=>a.name.localeCompare(b.name))) {
    const file = path.join(dir,entry.name), key = prefix + entry.name, stat = fs.lstatSync(file);
    out[key] = entry.isDirectory() ? ['dir',stat.mtimeMs] : ['file',stat.mtimeMs,fs.readFileSync(file,'base64')];
    if(entry.isDirectory()) Object.assign(out,tree(file,key+'/'));
  }
  return out;
}

it.each(['empty', 'populated'])('reads the %s reception catalog twice without writing or exposing another account', async scenario => {
  if (scenario === 'populated') seedCatalog();
  const { invokeHandlers } = await import('../../../src/main/ipc/a2a-reception');
  const before = tree(dataRoot);
  for (let attempt = 0; attempt < 2; attempt++) {
    const result = await invokeHandlers['a2a.reception.setup']({}, { userId });
    expect(result.spaces).toEqual(scenario === 'empty' ? [] : [{ space_id: 'sp_owned', name: 'My space' }]);
    expect([...result.agents].sort((a, b) => a.agent_id.localeCompare(b.agent_id))).toEqual(scenario === 'empty' ? [] : [
      { agent_id: 'install-corrupt', name: 'Install corrupt metadata' },
      { agent_id: 'local-stable', name: 'Local receiver' },
      { agent_id: 'shared-stable', name: 'Market receiver' },
    ]);
    expect(tree(dataRoot)).toEqual(before);
  }
});
