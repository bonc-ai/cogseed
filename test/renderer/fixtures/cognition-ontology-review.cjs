// Production renderer, preload and registered IPC against disposable synthetic data.
const { app, BrowserWindow, ipcMain, session } = require('electron');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const repo = path.resolve(__dirname, '../../..');
const temporary = fs.mkdtempSync(path.join(os.tmpdir(), 'cognition-ontology-review-'));
process.env.COGSEED_WORKSPACE_ROOT = temporary;
process.env.CORE_AGENT_AUTH_DIR = path.join(temporary, 'sdk-auth');
for (const key of Object.keys(process.env)) if (/(?:API_KEY|AUTH_TOKEN|ACCESS_TOKEN)$/.test(key)) delete process.env[key];
app.setPath('userData', path.join(temporary, 'electron'));
require('tsx/cjs'); require('tsx/esm/api').register();
const load = file => require(path.join(repo, 'src/main', file));
const uid = 'synthetic-ontology-review-user';
const outcome = { dataRoot: temporary, passed: [], failed: [], screenshots: [], evidenceReads: 0, actions: [] };
const denied = () => { throw new Error('network unavailable in isolated detail-cache acceptance'); };
globalThis.fetch = async () => denied();
for (const protocol of ['node:http', 'node:https']) { const client = require(protocol); client.request = client.get = denied; }
let window, bootComplete;
const bootReady = new Promise(resolve => { bootComplete = resolve; });
const originalHandle = ipcMain.handle.bind(ipcMain);
ipcMain.handle = (channel, listener) => originalHandle(channel, channel === 'cogseed.invoke' ? async (event, envelope) => {
  if (envelope?.channel === 'log.record' && envelope.payload?.module === 'boot' && /^boot total/.test(envelope.payload.message)) bootComplete();
  if (envelope?.channel === 'recall.reviewEvidence.read') outcome.evidenceReads++;
  const result = await listener(event, envelope);
  if (envelope?.channel?.startsWith('recall.candidates.')) outcome.actions.push({ channel: envelope.channel, ok: result.ok, error: result.error });
  return result;
} : listener);
load('ipc/index.ts').register(); ipcMain.handle = originalHandle;
originalHandle('cogseed.env', () => ({ ok: true, platform: process.platform, isDev: true }));
originalHandle('cogseed.ping', () => ({ ok: true, pong: 'pong' }));
const table = JSON.parse(fs.readFileSync(path.join(repo, 'src/renderer/locales/zh.json'), 'utf8'));
ipcMain.on('cogseed:bootI18n', event => { event.returnValue = { ok: true, lang: 'zh', tables: { zh: table } }; });
const delay = ms => new Promise(resolve => setTimeout(resolve, ms || 60));
const js = async code => {
  const result = await window.webContents.executeJavaScript(`(async()=>{try{return {value:await (${code})};}catch(e){return {error:e.stack||String(e)};}})()`);
  if (result.error) throw new Error(result.error); return result.value;
};
const check = (name, ok) => (ok ? outcome.passed : outcome.failed).push(name);
async function waitFor(name, predicate) {
  const until = Date.now() + 12000;
  while (Date.now() < until) { if (await predicate()) return; await delay(); }
  throw new Error('UI did not settle: ' + name);
}
async function key(keyCode) {
  window.webContents.sendInputEvent({ type: 'keyDown', keyCode });
  if (keyCode === 'Enter') window.webContents.sendInputEvent({ type: 'char', keyCode: '\r' });
  window.webContents.sendInputEvent({ type: 'keyUp', keyCode });
  await delay();
}
async function activate(selector) {
  await js(`document.querySelector(${JSON.stringify(selector)}).focus()`);
  await js(`document.querySelector(${JSON.stringify(selector)}).click()`);
  await delay();
}
/**
 * Resize to a layout viewport, not to a window frame.
 *
 * A desktop smaller than the request clamps the window at creation (the Windows
 * CI runner is 1024x768, so a 1512x949 request lands near 1008x689 and drops the
 * layout into its narrow branch). `setContentSize` is honoured there, and the
 * measured viewport is checked so a host that refuses fails loudly instead of
 * silently asserting the wrong layout.
 */
async function setViewport(width, height) {
  window.setContentSize(width, height);
  await delay(150);
  const actual = window.getContentBounds();
  if (actual.width !== width || actual.height !== height)
    throw new Error(`viewport ${actual.width}x${actual.height} cannot be pinned to ${width}x${height}`);
}
async function capture(name) {
  await js('new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve)))');
  const file = path.join(temporary, name + '.png');
  fs.writeFileSync(file, (await window.webContents.capturePage()).toPNG()); outcome.screenshots.push(file);
}
app.whenReady().then(async () => {
  try {
    load('features/users.ts').activateUser(uid); load('features/onboarding_state.ts').setOnboardingCompleted(true);
    load('i18n.ts').setCurrentLang('zh'); load('i18n.ts').setCurrentUiLang('zh');
    const at = new Date().toISOString();
    await load('features/cognition_bridge.ts').replaceCognitionSources(uid, { mode: 'unified', revision: 1,
      records: { 'ability-assets': {}, candidates: {} }, po: { groups: [], trash: [] }, pendingProjection: false, migratedAt: at });
    const ontology = load('features/cognition/ontology/service.ts');
    await ontology.commitOntologyCommand(uid, { commandId: 'synthetic-ontology', expectedRevision: 0, actions: [
      { intent: 'create', recordId: 'module-review', sourceLabel: '合成设备规范', record: { kind: 'module', name: '设备管理', description: '设备检查规范', scope: { kind: 'personal' } } },
      { intent: 'create', recordId: 'type-review', sourceLabel: '合成设备规范', record: { kind: 'definition', definitionKind: 'type', moduleId: 'module-review', name: '设备', description: '需要检查的设备', subjectTypes: [], objectTypes: [], valueType: 'entity', cardinality: 'many', cardinalityAnchor: 'subject' } },
      { intent: 'create', recordId: 'def-review', sourceLabel: '合成设备规范', record: { kind: 'definition', moduleId: 'module-review', name: '设备维护、交接与异常处置期间的检查周期及记录要求', description: '', definitionKind: 'attribute',
        subjectTypes: ['type-review'], objectTypes: [], valueType: 'text', cardinality: 'one', cardinalityAnchor: 'subject' } },
    ] });
    const candidates = load('features/recall/candidate-service.ts'), jobId = 'ontology-review-job';
    const candidateId = candidates.candidateIdForCaptureKey(jobId);
    const description = '记录设备检查的周期，按维护计划填写。';
    const plan = load('features/recall/ontology-formation.ts').parseOntologyFormationProposal(ontology.readOntologyDocument(uid), candidateId,
      { reason: '为检查周期补充说明，保留设备类型、文本取值和使用权限。', evidence: ['m1'],
        actions: [{ intent: 'update', recordId: 'def-review', expectedVersion: 1, sourceLabel: 'Synthetic user evidence', patch: { description } }] }, '补充说明', at, 'ontology');
    const { createNightlyCandidateFixture } = require(path.join(repo, 'test/helpers/nightly-formation-fixture.ts'));
    await createNightlyCandidateFixture(uid, { proposalTarget: 'ontology', captureKey: jobId, judgment: '补充属性描述，不改变结构。', summary: '检查周期',
      evidenceSummary: '补充含义说明', suggestedType: 'cognition', suggestedScope: 'general', suggestedAction: 'create', risk: 'low', sourceRefs: [], evidenceRefs: [],
      ontologyFormation: plan });
    session.defaultSession.webRequest.onBeforeRequest({ urls: ['http://*/*', 'https://*/*'] }, (_details, callback) => callback({ cancel: true }));
    // `useContentSize` pins the *layout* viewport to 1512x949 instead of letting window
    // chrome decide it; `enableLargerThanScreen` (macOS) stops a small CI screen from
    // clamping the hidden window. A Windows desktop smaller than the request still
    // clamps it at creation, so the viewport is re-applied and verified below.
    window = new BrowserWindow({ show: false, width: 1512, height: 949, useContentSize: true, enableLargerThanScreen: true, webPreferences: { sandbox: true, contextIsolation: true, backgroundThrottling: false, preload: path.join(repo, 'src/main/preload.js') } });
    await setViewport(1512, 949);
    load('features/recall/store-events.ts').setCognitionChangeBroadcaster(notice => window.webContents.send('cognition:changed', notice));
    await window.loadFile(path.join(repo, 'src/renderer/index.html'));
    await Promise.race([bootReady, delay(15000).then(() => { throw new Error('Renderer boot did not complete'); })]);
    await js(`(async()=>{await loadRendererFeature('recall');setView('recall');await CogAssets.loadRoute();CogAssets.router.go({name:'activity',candidateId:${JSON.stringify(candidateId)}});})()`);
    await waitFor('ontology review', () => js(`!!document.querySelector('[data-act="cand-adopt-with-form"]:not([disabled])')`));
    check('read view shows actual result, previous value and update identity without empty cognition fields', await js(`(() => { const card=document.querySelector('.ca-activity-detail');const facts=card.querySelector('.ca-library-facts').textContent;return card.textContent.includes(${JSON.stringify(description)}) && facts.includes('本体记录') && facts.includes('基于 v1') && Array.from(card.querySelectorAll('.ca-library-facts .tag')).some(t=>t.textContent.includes('建议更新')) && card.textContent.includes('未记录') && !card.querySelector('input,textarea,select') && !card.textContent.includes('使用边界') && !card.querySelector('.ca-review-changes').textContent.includes('允许的主体类型'); })()`));
    check('review leads with changes and uses the fixed save label', await js(`(() => { const body=document.querySelector('.ca-activity-detail-body').textContent, button=document.querySelector('[data-act="cand-adopt-with-form"]');return body.indexOf('本次变化')>=0 && body.indexOf('本次变化')<body.indexOf('拟保存内容') && button.textContent.trim() === '确认保存'; })()`));
    check('footer has four named actions and result is visible above the fold', await js(`(() => { const buttons=[...document.querySelectorAll('.ca-activity-detail-footer button')];const body=document.querySelector('.ca-review-ontology-change .content-text').getBoundingClientRect();return buttons.length===4 && buttons.every(b=>b.textContent.trim()) && body.bottom<document.querySelector('.ca-activity-detail-footer').getBoundingClientRect().top; })()`));
    // 宽屏（>1100px 且 >500px 高）详情是原始比例的右栏（400px、整栏高度）；窄屏按产品
    // 既有契约铺成覆盖层（min(900px, 100vw-48px)）。小屏 Windows runner 会落到窄屏分支，
    // 断言按实际视口选择对应形态，而不是强求宽屏。类型层级沿用卡片的语义 token。
    const typeScale = await js(`(() => {
      const q=s=>document.querySelector(s), css=s=>getComputedStyle(q(s));
      const card=q('.ca-activity-detail'), cardStyle=getComputedStyle(card);
      const token=name=>cardStyle.getPropertyValue(name).trim();
      const viewport={ width:innerWidth, height:innerHeight, pixelRatio:devicePixelRatio };
      const contentStyle=css('.ca-review-ontology-change .content-text');
      const contentSize=Number.parseFloat(contentStyle.fontSize);
      const wide=innerWidth>1100&&innerHeight>500;
      return {
        viewport,
        cardWidth:card.getBoundingClientRect().width,
        expectedWidth:wide?400:Math.min(900,innerWidth-48),
        expectedMode:wide?'panel':'modal',
        panelOpen:!!card.closest('.ca-activity-layout'),
        modalOpen:!!card.closest('.ca-activity-modal-overlay'),
        titleToken:token('--detail-title'), headingToken:token('--detail-heading'),
        bodyToken:token('--detail-body'), labelToken:token('--detail-label'),
        titleSize:Number.parseFloat(css('.ca-detail-head h2').fontSize),
        headingSize:Number.parseFloat(css('.ca-review-ontology h3').fontSize),
        bodySize:contentSize,
        lineHeightRatio:Number.parseFloat(contentStyle.lineHeight)/contentSize,
        factsTop:q('.ca-library-facts').getBoundingClientRect().top,
        titleBottom:q('.ca-detail-head h2').getBoundingClientRect().bottom,
        beforeAfter:!!q('.ca-detail-after,.ca-detail-before'),
        openDisclosures:[...q('.ca-detail-body').querySelectorAll('details[data-activity-disclosure]')].filter(el=>el.open).length,
      };
    })()`);
    outcome.typeScale = typeScale;
    const detailModeMatches = typeScale.expectedMode === 'panel'
      ? typeScale.panelOpen && !typeScale.modalOpen
      : typeScale.modalOpen && !typeScale.panelOpen;
    check('detail type scale and white reading surface match the library contract',
      detailModeMatches
      && Math.abs(typeScale.cardWidth - typeScale.expectedWidth) <= 1
      && typeScale.titleToken === '18px' && typeScale.headingToken === '14px'
      && typeScale.bodyToken === '15px' && typeScale.labelToken === '13px'
      && typeScale.titleSize === 18 && typeScale.headingSize === 14 && typeScale.bodySize === 15
      && Math.abs(typeScale.lineHeightRatio - 1.6) <= 0.01
      && typeScale.factsTop >= typeScale.titleBottom - 0.5
      && !typeScale.beforeAfter && typeScale.openDisclosures === 0);
    outcome.geometry = await js(`['.ca-detail-head','.ca-detail-body','.ca-review-ontology','.ca-review-ontology-change'].map(s=>{const e=document.querySelector(s),c=getComputedStyle(e),r=e.getBoundingClientRect();return {selector:s,top:r.top,bottom:r.bottom,padding:c.padding,margin:c.margin,gap:c.gap,display:c.display};})`);
    await capture('ontology-review-desktop');
    await activate('[data-activity-disclosure] > summary');
    check('expanded structure keeps readable labels and values with no horizontal overflow', await js(`(() => {
      const panel=document.querySelector('.ca-detail-body'), dt=panel.querySelector('details dt'), dd=panel.querySelector('details dd');
      return getComputedStyle(dt).fontSize==='13px' && getComputedStyle(dd).fontSize==='15px'
        && panel.scrollWidth<=panel.clientWidth
        && panel.textContent.includes('设备');
    })()`));
    await js(`document.querySelector('.ca-detail-body').scrollTop=360`);
    await capture('ontology-review-expanded');
    await activate('[data-activity-disclosure] > summary');
    await js(`document.querySelector('.ca-detail-body').scrollTop=0`);
    await activate('[data-act="activity-edit"]');
    // The edit card replaces the reading card on a later render pass, and its
    // container may still move focus while mounting: settle before asserting.
    await waitFor('edit form focus', () => js(`document.activeElement?.dataset?.f === 'judgment'`));
    check('edit mode names the instructions and keeps confirmation out of the editor', await js(`!!document.querySelector('[data-f="judgment"]') && !document.querySelector('[data-act="cand-adopt-with-form"]') && document.activeElement.dataset.f==='judgment'`));
    await js(`(()=>{const f=document.querySelector('[data-f="judgment"]');f.value='保留设备类型，不增加频率示例。';f.dispatchEvent(new Event('input',{bubbles:true}));})()`);
    await activate('[data-act="activity-edit-cancel"]');
    await waitFor('unsaved prompt', () => js(`!!document.querySelector('.ui-modal-overlay')`));
    check('cancel protects unsaved instructions', await js(`document.querySelector('.ui-modal-overlay').textContent.includes('尚未保存')`));
    await js(`[...document.querySelectorAll('.ui-modal-overlay button')].find(button=>button.textContent.trim()==='取消').click()`); await delay();
    await setViewport(900, 740); await activate('[data-act="activity-select"]');
    check('narrow editor retains draft and reachable save', await js(`document.querySelector('[data-f="judgment"]').value==='保留设备类型，不增加频率示例。' && document.querySelector('[data-act="activity-save-draft"]').getBoundingClientRect().bottom<=innerHeight`));
    await capture('ontology-edit-narrow');
    await activate('[data-act="activity-edit-cancel"]');
    await waitFor('discard prompt', () => js(`!!document.querySelector('.ui-modal-overlay')`));
    await js(`[...document.querySelectorAll('.ui-modal-overlay button')].find(button=>button.textContent.trim()==='确认').click()`); await delay();
    check('discard returns focus to edit and leaves source untouched', await js(`document.activeElement.dataset.act==='activity-edit' && !document.querySelector('[data-f="judgment"]')`) && ontology.readOntologyDocument(uid).records['def-review'].version === 1);
    await capture('ontology-review-narrow');
    await setViewport(1200, 480);
    check('low window keeps content scrollable and actions reachable', await js(`(() => {const body=document.querySelector('.ca-activity-detail-body');return body.scrollHeight>body.clientHeight && [...document.querySelectorAll('.ca-activity-detail-footer button')].every(b=>b.getBoundingClientRect().bottom<=innerHeight && b.getBoundingClientRect().height>=32);})()`));
    await capture('ontology-review-low');
    await key('Escape');
    check('escape closes the detail card and restores list focus', await js(`!document.querySelector('.ca-activity-modal-overlay') && document.activeElement.dataset.act==='activity-select'`));
    await setViewport(1512, 949); await activate('[data-act="activity-select"]');
    await activate('[data-act="cand-adopt-with-form"]');
    await waitFor('saved ontology', async () => ontology.readOntologyDocument(uid).records['def-review'].version === 2);
    const saved = await candidates.readRecallCandidate(uid, candidateId);
    check('confirmation saves the displayed ontology text and no cognition asset', ontology.readOntologyDocument(uid).records['def-review'].description===description && saved.status==='integrated' && (await load('features/recall/asset-service.ts').listAbilityAssets(uid)).length===0);
    await js(`CogAssets.router.go({name:'activity',activityView:'done',candidateId:${JSON.stringify(candidateId)}})`);
    await waitFor('saved readonly view', () => js(`document.querySelector('.ca-activity-detail')?.textContent.includes('本次保存内容')`));
    check('processed view retains content without editing or confirmation', await js(`document.querySelector('.ca-activity-detail').textContent.includes(${JSON.stringify(description)}) && !document.querySelector('[data-act="activity-edit"],[data-act="cand-adopt-with-form"]')`));
    await capture('ontology-review-saved');
    await js(`CogAssets.openPersonalOntology({moduleId:'module-review',recordId:'def-review'})`);
    await waitFor('ontology inline inspector',()=>js(`!!document.querySelector('.ont-inspector.ca-detail-card')`));
    check('ontology inspector shares the field contract without changing its inline position',await js(`(() => {
      const panel=document.querySelector('.ont-inspector'), row=panel.querySelector('.ontology-ws-detail-row');
      return getComputedStyle(panel.querySelector('h2')).fontSize==='18px' && getComputedStyle(row.querySelector('b')).fontSize==='13px'
        && getComputedStyle(row.querySelector('span')).fontSize==='15px' && getComputedStyle(panel).position!=='fixed'
        && getComputedStyle(panel.querySelector('.ca-detail-title-row')).borderTopWidth==='0px';
    })()`));
    await capture('ontology-inline-detail');
    check('ontology document stacks conclusions above structure and sources in a wide content container', await js(`(() => {
      const scroll=document.querySelector('.ont-is-document .ont-document-scroll'), doc=document.querySelector('.ont-scan-document'), main=document.querySelector('.ont-scan-main'), side=document.querySelector('.ont-scan-side');
      return getComputedStyle(doc).display==='block' && main.getBoundingClientRect().bottom<=side.getBoundingClientRect().top
        && doc.querySelector('#ontology-doc-conclusions') && side.querySelector('#ontology-doc-sources') && scroll.scrollWidth<=scroll.clientWidth;
    })()`));
    await capture('ontology-document-wide');
    await setViewport(900,740);
    check('ontology document returns to one column without horizontal overflow in a narrow container', await js(`(() => {
      const scroll=document.querySelector('.ont-is-document .ont-document-scroll'), doc=document.querySelector('.ont-scan-document');
      return getComputedStyle(doc).display==='block' && scroll.scrollWidth<=scroll.clientWidth
        && doc.querySelector('#ontology-doc-conclusions') && doc.querySelector('#ontology-doc-sources');
    })()`));
    await capture('ontology-document-narrow');
    await setViewport(1512,949);
    await activate('.ont-inspector [data-ontology-action="record-details"]');
    await waitFor('ontology history detail',()=>js(`!!document.querySelector('.ca-detail-record-page .ontology-ws-history')`));
    check('ontology version details keep the same paragraph and label roles',await js(`(() => {
      const page=document.querySelector('.ca-detail-record-page');
      return getComputedStyle(page.querySelector('.ontology-ws-detail-row b')).fontSize==='13px'
        && getComputedStyle(page.querySelector('.ontology-ws-detail-row')).fontSize==='15px'
        && page.getBoundingClientRect().width<=860 && getComputedStyle(page).paddingLeft==='24px';
    })()`));
    await capture('ontology-version-detail');
  } catch (error) { outcome.failed.push(error.stack || String(error));
    if (window) { outcome.pageError = await js(`Array.from(document.querySelectorAll('[role=dialog], .ui-toast')).map(el=>el.textContent).join('\\n')`).catch(()=>''); await capture('ontology-review-failure').catch(()=>{}); }
  } finally {
    fs.writeFileSync(path.join(temporary, 'result.json'), JSON.stringify(outcome, null, 2));
    // Same exit contract as the other renderer fixtures: flush the result line,
    // then exit immediately. Destroying the window first tears the renderer down
    // while Chromium may still be posting to its IO completion port, which aborts
    // the process (STATUS_BREAKPOINT, 0x80000003) after a fully passing run.
    process.stdout.write('@@ONTOLOGY_REVIEW_UI@@' + JSON.stringify(outcome) + '\n',
      () => app.exit(outcome.failed.length ? 1 : 0));
  }
});
