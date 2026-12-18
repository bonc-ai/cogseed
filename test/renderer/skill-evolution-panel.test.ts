import { describe, expect, it } from 'vitest';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { deferred, proposal, skillEvolutionPage } from './fixtures/skill-evolution-page';

const root = path.resolve(__dirname, '../..');

function read(relativePath: string) {
  return fs.readFileSync(path.join(root, relativePath), 'utf8').replace(/\r\n/g, '\n');
}

describe('skill evolution panel (skill detail page)', () => {
  it('mounts the evolution section in the production skill detail page', () => {
    const html = read('src/renderer/index.html');
    expect(html).toContain('id="skills-section-evolution"');
    expect(html).toContain('id="skills-evolution-panel"');
    expect(html).toContain('data-i18n="skills.evolution.label"');
  });

  it('wires list/confirm/promote through the shared IPC surface with a real click timestamp', () => {
    const source = read('src/renderer/modules/skills.js');
    expect(source).toContain("_renderSkillEvolutionPanel(source, id)");
    expect(source).toContain("window.cogseed.invoke('skills.evolution.list', { skillId: id })");
    expect(source).toContain("'skills.evolution.confirm' : 'skills.evolution.promote'");
    expect(source).toContain('acknowledgedAt: new Date().toISOString()');
    // 仅自建技能显示（E1 的服务端闸之外，界面不做误导性展示）。
    expect(source).toContain("_skillSource(source) !== 'custom'");
  });

  it('uses shared controls instead of page-local buttons', () => {
    const source = read('src/renderer/modules/skills.js');
    const panel = source.slice(source.indexOf('async function _renderSkillEvolutionPanel'));
    expect(panel).toContain('_skillUiButton({');
    expect(panel).toContain('_skillUiEmptyState({');
    expect(panel).toContain('uiStatusPill({');
    expect(panel).not.toMatch(/<button[\s>]/);
  });

  it('ships the panel copy in every locale', () => {
    for (const locale of ['zh', 'en', 'ja', 'pt']) {
      const json = JSON.parse(read(`src/renderer/locales/${locale}.json`));
      for (const key of [
        'skills.evolution.label',
        'skills.evolution.loading',
        'skills.evolution.empty_title',
        'skills.evolution.empty_hint',
        'skills.evolution.confirm',
        'skills.evolution.promote',
        'skills.evolution.action_failed',
        'skills.evolution.action_failed_with',
        'skills.evolution.list_failed',
        'skills.evolution.gate_passed',
        'skills.evolution.gate_failed',
        'common.retry',
        'skills.evolution.status_staged',
        'skills.evolution.status_confirmed',
        'skills.evolution.status_promoted',
        'skills.evolution.status_rejected',
      ]) {
        expect(typeof json[key], `${locale}:${key}`).toBe('string');
        expect(json[key].trim().length, `${locale}:${key}`).toBeGreaterThan(0);
      }
    }
  });

  it('keeps the panel styling token-based', () => {
    const css = read('src/renderer/style.css');
    const start = css.indexOf('.skills-evolution-list {');
    expect(start).toBeGreaterThan(-1);
    const block = css.slice(start, css.indexOf('.skills-evolution-hint', start));
    expect(block).toContain('var(--space-3)');
    expect(block).toContain('var(--line-default)');
    expect(block).toContain('var(--radius-card)');
    expect(block).not.toMatch(/#[0-9a-fA-F]{3,8}\b/);
  });
});

describe('production classic-script evolution async identity and recovery', () => {
  it('keeps B when A list finishes last', async () => {
    const p = skillEvolutionPage();
    await p.open('A'); const a = p.list();
    await p.open('B'); const b = p.list();
    b.pending.resolve({ proposals: [proposal('B-current')] }); await b.pending.promise; await p.flush();
    a.pending.resolve({ proposals: [proposal('A-obsolete')] }); await a.pending.promise; await p.flush();
    expect(p.panel.innerHTML).toContain('B-current');
    expect(p.panel.innerHTML).not.toContain('A-obsolete');
  });

  it('rejects an earlier A generation after A→B→A', async () => {
    const p = skillEvolutionPage();
    await p.open('A'); const a = p.list();
    await p.open('B');
    await p.open('A'); const current = p.list();
    current.pending.resolve({ proposals: [proposal('A-new')] }); await current.pending.promise; await p.flush();
    a.pending.resolve({ proposals: [proposal('A-old')] }); await a.pending.promise; await p.flush();
    expect(p.panel.innerHTML).toContain('A-new');
    expect(p.panel.innerHTML).not.toContain('A-old');
  });

  it.each(['grid', 'package', 'hidden', 'hidden-return', 'display-return', 'route'])('invalidates pending work on %s', async (leave) => {
    const p = skillEvolutionPage(); await p.open('A'); const a = p.list();
    if (leave === 'grid') p.leave();
    if (leave === 'package') p.context._showSkillAsPackageState('fixture');
    if (leave.startsWith('hidden')) {
      const pane = p.document.getElementById('connections-pane-skills'); pane.hidden = true;
      if (leave === 'hidden-return') pane.hidden = false;
    }
    if (leave === 'display-return') {
      const pane = p.document.getElementById('skills-detail-view'); pane.style.display = 'none'; pane.style.display = 'flex';
    }
    if (leave === 'route') p.event('cogseed:view-changed', { view: 'recall' });
    a.pending.resolve({ proposals: [proposal('late-hidden')] }); await a.pending.promise; await p.flush();
    expect(p.panel.innerHTML).not.toContain('late-hidden');
  });

  it('invalidates detail entry before its list starts when selection changes or leaves', async () => {
    const p = skillEvolutionPage(); const gate = deferred();
    p.context.loadSkills = () => gate.promise;
    const old = p.open('A');
    p.context.loadSkills = async () => [];
    await p.open('B'); const b = p.list();
    gate.resolve([]); await old;
    expect(p.calls.filter(c => c.channel === 'skills.evolution.list').map(c => c.args.skillId)).toEqual(['B']);
    b.pending.resolve({ proposals: [] }); await b.pending.promise; await p.flush();
    const second = deferred(); p.context.loadSkills = () => second.promise;
    const leaving = p.open('A'); p.leave(); second.resolve([]); await leaving;
    expect(p.calls.filter(c => c.channel === 'skills.evolution.list').map(c => c.args.skillId)).toEqual(['B']);
  });

  it.each(['skills-section-evolution', 'skills-detail-col'])('invalidates a hidden evolution host: %s', async (host) => {
    const p = skillEvolutionPage(); await p.open('A'); const a = p.list();
    p.document.getElementById(host).hidden = true;
    a.pending.resolve({ proposals: [proposal('late-inside-hidden')] }); await a.pending.promise; await p.flush();
    expect(p.panel.innerHTML).not.toContain('late-inside-hidden');
  });

  it('retires a waiting detail entry when a direct selection takes ownership', async () => {
    const p = skillEvolutionPage(); const gate = deferred(); p.context.loadSkills = () => gate.promise;
    const old = p.open('A');
    await p.context.selectSkillFile('custom', 'B', 'SKILL.md', null);
    gate.resolve([]); await old;
    expect(p.run('_selectedSkill.id')).toBe('B');
    expect(p.calls.filter(c => c.channel === 'skills.evolution.list')).toHaveLength(0);
  });

  it('a detached old action cannot dispatch after selection changes and returns', async () => {
    const p = skillEvolutionPage(); await p.open('A'); const a = p.list();
    a.pending.resolve({ proposals: [proposal('old-button')] }); await a.pending.promise; await p.flush();
    const old = p.button();
    await p.open('B'); await p.open('A');
    // Do not await the obsolete callback: on broken production it hangs on IPC.
    void old.click();
    expect(p.calls.filter(c => c.channel !== 'skills.evolution.list')).toHaveLength(0);
  });

  it.each([true, false])('inflight action cannot refresh or report against another generation (success=%s)', async (success) => {
    const p = skillEvolutionPage(); await p.open('A'); const a = p.list();
    a.pending.resolve({ proposals: [proposal('A-action')] }); await a.pending.promise; await p.flush();
    const click = p.button().click(); const action = p.action()!;
    expect(action.args.acknowledgedAt).toMatch(/^\d{4}-\d{2}-\d{2}T/);
    await p.open('B'); const b = p.list(); b.pending.resolve({ proposals: [proposal('B-live')] }); await b.pending.promise; await p.flush();
    action.pending.resolve({ result: { confirmed: success, reason: 'obsolete reason' } });
    // Broken implementation starts a fresh deferred list; inspect after settlement.
    await action.pending.promise; await p.flush(); await Promise.resolve();
    expect(p.calls.filter(c => c.channel === 'skills.evolution.list')).toHaveLength(2);
    expect(p.panel.innerHTML).toContain('B-live');
    expect(p.document.body.querySelectorAll('.ui-toast')).toHaveLength(0);
    await click;
  });

  it.each(['reject', 'ok:false', 'invalid'])('shows %s list failure and retries successfully without claiming empty', async (kind) => {
    const p = skillEvolutionPage(); await p.open('A'); const a = p.list();
    if (kind === 'reject') a.pending.reject(new Error('IPC <offline>'));
    else a.pending.resolve(kind === 'invalid' ? {} : { ok: false, reason: 'IPC <offline>', proposals: [] });
    await a.pending.promise.catch(() => {}); await p.flush();
    expect(p.panel.innerHTML).not.toContain(p.t('skills.evolution.empty_title'));
    expect(p.panel.innerHTML).toContain(p.t('skills.evolution.list_failed'));
    if (kind !== 'invalid') expect(p.panel.innerHTML).toContain('IPC &lt;offline&gt;');
    const click = p.retry().click(); const retry = p.list();
    retry.pending.resolve({ proposals: [proposal('retry-worked')] }); await click;
    expect(p.panel.innerHTML).toContain('retry-worked');
  });

  it.each([
    ['confirm', 'staged', { ok: false, error: 'confirm IPC failed' }],
    ['confirm', 'staged', { result: { confirmed: false, reason: 'proposal changed' } }],
    ['promote', 'confirmed', { result: { promoted: false, reason: 'gate denied' } }],
    ['promote', 'confirmed', { ok: false, reason: 'promotion IPC failed' }],
  ])('reports %s false outcome with reason and allows retry', async (act, status, response) => {
    const p = skillEvolutionPage(); await p.open('A'); const a = p.list();
    a.pending.resolve({ proposals: [proposal('retry-action', status as string)] }); await a.pending.promise; await p.flush();
    const click = p.button(act as string).click(); const action = p.action()!;
    action.pending.resolve(response); await action.pending.promise; await p.flush(); await Promise.resolve();
    const reason = (response as any).reason || (response as any).error || (response as any).result.reason;
    expect(p.document.body.querySelector('.ui-toast')?.innerHTML).toContain(reason);
    expect(p.calls.filter(c => c.channel === 'skills.evolution.list')).toHaveLength(1);
    await click;
    expect(p.button(act as string).disabled).toBe(false);
    const retry = p.button(act as string).click();
    p.action()!.pending.resolve({ result: { confirmed: true, promoted: true } });
    await p.action()!.pending.promise; await p.flush(); await Promise.resolve();
    p.list().pending.resolve({ proposals: [] }); await retry;
    expect(p.panel.innerHTML).toContain(p.t('skills.evolution.empty_title'));
  });

  it('reports a rejected action and re-enables its shared control', async () => {
    const p = skillEvolutionPage(); await p.open('A'); const a = p.list();
    a.pending.resolve({ proposals: [proposal('throw-action')] }); await a.pending.promise; await p.flush();
    const click = p.button().click(); p.action()!.pending.reject(new Error('transport rejected'));
    await p.action()!.pending.promise.catch(() => {}); await p.flush(); await Promise.resolve();
    expect(p.document.body.querySelector('.ui-toast')?.innerHTML).toContain('transport rejected');
    expect(p.calls.filter(c => c.channel === 'skills.evolution.list')).toHaveLength(1);
    await click; expect(p.button().disabled).toBe(false);
  });

  it('uses current source as well as id and hides noncustom selections', async () => {
    const p = skillEvolutionPage(); await p.open('A'); const a = p.list();
    await p.open('A', 'marketplace');
    a.pending.resolve({ proposals: [proposal('custom-obsolete')] }); await a.pending.promise; await p.flush();
    expect(p.panel.innerHTML).toBe('');
    expect(p.document.getElementById('skills-section-evolution').style.display).toBe('none');
  });

  it('rerenders loading, errors, empty and action labels for all four locales on i18n-change', async () => {
    const p = skillEvolutionPage(); await p.open('A'); const a = p.list();
    for (const lang of ['zh', 'en', 'ja', 'pt']) {
      await p.language(lang); expect(p.panel.innerHTML).toContain(p.t('skills.evolution.loading'));
    }
    a.pending.resolve({ ok: false, error: 'fixture offline' }); await a.pending.promise; await p.flush();
    for (const lang of ['zh', 'en', 'ja', 'pt']) {
      await p.language(lang);
      expect(p.panel.innerHTML).toContain(p.t('skills.evolution.list_failed'));
      expect(p.retry().innerHTML).toContain(p.t('common.retry'));
    }
    const retry = p.retry().click(); p.list().pending.resolve({ proposals: [] }); await retry;
    await p.language('zh'); expect(p.panel.innerHTML).toContain(p.t('skills.evolution.empty_title'));
    await p.open('A'); const next = p.list(); next.pending.resolve({ proposals: [proposal('localized', 'confirmed')] }); await next.pending.promise; await p.flush();
    for (const lang of ['en', 'ja', 'pt', 'zh']) {
      await p.language(lang); expect(p.button('promote').innerHTML).toContain(p.t('skills.evolution.promote'));
    }
    expect(p.calls.filter(c => c.channel === 'skills.evolution.list')).toHaveLength(3);
  });
});


describe('retained detail return lifecycle', () => {
  it('restores a fresh loaded list through production Connections tab navigation', async () => {
    const p = skillEvolutionPage(); p.tab('skills'); await p.flush(); await p.open('A');
    const first = p.list(); first.pending.resolve({ proposals: [proposal('before-leave')] }); await p.flush();
    const old = p.button();
    p.tab('agents'); await p.flush();
    expect(p.panel.innerHTML).toBe('');
    expect(p.calls.filter(c => c.channel === 'skills.evolution.list')).toHaveLength(1);
    p.tab('skills'); await p.flush();
    expect(p.calls.filter(c => c.channel === 'skills.evolution.list')).toHaveLength(2);
    expect(p.list().args.skillId).toBe('A');
    void old.click(); expect(p.action()).toBeUndefined();
    p.list().pending.resolve({ proposals: [proposal('after-return', 'confirmed')] }); await p.flush();
    expect(p.panel.innerHTML).toContain('after-return');
    expect(p.button('promote')).not.toBeNull();
    p.tab('skills'); await p.flush(); await p.flush();
    expect(p.calls.filter(c => c.channel === 'skills.evolution.list')).toHaveLength(2);
  });

  it('restores list error and working retry after returning to a retained detail', async () => {
    const p = skillEvolutionPage(); await p.open('A');
    p.list().pending.resolve({ ok: false, error: 'before leave error' }); await p.flush();
    const oldRetry = p.retry();
    p.tab('agents'); await p.flush(); p.tab('skills'); await p.flush();
    expect(p.calls.filter(c => c.channel === 'skills.evolution.list')).toHaveLength(2);
    void oldRetry.click();
    expect(p.calls.filter(c => c.channel === 'skills.evolution.list')).toHaveLength(2);
    p.list().pending.resolve({ ok: false, reason: 'fresh return error' }); await p.flush();
    expect(p.panel.innerHTML).toContain('fresh return error');
    const retry = p.retry().click();
    expect(p.calls.filter(c => c.channel === 'skills.evolution.list')).toHaveLength(3);
    p.list().pending.resolve({ proposals: [proposal('returned-retry')] }); await retry;
    expect(p.panel.innerHTML).toContain('returned-retry');
  });

  it.each([false, true])('retires inflight list and creates one fresh owner on return (same tick=%s)', async (sameTick) => {
    const p = skillEvolutionPage(); await p.open('A'); const old = p.list();
    p.tab('agents'); if (!sameTick) await p.flush();
    p.tab('skills'); await p.flush();
    expect(p.calls.filter(c => c.channel === 'skills.evolution.list')).toHaveLength(2);
    const fresh = p.list();
    old.pending.resolve({ proposals: [proposal('obsolete-list')] }); await p.flush();
    expect(p.panel.innerHTML).not.toContain('obsolete-list');
    fresh.pending.resolve({ proposals: [proposal('fresh-owner')] }); await p.flush();
    expect(p.panel.innerHTML).toContain('fresh-owner');
    await p.flush(); expect(p.calls.filter(c => c.channel === 'skills.evolution.list')).toHaveLength(2);
  });

  it.each([true, false])('stale inflight action cannot refresh or report into restored generation (success=%s)', async (success) => {
    const p = skillEvolutionPage(); await p.open('A');
    p.list().pending.resolve({ proposals: [proposal('old-action')] }); await p.flush();
    const click = p.button().click(); const action = p.action()!;
    p.tab('agents'); await p.flush();
    action.pending.resolve({ result: { confirmed: success, reason: 'obsolete action reason' } }); await click; await p.flush();
    expect(p.calls.filter(c => c.channel === 'skills.evolution.list')).toHaveLength(1);
    expect(p.document.body.querySelectorAll('.ui-toast')).toHaveLength(0);
    p.tab('skills'); await p.flush();
    expect(p.calls.filter(c => c.channel === 'skills.evolution.list')).toHaveLength(2);
    p.list().pending.resolve({ proposals: [proposal('restored-after-action')] }); await p.flush();
    expect(p.panel.innerHTML).toContain('restored-after-action');
  });

  it('restores through retained visibility and the production detail refresh without duplicate requests', async () => {
    const p = skillEvolutionPage(); await p.open('A');
    p.list().pending.resolve({ proposals: [] }); await p.flush();
    p.event('cogseed:view-changed', { view: 'recall' });
    p.document.getElementById('panel-connections').classList.remove('active'); await p.flush();
    await p.context.refreshSelectedSkillDetail(); await p.flush();
    expect(p.calls.filter(c => c.channel === 'skills.evolution.list')).toHaveLength(1);
    p.document.getElementById('panel-connections').classList.add('active');
    p.event('cogseed:view-changed', { view: 'skills' });
    await p.context.refreshSelectedSkillDetail(); await p.flush();
    expect(p.calls.filter(c => c.channel === 'skills.evolution.list')).toHaveLength(2);
    p.list().pending.resolve({ proposals: [proposal('deep-link-return')] }); await p.flush();
    expect(p.panel.innerHTML).toContain('deep-link-return');
    await p.context.refreshSelectedSkillDetail(); await p.flush();
    expect(p.calls.filter(c => c.channel === 'skills.evolution.list')).toHaveLength(2);
  });

  it('does not issue recovery requests after grid reset or package replacement', async () => {
    const p = skillEvolutionPage(); await p.open('A');
    p.list().pending.resolve({ proposals: [] }); await p.flush();
    p.tab('agents'); await p.flush(); p.leave(); p.tab('skills'); await p.flush();
    expect(p.calls.filter(c => c.channel === 'skills.evolution.list')).toHaveLength(1);
    await p.open('B'); p.list().pending.resolve({ proposals: [] }); await p.flush();
    p.tab('agents'); await p.flush(); p.context._showSkillAsPackageState('fixture'); p.tab('skills'); await p.flush();
    expect(p.calls.filter(c => c.channel === 'skills.evolution.list')).toHaveLength(2);
  });
});
