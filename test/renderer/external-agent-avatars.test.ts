import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { expect, it } from 'vitest';
import { assistantAvatarIcon } from '../../src/main/features/avatars';

const root = path.resolve(__dirname, '../..');
const catalog = JSON.parse(readFileSync(path.join(root, 'src/main/data/avatars.json'), 'utf8'));

it('projects cached identities onto bundled originals without relying on retired files or names', async () => {
  const { run } = await productionAvatarSurfaces();
  expect(existsSync(path.join(root, 'src/resources/avatars/external'))).toBe(false);
  for (const cli of ['codex', 'claude', 'hermes', 'openclaw', 'opencode', 'workbuddy']) {
    const legacy = '../resources/avatars/external/' + cli + (cli === 'workbuddy' ? '.svg' : '.png');
    const runtime = { kind: 'cli', cli };
    for (const cached of [legacy, 'external-' + cli]) {
      const icon = assistantAvatarIcon(cached, 'renamed', runtime);
      expect(icon).toBe('external-' + cli);
      expect(run(`resolveAvatar("${icon}", "sky").iconImage`)).toBe('../resources/avatars/external-original/' + cli + '.webp');
    }
  }
  const unknown = { kind: 'p3394-gateway', cli: 'other' };
  expect(assistantAvatarIcon('squirrel-headset', 'Codex', unknown)).toBe('squirrel-headset');
  const missing = assistantAvatarIcon('../resources/avatars/external/codex.png', 'Codex', unknown);
  expect(run(`resolveAvatar(${JSON.stringify(missing)}, "sky").icon`)).toBe('bot');
});

it('keeps original external companions visible when a caller requests name initials', async () => {
  const context = vm.createContext({ window: { cogseed: { invoke: async () => ({ catalog }) } } });
  vm.runInContext(readFileSync(path.join(root, 'src/renderer/modules/avatar.js'), 'utf8'), context);
  await vm.runInContext('initAvatarCatalog()', context);
  for (const cli of ['codex', 'hermes', 'claude', 'openclaw', 'opencode', 'workbuddy']) {
    const html = vm.runInContext(`renderAvatarHtml('external-${cli}', 'sky', {letter:'改名', size:28})`, context);
    expect(html).toContain('avatar-img');
    expect(html).not.toContain('avatar-letter');
    expect(vm.runInContext(`externalAvatarIcon('${cli}')`, context)).toBe('external-' + cli);
  }
  expect(vm.runInContext('externalAvatarIcon("unknown")', context)).toBeUndefined();
  expect(vm.runInContext('renderAvatarHtml("code", "sky", {letter:"AB"})', context)).toContain('avatar-letter');
});

// Real catalog projection + production Renderer functions; only DOM hosts and
// the catalog IPC receipt are synthetic. No Electron GUI, task or model runs.
async function productionAvatarSurfaces() {
  const slot = { innerHTML: '', querySelector: () => null };
  const grid = { innerHTML: '', classList: { add() {}, remove() {} }, querySelectorAll: () => [] };
  const calls: string[] = [];
  const context: any = {
    cogseed: { invoke: async (channel: string) => {
      calls.push(channel);
      if (channel !== 'avatars.getCatalog') throw new Error('Unexpected IPC: ' + channel);
      return { catalog };
    } },
    createLogger: () => ({ warn() {}, error() {}, info() {} }),
    t: (key: string) => key,
    getLang: () => 'en',
    pickDesc: (row: any) => row.description || '',
    escapeHtml: (value: unknown) => String(value ?? '').replace(/"/g, '&quot;'),
    addEventListener() {},
    document: {
      getElementById: (id: string) => id === 'agents-detail-avatar' ? slot : id === 'agents-grid' ? grid : null,
      querySelector: () => null,
      querySelectorAll: () => [],
      addEventListener() {},
    },
    _groupMembersCache: new Map(), currentCid: 'avatar-integration',
    _isActorDetailTarget: () => true,
    _commanderAvatar: () => catalog.commander_default,
  };
  context.window = context;
  vm.createContext(context);
  for (const file of ['utils.js', 'ui-button.js', 'avatar.js', 'local-agents.js', 'agents.js']) {
    vm.runInContext(readFileSync(path.join(root, 'src/renderer/modules', file), 'utf8'), context, { filename: file });
  }
  const conversation = readFileSync(path.join(root, 'src/renderer/modules/conversation.js'), 'utf8');
  const start = conversation.indexOf('function _renderActorAvatarHtml(');
  const end = conversation.indexOf('\n/** Resolve an actor id', start);
  if (start < 0 || end < 0) throw new Error('Production message avatar function not found');
  vm.runInContext(conversation.slice(start, end), context, { filename: 'conversation.js#message-avatar' });
  await vm.runInContext('initAvatarCatalog()', context);
  return { context, slot, grid, calls, run: (code: string) => vm.runInContext(code, context) };
}

function imageSource(html: string): string | undefined {
  return html.match(/<img\b[^>]*\bsrc="([^"]+)"/)?.[1];
}

it('integrates every original companion through production detail, list and message surfaces without rename or status drift', async () => {
  const { context, slot, grid, calls, run } = await productionAvatarSurfaces();
  for (const cli of ['codex', 'claude', 'hermes', 'workbuddy', 'openclaw', 'opencode']) {
    const expected = '../resources/avatars/external-original/' + cli + '.webp';
    for (const kind of ['cli', 'p3394-gateway']) {
      const icon = assistantAvatarIcon('code', 'stable-external', { kind, cli });
      expect(icon).toBe('external-' + cli);
      context.fixtureAgent = { agent_id: 'stable-external', source: 'custom', icon, color: 'sky',
        runtime: { kind, cli }, name: '报销助手', enabled: true };
      const before = JSON.stringify(context.fixtureAgent);
      for (const renamed of [false, true]) {
        if (renamed) {
          context.fixtureAgent.name = '完全改名';
          context.fixtureAgent.enabled = false;
          context.fixtureAgent.dependency_state = { status: 'deps_blocked' };
        }
        run('_agentsCache=[fixtureAgent];_renderAgentDetailAvatar(fixtureAgent)');
        expect(imageSource(slot.innerHTML)).toBe(expected);
        expect(slot.innerHTML).not.toContain('<button');
        expect(imageSource(run('_agentInstalledRow(fixtureAgent,"en").avatarHtml'))).toBe(expected);
        run('renderAgentsGrid(_agentsCache)');
        expect(grid.innerHTML).toContain('data-id="stable-external"');
        expect(imageSource(grid.innerHTML)).toBe(expected);
        expect(grid.innerHTML).not.toContain('avatar-letter');
        const message = run('_renderActorAvatarHtml("stable-external")');
        expect(imageSource(message)).toBe(expected);
        expect(message).not.toContain('avatar-letter');
        expect(imageSource(run('renderAvatarButtonHtml(fixtureAgent.icon,fixtureAgent.color,{button:{label:fixtureAgent.name}})'))).toBe(expected);
        const target = { innerHTML: '', style: { width: '32px', setProperty() {} } };
        context.fixtureTarget = target;
        run('applyAvatarToElement(fixtureTarget,fixtureAgent.icon,fixtureAgent.color,fixtureAgent.agent_id)');
        expect(imageSource(target.innerHTML)).toBe(expected);
        if (!renamed) expect(JSON.stringify(context.fixtureAgent)).toBe(before);
      }
    }
  }
  expect(calls).toEqual(['avatars.getCatalog']);
});

it('uses the same six catalog images in the real external selector across availability and name changes', async () => {
  const { context, run, calls } = await productionAvatarSurfaces();
  context.fixtureMount = { innerHTML: '', dataset: { extWired: 'true' } };
  context.fixtureCards = ['codex', 'claude', 'hermes', 'workbuddy', 'openclaw', 'opencode']
    .map(type => ({ type, name: type, available: true, boundNames: [], entry: { type } }));
  run('_extCliCards=fixtureCards;_renderExternalCliCards(fixtureMount)');
  const first = context.fixtureMount.innerHTML.match(/src="[^"]+"/g);
  expect(first).toEqual(context.fixtureCards.map((row: any) => 'src="../resources/avatars/external-original/' + row.type + '.webp"'));
  run('_extCliCards.forEach(card=>{card.name="改名";card.available=false;card.boundNames=["Existing"]});_renderExternalCliCards(fixtureMount)');
  expect(context.fixtureMount.innerHTML.match(/src="[^"]+"/g)).toEqual(first);
  expect(context.fixtureMount.innerHTML).not.toContain('avatar-letter');
  expect((context.fixtureMount.innerHTML.match(/aria-disabled="true"/g) || []).length).toBe(6);
  expect(calls).toEqual(['avatars.getCatalog']);
});

it('preserves native business and Commander portraits and the unknown-runtime fallback in production message rendering', async () => {
  const { context, run } = await productionAvatarSurfaces();
  context.fixtureAgent = { agent_id: 'native-expense', name: 'Codex', source: 'custom', color: 'mint',
    icon: assistantAvatarIcon('squirrel-round-glasses', 'native-expense', { kind: 'in_process' }),
    runtime: { kind: 'in_process' }, default_model: { provider: 'cli', model: 'codex' } };
  run('_agentsCache=[fixtureAgent]');
  expect(imageSource(run('_renderActorAvatarHtml("native-expense")'))).toBe('../resources/avatars/squirrel-round-glasses.webp');
  expect(imageSource(run('_renderActorAvatarHtml("commander")'))).toBe('../resources/icons/logo.png');
  expect(assistantAvatarIcon('code', 'unknown', { kind: 'p3394-gateway', cli: 'other' })).toBe('code');
  expect(run('externalAvatarIcon("other")')).toBeUndefined();
});
