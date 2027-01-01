const { app, BrowserWindow, ipcMain, session } = require('electron');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { openBotModule } = require('./bot-workbench-nav.cjs');

const root = path.resolve(__dirname, '../../..');
const rendererEntry = path.resolve(process.argv[2]);
const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'cogseed-react-kstar-'));
process.env.COGSEED_WORKSPACE_ROOT = path.join(profile, 'data');
process.env.COGSEED_VARIANT_BASE_DIR = path.join(profile, 'variants');
process.env.NODE_ENV = 'test';
app.setPath('userData', path.join(profile, 'electron'));
require('tsx/cjs');
require('tsx/esm/api').register();
const load = file => require(path.join(root, 'src/main', file));
const uid = 'react-kstar-fixture';
const refreshOnly = process.env.COGSEED_VERIFY_KSTAR_REFRESH_ONLY === '1';
const tables = Object.fromEntries(['zh', 'en'].map(lang => [lang,
  JSON.parse(fs.readFileSync(path.join(root, `src/renderer/locales/${lang}.json`), 'utf8'))]));
const ids = {
  met: 'env-fixture-met',
  notMet: 'env-fixture-not-met',
  skip: 'env-fixture-skip',
  routine: 'env-fixture-routine',
  confirmed: 'env-fixture-confirmed',
};
let window;

async function waitFor(label, condition, timeout = 8000) {
  const end = Date.now() + timeout;
  while (Date.now() < end) {
    if (await condition()) return;
    await new Promise(resolve => setTimeout(resolve, 30));
  }
  throw new Error(`${label} did not settle`);
}

async function seed() {
  load('features/users.ts').activateUser(uid);
  load('features/onboarding_state.ts').setOnboardingCompleted(true);
  const assistant = await load('features/agents.ts').createPersonalAssistantForUser(uid, {
    name: 'KSTAR fixture assistant', instructions: 'isolated fixture',
  });
  await load('features/personal_bot.ts').addPersonalBotToShelf(uid, assistant.agent_id);
  const conversation = await load('features/chats.ts').createConversation(uid, {
    title: 'KSTAR fixture conversation', personalBotAgentId: assistant.agent_id, agentId: assistant.agent_id,
  });
  const envelopes = load('features/kstar/envelope-store.ts');
  const at = '2026-12-01T00:00:00.000Z';

  async function addEnvelope({ id, title, triggerKind, confirmation, outcome, attribution, expected, actual, verdict }) {
    await envelopes.openOrGetBotKstarEnvelope(uid, {
      id,
      botId: assistant.agent_id,
      conversationId: conversation.conversation_id,
      engineTrack: 'cogseed-native',
      triggerKind,
      learningPolicy: 'allowed',
      title,
      goalText: `Goal for ${title}`,
    });
    await envelopes.updateBotKstarEnvelope(uid, id, current => ({
      ...current,
      phase: 'closed',
      closedAt: at,
      updatedAt: at,
      forecast: {
        forecastId: `forecast-${id}`,
        summary: `Forecast for ${title}`,
        acceptanceSignals: ['deliver result'],
        frozenAt: at,
        source: 'model_forecast',
      },
      evidence: {
        ...current.evidence,
        finalStatus: 'completed',
        finalText: actual,
        producedFiles: [`${id}.md`],
      },
      terminalVerdict: { verdict, reasons: [], checkedAt: at, replanCount: 0 },
      ...(confirmation ? { userConfirmation: confirmation } : {}),
      review: {
        reviewId: `review-${id}`,
        status: 'completed',
        outcome,
        attribution,
        attributionScope: 'global',
        expectedResult: expected,
        actualResult: actual,
        reason: `Reason for ${title}`,
        lesson: `Lesson for ${title}`,
        confidence: 0.9,
        evidenceGrade: 'hard',
        updatedAt: at,
      },
    }));
  }

  await addEnvelope({
    id: ids.met, title: 'Met episode', triggerKind: 'interactive',
    confirmation: { status: 'pending' }, outcome: 'met_expected', attribution: 'execution_gap',
    expected: 'Expected for Met episode', actual: 'Actual for Met episode', verdict: 'met',
  });
  await addEnvelope({
    id: ids.notMet, title: 'Not met episode', triggerKind: 'interactive',
    confirmation: { status: 'pending' }, outcome: 'worse_than_expected', attribution: 'rule_gap',
    expected: 'Expected for Not met episode', actual: 'Actual for Not met episode', verdict: 'not_met',
  });
  await addEnvelope({
    id: ids.skip, title: 'Skip episode', triggerKind: 'interactive',
    confirmation: { status: 'pending' }, outcome: 'unclear', attribution: 'unclear',
    expected: 'Expected for Skip episode', actual: 'Actual for Skip episode', verdict: 'unknown',
  });
  await addEnvelope({
    id: ids.routine, title: 'Routine episode', triggerKind: 'routine',
    confirmation: { status: 'pending' }, outcome: 'met_expected', attribution: 'execution_gap',
    expected: 'Expected for Routine episode', actual: 'Actual for Routine episode', verdict: 'met',
  });
  await addEnvelope({
    id: ids.confirmed, title: 'Confirmed episode', triggerKind: 'delegated',
    confirmation: { status: 'met', decidedAt: at }, outcome: 'met_expected', attribution: 'execution_gap',
    expected: 'Expected for Confirmed episode', actual: 'Actual for Confirmed episode', verdict: 'met',
  });
}

app.whenReady().then(async () => {
  session.defaultSession.webRequest.onBeforeRequest({ urls: ['http://*/*', 'https://*/*'] },
    (_details, callback) => callback({ cancel: true }));
  globalThis.fetch = async () => { throw new Error('Network is disabled in the KSTAR fixture'); };
  await seed();

  window = new BrowserWindow({
    show: false, width: 1280, height: 800,
    webPreferences: {
      sandbox: true, contextIsolation: true, backgroundThrottling: false,
      preload: path.join(root, 'src/main/preload.js'),
    },
  });
  load('ipc/security.ts').bindMainRendererIpc(window.webContents, rendererEntry);
  // Fail the inbox read after a real write, or hold the result of a decision while the user navigates.
  let failInboxRead = false;
  let holdDecision;
  let decisions = 0;
  let edits = 0;
  const handle = ipcMain.handle;
  ipcMain.handle = function (name, handler) {
    if (name !== 'cogseed.invoke') return handle.call(this, name, handler);
    return handle.call(this, name, async (event, request) => {
      if (failInboxRead && request.channel === 'cognition.inbox.list') return { ok: false, error: 'Inbox unavailable' };
      if (request.channel === 'cognition.inbox.update') edits++;
      if (request.channel === 'cognition.inbox.resolve') {
        decisions++;
        if (holdDecision) await holdDecision.promise;
      }
      return handler(event, request);
    });
  };
  try { load('ipc/index.ts').register(); } finally { ipcMain.handle = handle; }
  ipcMain.handle('cogseed.env', () => ({ ok: true, platform: process.platform, isDev: true }));
  ipcMain.on('cogseed:bootI18n', event => { event.returnValue = { ok: true, lang: 'zh', tables }; });
  await window.loadFile(rendererEntry);

  const run = code => window.webContents.executeJavaScript(code, true);
  const query = selector => `document.querySelector(${JSON.stringify(selector)})`;
  const visible = selector => run(`Boolean(${query(selector)}?.getClientRects().length)`);
  const absent = selector => run(`!${query(selector)}`);
  const text = selector => run(`(${query(selector)}?.textContent || '')`);
  const click = async selector => {
    await waitFor(`visible ${selector}`, () => visible(selector));
    await run(`${query(selector)}.click()`);
  };
  const setValue = async (selector, value) => {
    const result = await run(`(() => {
      try {
        const element = ${query(selector)};
        if (!element) return { ok: false, error: 'missing control' };
        const prototype = element instanceof HTMLSelectElement ? HTMLSelectElement.prototype
          : element instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
        Object.getOwnPropertyDescriptor(prototype, 'value').set.call(element, ${JSON.stringify(value)});
        for (const type of ['input', 'change']) element.dispatchEvent(new Event(type, { bubbles: true }));
        return { ok: true };
      } catch (error) {
        return { ok: false, error: String(error?.stack || error) };
      }
    })()`);
    if (!result.ok) throw new Error(`setValue ${selector}: ${result.error}`);
  };
  const clickReviewFilter = index => run(`(() => {
    const buttons = Array.from(document.querySelectorAll('.kstar-reviews-filters button'));
    if (!buttons[${index}]) throw new Error('Missing review filter ${index}');
    buttons[${index}].click();
  })()`);
  const capture = async name => {
    const dir = process.env.COGSEED_KSTAR_EVIDENCE;
    if (!dir) return;
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, `${name}.png`), (await window.webContents.capturePage()).toPNG());
  };
  const report = { failed: [], passes: [], step: 'boot' };
  const pass = (label, condition) => {
    if (condition) report.passes.push(label);
    else report.failed.push({ label });
  };

  try {
    await waitFor('rail', () => visible('#bot-account-menu-trigger'));
    await openBotModule(run, 'recall');
    await waitFor('cognition workspace', () => visible('[data-cognition-workspace]'));
    await click('[data-cognition-tab="settings"]');
    await waitFor('control center subtabs', () => visible('[data-cognition-control-tab="reviews"]'));

    report.step = 'open-reviews';
    await click('[data-cognition-control-tab="reviews"]');
    await waitFor('KSTAR envelope list', () => visible(`[data-kstar-envelope-id="${ids.met}"]`));
    report.step = 'refresh';
    await click('[data-kstar-refresh]');
    await waitFor('KSTAR refresh settled', () => visible(`[data-kstar-envelope-id="${ids.met}"]`));
    pass('KSTAR review refresh reads the review owner', true);
    pass('KSTAR review list renders inside the vertical scrollable control pane', await run(`(() => {
      const page = ${query('.cognition-control-page')};
      const list = ${query('[data-kstar] .recall-kstar-list')};
      if (!page || !list) return false;
      const pageStyle = getComputedStyle(page);
      return (pageStyle.overflowY === 'auto' || pageStyle.overflowY === 'scroll')
        && list.getBoundingClientRect().width > 500;
    })()`));
    pass('KSTAR review rows keep only one status pill and no extra source pills', await run(`(() => {
      const card = ${query(`[data-kstar-envelope-id="${ids.confirmed}"]`)};
      return Boolean(card)
        && card.querySelectorAll('.cognition-status-pill').length === 1
        && !card.textContent.includes(${JSON.stringify(tables.zh['cognition.kstar_trigger_delegated'])});
    })()`));
    if (refreshOnly) {
      console.log(JSON.stringify(report));
      window.destroy();
      app.exit(report.failed.length ? 1 : 0);
      return;
    }

    const search = '[data-kstar] input[type="search"]';
    report.step = 'search';
    await setValue(search, 'Routine episode');
    await waitFor('KSTAR review search filters', async () =>
      await visible(`[data-kstar-envelope-id="${ids.routine}"]`)
      && await absent(`[data-kstar-envelope-id="${ids.met}"]`));
    pass('KSTAR review search filters stored envelopes', true);
    report.step = 'clear-search-set';
    await setValue(search, '');
    report.step = 'clear-search-wait';
    await waitFor('KSTAR review search clear restores list', async () =>
      await visible(`[data-kstar-envelope-id="${ids.met}"]`)
      && await visible(`[data-kstar-envelope-id="${ids.confirmed}"]`));
    report.step = 'clear-search-pass';
    pass('clearing KSTAR review search restores the stored list', true);

    report.step = 'pending-filter';
    await clickReviewFilter(1);
    await waitFor('pending KSTAR filter', async () =>
      await visible(`[data-kstar-envelope-id="${ids.met}"]`)
      && await absent(`[data-kstar-envelope-id="${ids.confirmed}"]`));
    pass('pending filter shows envelopes awaiting confirmation', true);
    report.step = 'confirmed-filter';
    await clickReviewFilter(2);
    await waitFor('confirmed KSTAR filter', async () =>
      await visible(`[data-kstar-envelope-id="${ids.confirmed}"]`)
      && await absent(`[data-kstar-envelope-id="${ids.met}"]`));
    pass('confirmed filter shows confirmed envelopes only', true);
    report.step = 'all-filter';
    await clickReviewFilter(0);
    await waitFor('all KSTAR filters', async () =>
      await visible(`[data-kstar-envelope-id="${ids.met}"]`)
      && await visible(`[data-kstar-envelope-id="${ids.confirmed}"]`));

    report.step = 'trigger-filter';
    await setValue('#kstar-reviews-trigger-filter', 'routine');
    await waitFor('routine trigger filter', async () =>
      await visible(`[data-kstar-envelope-id="${ids.routine}"]`)
      && await absent(`[data-kstar-envelope-id="${ids.met}"]`));
    pass('trigger filter shows matching KSTAR envelopes only', true);
    await setValue('#kstar-reviews-trigger-filter', 'all');
    await waitFor('trigger filter reset', () => visible(`[data-kstar-envelope-id="${ids.met}"]`));

    report.step = 'open-envelope';
    await click(`[data-kstar-envelope-id="${ids.met}"]`);
    await waitFor('KSTAR envelope detail', async () =>
      (await text('[data-kstar-detail]')).includes('Expected for Met episode')
      && await visible('[data-kstar-review-panel]'));
    pass('selecting a pending envelope opens its review detail', true);
    pass('pending envelope exposes a writable confirmation action', await visible('[data-kstar-verdict="met"]'));

    report.step = 'confirm-met';
    await click('[data-kstar-verdict="met"]');
    await waitFor('met confirmation receipt', () => visible('[data-kstar-review-receipt]'));
    const metEnvelope = await load('features/kstar/envelope-store.ts').readBotKstarEnvelope(uid, ids.met);
    assert.equal(metEnvelope?.userConfirmation?.status, 'met');
    pass('met confirmation persists through the envelope owner', true);
    await waitFor('met envelope becomes read-only', () => absent('[data-kstar-verdict="met"]'));
    pass('confirmed envelope removes writable confirmation actions', true);

    report.step = 'confirm-skip';
    await click(`[data-kstar-envelope-id="${ids.skip}"]`);
    await waitFor('skip envelope review panel', () => visible('[data-kstar-review-panel]'));
    const note = '#kstar-panel-note-' + ids.skip;
    await setValue(note, 'Skipped with optional note');
    await click('[data-kstar-verdict="skipped"]');
    await waitFor('skip confirmation receipt', () => visible('[data-kstar-review-receipt]'));
    const skippedEnvelope = await load('features/kstar/envelope-store.ts').readBotKstarEnvelope(uid, ids.skip);
    assert.equal(skippedEnvelope?.userConfirmation?.status, 'skipped');
    assert.match(skippedEnvelope?.userConfirmation?.note || '', /Skipped with optional note/);
    pass('skipped confirmation preserves its note and terminal state', true);
    await waitFor('skipped row uses the skipped label', () => run(
      `${query(`[data-kstar-envelope-id="${ids.skip}"]`)}?.textContent.includes(${JSON.stringify(tables.zh['rendererNext.kstar.reviewState.skipped'])})`));
    pass('skipped review rows show the localized skipped status', true);

    report.step = 'confirmed-readonly';
    await click(`[data-kstar-envelope-id="${ids.confirmed}"]`);
    await waitFor('confirmed envelope detail', async () =>
      (await text('[data-kstar-detail]')).includes('Expected for Confirmed episode'));
    pass('already-confirmed envelope opens in read-only mode',
      await absent('[data-kstar-review-panel]') && await absent('[data-kstar-verdict]'));

    report.step = 'nightly-window';
    await click('[data-cognition-control-tab="nightly"]');
    await waitFor('control overview observability', () => visible('[data-cognition-observability]'));
    pass('control center overview surfaces observability directly without modal', true);
    await click('[data-cognition-strategy-toggle]');
    await waitFor('nightly control center', () => visible('[data-cognition-nightly-window]'));
    const service = load('features/kstar/nightly-evolution.ts');
    const runNow = '[data-cognition-nightly-run-now]';
    const startInput = '[data-cognition-window-start]';
    const saveWindow = '[data-cognition-window-save]';
    pass('missing model explains why manual run is disabled', await visible('[data-cognition-model-policy-held="background_model_unavailable"]')
      && await run(`${query(runNow)}.disabled`));
    const endInput = '[data-cognition-window-end]';
    await setValue(startInput, '04:46');
    await setValue(endInput, '06:17');
    await waitFor('unsaved nightly time', () => run(`!${query(saveWindow)}.disabled`));
    const scan = Promise.withResolvers();
    const started = await service.startNightlyEvolution(uid, 'manual', {
      runCognitionScan: ({ signal }) => {
        scan.resolve(signal);
        return new Promise(resolve => signal.addEventListener('abort', () => resolve(), { once: true }));
      },
    });
    assert.ok(started.accepted);
    const signal = await scan.promise;
    assert.equal((await service.startNightlyEvolution(uid, 'manual')).accepted, false);
    await click('[data-cognition-control-refresh]');
    await waitFor('manual scan can be stopped', async () => (await text(runNow)).includes(tables.zh['cognition.nightly_stop']));
    const draftIntact = () => run(`${query(startInput)}.value === '04:46' && ${query(endInput)}.value === '06:17' && !${query(saveWindow)}.disabled`);
    pass('a runtime refresh preserves the unsaved schedule', await draftIntact());
    await click(runNow);
    const stopped = await started.pass;
    assert.ok(signal.aborted);
    assert.equal(stopped.status, 'cancelled');
    await click('[data-cognition-control-refresh]');
    await waitFor('cancelled run in history', () => visible('[data-cognition-latest-strip] [data-state="aborted"]'));
    const retry = await service.runNightlyEvolution(uid, 'manual', { runCognitionScan: async () => { throw new Error('fixture scan failure'); } });
    assert.equal(retry.status, 'failed');
    await click('[data-cognition-control-refresh]');
    await waitFor('failed retry in history', () => visible('[data-cognition-latest-strip] [data-state="failed"]'));
    const recovered = await service.runNightlyEvolution(uid, 'manual', { runCognitionScan: async () => ({}) });
    assert.equal(recovered.status, 'completed');
    await click('[data-cognition-control-refresh]');
    await waitFor('successful retry in history', () => visible('[data-cognition-latest-strip] [data-state="completed"]'));
    const history = (await service.readNightlyStatus(uid)).recentRuns;
    assert.deepEqual(history.map(row => row.runId), [recovered.runId, retry.runId, stopped.runId]);
    pass('stopping and retrying preserves each distinct nightly run exactly once', true);
    pass('the draft survives stop, failure and retry', await draftIntact());
    await capture('C07-nightly-retry');
    await setValue(startInput, '04:47');
    await click(saveWindow);
    await waitFor('nightly window persists', () => run(
      `${query('[data-cognition-nightly-window]')}?.dataset.cognitionNightlyWindow === '04:47'`));
    const nightly = await service.readNightlyStatus(uid);
    assert.equal(nightly.settings.nightlyEnd, '06:17');
    assert.equal(nightly.settings.nightlyStart, '04:47');
    pass('nightly schedule persists through its owner', true);
    pass('nightly save control disables after persistence', await run(
      `${query('[data-cognition-window-save]')}?.disabled === true`));

    report.step = 'approval-readback';
    const ontology = load('features/cognition/ontology-md/store.ts');
    const proposals = load('features/cognition/scan/store.ts');
    const ontologyId = 'approval-check';
    await ontology.createOntologyMd(uid, { id: ontologyId, title: '审批验收', scope: 'personal', access: 'task' });
    const title = '核对交付';
    const doc = await ontology.mutateOntologyMd(uid, ontologyId, { kind: 'upsertRule', title, body: '原始说明' });
    const version = doc.parsed.meta.version;
    const { readTaskRuleDigest } = load('features/cognition/ontology-md/task-rule-digest.ts');
    const readRule = async receiptRunId => {
      const digest = await readTaskRuleDigest(uid, { goal: title, receiptRunId });
      assert.ok(digest.complete);
      return digest.rules.find(rule => rule.module.id === ontologyId);
    };
    for (const action of ['modify', 'archive_delete']) {
      await proposals.writeCognitionScanProposal(uid, {
        id: `review-${action}`, workOrderId: `order-${action}`, status: 'pending_review', action,
        target: { kind: 'ontology', title, id: `md-rule:${ontologyId}:${doc.parsed.rules[0].anchorId}`, moduleId: ontologyId, version },
        targetVersion: version, summary: `核对变更 ${action}`, createdAt: new Date().toISOString(),
        evidence: { reviewIds: [ids.met], conversationIds: [], usageReceiptIds: [], structuralIssueKeys: [] },
        ontologyMdPatch: { ontologyId, expectedVersion: version, mutation: action === 'modify'
          ? { kind: 'upsertRule', title, body: '补充说明' } : { kind: 'deleteRule', title } },
      });
    }
    const scanRun = await service.runNightlyEvolution(uid, 'manual', {
      runCognitionScan: async () => ({
        ok: true,
        receipt: {
          status: 'completed', proposals: await Promise.all(['review-modify', 'review-archive_delete']
            .map(id => proposals.readCognitionScanProposal(uid, id))),
        },
      }),
    });
    await click('[data-cognition-control-refresh]');
    await click('[data-cognition-nightly-candidate="review-archive_delete"]');
    await waitFor('nightly opens the exact approval', () => visible('[data-cognition-inbox-workbench="scan:review-archive_delete"]'));
    pass('the nightly action opens the linked proposal', true);
    const modify = '[data-cognition-inbox-id="scan:review-modify"] button';
    const archive = '[data-cognition-inbox-id="scan:review-archive_delete"] button';
    const edit = '[data-cognition-growth-action="edit"]';
    const save = '[data-cognition-growth-action="save-edit"]';
    const summary = '[data-cognition-growth-field="summary"]';
    const approve = '[data-cognition-inbox-action="approve"]';
    const receipt = '[data-cognition-growth-receipt]';
    await click(approve);
    await click('[data-cognition-inbox-cancel]');
    assert.equal(decisions, 0);
    await click(modify);
    await click(edit);
    await setValue(summary, '修改后重新核对');
    failInboxRead = true;
    await click(save);
    await waitFor('inbox read failure', () => visible('[data-cognition-growth] [role="alert"]'));
    pass('no readback success after an inbox failure', await absent(receipt));
    pass('a failed readback explains how to check the submitted edit',
      (await text('[data-cognition-growth] [role="alert"]')).includes(tables.zh['cognition.growth_readback_failed']));
    pass('editor keeps the draft after an inbox failure', await run(`${query(summary)}?.value === '修改后重新核对'`));
    assert.equal((await proposals.readCognitionScanProposal(uid, 'review-modify')).summary, '修改后重新核对');
    await capture('C02-readback-failed');
    failInboxRead = false;
    await click('[data-cognition-growth] .cognition-growth-banner.is-error button');
    await waitFor('inbox recovered', () => absent('[data-cognition-growth] .cognition-growth-banner.is-error'));
    assert.equal(edits, 1, 'retry only reloads the list, not the write');
    assert.equal(await run(`${query(summary)}.value`), '修改后重新核对');
    await setValue(summary, '确认修改后保存');
    await click(save);
    await waitFor('edit read back', () => visible(receipt));
    assert.equal(ontology.readOntologyMd(uid, ontologyId).parsed.meta.version, version);
    assert.equal((await readRule('before-approval')).requirement, '原始说明');
    report.step = 'approval-switch';
    holdDecision = Promise.withResolvers();
    await run(`${query(approve)}.click(); ${query(approve)}.click()`);
    await waitFor('decision submitted', () => decisions > 0);
    await click(archive);
    await waitFor('different proposal selected', () => visible('[data-cognition-inbox-workbench="scan:review-archive_delete"]'));
    holdDecision.resolve();
    await waitFor('first proposal processed', () => absent(modify));
    assert.equal(decisions, 1);
    assert.equal((await proposals.readCognitionScanProposal(uid, 'review-modify')).status, 'applied');
    assert.equal((await proposals.readCognitionScanProposal(uid, 'review-archive_delete')).status, 'pending_review');
    assert.equal(ontology.readOntologyMd(uid, ontologyId).parsed.meta.version, version + 1);
    pass('a late approval receipt does not follow the user to another proposal', await absent(receipt));
    pass('cancel and double click leave the other proposal untouched', true);
    await capture('C02-after-switch');
    const updatedRule = await readRule('after-approval');
    assert.equal(updatedRule.requirement, '补充说明');
    assert.ok(updatedRule.citation.endsWith(`@${version + 1}]]`));
    await click('[data-cognition-inbox-action="reject"]');
    await click('[data-cognition-inbox-confirm]');
    await waitFor('archive proposal rejected', () => absent(archive));
    assert.equal((await proposals.readCognitionScanProposal(uid, 'review-archive_delete')).status, 'rejected');
    assert.deepEqual(await readRule('after-rejection'), updatedRule);
    await ontology.setOntologyMdStatus(uid, ontologyId, 'archived');
    assert.equal(await readRule('after-archive'), undefined);
    pass('only approved revisions enter the next task digest and archived rules disappear', true);
    report.step = 'nightly-decisions';
    await click('[data-cognition-tab="settings"]');
    await click('[data-cognition-control-tab="nightly"]');
    const formed = tables.zh['cognition.nightly_summary_cand'].replace('{n}', '2');
    await waitFor('retained output count', async () => (await text('[data-cognition-latest-strip]')).includes(formed));
    pass('the run keeps its output count but clears completed actions', await absent('[data-cognition-latest-strip] [data-cognition-nightly-candidate]'));
    await service.runNightlyEvolution(uid, 'manual', { runCognitionScan: async () => ({}) });
    await click('[data-cognition-control-refresh]');
    await waitFor('next run in overview', async () => !(await text('[data-cognition-latest-strip]')).includes(formed));
    await click('[data-cognition-open-history]');
    await click(`[data-cognition-nightly-run="${scanRun.runId}"]`);
    const detail = `[data-cognition-nightly-run-detail="${scanRun.runId}"]`;
    await waitFor('both decisions in run details', async () =>
      await visible(`${detail} [data-cognition-nightly-item="applied"]`)
      && await visible(`${detail} [data-cognition-nightly-item="rejected"]`));
    pass('resolved proposals no longer show stale confirmation actions',
      await absent(`${detail} [data-cognition-nightly-candidate]`)
      && (await text(`${detail} [data-cognition-nightly-item="rejected"]`)).includes(tables.zh['cognition.candidate_rejected']));
    if (process.env.COGSEED_KSTAR_EVIDENCE) {
      await run(`${query(detail)}.scrollIntoView({ block: 'center', behavior: 'instant' }); new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve(true))))`);
      await capture('C07-nightly-decisions');
    }
    if (process.env.COGSEED_KSTAR_EVIDENCE) {
      fs.writeFileSync(path.join(process.env.COGSEED_KSTAR_EVIDENCE, 'acceptance.json'),
        JSON.stringify({ report, history: history.map(({ runId, status }) => ({ runId, status })), updatedRule }, null, 2));
    }

    console.log(JSON.stringify(report));
    window.destroy();
    app.exit(report.failed.length ? 1 : 0);
  } catch (error) {
    console.error('fixture step:', report.step);
    console.error(error);
    console.log(JSON.stringify(report));
    window.destroy();
    app.exit(1);
  }
}).catch(error => {
  console.error(error);
  app.exit(1);
});
