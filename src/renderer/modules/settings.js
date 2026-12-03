// ─── Settings (entries-based: picker + priority list) ────────────────────
// The page is split in two:
//   1. "Add model auth": pick provider + model, then "+ Add account" →
//      either an API Key form or the OAuth flow, depending on what the
//      provider supports. On success we auto-create a priority-list
//      entry pointing at the new credential.
//   2. "Configured (by priority)": ordered list of
//      (provider, model, profile)
//      entries. First = default model; later items are the fallback chain.
//      Rows are drag-reorderable.

const _settingsLog = createLogger('settings');
let _settingsCustomProviderModelDraftId = 0;
let _settingsModelLevelDraftId = 0;

let _settingsState = {
  providers: [],      // from auth.listProviders  [{id, label, supportsApiKey, supportsOAuth, profiles, ...}]
  entries: [],        // from auth.listEntries
  modelsCache: {},    // provider → [{id, name}]
  recycleBatches: [], // from recycle.list [{id, kind, label, created_at_ms, items, paths_preview, ...}]
  pickerProviderSel: null,
  pickerModelSel: null,
  pickerProviderEl: null,
  pickerModelEl: null,
  pickerProviderValueBeforeAction: '',
  addBtnEl: null,
  ttsPresets: [],
  ttsProfiles: [],
  ttsProviderSel: null,
  dragState: null,
  taskNotifications: {
    enabled: true,
    permission: { state: 'unknown', can_open_settings: false },
  },
  taskNotificationsBound: false,
  taskNotificationPermissionRefreshTimer: null,
  clientConfigBound: false,
  commanderBackendView: null,
  commanderBackendSel: null,
  commanderBackendEl: null,
  commanderBackendBound: false,
  authProfilesStatus: null,
  authProfilesRecoveryBound: false,
  customProviders: [],
  customProvidersBound: false,
  customProviderModalGeneration: 0,
  customProviderModalView: null,
  pickerModelRequestGeneration: 0,
  ccswitchStatus: null,
  ccswitchPreviewRows: [],
  ccswitchPreviewUnsupported: [],
  ccswitchPreviewSelectedIds: [],
  ccswitchPreviewSelectedProvider: null,
  ccswitchPreviewSelectedModels: [],
  ccswitchPreviewGeneration: 0,
  ccswitchPreviewBound: false,
  semantica: null,
  semanticaDemo: null,
  semanticaBusy: false,
};

function _settingsTrackClick() {}

function _settingsTrackEvent(action, payload) {
  void action;
  void payload;
}

function _settingsTrackError(action, payload) {
  void action;
  void payload;
}

async function _settingsSafeCall(label, fn) {
  if (typeof fn !== 'function') return;
  try {
    await fn();
  } catch (err) {
    _settingsLog.warn(`${label} failed`, { error: (err && err.message) || String(err) });
  }
}

async function loadSettings(options = {}) {
  // 4-tab structure (batch 6). Initialize switching + activate default tab
  // (通用 by default — matches the is-active class on the markup).
  if (typeof initSettingsTabs === 'function') initSettingsTabs();
  const requestedTab = options.tab || options.settingsTab;
  const requestedAnchor = options.anchor || options.settingsAnchor;
  let activeTab = '';
  if (requestedTab && typeof activateSettingsTab === 'function') {
    activeTab = activateSettingsTab(requestedTab, { anchor: requestedAnchor }) || '';
  }
  // 安全页是懒加载的独立模块，且只在它的 tab 被点击时自取数据。深链
  // （setView('settings', {tab:'security'})，例如从技能卡片跳进来）不会产生
  // 那次点击，于是页面会停在空壳上。这里补上第一次读取；普通点击仍走模块自己的
  // listener，不重复加载。
  if (activeTab === 'security' && typeof window.loadSecuritySettings === 'function') {
    try {
      await window.loadSecuritySettings();
    } catch (_) { /* 安全页自己渲染失败态；设置页其余部分不受影响 */ }
  }
  _settingsBindConfiguredToggle();
  _settingsBindLanguageOnce();
  _settingsBindThinkingOnce();
  _settingsBindTaskNotificationsOnce();
  _settingsBindClientConfigOnce();
  _settingsBindContextsEntryOnce();
  _settingsBindUsageConnectionsOnce();
  _settingsSyncLanguageRadio();
  await Promise.all([
    _settingsSafeCall('settings providers refresh', _settingsRefreshProviders),
    _settingsSafeCall('settings entries refresh', _settingsRefreshEntries),
    _settingsSafeCall('settings local execution refresh', _settingsRefreshLocalExec),
    _settingsSafeCall('settings search refresh', _settingsRefreshSearchProfiles),
    _settingsSafeCall('settings image refresh', _settingsRefreshImageProfiles),
    _settingsSafeCall('settings tts refresh', _settingsRefreshTtsProfiles),
    _settingsSafeCall('settings task notifications refresh', _settingsRefreshTaskNotifications),
    _settingsSafeCall('settings metacognition refresh', _settingsRefreshMetacognition),
    _settingsSafeCall('settings close-to-tray refresh', _settingsRefreshCloseToTray),
    _settingsSafeCall('settings a2a refresh', _settingsRefreshA2A),
    _settingsSafeCall('settings semantica refresh', _settingsRefreshSemantica),
    _settingsSafeCall('settings data root refresh', _settingsRefreshDataRoot),
    _settingsSafeCall('settings commander backend refresh', _settingsRefreshCommanderBackend),
    _settingsSafeCall('settings auth profiles status refresh', _settingsRefreshAuthProfilesStatus),
    _settingsSafeCall('settings custom providers refresh', _settingsRefreshCustomProviders),
    _settingsSafeCall('settings ccswitch status refresh', _settingsRefreshCcswitchStatus),
    _settingsSafeCall('settings recycle refresh', _settingsRefreshRecycle),
    _settingsSafeCall('settings touchpoint refresh', () => window.initTouchpointSettings && window.initTouchpointSettings()),
    _settingsSafeCall('settings hub account refresh', () => window.initHubAccountSettings && window.initHubAccountSettings()),
    _settingsSafeCall('settings execution and collaboration refresh', () => {
      const pane = document.querySelector('[data-settings-pane="configuration"]');
      return pane && pane.hidden === false
        ? window.CogSeedRunCenterSettings?.load?.({ anchor: requestedAnchor })
        : undefined;
    }),
  ]);
  await _settingsSafeCall('settings model picker render', _settingsRenderPicker);
  await _settingsSafeCall('settings model entries render', _settingsRenderEntries);
  await _settingsSafeCall('settings local execution render', _settingsRenderLocalExec);
  await _settingsSafeCall('settings search render', _settingsRenderSearchSection);
  await _settingsSafeCall('settings image render', _settingsRenderImageSection);
  await _settingsSafeCall('settings tts render', _settingsRenderTtsEntries);
  await _settingsSafeCall('settings task notifications render', _settingsRenderTaskNotifications);
  await _settingsSafeCall('settings metacognition render', _settingsRenderMetacognition);
  await _settingsSafeCall('settings close-to-tray render', _settingsRenderCloseToTray);
  await _settingsSafeCall('settings a2a render', _settingsRenderA2A);
  await _settingsSafeCall('settings semantica render', _settingsRenderSemantica);
  await _settingsSafeCall('settings data root render', _settingsRenderDataRoot);
  await _settingsSafeCall('settings commander backend render', _settingsRenderCommanderBackend);
  await _settingsSafeCall('settings auth profiles recovery render', _settingsRenderAuthProfilesRecovery);
  await _settingsSafeCall('settings custom providers render', _settingsRenderCustomProviders);
  await _settingsSafeCall('settings ccswitch render', _settingsRenderCcswitchStatus);
  await _settingsSafeCall('settings recycle render', _settingsRenderRecycle);
  // Account card + subscription card (views/login/account_settings.js — absent in
  // the open-source build, so these are no-ops there). renderSubscriptionSettings rebinds the
  // action button's click handler with the current subscription state on every
  // render — opening the panel is the canonical "guarantee fresh button binding"
  // moment, so call it explicitly here (not just from the account.onChange listener
  // which only fires on state changes — for a Free user with no transitions the
  // listener never fires after boot, leaving the button bound to whatever its
  // first render captured).
}

function _settingsSemanticaText(key, fallback) {
  const translated = t(key);
  return translated && translated !== key ? translated : fallback;
}

async function _settingsRefreshSemantica() {
  const res = await window.cogseed.invoke('semantica.settings.get');
  _settingsState.semantica = res && res.ok && res.settings ? res.settings : null;
  _settingsState.semanticaDemo = res && res.ok && res.demo ? res.demo : null;
}

function _settingsSemanticaStatusLabel(kind) {
  const labels = {
    disabled: _settingsSemanticaText('settings.semantica.status.disabled', 'Disabled'),
    running: _settingsSemanticaText('settings.semantica.status.running', 'Running'),
  };
  return labels[kind] || kind || labels.disabled;
}

function _settingsSemanticaPayload(host) {
  return {
    semanticaEnabled: host.querySelector('#settings-semantica-enabled')?.getAttribute('aria-checked') === 'true',
  };
}

async function _settingsSaveSemantica(host, patch) {
  if (_settingsState.semanticaBusy) return;
  _settingsState.semanticaBusy = true;
  try {
    const payload = { ..._settingsSemanticaPayload(host), ...(patch || {}) };
    const res = await window.cogseed.invoke('semantica.settings.save', payload);
    if (!res || !res.ok || !res.settings) throw new Error((res && res.error) || 'save failed');
    _settingsState.semantica = res.settings;
    _settingsRenderSemantica();
  } catch (err) {
    _settingsLog.warn('semantica settings save failed', { error: (err && err.message) || String(err) });
    await _settingsRefreshSemantica();
    _settingsRenderSemantica();
  } finally {
    _settingsState.semanticaBusy = false;
  }
}

async function _settingsRunSemanticaDemo(action) {
  if (_settingsState.semanticaBusy) return;
  _settingsState.semanticaBusy = true;
  const channel = action === 'clear' ? 'semantica.demo.clear' : 'semantica.demo.seed';
  const status = document.getElementById('settings-semantica-demo-action-status');
  const button = document.getElementById(action === 'clear'
    ? 'settings-semantica-demo-clear'
    : 'settings-semantica-demo-seed');
  if (button) button.disabled = true;
  if (status) status.textContent = _settingsSemanticaText('settings.semantica.demo.working', 'Working...');
  try {
    const res = await window.cogseed.invoke(channel);
    if (!res || !res.ok || !res.status) throw new Error((res && res.error) || 'demo action failed');
    _settingsState.semanticaDemo = res.status;
    _settingsRenderSemantica();
    const nextStatus = document.getElementById('settings-semantica-demo-action-status');
    if (nextStatus) nextStatus.textContent = action === 'clear'
      ? _settingsSemanticaText('settings.semantica.demo.clear_success', 'Demo assets removed')
      : _settingsSemanticaText('settings.semantica.demo.seed_success', 'Demo assets ready');
  } catch (err) {
    _settingsLog.warn('semantica demo action failed', { action, error: (err && err.message) || String(err) });
    if (status) status.textContent = _settingsSemanticaText('settings.semantica.demo.failure', 'Operation failed');
    if (button) button.disabled = false;
  } finally {
    _settingsState.semanticaBusy = false;
  }
}

function _settingsRenderSemantica() {
  const host = document.getElementById('settings-semantica-host');
  if (!host) return;
  const s = _settingsState.semantica || { semanticaEnabled: false, semanticaStatus: 'disabled' };
  const demo = _settingsState.semanticaDemo || { ready: false, assetCount: 0, expectedAssetCount: 14 };
  const semanticaAvailable = !!s.semanticaEnabled;
  const demoStatus = demo.ready
    ? _settingsSemanticaText('settings.semantica.demo.ready', 'Ready')
    : `${demo.assetCount || 0}/${demo.expectedAssetCount || 14}`;
  host.innerHTML = `
    <div class="settings-group ui-settings-section settings-semantica-group">
      <div class="settings-group-head settings-semantica-heading">
        <div>
          <div class="settings-group-title">${escapeHtml(_settingsSemanticaText('settings.semantica.title', 'Ability assets and ontology query'))}</div>
          <div class="settings-group-sub">${escapeHtml(_settingsSemanticaText('settings.semantica.sub', 'Use governed ontology relations to find reusable ability assets.'))}</div>
        </div>
        <span class="settings-status">${escapeHtml(_settingsSemanticaStatusLabel(s.semanticaStatus))}</span>
      </div>
      <div class="settings-semantica-switch-row">
        <div><strong>Semantica</strong><span>${escapeHtml(_settingsSemanticaText('settings.semantica.toggle_sub', 'Enable ontology-driven ability asset queries.'))}</span></div>
        ${uiSwitch({ id: 'settings-semantica-enabled', label: 'Semantica', checked: !!s.semanticaEnabled })}
      </div>
      <div class="settings-semantica-demo">
        <div class="settings-semantica-demo-head">
          <div>
            <strong>${escapeHtml(_settingsSemanticaText('settings.semantica.demo.title', 'Acceptance demo assets'))}</strong>
            <span>${escapeHtml(_settingsSemanticaText('settings.semantica.demo.sub', 'Create 14 governed assets across three scenarios for relation-query and reuse testing.'))}</span>
          </div>
          <span class="settings-status">${escapeHtml(demoStatus)}</span>
        </div>
        <div class="settings-semantica-actions">
          ${uiButton({ label: _settingsSemanticaText('settings.semantica.demo.seed', 'Initialize demo assets'), role: 'primary', attrs: { id: 'settings-semantica-demo-seed' }, disabled: !semanticaAvailable || !!demo.ready })}
          ${uiButton({ label: _settingsSemanticaText('settings.semantica.demo.clear', 'Remove demo assets'), attrs: { id: 'settings-semantica-demo-clear' }, disabled: !semanticaAvailable || !(demo.assetCount > 0) })}
          <span class="settings-status" id="settings-semantica-demo-action-status"></span>
        </div>
      </div>
    </div>`;
  const semanticaSwitch = host.querySelector('#settings-semantica-enabled');
  semanticaSwitch?.addEventListener('click', () => _settingsSaveSemantica(host, {
    semanticaEnabled: semanticaSwitch.getAttribute('aria-checked') !== 'true',
  }));
  host.querySelector('#settings-semantica-demo-seed')?.addEventListener('click', () => _settingsRunSemanticaDemo('seed'));
  host.querySelector('#settings-semantica-demo-clear')?.addEventListener('click', () => _settingsRunSemanticaDemo('clear'));
}

// ── Native task notifications ──

function _settingsTaskNotificationPermissionState(state) {
  return String(state?.permission?.state || 'unknown');
}

async function _settingsRefreshTaskNotifications() {
  try {
    const res = await window.cogseed.invoke('prefs.getTaskNotifications');
    _settingsState.taskNotifications = (res && res.ok)
      ? {
          enabled: !!res.enabled,
          permission: {
            state: String(res.permission && res.permission.state || 'unknown'),
            can_open_settings: !!(res.permission && res.permission.can_open_settings),
          },
        }
      : {
          enabled: true,
          permission: { state: 'unknown', can_open_settings: false },
        };
  } catch (_) {
    _settingsState.taskNotifications = {
      enabled: true,
      permission: { state: 'unknown', can_open_settings: false },
    };
  }
}

function _settingsBindTaskNotificationsOnce() {
  if (_settingsState.taskNotificationsBound) return;
  _settingsState.taskNotificationsBound = true;
  window.addEventListener('focus', () => {
    if (typeof currentView !== 'undefined' && currentView !== 'settings') return;
    if (_settingsState.taskNotificationPermissionRefreshTimer) {
      clearTimeout(_settingsState.taskNotificationPermissionRefreshTimer);
    }
    _settingsState.taskNotificationPermissionRefreshTimer = setTimeout(async () => {
      _settingsState.taskNotificationPermissionRefreshTimer = null;
      await _settingsRefreshTaskNotifications();
      _settingsRenderTaskNotifications();
    }, 350);
  });
}

function _settingsRenderTaskNotifications() {
  const cb = document.getElementById('settings-task-notifications-toggle');
  if (!cb) return;
  const state = _settingsState.taskNotifications || {
    enabled: true,
    permission: { state: 'unknown', can_open_settings: false },
  };
  cb.checked = !!state.enabled;

  const warning = document.getElementById('settings-task-notification-permission');
  const openBtn = document.getElementById('settings-task-notification-open-settings');
  // Only make the definitive "system notifications are off" claim when the
  // platform also exposes an actionable per-app settings destination. A
  // delivery failure on an unsupported/unprobeable desktop can surface as
  // `denied` without proving that the user disabled CogSeed in system settings.
  const permissionDenied = state.enabled
    && state.permission
    && state.permission.state === 'denied'
    && state.permission.can_open_settings;
  if (warning) warning.hidden = !permissionDenied;
  if (openBtn) {
    openBtn.hidden = !(state.permission && state.permission.can_open_settings);
    if (!openBtn.dataset.bound) {
      openBtn.addEventListener('click', async () => {
        openBtn.disabled = true;
        try {
          await window.cogseed.invoke('prefs.openTaskNotificationSettings');
        } catch (err) {
          _settingsLog.warn('open task notification settings failed', err);
        } finally {
          openBtn.disabled = false;
        }
      });
      openBtn.dataset.bound = '1';
    }
  }

  if (!cb.dataset.bound) {
    cb.addEventListener('change', async () => {
      const next = !!cb.checked;
      const currentState = _settingsState.taskNotifications || {
        enabled: true,
        permission: { state: 'unknown', can_open_settings: false },
      };
      const previous = !!currentState.enabled;
      const permissionState = _settingsTaskNotificationPermissionState(currentState);
      cb.disabled = true;
      try {
        const res = await window.cogseed.invoke('prefs.setTaskNotifications', { enabled: next });
        if (res && res.ok) {
          _settingsState.taskNotifications = {
            ...currentState,
            enabled: !!res.enabled,
            permission: res.permission
              ? {
                  state: String(res.permission.state || 'unknown'),
                  can_open_settings: !!res.permission.can_open_settings,
                }
              : currentState.permission,
          };
          _settingsLog.info('task notification toggle saved', {
            previous_enabled: previous,
            enabled: !!res.enabled,
            permission_state: _settingsTaskNotificationPermissionState(_settingsState.taskNotifications),
          });
        } else {
          _settingsState.taskNotifications = { ...currentState, enabled: previous };
          _settingsLog.warn('set task notifications rejected', {
            target_enabled: next,
            error: String(res?.error || 'preference update rejected'),
          });
        }
      } catch (err) {
        _settingsState.taskNotifications = { ...currentState, enabled: previous };
        _settingsLog.warn('set task notifications failed', err);
      } finally {
        cb.disabled = false;
        _settingsRenderTaskNotifications();
      }
    });
    cb.dataset.bound = '1';
  }
}

function _settingsBindClientConfigOnce() {}

// ── Tool execution access permission ──

const _LOCALEXEC_MODES = ['workspace_approval', 'all_files_approval', 'all_files_auto'];

async function _settingsRefreshLocalExec() {
  const res = await window.cogseed.invoke('permissions.getLocalExec');
  const mode = (res && res.ok && _LOCALEXEC_MODES.includes(res.mode)) ? res.mode : 'all_files_approval';
  _settingsState.localExec = { mode };
}

function _settingsRenderLocalExec() {
  const container = document.getElementById('settings-localexec-modes');
  if (!container) return;
  const mode = (_settingsState.localExec && _settingsState.localExec.mode) || 'all_files_approval';
  const radios = container.querySelectorAll('input[name="localexec-mode"]');
  radios.forEach((r) => { r.checked = (r.value === mode); });
  if (!container.dataset.bound) {
    radios.forEach((radio) => {
      radio.addEventListener('change', async () => {
        if (!radio.checked) return;
        const next = radio.value;
        const prev = (_settingsState.localExec && _settingsState.localExec.mode) || 'all_files_approval';
        try {
          const res = await window.cogseed.invoke('permissions.setLocalExecMode', { mode: next });
          if (res && res.ok && res.mode) {
            _settingsState.localExec = { mode: res.mode };
            _settingsRenderLocalExec();
          } else {
            _settingsState.localExec = { mode: prev };
            _settingsRenderLocalExec();
          }
        } catch (err) {
          _settingsState.localExec = { mode: prev };
          _settingsRenderLocalExec();
          _settingsLog.warn('local exec mode set failed', err);
        }
      });
    });
    container.dataset.bound = '1';
  }
}

// ── Metacognition (agent self-evolution) ──
// Stored at preferences.json::metacognition_enabled. The env var
// `COGSEED_METACOGNITION='0'` is still a higher-priority kill switch
// (surfaced as `envForcedOff`); when active, the UI greys out the
// toggle and shows an explanatory hint.

async function _settingsRefreshMetacognition() {
  try {
    const res = await window.cogseed.invoke('prefs.getMetacognition');
    if (res && res.ok) {
      _settingsState.metacognition = { enabled: !!res.enabled, envForcedOff: !!res.envForcedOff };
    } else {
      // 读回执不带 ok 时与 throw 半边对称：留日志+遥测，UI 形态不变（回默认开）。
      _settingsState.metacognition = { enabled: true, envForcedOff: false };
      _settingsLog.warn('getMetacognition rejected', res);
      _settingsTrackEvent('metacognition_read_result', { result: 'failure' });
      _settingsTrackError('metacognition_read', {
        error_type: 'operation',
        error_message: 'metacognition_read_rejected',
      });
    }
  } catch (err) {
    _settingsState.metacognition = { enabled: true, envForcedOff: false };
    _settingsLog.warn('getMetacognition failed', err);
    _settingsTrackEvent('metacognition_read_result', { result: 'failure' });
    _settingsTrackError('metacognition_read', {
      error_type: 'operation',
      error_message: (err && err.message) || 'metacognition_read_failed',
    });
  }
}

function _settingsRenderMetacognition() {
  const cb = document.getElementById('settings-metacognition-toggle');
  const status = document.getElementById('settings-metacognition-status');
  if (!cb) return;
  const s = _settingsState.metacognition || { enabled: true, envForcedOff: false };
  cb.checked = s.envForcedOff ? false : !!s.enabled;
  cb.disabled = !!s.envForcedOff;
  if (status) {
    status.textContent = s.envForcedOff ? t('settings.metacognition.env_forced_off') : '';
  }
  if (!cb.dataset.bound) {
    cb.addEventListener('change', async () => {
      if (cb.disabled) return;
      const next = !!cb.checked;
      try {
        const res = await window.cogseed.invoke('prefs.setMetacognition', { enabled: next });
        if (res && res.ok) {
          _settingsState.metacognition = { ..._settingsState.metacognition, enabled: !!res.enabled };
        } else {
          // Roll back the UI on write failure.
          cb.checked = !next;
          _settingsLog.warn('setMetacognition rejected', res);
          _settingsTrackEvent('metacognition_toggle_result', { result: 'failure', enabled: !next });
          _settingsTrackError('metacognition_toggle', {
            error_type: 'operation',
            error_message: 'metacognition_toggle_rejected',
          });
        }
      } catch (err) {
        cb.checked = !next;
        _settingsLog.warn('setMetacognition failed', err);
        _settingsTrackEvent('metacognition_toggle_result', { result: 'failure', enabled: !next });
        _settingsTrackError('metacognition_toggle', {
          error_type: 'operation',
          error_message: 'metacognition_toggle_failed',
        });
      }
    });
    cb.dataset.bound = '1';
  }
}

// ── Close to tray (background run) ──
// Stored at preferences.json::close_to_tray_enabled (per-uid, same file as
// metacognition_enabled). Main owns the behaviour; this is only the switch.

// ── A2A「Agent 通信」两个开关（FR-33）──────────────────────────────
// 本机偏好；服务端权威在 consent_records（H-11/H-12），关闭后的拒绝行为由主进程/
// 服务端执行，这里只负责开关本身。
async function _settingsRefreshA2A() {
  try {
    const res = await window.cogseed.invoke('prefs.getA2A');
    // 默认关（PRD FR-33）：读不到就按「关」显示，别把没开过说成已开启。
    _settingsState.a2aDiscoverable = !!(res && res.discoverable === true);
    _settingsState.a2aQuestions = !!(res && res.assistantQuestions === true);
  } catch (_) {
    _settingsState.a2aDiscoverable = false;
    _settingsState.a2aQuestions = false;
  }
}

function _settingsRenderA2A() {
  const pairs = [
    ['settings-a2a-discoverable-toggle', 'settings-a2a-discoverable-switch', 'discoverable', 'a2aDiscoverable', 'settings.a2a.discoverable'],
    ['settings-a2a-questions-toggle', 'settings-a2a-questions-switch', 'assistantQuestions', 'a2aQuestions', 'settings.a2a.questions'],
  ];
  for (const [hostId, switchId, key, stateKey, labelKey] of pairs) {
    const host = document.getElementById(hostId);
    if (!host || document.getElementById(switchId)) continue;
    const created = _settingsElementFromSharedMarkup(uiSwitch({
      id: switchId,
      label: t(labelKey),
      checked: _settingsState[stateKey] !== false,
    }));
    if (!created) continue;
    host.appendChild(created);
    created.addEventListener('click', async () => {
      const previous = _settingsSwitchIsChecked(created);
      const next = !previous;
      _settingsSetSwitchChecked(created, next);
      created.disabled = true;
      try {
        const res = await window.cogseed.invoke('prefs.setA2A', { key, enabled: next });
        if (res && res.ok) _settingsState[stateKey] = res.enabled !== false;
        else {
          // 服务端没接受（例如授权没同步上）时回滚开关并说明原因：开关必须代表真实生效的授权。
          _settingsSetSwitchChecked(created, previous);
          _settingsLog.warn('setA2A rejected', res);
          if (typeof uiToast === 'function') uiToast(t('settings.a2a.sync_failed'), { variant: 'warning' });
        }
      } catch (err) {
        _settingsSetSwitchChecked(created, previous);
        _settingsLog.warn('setA2A failed', err);
      } finally {
        created.disabled = false;
      }
    });
  }
}

async function _settingsRefreshCloseToTray() {
  try {
    const res = await window.cogseed.invoke('prefs.getCloseToTray');
    // 读失败时按"开启"显示，与主进程的默认值一致（v !== false）。
    _settingsState.closeToTray = (res && res.ok) ? res.enabled !== false : true;
  } catch (_) {
    _settingsState.closeToTray = true;
  }
}

function _settingsRenderCloseToTray() {
  const host = document.getElementById('settings-close-to-tray-toggle');
  if (!host) return;
  let toggle = document.getElementById('settings-close-to-tray-switch');
  if (!toggle) {
    const created = _settingsElementFromSharedMarkup(uiSwitch({
      id: 'settings-close-to-tray-switch',
      label: t('settings.close_to_tray.toggle'),
      checked: _settingsState.closeToTray !== false,
    }));
    // 生成失败就不渲染：宁可不显示，也不退回裸 checkbox。
    if (!created) return;
    host.appendChild(created);
    toggle = created;
    toggle.addEventListener('click', async () => {
      const previous = _settingsSwitchIsChecked(toggle);
      const next = !previous;
      _settingsSetSwitchChecked(toggle, next);
      // 写入在途时禁用：否则第二次点击会把第一次的乐观值当成 previous，
      // 两次写入都失败后开关停在存储值的反面，用户以为偏好已经关掉。
      toggle.disabled = true;
      try {
        const res = await window.cogseed.invoke('prefs.setCloseToTray', { enabled: next });
        if (res && res.ok) {
          _settingsState.closeToTray = res.enabled !== false;
        } else {
          // 路由把 handler 抛错包成 { ok: false }（不 reject），两条失败路径都要回滚。
          _settingsSetSwitchChecked(toggle, previous);
          _settingsLog.warn('setCloseToTray rejected', res);
        }
      } catch (err) {
        _settingsSetSwitchChecked(toggle, previous);
        _settingsLog.warn('setCloseToTray failed', err);
      } finally {
        toggle.disabled = false;
      }
    });
  }
  _settingsSetSwitchChecked(toggle, _settingsState.closeToTray !== false);
  // 可见文案由旁边的 data-i18n span 承担，但开关自身的无障碍名由 t() 派生，
  // 不随 applyDomI18n 更新——每次渲染都重写，语言切换才不会留下旧语言。
  toggle.setAttribute('aria-label', t('settings.close_to_tray.toggle'));
}

// ── Data root row ──
// Read-only display of the unified data root path; click to open it in
// the OS file manager via the `app.openDataRoot` IPC.

async function _settingsRefreshDataRoot() {
  try {
    const res = await window.cogseed.invoke('app.dataRootPath');
    _settingsState.dataRoot = (res && res.ok && res.path) ? String(res.path) : '';
  } catch (_) {
    _settingsState.dataRoot = '';
  }
}

function _settingsBindContextsEntryOnce() {
  const btn = document.getElementById('settings-contexts-open-btn');
  if (!btn || btn.dataset.bound) return;
  btn.addEventListener('click', () => {
    if (typeof setView === 'function') setView('contexts');
  });
  btn.dataset.bound = '1';
}

// Settings › 账号与用量 › 前往连接：模型与触点配置已收敛到「连接」一级入口。
function _settingsBindUsageConnectionsOnce() {
  const btn = document.getElementById('settings-usage-open-connections');
  if (!btn || btn.dataset.bound) return;
  btn.addEventListener('click', () => {
    if (typeof setView === 'function') setView('connections');
  });
  btn.dataset.bound = '1';
}

function _settingsRenderDataRoot() {
  const btn = document.getElementById('settings-data-root-btn');
  const span = document.getElementById('settings-data-root-path');
  if (!btn || !span) return;
  span.textContent = _settingsState.dataRoot || '';
  if (!btn.dataset.bound) {
    btn.addEventListener('click', async () => {
      try {
        await window.cogseed.invoke('app.openDataRoot');
      } catch (err) {
        _settingsLog.warn('open data root failed', { error: (err && err.message) || String(err) });
        _settingsTrackEvent('settings_open_data_root_result', { result: 'failure' });
        _settingsTrackError('settings_open_data_root', {
          error_type: 'operation',
          error_message: 'open_data_root_failed',
        });
      }
    });
    btn.dataset.bound = '1';
  }
}

// ── Language dropdown ──
// Bound once on first panel open; `loadSettings` then calls _settingsSyncLanguageRadio()
// to re-sync the dropdown's current value with whatever setLang() last persisted.
// Option labels are each language's autonym (本族语自称), intentionally NOT routed
// through t() — a Chinese user picking "English" should see "English", not the
// translation of "English" in the current UI language.

let _settingsLanguageSel = null;   // _aiSelectMount api

const _SETTINGS_LANG_OPTIONS = [
  ...((typeof getSupportedLanguages === 'function')
    ? getSupportedLanguages().map((l) => ({ value: l.code, label: l.label }))
    : [
        { value: 'zh', label: '简体中文' },
        { value: 'en', label: 'English' },
      ]),
];

// Configured-models list toggle: collapse/expand the priority entry list so
// a long model list stays scannable. Preference is remembered per machine.
function _settingsBindConfiguredToggle() {
  const toggle = document.getElementById('settings-configured-toggle');
  const section = document.getElementById('settings-configured-models');
  if (!toggle || !section || toggle.dataset.bound) return;
  toggle.dataset.bound = '1';
  const apply = (collapsed) => {
    section.classList.toggle('is-collapsed', collapsed);
    toggle.setAttribute('aria-expanded', String(!collapsed));
    try {
      if (collapsed) localStorage.setItem('settings.configuredModelsCollapsed', '1');
      else localStorage.removeItem('settings.configuredModelsCollapsed');
    } catch { /* storage unavailable — in-memory only */ }
  };
  let collapsed = false;
  try { collapsed = localStorage.getItem('settings.configuredModelsCollapsed') === '1'; } catch { /* ignore */ }
  apply(collapsed);
  toggle.addEventListener('click', () => apply(!section.classList.contains('is-collapsed')));
}

function _settingsBindLanguageOnce() {
  if (_settingsLanguageSel) return;
  const el = document.getElementById('settings-language-select');
  if (!el) return;
  _settingsLanguageSel = _aiSelectMount(el, {
    options: _SETTINGS_LANG_OPTIONS,
    value: (typeof getLang === 'function') ? getLang() : 'zh',
  });
  _settingsLanguageSel.onChange(async (next) => {
    if (typeof isSupportedLang === 'function' && !isSupportedLang(next)) return;
    try {
      await setLang(next);
      _settingsLog.info('language changed', { lang: next });
    } catch (err) {
      _settingsLog.warn('setLang failed', { error: (err && err.message) || String(err) });
    }
  });
}

// ── Global default thinking strength (unified execution entry) ──
// The composer's exec-config chip is task-scoped only; the GLOBAL default
// lives here. Options mirror prefs.getThinkingLevel/setThinkingLevel.
let _settingsThinkingSel = null; // _aiSelectMount api

const _SETTINGS_THINKING_OPTIONS = [
  { value: 'auto', label: '' },
  { value: 'off', label: '' },
  { value: 'low', label: '' },
  { value: 'high', label: '' },
];

function _settingsThinkingLabels() {
  // Resolve through t() at render time so an in-flight language switch
  // relabels the options without a page reload.
  return _SETTINGS_THINKING_OPTIONS.map((o) => ({
    value: o.value,
    label: t('model_effort.' + o.value),
  }));
}

function _settingsBindThinkingOnce() {
  const el = document.getElementById('settings-thinking-select');
  if (!el) return;
  const apply = (level) => {
    if (_settingsThinkingSel) _settingsThinkingSel.setValue(level);
    return;
  };
  _settingsThinkingSel = _aiSelectMount(el, {
    options: _settingsThinkingLabels(),
    value: 'auto',
  });
  _settingsThinkingSel.onChange(async (next) => {
    if (!['auto', 'off', 'low', 'high'].includes(next)) return;
    try {
      await window.cogseed.invoke('prefs.setThinkingLevel', { level: next });
      _settingsLog.info('thinking level changed', { level: next });
      if (typeof window.refreshExecConfigChip === 'function') window.refreshExecConfigChip();
    } catch (err) {
      _settingsLog.warn('setThinkingLevel failed', { error: (err && err.message) || String(err) });
    }
  });
  window.cogseed.invoke('prefs.getThinkingLevel').then((res) => {
    if (res && res.level) apply(res.level);
  }).catch(() => {});
}

function _settingsSyncLanguageRadio() {
  // Function name kept for caller-side compatibility; semantics is now "sync dropdown value".
  const cur = (typeof getLang === 'function') ? getLang() : 'zh';
  if (_settingsLanguageSel) _settingsLanguageSel.setValue(cur);
}

// Keep the radio in sync if some other code path changes language, and
// re-render sections whose text is written by JS (so their content
// isn't refreshed by applyDomI18n's data-i18n sweep).
window.addEventListener('i18n-change', () => {
  _settingsSyncLanguageRadio();
  // Unified execution entry: thinking-strength option labels resolve
  // through t(), so re-apply them on language switches.
  if (_settingsThinkingSel && typeof _settingsThinkingSel.setOptions === 'function') {
    _settingsThinkingSel.setOptions(_settingsThinkingLabels());
  }
  _settingsRenderLocalExec();
  _settingsRenderPicker();
  _settingsRenderEntries();
  _settingsRenderSearchSection();
  _settingsRenderImageSection();
  _settingsRenderMetacognition();
  _settingsRenderA2A();
  _settingsRenderCloseToTray();
  _settingsRenderA2A();
  _settingsRenderCommanderBackend();
  _settingsRenderCustomProviders();
  _settingsRenderCcswitchStatus();
  _settingsRenderCliFallback();
  _settingsRerenderCustomProviderModalForI18n();
  if (_settingsState.ccswitchPreviewRows.length) _settingsRenderCcswitchPreviewDialog();
});

// ── Commander CLI fallback (no API-key model) ─────────────────────────────
// Friendly label for a fallback CLI value ('' → auto). Mirrors the
// conversation.js fallback labels; must cover every cli-fallback whitelist
// entry (claude / codex / opencode / workbuddy).
function _settingsCliFallbackLabel(cli) {
  if (cli === 'claude') return 'Claude Code';
  if (cli === 'codex') return 'Codex';
  if (cli === 'opencode') return 'OpenCode';
  if (cli === 'workbuddy') return 'WorkBuddy';
  return '';
}

async function _settingsRenderCliFallback() {
  const select = document.getElementById('settings-cli-fallback-select');
  const stateEl = document.getElementById('settings-cli-fallback-state');
  if (!select) return;

  let prefs = { cli: '', noticeShown: false };
  try {
    const res = await window.cogseed.invoke('prefs.getCliFallback');
    if (res) prefs = { cli: res.cli || '', noticeShown: !!res.noticeShown };
  } catch (_) { /* prefs unavailable */ }

  select.value = prefs.cli || '';
  if (stateEl) {
    stateEl.textContent = prefs.cli
      ? t('settings.cli_fallback.state_chosen').replace('{cli}', _settingsCliFallbackLabel(prefs.cli))
      : t('settings.cli_fallback.state_auto');
  }

  if (select.dataset.bound === '1') return;
  select.dataset.bound = '1';
  select.addEventListener('change', async () => {
    try {
      await window.cogseed.invoke('prefs.setCliFallback', { cli: select.value });
      const res = await window.cogseed.invoke('model.hasConfigured');
      const noApi = !(res && res.configured);
      if (stateEl) {
        stateEl.textContent = select.value
          ? t('settings.cli_fallback.state_chosen').replace('{cli}', _settingsCliFallbackLabel(select.value))
          : t('settings.cli_fallback.state_auto');
      }
      if (noApi && typeof uiToast === 'function') {
        uiToast(t('settings.cli_fallback.saved_no_api'), {
          variant: 'warning',
          timeoutMs: 5000,
          i18nKey: 'settings.cli_fallback.saved_no_api',
        });
      }
    } catch (err) {
      _settingsLog.warn('cli fallback save failed', err);
    }
  });

  // One-time honest notice when the user is in the no-API state.
  try {
    const modelRes = await window.cogseed.invoke('model.hasConfigured');
    if (!(modelRes && modelRes.configured) && !prefs.noticeShown) {
      await window.cogseed.invoke('prefs.markCliFallbackNoticeShown');
      if (typeof uiToast === 'function') {
        uiToast(t('settings.cli_fallback.notice_no_api'), {
          variant: 'warning',
          timeoutMs: 8000,
          i18nKey: 'settings.cli_fallback.notice_no_api',
        });
      }
    }
  } catch (_) { /* notice is best-effort */ }
}

async function _settingsRefreshProviders() {
  const res = await window.cogseed.invoke('auth.listProviders');
  _settingsState.providers = (res && res.ok && Array.isArray(res.providers)) ? res.providers : [];
  // Shared cache for the model-authorization modal so it never re-triggers
  // auth.listProviders (core-agent cold start) just to paint preset cards.
  if (_settingsState.providers.length) window.__settingsProvidersCache = _settingsState.providers;
}

async function _settingsRefreshEntries() {
  const res = await window.cogseed.invoke('auth.listEntries', { includeUnavailable: true });
  _settingsState.entries = (res && res.ok && Array.isArray(res.entries)) ? res.entries : [];
  if (typeof trackModelConfigSnapshot === 'function') trackModelConfigSnapshot(_settingsState.entries);
}

async function _settingsRefreshAuthProfilesStatus() {
  const res = await window.cogseed.invoke('auth.getProfilesStoreStatus');
  _settingsState.authProfilesStatus = (res && res.ok !== undefined) ? res : null;
}

function _settingsRenderAuthProfilesRecovery() {
  const box = document.getElementById('settings-auth-profiles-recovery');
  if (!box) return;
  const status = _settingsState.authProfilesStatus;
  const show = !!(status && status.ok === false && status.recoverable === true);
  box.hidden = !show;
  const msg = document.getElementById('settings-auth-profiles-recovery-message');
  if (msg && show) {
    msg.textContent = status.reason === 'hosted_backend_unavailable'
      ? t('settings.auth_recovery.hosted_unavailable')
      : t('settings.auth_recovery.decrypt_failed');
  }
  if (!_settingsState.authProfilesRecoveryBound) {
    _settingsState.authProfilesRecoveryBound = true;
    const btn = document.getElementById('settings-auth-profiles-reset');
    if (btn) btn.addEventListener('click', _settingsResetAuthProfilesStore);
  }
}

async function _settingsResetAuthProfilesStore() {
  _settingsSetStatus('settings-auth-profiles-reset-status', '', t('settings.auth_recovery.resetting'));
  const res = await window.cogseed.invoke('auth.resetProfilesStoreAfterDecryptFailure');
  if (!res || !res.ok) {
    _settingsSetStatus('settings-auth-profiles-reset-status', 'error', (res && res.error) || t('settings.auth_recovery.reset_failed'));
    return;
  }
  await _settingsRefreshAuthProfilesStatus();
  _settingsRenderAuthProfilesRecovery();
  await _settingsReload();
  _settingsSetStatus('settings-auth-profiles-reset-status', 'ok', t('settings.auth_recovery.reset_ok'));
}

async function _settingsRefreshCommanderBackend() {
  const res = await window.cogseed.invoke('settings.getCommanderBackend');
  if (res && res.ok) {
    _settingsState.commanderBackendView = {
      settings: res.settings || { backend: 'cogseed-core-agent', authEntryId: null, localCli: null },
      cloudConfigured: !!res.cloudConfigured,
    };
    return;
  }
  _settingsState.commanderBackendView = {
    settings: { backend: 'cogseed-core-agent', authEntryId: null, localCli: null },
    cloudConfigured: false,
  };
}

function _settingsCommanderBackendOptions() {
  const view = _settingsState.commanderBackendView || {};
  return [
    {
      value: 'cogseed-core-agent',
      label: t('settings.commander_backend.option_core'),
      hint: view.cloudConfigured
        ? t('settings.commander_backend.core_ready')
        : t('settings.commander_backend.core_needs_model'),
    },
  ];
}

function _settingsRenderCommanderBackend() {
  const el = document.getElementById('settings-commander-backend-select');
  if (!el) return;
  const view = _settingsState.commanderBackendView || {
    settings: { backend: 'cogseed-core-agent', authEntryId: null, localCli: null },
    cloudConfigured: false,
  };
  const backend = 'cogseed-core-agent';
  if (!_settingsState.commanderBackendSel || _settingsState.commanderBackendEl !== el) {
    _settingsState.commanderBackendEl = el;
    _settingsState.commanderBackendSel = _aiSelectMount(el, {
      placeholder: t('settings.commander_backend.pick_backend'),
    });
  }
  _settingsState.commanderBackendSel.setOptions(_settingsCommanderBackendOptions(), {
    value: backend,
    placeholder: t('settings.commander_backend.pick_backend'),
  });
  const detail = document.getElementById('settings-commander-backend-detail');
  if (detail) {
    detail.textContent = view.cloudConfigured
      ? t('settings.commander_backend.core_ready')
      : t('settings.commander_backend.core_needs_model');
  }

  if (!_settingsState.commanderBackendBound) {
    _settingsState.commanderBackendBound = true;
    const saveBtn = document.getElementById('settings-commander-backend-save');
    if (saveBtn) saveBtn.addEventListener('click', _settingsSaveCommanderBackend);
  }
}

async function _settingsSaveCommanderBackend() {
  const settings = { backend: 'cogseed-core-agent', authEntryId: null, localCli: null };
  _settingsSetStatus('settings-commander-backend-status', '', t('settings.save_loading'));
  const res = await window.cogseed.invoke('settings.setCommanderBackend', { settings });
  if (!res || !res.ok) {
    _settingsSetStatus('settings-commander-backend-status', 'error', (res && res.error) || t('settings.save_failed'));
    return;
  }
  await _settingsRefreshCommanderBackend();
  _settingsRenderCommanderBackend();
  if (typeof refreshModelGuard === 'function') refreshModelGuard().catch(() => {});
  _settingsSetStatus('settings-commander-backend-status', 'ok', t('settings.save_ok'));
}

function _settingsCustomProviderProtocolLabel(protocol) {
  const key = String(protocol || '').toLowerCase();
  if (key === 'anthropic') return t('settings.custom_providers.protocol_anthropic');
  if (key === 'openai') return t('settings.custom_providers.protocol_openai');
  if (key === 'openai-responses') return t('settings.custom_providers.protocol_openai_responses');
  if (key === 'gemini') return t('settings.custom_providers.protocol_gemini');
  return key || t('settings.custom_providers.protocol_unknown');
}

// 模型配置默认值（2026-09-13 产品口径，十进制）：与后端
// DEFAULT_CUSTOM_PROVIDER_CONTEXT_WINDOW / MAX_TOKENS 同值同口径。
const _CUSTOM_PROVIDER_DEFAULT_CONTEXT_WINDOW = 1000000;
const _CUSTOM_PROVIDER_DEFAULT_MAX_TOKENS = 384000;
const _CUSTOM_PROVIDER_MAX_MODELS = 100;
const _CUSTOM_PROVIDER_MAX_CONTEXT_WINDOW = 16777216;
const _CUSTOM_PROVIDER_MAX_OUTPUT_TOKENS = 1048576;
const _settingsCustomProviderPendingActions = new Set();
let _settingsCustomProviderModelFieldId = 0;

function _settingsSetCustomProviderModalView(kind, provider = null, model = null, preserveSession = false) {
  const current = _settingsState.customProviderModalView;
  const generation = preserveSession && current
    ? current.generation
    : ++_settingsState.customProviderModalGeneration;
  _settingsState.customProviderModalView = {
    kind,
    generation,
    provider: provider || null,
    providerId: provider?.id || null,
    model: model || null,
    busyActionKey: preserveSession ? (current?.busyActionKey || null) : null,
  };
  // 头部右侧动作区归"当前视图"所有：切视图先清空，否则上一个视图的按钮会残留
  // （目前只有拉取模型列表视图放「全选/取消全选」）。
  const headActions = document.getElementById('settings-custom-provider-modal-head-actions');
  if (headActions) headActions.innerHTML = '';
  return generation;
}

function _settingsIsCustomProviderModalViewActive(generation, providerId = null, viewKind = null) {
  const overlay = document.getElementById('settings-custom-provider-modal');
  const view = _settingsState.customProviderModalView;
  return !!(
    overlay?.classList.contains('open')
    && view
    && view.generation === generation
    && (!providerId || view.providerId === providerId)
    && (!viewKind || view.kind === viewKind)
  );
}

function _settingsCurrentCustomProvider(providerId) {
  return (_settingsState.customProviders || []).find((provider) => provider.id === providerId) || null;
}

function _settingsCustomProviderForCatalogProvider(provider) {
  if (!provider || provider.providerKind !== 'custom') return null;
  const id = String(provider.id || '').startsWith('cp:')
    ? String(provider.id).slice(3)
    : String(provider.id || '');
  return _settingsCurrentCustomProvider(id);
}

function _settingsIsCatalogProviderEnabled(provider) {
  if (!provider || provider.providerKind !== 'custom') return true;
  if (provider.enabled === false) return false;
  const customProvider = _settingsCustomProviderForCatalogProvider(provider);
  return customProvider ? customProvider.enabled !== false : true;
}

function _settingsCustomProviderApiFormatLabel(protocol) {
  const key = String(protocol || '').toLowerCase();
  if (key === 'anthropic') return t('settings.custom_providers.api_format_anthropic');
  if (key === 'openai') return t('settings.custom_providers.api_format_openai');
  if (key === 'openai-responses') return t('settings.custom_providers.api_format_openai_responses');
  if (key === 'gemini') return t('settings.custom_providers.api_format_gemini');
  return _settingsCustomProviderProtocolLabel(key);
}

/** 模型行的单一投影：供应商条目、详情行、编辑表单、导入去重全部走这里。
 *  2026-09-14 回显失效根因：这里曾把每条模型压成 {id, contextWindow,
 *  maxTokens}——统一模型表单新增的 input / vision / capabilities /
 *  reasoningLevels / reasoningParamsMap 在投影处被丢掉。详情行的 ✏️ 把
 *  这个残模型交给编辑表单（_settingsModelFormInitial 读不到 input 只能按
 *  "没配过"渲染：勾选全空、等级空、参数映射空），保存读的又是这份空态，
 *  于是①重进永远看不到已保存的高级配置，②原样保存会把 input 覆盖成
 *  ["text"]（连模型的多模态能力一起抹掉）。
 *  投影必须无损：只归一化 id / 窗口 / 输出上限，其余配置字段原样透传。 */
function _settingsCustomProviderModels(provider) {
  if (!Array.isArray(provider?.models)) return [];
  const seen = new Set();
  const models = [];
  for (const raw of provider.models) {
    const source = raw && typeof raw === 'object' ? raw : {};
    const id = String(typeof raw === 'string' ? raw : source.id || '').trim();
    if (!id || seen.has(id)) continue;
    seen.add(id);
    const contextWindow = Number.isSafeInteger(source.contextWindow) && source.contextWindow > 0
      ? source.contextWindow
      : _CUSTOM_PROVIDER_DEFAULT_CONTEXT_WINDOW;
    const maxTokens = Number.isSafeInteger(source.maxTokens) && source.maxTokens > 0
      ? source.maxTokens
      : _CUSTOM_PROVIDER_DEFAULT_MAX_TOKENS;
    models.push({ ...source, id, contextWindow, maxTokens });
  }
  return models;
}

function _settingsFormatTokenLimit(value) {
  const amount = Number(value);
  if (!Number.isFinite(amount) || amount <= 0) return '';
  if (amount >= 1000000 && amount % 1000000 === 0) return `${amount / 1000000}M`;
  if (amount >= 1000 && amount % 1000 === 0) return `${amount / 1000}K`;
  return new Intl.NumberFormat().format(amount);
}

function _settingsIconHtml(name, className = 'ui-icon') {
  return (typeof window !== 'undefined' && typeof window.uiIconHtml === 'function')
    ? window.uiIconHtml(name, className)
    : '';
}

function _settingsElementFromSharedMarkup(markup) {
  const host = document.createElement('div');
  host.innerHTML = markup;
  return host.children[0] || null;
}

function _settingsCustomProviderActionButton(icon, label, className, onClick) {
  const iconOnly = String(className || '').split(/\s+/).includes('icon-btn');
  const danger = String(className || '').split(/\s+/).includes('danger');
  const button = _settingsElementFromSharedMarkup(iconOnly
    ? uiIconButton({
      label,
      icon,
      variant: danger ? 'danger' : 'plain',
      className,
    })
    : uiButton({
      label,
      icon,
      role: danger ? 'danger' : 'secondary',
      size: String(className || '').split(/\s+/).includes('btn-sm') ? 'sm' : 'md',
      className,
    }));
  if (!button) throw new Error('Failed to create shared settings action button');
  button.addEventListener('click', async (event) => {
    if (button.disabled) return;
    _settingsSetCustomProviderButtonBusy(button, true);
    try {
      await onClick(event);
    } finally {
      _settingsSetCustomProviderButtonBusy(button, false);
    }
  });
  return button;
}

function _settingsSetCustomProviderButtonBusy(button, busy) {
  if (!button) return;
  button.disabled = !!busy;
  button.classList.toggle('is-busy', !!busy);
  if (busy) button.setAttribute('aria-busy', 'true');
  else button.removeAttribute('aria-busy');
}

function _settingsSetCustomProviderModalActionBusy(generation, actionKey, busy, sourceButton = null) {
  const view = _settingsState.customProviderModalView;
  const activeGeneration = view?.generation === generation;
  if (activeGeneration) {
    view.busyActionKey = busy ? actionKey : (view.busyActionKey === actionKey ? null : view.busyActionKey);
    const actions = document.getElementById('settings-custom-provider-modal-actions');
    for (const button of actions?.children || []) {
      if (button.dataset?.customProviderActionKey === actionKey) {
        _settingsSetCustomProviderButtonBusy(button, busy);
      }
    }
  }
  if (sourceButton) _settingsSetCustomProviderButtonBusy(sourceButton, busy);
}

async function _settingsCallCustomProvider(channel, payload) {
  try {
    return await window.cogseed.invoke(channel, payload);
  } catch (err) {
    const error = (err && err.message) || String(err);
    _settingsLog.warn('custom provider action failed', { channel, error });
    return { ok: false, error };
  }
}

async function _settingsWithCustomProviderAction(key, action) {
  if (_settingsCustomProviderPendingActions.has(key)) return false;
  const viewGeneration = _settingsState.customProviderModalView?.generation || 0;
  _settingsCustomProviderPendingActions.add(key);
  try {
    return await action();
  } catch (err) {
    _settingsLog.warn('custom provider UI action failed', {
      action: key,
      error: (err && err.message) || String(err),
    });
    if (_settingsIsCustomProviderModalViewActive(viewGeneration)) {
      _settingsCustomProviderModalStatus('error', t('settings.custom_providers.action_failed'));
    }
    return false;
  } finally {
    _settingsCustomProviderPendingActions.delete(key);
  }
}

function _settingsCustomProviderModalStatus(kind, text) {
  const status = document.getElementById('settings-custom-provider-modal-status');
  if (!status) return;
  status.textContent = text || '';
  status.className = 'form-msg' + (kind ? ` ${kind}` : '');
}

const _MODEL_FORM_INPUT_TYPES = ['text', 'image', 'video', 'pdf'];
const _MODEL_FORM_CAPABILITIES = ['structured_output', 'native_web_search', 'system_message'];
// Persist endpoint transport declarations without exposing extra form controls.
const _MODEL_TRANSPORT_CAPABILITIES = ['prompt_cache_key', 'session_affinity', 'prompt_cache_retention_24h'];
const _MODEL_STORED_CAPABILITIES = [..._MODEL_FORM_CAPABILITIES, ..._MODEL_TRANSPORT_CAPABILITIES];
const _MODEL_FORM_MAX_LEVELS = 8;
const _MODEL_FORM_MAX_LEVEL_LENGTH = 40;

function _settingsNormalizeCustomProviderModel(input) {
  const id = String(input?.id || '').trim();
  const contextWindow = Number(input?.contextWindow);
  const maxTokens = Number(input?.maxTokens);
  if (!id) return { ok: false, error: t('settings.custom_providers.error_model_id') };
  if (id.length > 200) return { ok: false, error: t('settings.custom_providers.error_model_id_long') };
  if (!Number.isSafeInteger(contextWindow) || contextWindow < 1 || contextWindow > _CUSTOM_PROVIDER_MAX_CONTEXT_WINDOW) {
    return { ok: false, error: t('settings.custom_providers.error_context_window') };
  }
  if (!Number.isSafeInteger(maxTokens) || maxTokens < 1 || maxTokens > _CUSTOM_PROVIDER_MAX_OUTPUT_TOKENS || maxTokens > contextWindow) {
    return { ok: false, error: t('settings.custom_providers.error_max_tokens') };
  }
  // 新配置字段（2026-09-13 统一模型配置表单）：与后端 normalizeModel 同口径。
  // 输入类型三态：调用方**显式提供**（统一表单，含文本勾选）才落 input 字段
  // 并派生 vision；未提供（供应商新增的模型草稿行 / 旧调用方）保持不声明，
  // 让 vision 走目录识别链——否则会把「未知」误标成「明确不支持图片」。
  // 声明标记逐字段判定（2026-09-14）：表单路径三个字段一起给；远端导入路径
  // 可能只拿到能力（服务声明的 structured_output 等）而没有输入类型——把能力
  // 绑在 declaredInput 上会让"只拿到能力"的模型静默丢掉能力。
  const declaredInput = Array.isArray(input?.inputTypes);
  const declaredCapabilities = Array.isArray(input?.capabilities);
  const declaredLevels = Array.isArray(input?.reasoningLevels);
  const inputTypes = declaredInput ? ['text'] : [];
  for (const raw of declaredInput ? input.inputTypes : []) {
    const token = String(raw || '').trim().toLowerCase();
    if (_MODEL_FORM_INPUT_TYPES.includes(token) && !inputTypes.includes(token)) inputTypes.push(token);
  }
  const capabilities = [];
  for (const raw of Array.isArray(input?.capabilities) ? input.capabilities : []) {
    const token = String(raw || '').trim().toLowerCase();
    if (_MODEL_STORED_CAPABILITIES.includes(token) && !capabilities.includes(token)) capabilities.push(token);
  }
  const reasoningLevels = [];
  for (const raw of Array.isArray(input?.reasoningLevels) ? input.reasoningLevels : []) {
    const token = String(raw || '').replace(/\s+/g, ' ').trim();
    if (!token) continue;
    if (token.length > _MODEL_FORM_MAX_LEVEL_LENGTH) {
      return { ok: false, error: t('settings.custom_providers.error_reasoning_level_long') };
    }
    if (!reasoningLevels.includes(token)) reasoningLevels.push(token);
  }
  if (reasoningLevels.length > _MODEL_FORM_MAX_LEVELS) {
    return { ok: false, error: t('settings.custom_providers.error_reasoning_levels_max') };
  }
  const rawMap = String(input?.reasoningParamsMap || '').trim();
  let reasoningParamsMap;
  if (rawMap) {
    try {
      const parsed = JSON.parse(rawMap);
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('shape');
      reasoningParamsMap = parsed;
    } catch {
      return { ok: false, error: t('settings.custom_providers.error_reasoning_map') };
    }
  }
  return {
    ok: true,
    model: {
      id,
      contextWindow,
      maxTokens,
      ...(declaredInput ? { input: inputTypes } : {}),
      // 显式携带能力/等级/参数映射——空数组、空对象表示调用方清空，与"未提供"
      // （草稿行等旧调用方，后端保留旧值）区分开。参数映射以前只在有内容时才带
      // 字段，清空因此不可表达（后端按"未提供"保留旧值）——现在固定携带，空即清。
      ...(declaredCapabilities ? { capabilities } : {}),
      ...(declaredLevels ? { reasoningLevels } : {}),
      ...(declaredLevels
        ? { reasoningParamsMap: reasoningParamsMap || {} }
        : (reasoningParamsMap ? { reasoningParamsMap } : {})),
    },
  };
}

function _settingsIsValidCustomProviderUrl(value) {
  try {
    const parsed = new URL(String(value || '').trim());
    return (parsed.protocol === 'http:' || parsed.protocol === 'https:') && !parsed.username && !parsed.password;
  } catch {
    return false;
  }
}

function _settingsAppendCustomProviderModelDraft(container, model = null) {
  if (!container || container.children.length >= _CUSTOM_PROVIDER_MAX_MODELS) return null;
  const normalized = model || {
    id: '',
    contextWindow: _CUSTOM_PROVIDER_DEFAULT_CONTEXT_WINDOW,
    maxTokens: _CUSTOM_PROVIDER_DEFAULT_MAX_TOKENS,
  };
  const row = document.createElement('div');
  row.className = 'settings-custom-provider-model-draft';

  // Minimal editing: one model name per row. Context window / max output
  // fall back to the provider defaults when not supplied.
  row.innerHTML = `${uiInput({
    id: `settings-custom-provider-model-draft-${++_settingsCustomProviderModelDraftId}`,
    className: 'settings-custom-provider-model-id',
    value: normalized.id || '',
    placeholder: t('settings.custom_providers.model_id_placeholder'),
    attrs: {
      'aria-label': t('settings.custom_providers.model_id'),
      autocomplete: 'off',
      spellcheck: 'false',
    },
  })}${uiIconButton({
    label: t('settings.custom_providers.remove_model'),
    icon: 'x',
    variant: 'danger',
    className: 'settings-custom-provider-model-draft-remove',
  })}`;
  const idInput = row.querySelector('.settings-custom-provider-model-id');
  const removeButton = row.querySelector('.settings-custom-provider-model-draft-remove');
  if (!idInput || !removeButton) return null;
  removeButton.addEventListener('click', () => {
    if (container.children.length === 1) {
      idInput.value = '';
      idInput.focus();
      return;
    }
    row.remove();
  });
  container.appendChild(row);
  return row;
}

function _settingsReadCustomProviderModelDrafts(container) {
  const models = [];
  const seen = new Set();
  for (const row of container?.querySelectorAll('.settings-custom-provider-model-draft') || []) {
    const result = _settingsNormalizeCustomProviderModel({
      id: row.querySelector('.settings-custom-provider-model-id')?.value,
      // Context / max-output inputs no longer exist in the minimal UI; fall
      // back to the provider defaults when absent.
      contextWindow: Number(row.querySelector('.settings-custom-provider-model-context')?.value) || _CUSTOM_PROVIDER_DEFAULT_CONTEXT_WINDOW,
      maxTokens: Number(row.querySelector('.settings-custom-provider-model-output')?.value) || _CUSTOM_PROVIDER_DEFAULT_MAX_TOKENS,
    });
    if (!result.ok) return result;
    if (seen.has(result.model.id)) return { ok: false, error: t('settings.custom_providers.error_duplicate_model') };
    seen.add(result.model.id);
    models.push(result.model);
  }
  if (!models.length) return { ok: false, error: t('settings.custom_providers.error_models_required') };
  return { ok: true, models };
}

async function _settingsRefreshCustomProviders() {
  const res = await window.cogseed.invoke('customProviders.list');
  _settingsState.customProviders = (res && res.ok && Array.isArray(res.providers)) ? res.providers : [];
}

async function _settingsRefreshCcswitchStatus() {
  const res = await window.cogseed.invoke('customProviders.ccswitch.probe');
  _settingsState.ccswitchStatus = (res && res.ok !== false) ? res : { ok: false, available: false, error: (res && res.error) || t('settings.ccswitch.probe_failed') };
}

function _settingsRenderCcswitchStatus() {
  const statusEl = document.getElementById('settings-ccswitch-status');
  if (!statusEl) return;
  const status = _settingsState.ccswitchStatus || { ok: false, available: false };
  if (status.ok) {
    statusEl.className = 'settings-status ok';
    statusEl.textContent = status.available === false
      ? t('settings.ccswitch.not_available')
      : t('settings.ccswitch.ready');
  } else {
    statusEl.className = 'settings-status error';
    statusEl.textContent = status.error || t('settings.ccswitch.probe_failed');
  }
  const btn = document.getElementById('settings-ccswitch-preview-btn');
  if (btn && !btn.dataset.bound) {
    btn.dataset.bound = '1';
    btn.addEventListener('click', _settingsOpenCcswitchPreviewDialog);
  }
}

// ── 回收站（本机删除快照，可恢复 / 彻底删除）──
const _RECYCLE_KIND_LABEL = {
  conversation: '会话', conversations: '会话', project: '项目', auto_task: '自动化任务',
  attachment: '附件', context: '资料库/知识库', space_file: '空间文件', saved_app: '已保存应用',
  agent: '智能体', skill: '技能', workspace: '工作区', other: '其他',
};

// display_items 的 category 粒度比 batch.kind 更细，单独给一张标签表，
// 这样标题能按条目真实类型显示（会话/项目/技能……）而非笼统的批次类型。
const _RECYCLE_CATEGORY_LABEL = {
  conversation: '会话', edit_conversation: '会话', auto_task: '自动化任务', project: '项目',
  space_file: '空间文件', attachment: '附件', artifact: '生成物', context: '资料库/知识库',
  saved_app: '已保存应用', agent: '智能体', skill: '技能', memory: '记忆', settings: '设置',
  marketplace: '市场', file: '文件', other: '其他',
};

async function _settingsRefreshRecycle() {
  try {
    const res = await window.cogseed.invoke('recycle.list');
    _settingsState.recycleBatches = (res && Array.isArray(res.batches)) ? res.batches : [];
  } catch (_) {
    _settingsState.recycleBatches = [];
  }
}

function _settingsRecycleTitle(batch) {
  const name = batch && (batch.label || batch.display_title);
  if (name) return String(name);
  // 后端 buildRecycleDisplayItems 已算好每个条目的真实标题（会话名、项目名等），
  // 优先用它；只有缺失时才回退到类型标签 + 文件名。
  const items = Array.isArray(batch && batch.display_items) ? batch.display_items : [];
  const named = items.filter((it) => it && typeof it.title === 'string' && it.title.trim());
  if (named.length) {
    const first = named[0];
    const label = _RECYCLE_CATEGORY_LABEL[String(first.category || 'other')] || '其他';
    const title = String(first.title).trim();
    if (named.length === 1) return `${label} · ${title}`;
    return `${label} · ${title} 等 ${named.length} 项`;
  }
  const label = _RECYCLE_KIND_LABEL[String(batch && batch.kind || 'other')] || '其他';
  const paths = Array.isArray(batch && batch.paths_preview) ? batch.paths_preview : [];
  const first = paths[0] ? String(paths[0]).split('/').pop() : '';
  return first ? `${label} · ${first}` : label;
}

function _settingsRecycleMeta(batch) {
  const label = _RECYCLE_KIND_LABEL[String(batch && batch.kind || 'other')] || '其他';
  const n = Array.isArray(batch && batch.items) ? batch.items.length
    : (Array.isArray(batch && batch.paths_preview) ? batch.paths_preview.length : 0);
  const d = new Date(Number(batch && batch.created_at_ms) || Date.now());
  const pad = (x) => String(x).padStart(2, '0');
  const time = `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
  return `${label} · ${n} 项 · 删除于 ${time}`;
}

function _settingsRenderRecycle() {
  const body = document.getElementById('settings-recycle-body');
  if (!body) return;
  const batches = _settingsState.recycleBatches || [];
  if (!batches.length) {
    body.innerHTML = '<div class="settings-empty">暂无可恢复数据</div>';
    return;
  }
  body.innerHTML = `<div class="settings-recycle-scroll">${batches.map((b) => {
    const id = String(b && b.id || '');
    return `<div class="settings-recycle-row">
      <div class="settings-recycle-row-head">
        <div class="settings-recycle-main">
          <div class="settings-recycle-name" title="${escapeHtml((b.paths_preview || []).join('\n'))}">${escapeHtml(_settingsRecycleTitle(b))}</div>
          <div class="settings-recycle-meta">${escapeHtml(_settingsRecycleMeta(b))}</div>
        </div>
        <div class="settings-recycle-actions">
          ${uiButton({ label: '恢复', size: 'sm', attrs: { 'data-recycle-action': 'restore', 'data-recycle-id': id } })}
          ${uiButton({ label: '彻底删除', role: 'danger', size: 'sm', attrs: { 'data-recycle-action': 'delete', 'data-recycle-id': id } })}
        </div>
      </div>
    </div>`;
  }).join('')}</div>`;
  body.querySelectorAll('[data-recycle-action]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const id = btn.dataset.recycleId;
      if (!id) return;
      if (btn.dataset.recycleAction === 'restore') {
        try {
          const res = await window.cogseed.invoke('recycle.restore', { id });
          if (res && res.ok) {
            if (typeof uiToast === 'function') uiToast(`已恢复 ${Number(res.restored) || 0} 项`, { variant: 'success', timeoutMs: 2500 });
          } else if (typeof uiToast === 'function') uiToast('恢复失败', { variant: 'warning' });
        } catch (e) {
          if (typeof uiToast === 'function') uiToast('恢复失败：' + String((e && e.message) || e), { variant: 'error' });
        }
      } else {
        let ok = false;
        try {
          ok = typeof uiConfirmDanger === 'function'
            ? await uiConfirmDanger({ title: '彻底删除', message: '彻底删除后不可恢复，确认删除该回收站条目？', dangerLabel: '彻底删除', cancelLabel: '取消' })
            : window.confirm('彻底删除后不可恢复，确认删除？');
        } catch (_) { return; }
        if (!ok) return;
        try {
          const res = await window.cogseed.invoke('recycle.delete', { id });
          if (res && res.deleted) { if (typeof uiToast === 'function') uiToast('已彻底删除', { variant: 'success' }); }
          else if (typeof uiToast === 'function') uiToast('删除失败', { variant: 'warning' });
        } catch (e) {
          if (typeof uiToast === 'function') uiToast('删除失败：' + String((e && e.message) || e), { variant: 'error' });
        }
      }
      await _settingsRefreshRecycle();
      _settingsRenderRecycle();
    });
  });
}

function _settingsRenderCustomProviders() {
  const container = document.getElementById('settings-custom-provider-list');
  if (!container) return;
  container.innerHTML = '';
  const list = _settingsState.customProviders || [];
  const addBtn = document.getElementById('settings-custom-provider-add-btn');
  if (addBtn && !addBtn.dataset.bound) {
    addBtn.dataset.bound = '1';
    addBtn.addEventListener('click', () => _settingsOpenCustomProviderModal());
  }
  if (!list.length) {
    container.innerHTML = `<div class="settings-empty">${escapeHtml(t('settings.custom_providers.empty'))}</div>`;
    return;
  }
  list.forEach((provider) => {
    const row = document.createElement('div');
    row.className = 'entry-row settings-custom-provider-row';
    row.dataset.providerId = provider.id;
    row.setAttribute('draggable', 'false');

    const main = document.createElement('div');
    main.className = 'entry-main';
    const primary = document.createElement('div');
    primary.className = 'entry-primary';
    primary.textContent = provider.name || provider.id;
    main.appendChild(primary);

    const meta = document.createElement('div');
    meta.className = 'entry-meta';
    const modelCount = _settingsCustomProviderModels(provider).length;
    const metaBits = [
      _settingsCustomProviderApiFormatLabel(provider.protocol),
      provider.baseUrl,
      t('settings.custom_providers.model_count', { count: String(modelCount) }),
      provider.enabled === false ? t('common.disabled') : t('common.enabled'),
    ].filter(Boolean);
    meta.textContent = metaBits.join(' · ');
    main.appendChild(meta);
    row.appendChild(main);

    const actions = document.createElement('div');
    actions.className = 'entry-actions';
    actions.appendChild(_settingsCustomProviderActionButton(
      'settings',
      t('settings.custom_providers.manage'),
      'btn btn-sm settings-custom-provider-manage',
      () => _settingsOpenCustomProviderDetails(provider),
    ));
    row.appendChild(actions);
    container.appendChild(row);
  });
}

function _settingsOpenCustomProviderModal(provider = null, options = {}) {
  const overlay = document.getElementById('settings-custom-provider-modal');
  const title = document.getElementById('settings-custom-provider-modal-title');
  const body = document.getElementById('settings-custom-provider-modal-body');
  const actions = document.getElementById('settings-custom-provider-modal-actions');
  const status = document.getElementById('settings-custom-provider-modal-status');
  if (!overlay || !title || !body || !actions || !status) return;
  const editing = !!provider?.id;
  const viewGeneration = _settingsSetCustomProviderModalView('provider-form', provider, null, options.preserveSession === true);
  title.textContent = editing ? t('settings.custom_providers.edit_title') : t('settings.custom_providers.add_title');
  body.innerHTML = `
    <p class="settings-custom-provider-modal-subtitle">${escapeHtml(editing ? t('settings.custom_providers.edit_subtitle') : t('settings.custom_providers.add_subtitle'))}</p>
    <div class="form-row"><label for="settings-custom-provider-name">${escapeHtml(t('settings.custom_providers.name'))}</label>${uiInput({ id: 'settings-custom-provider-name', attrs: { autocomplete: 'off', spellcheck: 'false' } })}</div>
    <div class="form-row"><label for="settings-custom-provider-base-url">${escapeHtml(t('settings.custom_providers.base_url'))}</label>${uiInput({ id: 'settings-custom-provider-base-url', type: 'url', placeholder: 'https://api.example.com/v1', attrs: { autocomplete: 'off', spellcheck: 'false' } })}</div>
    <div class="form-row settings-custom-provider-secret-row"><label for="settings-custom-provider-api-key">${escapeHtml(t('settings.custom_providers.api_key'))}</label><div class="settings-custom-provider-secret-input">${uiInput({ id: 'settings-custom-provider-api-key', type: 'password', placeholder: 'sk-...', attrs: { autocomplete: 'new-password', spellcheck: 'false' } })}${uiIconButton({ label: t('settings.custom_providers.toggle_key_visibility'), icon: 'eye', className: 'icon-btn', attrs: { id: 'settings-custom-provider-api-key-toggle' } })}</div></div>
    <div class="form-row"><label>${escapeHtml(t('settings.custom_providers.api_format'))}</label><div class="ai-select" id="settings-custom-provider-protocol"></div></div>
    ${editing ? '' : `<div class="form-row settings-custom-provider-model-editor"><label>${escapeHtml(t('settings.custom_providers.models'))}</label><div id="settings-custom-provider-model-list" class="settings-custom-provider-model-list"></div>${uiButton({ label: t('settings.custom_providers.add_model'), icon: 'plus', className: 'settings-custom-provider-add-model', attrs: { id: 'settings-custom-provider-add-model' } })}</div>`}
  `;
  const nameInput = body.querySelector('#settings-custom-provider-name') || document.getElementById('settings-custom-provider-name');
  const protocolEl = body.querySelector('#settings-custom-provider-protocol') || document.getElementById('settings-custom-provider-protocol');
  // Custom-styled select (ai-select) instead of the native macOS picker.
  let protocolSel = null;
  if (protocolEl) {
    protocolSel = _aiSelectMount(protocolEl, { placeholder: t('settings.custom_providers.api_format') });
    protocolSel.setOptions([
      { value: 'anthropic', label: t('settings.custom_providers.api_format_anthropic') },
      { value: 'openai', label: t('settings.custom_providers.api_format_openai') },
      { value: 'openai-responses', label: t('settings.custom_providers.api_format_openai_responses') },
      { value: 'gemini', label: t('settings.custom_providers.api_format_gemini') },
    ], { value: provider?.protocol || 'anthropic' });
  }
  const baseUrlInput = body.querySelector('#settings-custom-provider-base-url') || document.getElementById('settings-custom-provider-base-url');
  const apiKeyInput = body.querySelector('#settings-custom-provider-api-key') || document.getElementById('settings-custom-provider-api-key');
  const apiKeyToggle = body.querySelector('#settings-custom-provider-api-key-toggle') || document.getElementById('settings-custom-provider-api-key-toggle');
  const modelList = body.querySelector('#settings-custom-provider-model-list') || document.getElementById('settings-custom-provider-model-list');
  const addModelButton = body.querySelector('#settings-custom-provider-add-model') || document.getElementById('settings-custom-provider-add-model');
  if (nameInput) nameInput.value = provider?.name || '';
  if (baseUrlInput) baseUrlInput.value = provider?.baseUrl || '';
  if (apiKeyInput) apiKeyInput.value = '';
  if (apiKeyInput && provider?.apiKeyMasked) apiKeyInput.placeholder = t('settings.custom_providers.api_key_placeholder_masked');
  if (apiKeyToggle && apiKeyInput) {
    apiKeyToggle.addEventListener('click', () => {
      apiKeyInput.type = apiKeyInput.type === 'password' ? 'text' : 'password';
    });
  }
  if (!editing && modelList) {
    modelList.innerHTML = '';
    _settingsAppendCustomProviderModelDraft(modelList);
    addModelButton?.addEventListener('click', () => {
      const row = _settingsAppendCustomProviderModelDraft(modelList);
      row?.querySelector('.settings-custom-provider-model-id')?.focus();
    });
  }
  actions.innerHTML = '';
  const cancelBtn = _settingsElementFromSharedMarkup(uiButton({ label: t('common.cancel') }));
  const saveBtn = _settingsElementFromSharedMarkup(uiButton({
    label: t('settings.save'),
    role: 'primary',
    attrs: { 'data-custom-provider-action-key': 'provider-save' },
  }));
  if (!cancelBtn || !saveBtn) return;
  cancelBtn.addEventListener('click', () => _settingsCloseModal(overlay));
  _settingsSetCustomProviderButtonBusy(saveBtn, _settingsState.customProviderModalView?.busyActionKey === 'provider-save');
  saveBtn.addEventListener('click', async () => {
    if (saveBtn.disabled) return;
    const name = String(nameInput?.value || '').trim();
    const protocol = String(protocolSel?.getValue() || 'anthropic').trim();
    const baseUrl = String(baseUrlInput?.value || '').trim();
    const apiKey = String(apiKeyInput?.value || '').trim();
    if (!name) { _settingsCustomProviderModalStatus('error', t('settings.custom_providers.error_name')); return; }
    if (!_settingsIsValidCustomProviderUrl(baseUrl)) { _settingsCustomProviderModalStatus('error', t('settings.custom_providers.error_base_url')); return; }
    if (!editing && !apiKey) { _settingsCustomProviderModalStatus('error', t('settings.custom_providers.error_api_key')); return; }
    const payload = { name, protocol, baseUrl, source: provider?.source || 'manual' };
    if (!editing) {
      const modelResult = _settingsReadCustomProviderModelDrafts(modelList);
      if (!modelResult.ok) { _settingsCustomProviderModalStatus('error', modelResult.error); return; }
      payload.models = modelResult.models;
    }
    if (apiKey) payload.apiKey = apiKey;
    if (provider?.id) payload.id = provider.id;
    if (!_settingsIsCustomProviderModalViewActive(viewGeneration, provider?.id || null)) return;
    _settingsCustomProviderModalStatus('', t('settings.custom_providers.saving'));
    _settingsSetCustomProviderModalActionBusy(viewGeneration, 'provider-save', true, saveBtn);
    const channel = provider?.id ? 'customProviders.update' : 'customProviders.add';
    const res = await _settingsCallCustomProvider(channel, payload);
    _settingsSetCustomProviderModalActionBusy(viewGeneration, 'provider-save', false, saveBtn);
    if (!res || !res.ok) {
      if (_settingsIsCustomProviderModalViewActive(viewGeneration, provider?.id || null)) {
        _settingsCustomProviderModalStatus('error', (res && res.error) || t('settings.custom_providers.save_failed'));
      }
      return;
    }
    if (_settingsIsCustomProviderModalViewActive(viewGeneration, provider?.id || null)) {
      _settingsCloseModal(overlay);
    }
    await _settingsReload();
    _settingsSetStatus('settings-picker-status', 'ok', editing ? t('settings.custom_providers.update_ok') : t('settings.custom_providers.add_ok'));
  });
  actions.appendChild(cancelBtn);
  actions.appendChild(saveBtn);
  status.textContent = '';
  status.className = 'form-msg';
  _settingsOpenModal(overlay);
  setTimeout(() => nameInput?.focus(), 0);
}

function _settingsRerenderCustomProviderModalForI18n() {
  const overlay = document.getElementById('settings-custom-provider-modal');
  const view = _settingsState.customProviderModalView;
  if (!overlay?.classList.contains('open') || !view) return;

  const provider = view.providerId
    ? (_settingsCurrentCustomProvider(view.providerId) || view.provider)
    : view.provider;
  if (view.kind === 'details') {
    if (provider) _settingsOpenCustomProviderDetails(provider, { preserveSession: true });
    return;
  }

  if (view.kind === 'provider-form') {
    const body = document.getElementById('settings-custom-provider-modal-body');
    const name = body?.querySelector('#settings-custom-provider-name')?.value || '';
    const protocol = body?.querySelector('#settings-custom-provider-protocol')?.dataset.value || 'anthropic';
    const baseUrl = body?.querySelector('#settings-custom-provider-base-url')?.value || '';
    const apiKey = body?.querySelector('#settings-custom-provider-api-key')?.value || '';
    const draftList = body?.querySelector('#settings-custom-provider-model-list');
    const drafts = [];
    for (const row of draftList?.querySelectorAll('.settings-custom-provider-model-draft') || []) {
      drafts.push({
        id: row.querySelector('.settings-custom-provider-model-id')?.value || '',
        contextWindow: Number(row.querySelector('.settings-custom-provider-model-context')?.value) || _CUSTOM_PROVIDER_DEFAULT_CONTEXT_WINDOW,
        maxTokens: Number(row.querySelector('.settings-custom-provider-model-output')?.value) || _CUSTOM_PROVIDER_DEFAULT_MAX_TOKENS,
      });
    }
    _settingsOpenCustomProviderModal(provider, { preserveSession: true });
    const nextBody = document.getElementById('settings-custom-provider-modal-body');
    const nextName = nextBody?.querySelector('#settings-custom-provider-name');
    const nextBaseUrl = nextBody?.querySelector('#settings-custom-provider-base-url');
    const nextApiKey = nextBody?.querySelector('#settings-custom-provider-api-key');
    if (nextName) nextName.value = name;
    if (nextBaseUrl) nextBaseUrl.value = baseUrl;
    if (nextApiKey) nextApiKey.value = apiKey;
    const nextDraftList = nextBody?.querySelector('#settings-custom-provider-model-list');
    if (nextDraftList && drafts.length) {
      nextDraftList.innerHTML = '';
      for (const draft of drafts) _settingsAppendCustomProviderModelDraft(nextDraftList, draft);
    }
    return;
  }

  if (view.kind === 'preset-detail' && provider) {
    // 预设详情属于内置 provider（不在 customProviders 里）：用条目回填标题，
    // 数据每次重开都重新拉（覆盖值可能刚被别处改过）。
    const entry = (_settingsState.entries || []).find((item) => item.provider === view.providerId)
      || { provider: view.providerId, providerLabel: provider.name || view.providerId };
    _settingsOpenPresetDetail(entry);
    return;
  }

  if (view.kind === 'model-form' && provider) {
    const body = document.getElementById('settings-custom-provider-modal-body');
    // 重渲染前取整份表单状态：高级配置（输入类型/能力/推理等级/参数映射）
    // 也是用户正在编辑的内容，只回填三个基础字段会把它们静默清空。
    const state = body ? _settingsReadModelForm(body) : null;
    _settingsOpenCustomProviderModelEditor(provider, view.model, { preserveSession: true });
    _settingsApplyModelFormState(document.getElementById('settings-custom-provider-modal-body'), state);
  }
}

/** 字段容器：uiField + 就地错误行（失败时只写文案，不改结构）。 */
function _settingsCustomProviderFieldHtml(fieldHtml) {
  return '<div class="settings-custom-provider-field">' + fieldHtml
    + '<div class="form-msg settings-custom-provider-field-msg"></div></div>';
}

function _settingsSetCustomProviderFieldMessage(input, text) {
  const scope = input && typeof input.closest === 'function'
    ? input.closest('.settings-custom-provider-field')
    : null;
  const el = scope ? scope.querySelector('.settings-custom-provider-field-msg') : null;
  if (!el) return;
  el.textContent = text || '';
  el.className = 'form-msg settings-custom-provider-field-msg' + (text ? ' error' : '');
}

/** 部分更新提交：只带变更字段；成功后就地重画详情卡（名称/掩码/开关态跟着换新）。
 *  ① generation 在发起前捕获、且只认 details 视图：IPC 在途期间用户切到
 *    模型表单/拉取列表（generation 已递增或 kind 已变）时不得重画，否则
 *    正填一半的表单会被整个顶掉（此前返回后才取当前 generation，恒等于
 *    view.generation，校验形同虚设）。② 焦点已移到弹窗内下一个可编辑
 *    字段时跳过整卡重画——重建 body 会把未提交的输入连同焦点一起抹掉；
 *    数据已 reload，下一次 blur 提交或视图切换自然带上新值。 */
async function _settingsCommitCustomProviderPatch(provider, patch) {
  const viewGeneration = _settingsState.customProviderModalView?.generation || 0;
  const res = await _settingsCallCustomProvider('customProviders.update', { id: provider.id, ...patch });
  if (!res || !res.ok) {
    return { ok: false, error: (res && res.error) || t('settings.custom_providers.save_failed') };
  }
  await _settingsReload();
  const refreshed = _settingsState.customProviders.find((item) => item.id === provider.id) || provider;
  const activeEl = document.activeElement;
  const focusEditing = activeEl
    && (activeEl.tagName === 'INPUT' || activeEl.tagName === 'TEXTAREA')
    && !activeEl.disabled
    && document.getElementById('settings-custom-provider-modal')?.contains(activeEl);
  if (!focusEditing && _settingsIsCustomProviderModalViewActive(viewGeneration, provider.id, 'details')) {
    _settingsOpenCustomProviderDetails(refreshed, { preserveSession: true });
  }
  _settingsSetStatus('settings-picker-status', 'ok', t('settings.custom_providers.update_ok'));
  return { ok: true, provider: refreshed };
}

/** 字段即改即存：blur/Enter 提交，Escape 还原，校验失败就地红字并回滚显示。 */
function _settingsWireCustomProviderField(body, inputId, options) {
  const input = body.querySelector('#' + inputId) || document.getElementById(inputId);
  if (!input) return null;
  // let：提交成功后同步推进（焦点保护路径不整卡重画、wiring 不重建，
  // Esc 还原基准若停留初始值会把已保存字段显示回旧值——2026-09-14 终审修）。
  let original = String(input.value ?? '');
  input.dataset.escResets = '1';
  const commit = async () => {
    const value = String(input.value ?? '').trim();
    const problem = options.validate ? options.validate(value) : '';
    if (problem) {
      _settingsSetCustomProviderFieldMessage(input, problem);
      input.value = original;
      return;
    }
    if (options.skip && options.skip(value)) return;
    input.disabled = true;
    const res = await _settingsCommitCustomProviderPatch(options.provider, options.patch(value));
    input.disabled = false;
    if (!res.ok) {
      _settingsSetCustomProviderFieldMessage(input, res.error);
      input.value = original;
      return;
    }
    original = value;
    _settingsSetCustomProviderFieldMessage(input, '');
  };
  input.addEventListener('blur', () => { void commit(); });
  input.addEventListener('keydown', (e) => {
    if (e.isComposing || e.keyCode === 229) return;
    if (e.key === 'Enter') { e.preventDefault(); input.blur(); }
    if (e.key === 'Escape') { input.value = original; input.blur(); }
  });
  return input;
}

/** 模型行徽标：窗口 / 输出 / 视觉 / 推理（紧凑 pill，替换旧的长文案）。 */
function _settingsCustomProviderModelBadges(model) {
  const badges = [];
  const windowLabel = _settingsFormatTokenLimit(model.contextWindow);
  if (windowLabel) badges.push(windowLabel);
  const outputLabel = _settingsFormatTokenLimit(model.maxTokens);
  if (outputLabel) badges.push(outputLabel);
  const seesImages = model.vision === true
    || (Array.isArray(model.input) && model.input.includes('image'));
  if (seesImages) badges.push(t('settings.custom_providers.badge_vision'));
  if (Array.isArray(model.reasoningLevels) && model.reasoningLevels.length) {
    badges.push(t('settings.custom_providers.badge_reasoning'));
  }
  return badges;
}

/** 每模型开关（S2）：关闭前提示已绑定条目；失败回滚开关位置。 */
function _settingsCustomProviderModelToggle(provider, model) {
  const accessible = t('settings.custom_providers.model_toggle_label', { model: model.id });
  const toggle = _settingsElementFromSharedMarkup(uiSwitch({
    label: accessible,
    checked: model.enabled !== false,
    className: 'settings-custom-provider-model-toggle',
    attrs: { title: accessible },
  }));
  if (!toggle) return document.createElement('span');
  toggle.addEventListener('click', async () => {
    const previous = _settingsSwitchIsChecked(toggle);
    const next = !previous;
    _settingsSetSwitchChecked(toggle, next);
    if (!next) {
      const bound = (_settingsState.entries || [])
        .filter((entry) => entry.provider === 'cp:' + provider.id && entry.model === model.id);
      if (bound.length) {
        const confirmed = typeof uiConfirm === 'function'
          ? await uiConfirm(t('settings.custom_providers.disable_model_confirm', { count: String(bound.length) }))
          : true;
        if (!confirmed) { _settingsSetSwitchChecked(toggle, previous); return; }
      }
    }
    const viewGeneration = _settingsState.customProviderModalView?.generation || 0;
    toggle.disabled = true;
    const res = await _settingsCallCustomProvider('customProviders.model.setEnabled', {
      providerId: provider.id,
      modelId: model.id,
      enabled: next,
    });
    toggle.disabled = false;
    if (!res || !res.ok) {
      _settingsSetSwitchChecked(toggle, previous);
      _settingsCustomProviderModalStatus('error', (res && res.error) || t('settings.custom_providers.save_failed'));
      return;
    }
    _settingsCustomProviderModalStatus('', t(
      next ? 'settings.custom_providers.model_enabled_ok' : 'settings.custom_providers.model_disabled_ok',
      { model: model.id },
    ));
    await _settingsReload();
    const refreshed = _settingsState.customProviders.find((item) => item.id === provider.id) || provider;
    // 同 _settingsCommitCustomProviderPatch：发起前捕获 generation，只认
    // details 视图，防 IPC 在途切视图被顶。
    if (_settingsIsCustomProviderModalViewActive(viewGeneration, provider.id, 'details')) {
      _settingsOpenCustomProviderDetails(refreshed, { preserveSession: true });
    }
  });
  return toggle;
}

/** ⋯ 菜单：低频/危险动作收进溢出菜单，头部只留启用开关。 */
function _settingsOpenCustomProviderMenu(provider, event) {
  if (typeof showContextMenu !== 'function') return;
  const enabled = provider.enabled !== false;
  const trigger = event && event.currentTarget && typeof event.currentTarget.closest === 'function'
    ? event.currentTarget : null;
  showContextMenu(event, [
    {
      label: t('settings.custom_providers.fetch_models'),
      icon: 'refresh',
      onClick: () => { void _settingsOpenCustomProviderFetchModels(provider); },
    },
    {
      label: t('settings.custom_providers.copy_base_url'),
      icon: 'link',
      onClick: () => {
        try {
          void navigator.clipboard?.writeText(provider.baseUrl || '');
          _settingsSetStatus('settings-picker-status', 'ok', t('settings.custom_providers.copied'));
        } catch (_) { /* 剪贴板不可用：静默（地址本来就在卡上） */ }
      },
    },
    {
      label: enabled ? t('settings.custom_providers.disable') : t('settings.custom_providers.enable'),
      icon: enabled ? 'x' : 'check',
      onClick: () => { void _settingsSetCustomProviderEnabled(provider, !enabled); },
    },
    {
      label: t('settings.custom_providers.delete_provider'),
      icon: 'trash',
      onClick: () => { void _settingsRemoveCustomProvider(provider); },
    },
  ], { trigger });
}
function _settingsOpenCustomProviderDetails(provider, options = {}) {
  const overlay = document.getElementById('settings-custom-provider-modal');
  const title = document.getElementById('settings-custom-provider-modal-title');
  const body = document.getElementById('settings-custom-provider-modal-body');
  const actions = document.getElementById('settings-custom-provider-modal-actions');
  if (!overlay || !title || !body || !actions || !provider?.id) return;
  _settingsSetCustomProviderModalView('details', provider, null, options.preserveSession === true);
  const models = _settingsCustomProviderModels(provider);
  const enabled = provider.enabled !== false;
  // 标题用中性文案：卡片头部已有「图标 + 名称」，标题再写一遍名称是重复。
  title.textContent = t('settings.custom_providers.detail_title');

  const nameId = 'settings-custom-provider-detail-name';
  const baseUrlId = 'settings-custom-provider-detail-base-url';
  const protocolId = 'settings-custom-provider-detail-protocol';
  const apiKeyId = 'settings-custom-provider-detail-api-key';

  const fieldsHtml = [
    _settingsCustomProviderFieldHtml(window.uiField({
      id: nameId,
      label: t('settings.custom_providers.name'),
      // 四张卡的字段都是必填（API Key 是"留空即不修改"的唯一例外）：整卡逐条
      // 标"必填/选填"是噪音，这里不渲染标记，required 语义仍在控件上。
      required: true,
      showRequirement: false,
      control: {
        kind: 'input',
        value: provider.name || '',
        attrs: { maxlength: '60', autocomplete: 'off', spellcheck: 'false' },
      },
    })),
    _settingsCustomProviderFieldHtml(window.uiField({
      id: baseUrlId,
      label: t('settings.custom_providers.base_url'),
      required: true,
      showRequirement: false,
      control: {
        kind: 'input',
        value: provider.baseUrl || '',
        attrs: { autocomplete: 'off', spellcheck: 'false' },
      },
    })),
    _settingsCustomProviderFieldHtml(window.uiField({
      id: protocolId,
      label: t('settings.custom_providers.api_format'),
      required: true,
      showRequirement: false,
      control: {
        kind: 'select',
        value: provider.protocol || 'anthropic',
        options: [
          { value: 'anthropic', label: t('settings.custom_providers.api_format_anthropic') },
          { value: 'openai', label: t('settings.custom_providers.api_format_openai') },
          { value: 'openai-responses', label: t('settings.custom_providers.api_format_openai_responses') },
          { value: 'gemini', label: t('settings.custom_providers.api_format_gemini') },
        ],
      },
    })),
    _settingsCustomProviderFieldHtml(window.uiField({
      id: apiKeyId,
      label: t('settings.custom_providers.api_key'),
      // 例外：编辑态留空 = 保持原 key，所以它确实可留空；但也不逐条标"选填"。
      showRequirement: false,
      hint: t('settings.custom_providers.api_key_replace_hint', {
        masked: provider.apiKeyMasked || t('settings.custom_providers.api_key_missing'),
      }),
      control: {
        kind: 'input',
        type: 'password',
        value: '',
        placeholder: provider.apiKeyMasked || '',
        attrs: { autocomplete: 'new-password', spellcheck: 'false' },
      },
    })),
  ].join('');

  body.innerHTML = '<div class="settings-custom-provider-detail-header">'
    + '<div class="settings-custom-provider-detail-identity">'
    + '<span class="settings-custom-provider-detail-icon">' + _settingsIconHtml('box', 'ui-icon') + '</span>'
    + '<span class="settings-custom-provider-detail-name">' + escapeHtml(provider.name || provider.id) + '</span>'
    + '</div>'
    + '<div class="settings-custom-provider-detail-header-actions" id="settings-custom-provider-detail-header-actions"></div>'
    + '</div>'
    + '<p class="settings-custom-provider-detail-subtitle">' + escapeHtml(t('settings.custom_providers.detail_subtitle')) + '</p>'
    + '<div class="settings-custom-provider-detail-fields">' + fieldsHtml + '</div>'
    + '<div class="settings-custom-provider-detail-models">'
    + '<div class="settings-custom-provider-detail-models-head"><h4>' + escapeHtml(t('settings.custom_providers.models')) + '</h4>'
    + '<div class="settings-custom-provider-detail-models-actions" id="settings-custom-provider-detail-models-actions"></div>'
    + '</div>'
    + '<div id="settings-custom-provider-detail-model-list" class="settings-custom-provider-detail-model-list"></div>'
    + '</div>';

  // 头部：启用开关 + ⋯ 菜单（低频/危险动作收进菜单，头部只留一个开关）
  const headerActions = body.querySelector('#settings-custom-provider-detail-header-actions');
  if (headerActions) {
    const toggleLabel = t('settings.custom_providers.provider_toggle_label', { name: provider.name || provider.id });
    const toggle = _settingsElementFromSharedMarkup(uiSwitch({
      label: toggleLabel,
      checked: enabled,
      className: 'settings-custom-provider-detail-toggle',
      attrs: { title: toggleLabel },
    }));
    toggle?.addEventListener('click', async () => {
      const previous = _settingsSwitchIsChecked(toggle);
      const next = !previous;
      _settingsSetSwitchChecked(toggle, next);
      toggle.disabled = true;
      const saved = await _settingsSetCustomProviderEnabled(provider, next);
      toggle.disabled = false;
      if (!saved) _settingsSetSwitchChecked(toggle, previous);
    });
    if (toggle) headerActions.appendChild(toggle);
    headerActions.appendChild(_settingsCustomProviderActionButton(
      'more-horizontal',
      t('settings.custom_providers.actions'),
      'icon-btn settings-custom-provider-menu-btn',
      (event) => { _settingsOpenCustomProviderMenu(provider, event || {}); },
    ));
  }

  // 字段：即改即存（customProviders.update 的部分更新语义）
  _settingsWireCustomProviderField(body, nameId, {
    provider,
    skip: (value) => !value || value === (provider.name || ''),
    validate: (value) => (value ? '' : t('settings.custom_providers.error_name')),
    patch: (value) => ({ name: value }),
  });
  _settingsWireCustomProviderField(body, baseUrlId, {
    provider,
    skip: (value) => value === (provider.baseUrl || ''),
    validate: (value) => (_settingsIsValidCustomProviderUrl(value) ? '' : t('settings.custom_providers.error_base_url')),
    patch: (value) => ({ baseUrl: value }),
  });
  if (typeof hydrateUiFormSelects === 'function') {
    hydrateUiFormSelects(body, {
      [protocolId]: (value) => {
        if (!value || value === provider.protocol) return;
        void _settingsCommitCustomProviderPatch(provider, { protocol: value }).then((res) => {
          if (res.ok) return;
          // 失败回滚显示：名称/URL 字段失败会把输入框还原，下拉没有"原始值"
          // 可写——重画详情卡让选项回到已存协议（先重画再报错，报错不会被
          // 重画清掉）。
          const generation = _settingsState.customProviderModalView?.generation || 0;
          if (_settingsIsCustomProviderModalViewActive(generation, provider.id)) {
            const refreshed = _settingsState.customProviders.find((item) => item.id === provider.id) || provider;
            _settingsOpenCustomProviderDetails(refreshed, { preserveSession: true });
          }
          _settingsCustomProviderModalStatus('error', res.error);
        });
      },
    });
  }

  // 模型列表：紧凑徽标 + 测试/编辑/删除 + 每模型开关
  const modelList = body.querySelector('#settings-custom-provider-detail-model-list')
    || document.getElementById('settings-custom-provider-detail-model-list');
  if (modelList) {
    if (!models.length) {
      modelList.innerHTML = '<div class="settings-empty">'
        + escapeHtml(t('settings.custom_providers.empty_models_hint')) + '</div>';
    } else {
      for (const model of models) {
        const row = document.createElement('div');
        row.className = 'settings-custom-provider-detail-model-row'
          + (model.enabled === false ? ' is-model-disabled' : '');
        row.dataset.modelId = model.id;
        const info = document.createElement('div');
        info.className = 'settings-custom-provider-detail-model-info';
        const name = document.createElement('strong');
        name.textContent = model.id;
        info.appendChild(name);
        for (const badge of _settingsCustomProviderModelBadges(model)) {
          const badgeEl = document.createElement('span');
          badgeEl.className = 'settings-custom-provider-model-badge';
          badgeEl.textContent = badge;
          info.appendChild(badgeEl);
        }
        if (model.enabled === false) {
          const note = document.createElement('span');
          note.className = 'settings-custom-provider-model-note';
          note.textContent = t('settings.custom_providers.model_disabled_note');
          info.appendChild(note);
        }
        const rowActions = document.createElement('div');
        rowActions.className = 'settings-custom-provider-detail-model-actions';
        rowActions.appendChild(_settingsCustomProviderActionButton('zap', t('settings.custom_providers.test_model'), 'icon-btn', () => _settingsTestCustomProviderModel(provider, model)));
        rowActions.appendChild(_settingsCustomProviderActionButton('edit-pencil', t('settings.custom_providers.edit_model'), 'icon-btn', () => _settingsOpenCustomProviderModelEditor(provider, model)));
        rowActions.appendChild(_settingsCustomProviderActionButton('trash', t('settings.custom_providers.remove_model'), 'icon-btn danger', () => _settingsRemoveCustomProviderModel(provider, model.id)));
        rowActions.appendChild(_settingsCustomProviderModelToggle(provider, model));
        row.appendChild(info);
        row.appendChild(rowActions);
        modelList.appendChild(row);
      }
    }
  }
  const modelsActions = body.querySelector('#settings-custom-provider-detail-models-actions');
  if (modelsActions) {
    modelsActions.appendChild(_settingsCustomProviderActionButton(
      'plus', t('settings.custom_providers.add_model'), 'btn btn-primary btn-sm',
      () => _settingsOpenCustomProviderModelEditor(provider),
    ));
    modelsActions.appendChild(_settingsCustomProviderActionButton(
      'refresh', t('settings.custom_providers.fetch_models'), 'btn btn-sm',
      () => _settingsOpenCustomProviderFetchModels(provider),
    ));
  }

  actions.innerHTML = '';
  const saveKeyButton = _settingsElementFromSharedMarkup(uiButton({
    label: t('common.save'),
    role: 'primary',
    className: 'settings-custom-provider-save-key',
    attrs: { 'data-custom-provider-action-key': 'save-api-key' },
  }));
  const actionsSpacer = document.createElement('span');
  actionsSpacer.className = 'settings-custom-provider-actions-spacer';
  const closeButton = _settingsElementFromSharedMarkup(uiButton({ label: t('common.close') }));
  if (!saveKeyButton || !closeButton) return;
  saveKeyButton.hidden = true;
  closeButton.addEventListener('click', () => _settingsCloseModal(overlay));
  actions.appendChild(saveKeyButton);
  actions.appendChild(actionsSpacer);
  actions.appendChild(closeButton);

  const apiKeyInput = body.querySelector('#' + apiKeyId) || document.getElementById(apiKeyId);
  const syncSaveKeyButton = () => {
    saveKeyButton.hidden = !String(apiKeyInput?.value || '').trim();
  };
  const saveApiKey = async () => {
    const value = String(apiKeyInput?.value || '').trim();
    if (!value) return;
    apiKeyInput?.blur();
    saveKeyButton.disabled = true;
    _settingsCustomProviderModalStatus('', t('settings.custom_providers.saving'));
    const res = await _settingsCommitCustomProviderPatch(provider, { apiKey: value });
    saveKeyButton.disabled = false;
    if (!res.ok) {
      _settingsCustomProviderModalStatus('error', res.error);
      return;
    }
    _settingsCustomProviderModalStatus('', t('settings.custom_providers.api_key_updated'));
  };
  if (apiKeyInput) {
    apiKeyInput.dataset.escResets = '1';
    apiKeyInput.addEventListener('input', syncSaveKeyButton);
    apiKeyInput.addEventListener('keydown', (e) => {
      if (e.isComposing || e.keyCode === 229) return;
      if (e.key === 'Enter') { e.preventDefault(); void saveApiKey(); }
      if (e.key === 'Escape') { apiKeyInput.value = ''; syncSaveKeyButton(); apiKeyInput.blur(); }
    });
  }
  saveKeyButton.addEventListener('click', () => { void saveApiKey(); });
  _settingsCustomProviderModalStatus('', '');
  if (!overlay.classList.contains('open')) _settingsOpenModal(overlay);
}

/** 远端模型发现视图：打开即向服务发起 list-models 请求，结果按勾选导入。
 *  已在本地的模型标记「已存在」不可重复勾选；头部有「全选/取消全选」一次切换
 *  全部可选行。导入走 customProviders.model.add 逐个落库，服务/目录给出的元数据
 *  （窗口、输出上限、输入模态、能力）随导入写入模型配置——运行时按配置驱动调用；
 *  服务既没给、目录也不认识的字段保持"未声明"，由目录/识别器兜底（不写死默认值，
 *  否则等于把"未知"标成"不支持"）。 */
async function _settingsOpenCustomProviderFetchModels(provider) {
  const overlay = document.getElementById('settings-custom-provider-modal');
  const title = document.getElementById('settings-custom-provider-modal-title');
  const body = document.getElementById('settings-custom-provider-modal-body');
  const actions = document.getElementById('settings-custom-provider-modal-actions');
  if (!overlay || !title || !body || !actions || !provider?.id) return;
  _settingsSetCustomProviderModalView('fetch-models', provider, null, false);
  title.textContent = t('settings.custom_providers.fetch_models_title', { name: provider.name || provider.id });
  body.innerHTML = `<div class="settings-empty">${escapeHtml(t('settings.custom_providers.fetch_models_loading'))}</div>`;
  actions.innerHTML = '';

  const existing = new Set(_settingsCustomProviderModels(provider).map((model) => model.id));
  const res = await _settingsCallCustomProvider('customProviders.fetchModels', { providerId: provider.id });
  // Modal may have been closed / navigated while the request was in flight.
  const viewActive = _settingsState.customProviderModalView
    && _settingsState.customProviderModalView.providerId === provider.id
    && _settingsState.customProviderModalView.kind === 'fetch-models'
    && overlay.classList.contains('open');
  if (!viewActive) return;
  if (!res || !res.ok) {
    body.innerHTML = `
      <div class="settings-custom-provider-fetch-error">
        ${_settingsIconHtml('warning', 'ui-icon')}
        <span>${escapeHtml(t('settings.custom_providers.fetch_models_failed', { error: (res && res.error) || '' }))}</span>
      </div>`;
    const closeButton = _settingsElementFromSharedMarkup(uiButton({ label: t('common.close') }));
    if (!closeButton) return;
    closeButton.addEventListener('click', () => _settingsOpenCustomProviderDetails(provider));
    actions.appendChild(closeButton);
    return;
  }

  const rows = (res.models || []).slice(0, 200);
  const selectable = rows.filter((row) => !existing.has(row.id));
  body.innerHTML = `
    <p class="settings-custom-provider-modal-subtitle">${escapeHtml(t('settings.custom_providers.fetch_models_hint'))}</p>
    <div class="settings-custom-provider-fetch-list" id="settings-custom-provider-fetch-list"></div>
  `;
  const listEl = body.querySelector('#settings-custom-provider-fetch-list');
  // 勾选框收进数组：全选与导入都按这个数组驱动，不用 :checked / :not(:disabled)
  // 这类选择器（真实 DOM 与 renderer 测试 harness 的公共选择器子集只到
  // 类/ID/标签/name）。
  const selectableInputs = [];
  for (const row of rows) {
    const isExisting = existing.has(row.id);
    const rowEl = document.createElement('label');
    rowEl.className = 'settings-custom-provider-fetch-row' + (isExisting ? ' is-existing' : '');
    // 能力徽标（A/B 层补全的数据）：导入前即可见支持什么。
    const badges = [
      row.reasoning === true ? `<span class="settings-custom-provider-fetch-badge is-cap">${escapeHtml(t('settings.custom_providers.cap_reasoning'))}</span>` : '',
      row.vision === true ? `<span class="settings-custom-provider-fetch-badge is-cap">${escapeHtml(t('settings.custom_providers.cap_vision'))}</span>` : '',
      row.contextWindow ? `<span class="settings-custom-provider-fetch-badge">${escapeHtml(t('settings.custom_providers.context_badge', { value: _settingsFormatTokenLimit(row.contextWindow) }))}</span>` : '',
    ].filter(Boolean).join('');
    rowEl.innerHTML = `
      <input type="checkbox" class="settings-custom-provider-fetch-box" value="${escapeHtml(row.id)}" ${isExisting ? 'disabled' : 'checked'} />
      <span class="settings-custom-provider-fetch-name">${escapeHtml(row.name ? `${row.name} (${row.id})` : row.id)}</span>
      ${badges}
      ${isExisting ? `<span class="settings-custom-provider-fetch-badge">${escapeHtml(t('settings.custom_providers.fetch_models_existing'))}</span>` : ''}
    `;
    listEl.appendChild(rowEl);
    const box = rowEl.querySelector('.settings-custom-provider-fetch-box');
    if (box && !isExisting) selectableInputs.push(box);
  }

  // 头部右侧「全选/取消全选」：一次切换全部可选行（已存在的行禁用、不参与）。
  // 标签随状态切换；导入按钮的计数也随之实时更新——此前计数只在渲染时算一次，
  // 用户取消勾选后数字就与选项对不上了。
  const headActions = document.getElementById('settings-custom-provider-modal-head-actions');
  let selectAllButton = null;
  if (headActions && typeof window.uiButton === 'function') {
    headActions.innerHTML = window.uiButton({
      label: t('settings.custom_providers.select_all'),
      role: 'secondary',
      size: 'sm',
      className: 'settings-custom-provider-select-all',
      attrs: { 'aria-pressed': 'false' },
    });
    selectAllButton = headActions.querySelector('button');
  }

  actions.innerHTML = '';
  const cancelButton = _settingsElementFromSharedMarkup(uiButton({ label: t('common.cancel') }));
  const importButton = _settingsElementFromSharedMarkup(uiButton({
    label: t('settings.custom_providers.fetch_models_import', { count: selectable.length }),
    role: 'primary',
    disabled: selectable.length === 0,
  }));
  if (!cancelButton || !importButton) return;
  cancelButton.addEventListener('click', () => _settingsOpenCustomProviderDetails(provider));
  actions.appendChild(cancelButton);
  // 导入进行中不允许再次触发：勾选框在导入期间仍可点，change 会走
  // syncSelection 把按钮重新启用——没有这把锁就能并发点出第二轮导入
  // （后端会按"已存在"拒掉，但用户会看到误导性的部分失败提示）。
  let importing = false;
  importButton.addEventListener('click', async () => {
    if (importButton.disabled || importing) return;
    const picked = selectableInputs
      .filter((input) => input.checked)
      .map((input) => input.value)
      .filter((id) => !existing.has(id));
    if (!picked.length) return;
    importing = true;
    importButton.disabled = true;
    // 服务/目录给出的元数据（A/B 层）随导入落库；窗口值没给时保持默认，
    // 用户可在导入后的编辑表单里改。推理（reasoning）不入库——模型配置里没有
    // 这个字段，运行时按同一识别逻辑动态判定；视觉则通过输入模态落库
    // （image → vision），与配置驱动调用同口径。
    const metaById = new Map((res.models || []).map((row) => [row.id, row]));
    let imported = 0;
    let firstError = '';
    for (const id of picked) {
      const meta = metaById.get(id) || {};
      // 归一化校验要求 maxTokens <= contextWindow：服务只给了窗口时把
      // 默认输出上限钳到窗口内，避免导入失败。
      const contextWindow = meta.contextWindow || _CUSTOM_PROVIDER_DEFAULT_CONTEXT_WINDOW;
      const maxTokens = meta.maxTokens || Math.min(_CUSTOM_PROVIDER_DEFAULT_MAX_TOKENS, contextWindow);
      // 服务/目录给的元数据随导入落库（"配置驱动调用"）：窗口、输出上限、输入
      // 类型（多模态）、能力（结构化输出 / 原生联网 / 系统消息）。输入类型只在
      // 服务真的声明了模态时才落库——凭空写 ['text'] 会把"未知"标成"不支持
      // 图片"，反而挡掉目录与识别器的视觉兜底。
      const declaredInput = Array.isArray(meta.input)
        ? meta.input.filter((token) => _MODEL_FORM_INPUT_TYPES.includes(token))
        : [];
      const declaredCapabilities = Array.isArray(meta.capabilities)
        ? meta.capabilities.filter((token) => _MODEL_STORED_CAPABILITIES.includes(token))
        : [];
      const normalized = _settingsNormalizeCustomProviderModel({
        id,
        contextWindow,
        maxTokens,
        ...(declaredInput.length ? { inputTypes: declaredInput } : {}),
        ...(declaredCapabilities.length ? { capabilities: declaredCapabilities } : {}),
      });
      if (!normalized.ok) { if (!firstError) firstError = `${id}: ${normalized.error}`; continue; }
      const added = await _settingsCallCustomProvider('customProviders.model.add', {
        providerId: provider.id,
        model: normalized.model,
      });
      if (added && added.ok) imported += 1;
      else if (!firstError) firstError = `${id}: ${(added && added.error) || 'failed'}`;
    }
    importing = false;
    if (imported > 0) await _settingsReload();
    const refreshed = _settingsState.customProviders.find((item) => item.id === provider.id);
    if (refreshed) _settingsOpenCustomProviderDetails(refreshed, { preserveSession: true });
    if (firstError) _settingsCustomProviderModalStatus('error', t('settings.custom_providers.fetch_models_partial', { ok: imported, error: firstError }));
    else if (imported > 0) _settingsCustomProviderModalStatus('', t('settings.custom_providers.fetch_models_done', { count: imported }));
  });
  actions.appendChild(importButton);

  const syncSelection = () => {
    // 导入进行中不让 change 事件改按钮状态（见 importing 锁的注释）。
    if (importing) return;
    const picked = selectableInputs.filter((input) => input.checked).length;
    importButton.textContent = t('settings.custom_providers.fetch_models_import', { count: picked });
    importButton.disabled = picked === 0;
    if (!selectAllButton) return;
    const allSelected = selectableInputs.length > 0 && picked === selectableInputs.length;
    selectAllButton.setAttribute('aria-pressed', allSelected ? 'true' : 'false');
    const label = selectAllButton.querySelector('.ui-button__label');
    if (label) {
      label.textContent = t(allSelected
        ? 'settings.custom_providers.deselect_all'
        : 'settings.custom_providers.select_all');
    }
  };
  for (const input of selectableInputs) input.addEventListener('change', syncSelection);
  if (selectAllButton) {
    selectAllButton.addEventListener('click', () => {
      const allSelected = selectableInputs.length > 0 && selectableInputs.every((input) => input.checked);
      for (const input of selectableInputs) input.checked = !allSelected;
      syncSelection();
    });
  }
  syncSelection();
}

async function _settingsSetCustomProviderEnabled(provider, enabled) {  const viewGeneration = _settingsState.customProviderModalView?.generation || 0;
  return _settingsWithCustomProviderAction(`provider:enabled:${provider.id}`, async () => {
    if (_settingsIsCustomProviderModalViewActive(viewGeneration, provider.id)) {
      _settingsCustomProviderModalStatus('', t(enabled ? 'settings.custom_providers.enabling' : 'settings.custom_providers.disabling'));
    }
    const res = await _settingsCallCustomProvider('customProviders.setEnabled', { id: provider.id, enabled: !!enabled });
    if (!res || !res.ok) {
      if (_settingsIsCustomProviderModalViewActive(viewGeneration, provider.id)) {
        _settingsCustomProviderModalStatus('error', (res && res.error) || t('settings.custom_providers.enable_failed'));
      }
      return false;
    }
    await _settingsReload();
    const refreshed = _settingsState.customProviders.find((item) => item.id === provider.id);
    if (refreshed && _settingsIsCustomProviderModalViewActive(viewGeneration, provider.id)) {
      _settingsOpenCustomProviderDetails(refreshed, { preserveSession: true });
    }
    return true;
  });
}

async function _settingsRemoveCustomProvider(provider) {
  const viewGeneration = _settingsState.customProviderModalView?.generation || 0;
  return _settingsWithCustomProviderAction(`provider:remove:${provider.id}`, async () => {
    const confirmed = typeof uiConfirm === 'function'
      ? await uiConfirm(t('settings.custom_providers.confirm_delete', { name: provider.name || provider.id }))
      : true;
    if (!confirmed) return false;
    if (_settingsIsCustomProviderModalViewActive(viewGeneration, provider.id)) {
      _settingsCustomProviderModalStatus('', t('settings.custom_providers.deleting'));
    }
    const res = await _settingsCallCustomProvider('customProviders.remove', { id: provider.id });
    if (!res || !res.ok) {
      if (_settingsIsCustomProviderModalViewActive(viewGeneration, provider.id)) {
        _settingsCustomProviderModalStatus('error', (res && res.error) || t('settings.custom_providers.delete_failed'));
      }
      return false;
    }
    const overlay = document.getElementById('settings-custom-provider-modal');
    if (overlay && _settingsIsCustomProviderModalViewActive(viewGeneration, provider.id)) {
      _settingsCloseModal(overlay);
    }
    await _settingsReload();
    _settingsSetStatus('settings-custom-providers-status', 'ok', t('settings.custom_providers.delete_ok'));
    return true;
  });
}

/** 统一模型配置表单（2026-09-13 产品设计稿）：字段与分组——
 *  智能配置 / 模型 ID / 上下文窗口 / 最大输出 Token / 高级配置
 *  （输入类型 · 模型能力 · 推理等级 · 推理参数映射）。新增与编辑共用。 */
function _settingsModelFormInitial(model) {
  const base = {
    id: '',
    contextWindow: _CUSTOM_PROVIDER_DEFAULT_CONTEXT_WINDOW,
    maxTokens: _CUSTOM_PROVIDER_DEFAULT_MAX_TOKENS,
    inputTypes: ['text'],
    capabilities: [],
    reasoningLevels: [],
    reasoningParamsMap: '',
    // 智能配置的触发判定：仅在「首次手动新增模型」时可用（smart=true）。
    // 编辑已有模型一律 false——填充只填空缺不覆盖用户输入，而编辑模式字段
    // 已有值，填充既无意义还会在 blur 时弹「已按…智能填充」误导用户。
    smart: true,
  };
  if (!model) return base;
  // 老数据兼容：没有 input 字段时由 vision 推导（undefined=未知 → 只勾文本，
  // 与后端「未声明不猜测」口径一致）。
  const inputTypes = Array.isArray(model.input) && model.input.length
    ? model.input.slice()
    : (model.vision === true ? ['text', 'image'] : ['text']);
  return {
    id: model.id || '',
    contextWindow: Number.isSafeInteger(model.contextWindow) ? model.contextWindow : base.contextWindow,
    maxTokens: Number.isSafeInteger(model.maxTokens) ? model.maxTokens : base.maxTokens,
    inputTypes: inputTypes.includes('text') ? inputTypes : ['text', ...inputTypes],
    capabilities: Array.isArray(model.capabilities) ? model.capabilities.slice() : [],
    reasoningLevels: Array.isArray(model.reasoningLevels) ? model.reasoningLevels.slice() : [],
    reasoningParamsMap: model.reasoningParamsMap && typeof model.reasoningParamsMap === 'object'
      ? JSON.stringify(model.reasoningParamsMap, null, 2)
      : '',
    smart: false,
  };
}

function _settingsModelFormHint(text) {
  return `<span class="settings-hint" title="${escapeHtml(text)}" aria-label="${escapeHtml(text)}">?</span>`;
}

function _settingsRenderModelFormHtml(initial) {
  const inputChips = [
    { value: 'text', label: t('settings.custom_providers.input_type_text'), locked: true },
    { value: 'image', label: t('settings.custom_providers.input_type_image') },
    { value: 'video', label: t('settings.custom_providers.input_type_video') },
    { value: 'pdf', label: t('settings.custom_providers.input_type_pdf') },
  ].map((item) => {
    // 勾选态只由 input 的 checked 属性承载（CSS 以 input:checked 伪类驱动，
    // 不再拼静态 is-checked 类）——点击切换即时生效，避免双源不同步。
    const checked = initial.inputTypes.includes(item.value);
    return `<label class="settings-check-chip${item.locked ? ' is-locked' : ''}">`
      + uiCheckbox({
        id: `settings-model-form-input-${item.value}`,
        label: item.label,
        name: 'settings-model-form-input',
        value: item.value,
        checked,
        disabled: item.locked,
      })
      + `<span class="settings-check-chip__label">${escapeHtml(item.label)}</span>`
      + (item.locked ? `<span class="settings-check-chip__lock">${_settingsIconHtml('lock', 'ui-icon')}</span>` : '')
      + '</label>';
  }).join('');
  const capabilityChips = [
    { value: 'structured_output', label: t('settings.custom_providers.capability_structured_output') },
    { value: 'native_web_search', label: t('settings.custom_providers.capability_native_web_search') },
    { value: 'system_message', label: t('settings.custom_providers.capability_system_message') },
  ].map((item) => {
    const checked = initial.capabilities.includes(item.value);
    return `<label class="settings-check-chip">`
      + uiCheckbox({
        id: `settings-model-form-capability-${item.value}`,
        label: item.label,
        name: 'settings-model-form-capability',
        value: item.value,
        checked,
      })
      + `<span class="settings-check-chip__label">${escapeHtml(item.label)}</span>`
      + '</label>';
  }).join('');
  return `
    <div class="settings-model-form">
      ${initial.smart ? `
      <div class="settings-model-form__smart">
        <span class="settings-model-form__smart-label">${escapeHtml(t('settings.custom_providers.smart_config'))}</span>
        ${_settingsModelFormHint(t('settings.custom_providers.smart_config_hint'))}
        ${uiSwitch({ id: 'settings-model-form-smart', label: t('settings.custom_providers.smart_config'), checked: initial.smart })}
      </div>` : ''}
      <div class="form-row">
        <label for="settings-custom-provider-model-edit-id">${escapeHtml(t('settings.custom_providers.model_id'))}</label>
        ${uiInput({
          id: 'settings-custom-provider-model-edit-id',
          value: initial.id,
          placeholder: t('settings.custom_providers.model_id_placeholder'),
          attrs: { autocomplete: 'off', spellcheck: 'false' },
        })}
      </div>
      <div class="form-row">
        <label for="settings-custom-provider-model-edit-context">${escapeHtml(t('settings.custom_providers.context_window'))} ${_settingsModelFormHint(t('settings.custom_providers.context_window_hint'))}</label>
        ${uiInput({
          id: 'settings-custom-provider-model-edit-context',
          type: 'number',
          value: initial.contextWindow,
          attrs: { min: 1, max: _CUSTOM_PROVIDER_MAX_CONTEXT_WINDOW, step: 1 },
        })}
      </div>
      <div class="form-row">
        <label for="settings-custom-provider-model-edit-output">${escapeHtml(t('settings.custom_providers.max_tokens'))} ${_settingsModelFormHint(t('settings.custom_providers.max_tokens_hint'))}</label>
        ${uiInput({
          id: 'settings-custom-provider-model-edit-output',
          type: 'number',
          value: initial.maxTokens,
          attrs: { min: 1, max: _CUSTOM_PROVIDER_MAX_OUTPUT_TOKENS, step: 1 },
        })}
      </div>
      <details class="settings-model-form__advanced">
        <summary>${escapeHtml(t('settings.custom_providers.advanced_config'))}</summary>
        <div class="form-row">
          <label>${escapeHtml(t('settings.custom_providers.input_types'))} ${_settingsModelFormHint(t('settings.custom_providers.input_types_hint'))}</label>
          <div class="settings-check-chips" id="settings-model-form-input-chips">${inputChips}</div>
        </div>
        <div class="form-row">
          <label>${escapeHtml(t('settings.custom_providers.model_capabilities'))} ${_settingsModelFormHint(t('settings.custom_providers.model_capabilities_hint'))}</label>
          <div class="settings-check-chips" id="settings-model-form-capability-chips">${capabilityChips}</div>
        </div>
        <div class="form-row">
          <label>${escapeHtml(t('settings.custom_providers.reasoning_levels'))} ${_settingsModelFormHint(t('settings.custom_providers.reasoning_levels_hint'))}</label>
          <div class="settings-level-list" id="settings-model-form-levels"></div>
          ${uiIconButton({
            label: t('settings.custom_providers.add_reasoning_level'),
            icon: 'plus',
            className: 'settings-level-add',
            attrs: { id: 'settings-model-form-level-add' },
          })}
        </div>
        <div class="form-row">
          <label for="settings-custom-provider-model-params">${escapeHtml(t('settings.custom_providers.reasoning_params_map'))} ${_settingsModelFormHint(t('settings.custom_providers.reasoning_params_map_hint'))}</label>
          ${uiTextarea({
            id: 'settings-custom-provider-model-params',
            className: 'settings-model-form__params',
            value: initial.reasoningParamsMap,
            placeholder: '{"high": {"reasoning_effort": "high"}}',
            attrs: { rows: 4, spellcheck: 'false' },
          })}
        </div>
      </details>
    </div>
  `;
}

function _settingsAppendModelLevelRow(container, value = '') {
  if (!container) return null;
  const row = document.createElement('div');
  row.className = 'settings-level-row';
  row.innerHTML = `${uiInput({
    id: `settings-model-form-level-${++_settingsModelLevelDraftId}`,
    className: 'settings-level-row__input',
    value,
    placeholder: t('settings.custom_providers.reasoning_level_placeholder'),
    attrs: { maxlength: _MODEL_FORM_MAX_LEVEL_LENGTH, autocomplete: 'off', spellcheck: 'false' },
  })}${uiIconButton({
    label: t('settings.custom_providers.remove_reasoning_level'),
    icon: 'x',
    className: 'settings-level-row__remove',
  })}`;
  const input = row.querySelector('.settings-level-row__input');
  const removeButton = row.querySelector('.settings-level-row__remove');
  if (!input || !removeButton) return null;
  removeButton.addEventListener('click', () => row.remove());
  container.appendChild(row);
  return row;
}

function _settingsReadModelForm(body) {
  const checkedValues = (name) => Array.from(body.querySelectorAll(`input[name="${name}"]`))
    .filter((el) => el.checked)
    .map((el) => el.value);
  return {
    id: body.querySelector('#settings-custom-provider-model-edit-id')?.value,
    contextWindow: Number(body.querySelector('#settings-custom-provider-model-edit-context')?.value),
    maxTokens: Number(body.querySelector('#settings-custom-provider-model-edit-output')?.value),
    // smart 开关也入 state：i18n 重渲染整块重建 DOM，开关不在 state 里会被
    // 复位为默认开——用户明确关掉后会再触发被关闭的远端拉取。
    smart: _settingsSwitchIsChecked(body.querySelector('#settings-model-form-smart')),
    inputTypes: checkedValues('settings-model-form-input'),
    capabilities: checkedValues('settings-model-form-capability'),
    reasoningLevels: Array.from(body.querySelectorAll('.settings-level-row__input')).map((el) => el.value),
    reasoningParamsMap: body.querySelector('#settings-custom-provider-model-params')?.value,
  };
}

function _settingsSwitchIsChecked(element) {
  return element ? element.getAttribute('aria-checked') === 'true' : true;
}

function _settingsSetSwitchChecked(element, checked) {
  if (!element) return;
  const next = Boolean(checked);
  element.setAttribute('aria-checked', next ? 'true' : 'false');
  element.classList.toggle('is-on', next);
}

/** _settingsReadModelForm 的逆操作：把一份表单状态写回（重）渲染后的表单。
 *  语言切换等 i18n 重渲染会整块重建表单 DOM，旧实现只回填 id/窗口/输出，
 *  用户正在改的高级配置（勾选/等级/参数映射）归零 —— 与"保存没生效"
 *  同一类回显缺陷，这里按整份状态回填。 */
function _settingsApplyModelFormState(body, state) {
  if (!body || !state) return;
  const setValue = (selector, value) => {
    const el = body.querySelector(selector);
    if (el && value !== undefined && value !== null) el.value = String(value);
  };
  setValue('#settings-custom-provider-model-edit-id', state.id);
  if (Number.isFinite(state.contextWindow)) setValue('#settings-custom-provider-model-edit-context', state.contextWindow);
  if (Number.isFinite(state.maxTokens)) setValue('#settings-custom-provider-model-edit-output', state.maxTokens);
  setValue('#settings-custom-provider-model-params', state.reasoningParamsMap);
  const applyChecked = (name, values) => {
    const selected = new Set(Array.isArray(values) ? values : []);
    for (const el of body.querySelectorAll(`input[name="${name}"]`)) {
      el.checked = selected.has(el.value);
    }
  };
  applyChecked('settings-model-form-input', state.inputTypes);
  applyChecked('settings-model-form-capability', state.capabilities);
  const smartToggle = body.querySelector('#settings-model-form-smart');
  if (smartToggle && typeof state.smart === 'boolean') _settingsSetSwitchChecked(smartToggle, state.smart);
  const levelList = body.querySelector('#settings-model-form-levels');
  if (levelList) {
    levelList.innerHTML = '';
    for (const level of state.reasoningLevels || []) _settingsAppendModelLevelRow(levelList, level);
  }
}

/** 模型表单里的勾选项：按 name 找、再按 value 过滤。
 *  属性选择器 input[name="x"][value="y"] 是真实 DOM 才有的能力，renderer 测试
 *  harness 只支持到 name 那一层——统一走这里，两边的行为才一致。 */
function _settingsModelFormCheckbox(body, name, value) {
  const boxes = body && typeof body.querySelectorAll === 'function'
    ? body.querySelectorAll('input[name="' + name + '"]')
    : [];
  for (const box of boxes) {
    const actual = typeof box.getAttribute === 'function' ? box.getAttribute('value') : box.value;
    if (String(actual == null ? '' : actual) === value) return box;
  }
  return null;
}

/** 智能配置：按模型 ID 从供应商远端清单预填窗口/输出/输入模态/能力。
 *  只填空缺、不覆盖用户输入；拉取失败静默（便利功能不阻断手动填写）。 */
async function _settingsSmartFillModelForm(provider, body) {
  const idInput = body.querySelector('#settings-custom-provider-model-edit-id');
  const modelId = String(idInput?.value || '').trim();
  if (!modelId) return;
  const cache = _settingsState.modelSmartCache;
  let models = cache && cache.providerId === provider.id ? cache.models : null;
  if (!models) {
    const res = await _settingsCallCustomProvider('customProviders.fetchModels', { providerId: provider.id });
    if (!res || !res.ok || !Array.isArray(res.models)) return;
    models = res.models;
    _settingsState.modelSmartCache = { providerId: provider.id, models };
  }
  const hit = models.find((item) => item && item.id === modelId);
  if (!hit) return;
  const contextInput = body.querySelector('#settings-custom-provider-model-edit-context');
  const outputInput = body.querySelector('#settings-custom-provider-model-edit-output');
  if (contextInput && (!contextInput.value || Number(contextInput.value) === _CUSTOM_PROVIDER_DEFAULT_CONTEXT_WINDOW) && Number.isSafeInteger(hit.contextWindow)) {
    contextInput.value = String(hit.contextWindow);
  }
  if (outputInput && (!outputInput.value || Number(outputInput.value) === _CUSTOM_PROVIDER_DEFAULT_MAX_TOKENS) && Number.isSafeInteger(hit.maxTokens)) {
    outputInput.value = String(hit.maxTokens);
  }
  // 输入模态：服务/目录给了 input 数组就按它勾（含 video/pdf）；只给了 vision
  // 布尔值时退化成图片一项。能力同理（结构化输出 / 原生联网 / 系统消息）。
  const modalities = Array.isArray(hit.input) && hit.input.length
    ? hit.input
    : (hit.vision === true ? ['image'] : []);
  for (const token of modalities) {
    const box = _settingsModelFormCheckbox(body, 'settings-model-form-input', token);
    if (box && !box.checked) box.checked = true;
  }
  for (const token of Array.isArray(hit.capabilities) ? hit.capabilities : []) {
    const box = _settingsModelFormCheckbox(body, 'settings-model-form-capability', token);
    if (box && !box.checked) box.checked = true;
  }
  _settingsCustomProviderModalStatus('ok', t('settings.custom_providers.smart_config_applied', { model: modelId }));
}

function _settingsOpenCustomProviderModelEditor(provider, model = null, options = {}) {
  const overlay = document.getElementById('settings-custom-provider-modal');
  const title = document.getElementById('settings-custom-provider-modal-title');
  const body = document.getElementById('settings-custom-provider-modal-body');
  const actions = document.getElementById('settings-custom-provider-modal-actions');
  if (!overlay || !title || !body || !actions || !provider?.id) return;
  const editing = !!model?.id;
  _settingsSetCustomProviderModalView('model-form', provider, model, options.preserveSession === true);
  const initial = _settingsModelFormInitial(model);
  if (!editing && options.draft) {
    initial.id = String(options.draft.id || '');
    if (Number.isSafeInteger(options.draft.contextWindow)) initial.contextWindow = options.draft.contextWindow;
    if (Number.isSafeInteger(options.draft.maxTokens)) initial.maxTokens = options.draft.maxTokens;
    // 预填路径（一键配置/导入打开表单）禁用智能填充：字段已带值，且这类
    // 场景用户没有表达「手动配置」的意图，弹「已按…智能填充」纯属干扰。
    initial.smart = false;
  }
  title.textContent = editing ? t('settings.custom_providers.edit_model') : t('settings.custom_providers.add_model');
  /** 渲染 + 绑定（可重入）：初次打开与「重置表单」共用。2026-09-14 保存
   *  失效排查：此前重置只重设 innerHTML 不重绑事件——重置后「+」加不了
   *  推理等级、智能配置失灵；等级加不上 → 保存的等级为空 → 归一化时
   *  空等级不落字段 → 库里保持旧值，表象即"改了高级配置保存不上"。 */
  const renderForm = () => {
    body.innerHTML = `<p class="settings-custom-provider-modal-subtitle">${escapeHtml(provider.name || provider.id)}</p>`
      + _settingsRenderModelFormHtml(initial);
    for (const level of initial.reasoningLevels) {
      _settingsAppendModelLevelRow(body.querySelector('#settings-model-form-levels'), level);
    }
    body.querySelector('#settings-model-form-level-add')?.addEventListener('click', () => {
      const container = body.querySelector('#settings-model-form-levels');
      if (!container || container.children.length >= _MODEL_FORM_MAX_LEVELS) return;
      _settingsAppendModelLevelRow(container);
    });
    // 智能填充唯一触发链：仅首次手动新增（initial.smart）时存在开关并绑定
    // blur；编辑模式/预填路径不渲染开关、不绑定——无论从哪个入口进来，
    // 「已按…智能填充」只可能出现在手动新增表单里。
    if (initial.smart) {
      const smartToggle = body.querySelector('#settings-model-form-smart');
      smartToggle?.addEventListener('click', () => {
        _settingsSetSwitchChecked(smartToggle, !_settingsSwitchIsChecked(smartToggle));
      });
      body.querySelector('#settings-custom-provider-model-edit-id')?.addEventListener('blur', () => {
        if (_settingsSwitchIsChecked(smartToggle)) void _settingsSmartFillModelForm(provider, body);
      });
    }
  };
  renderForm();
  actions.innerHTML = '';
  const resetButton = _settingsElementFromSharedMarkup(uiButton({
    label: t('settings.custom_providers.reset_form'),
    className: 'settings-model-form__reset',
  }));
  const cancelButton = _settingsElementFromSharedMarkup(uiButton({ label: t('common.cancel') }));
  const saveButton = _settingsElementFromSharedMarkup(uiButton({
    label: t('common.save'),
    role: 'primary',
    attrs: { 'data-custom-provider-action-key': 'model-save' },
  }));
  if (!resetButton || !cancelButton || !saveButton) return;
  resetButton.addEventListener('click', () => {
    renderForm();
    _settingsCustomProviderModalStatus('', '');
  });
  cancelButton.addEventListener('click', () => _settingsOpenCustomProviderDetails(provider));
  _settingsSetCustomProviderButtonBusy(saveButton, _settingsState.customProviderModalView?.busyActionKey === 'model-save');
  saveButton.addEventListener('click', async () => {
    if (saveButton.disabled) return;
    const viewGeneration = _settingsState.customProviderModalView?.generation || 0;
    _settingsSetCustomProviderModalActionBusy(viewGeneration, 'model-save', true, saveButton);
    const saved = await _settingsSaveCustomProviderModel(provider, editing ? model.id : null, _settingsReadModelForm(body));
    _settingsSetCustomProviderModalActionBusy(viewGeneration, 'model-save', false, saveButton);
    if (!saved) return;
  });
  actions.appendChild(resetButton);
  actions.appendChild(cancelButton);
  actions.appendChild(saveButton);
  _settingsCustomProviderModalStatus('', '');
  if (!overlay.classList.contains('open')) _settingsOpenModal(overlay);
  setTimeout(() => body.querySelector('#settings-custom-provider-model-edit-id')?.focus(), 0);
}

async function _settingsSaveCustomProviderModel(provider, previousModelId, input) {
  // The visible checkbox group replaces only editable capabilities. Preserve
  // confirmed transport metadata from the original model, including on rename.
  const previous = _settingsCustomProviderModels(provider).find((model) => model.id === previousModelId);
  const transport = Array.isArray(previous?.capabilities)
    ? previous.capabilities.filter((token) => _MODEL_TRANSPORT_CAPABILITIES.includes(token)) : [];
  if (transport.length && Array.isArray(input?.capabilities)) {
    input = { ...input, capabilities: [...input.capabilities, ...transport] };
  }
  const normalized = _settingsNormalizeCustomProviderModel(input);
  if (!normalized.ok) {
    _settingsCustomProviderModalStatus('error', normalized.error);
    return false;
  }
  const viewGeneration = _settingsState.customProviderModalView?.generation || 0;
  return _settingsWithCustomProviderAction(`model:save:${provider.id}:${previousModelId || normalized.model.id}`, async () => {
    if (_settingsIsCustomProviderModalViewActive(viewGeneration, provider.id)) {
      _settingsCustomProviderModalStatus('', t('settings.custom_providers.saving_model'));
    }
    const updating = !!previousModelId;
    const channel = updating ? 'customProviders.model.update' : 'customProviders.model.add';
    const payload = {
      providerId: provider.id,
      ...(updating ? { modelId: previousModelId } : {}),
      model: normalized.model,
    };
    const res = await _settingsCallCustomProvider(channel, payload);
    if (!res || !res.ok) {
      if (_settingsIsCustomProviderModalViewActive(viewGeneration, provider.id)) {
        _settingsCustomProviderModalStatus('error', (res && res.error) || t('settings.custom_providers.save_model_failed'));
      }
      return false;
    }
    await _settingsReload();
    const refreshed = _settingsState.customProviders.find((item) => item.id === provider.id);
    if (refreshed && _settingsIsCustomProviderModalViewActive(viewGeneration, provider.id)) {
      _settingsOpenCustomProviderDetails(refreshed, { preserveSession: true });
    }
    return true;
  });
}

async function _settingsRemoveCustomProviderModel(provider, modelId) {
  const viewGeneration = _settingsState.customProviderModalView?.generation || 0;
  return _settingsWithCustomProviderAction(`model:remove:${provider.id}:${modelId}`, async () => {
    const confirmed = typeof uiConfirm === 'function'
      ? await uiConfirm(t('settings.custom_providers.confirm_remove_model', { model: modelId }))
      : true;
    if (!confirmed) return false;
    if (_settingsIsCustomProviderModalViewActive(viewGeneration, provider.id)) {
      _settingsCustomProviderModalStatus('', t('settings.custom_providers.removing_model'));
    }
    const res = await _settingsCallCustomProvider('customProviders.model.remove', { providerId: provider.id, modelId });
    if (!res || !res.ok) {
      if (_settingsIsCustomProviderModalViewActive(viewGeneration, provider.id)) {
        _settingsCustomProviderModalStatus('error', (res && res.error) || t('settings.custom_providers.remove_model_failed'));
      }
      return false;
    }
    await _settingsReload();
    const refreshed = _settingsState.customProviders.find((item) => item.id === provider.id);
    if (refreshed && _settingsIsCustomProviderModalViewActive(viewGeneration, provider.id)) {
      _settingsOpenCustomProviderDetails(refreshed, { preserveSession: true });
    }
    return true;
  });
}

async function _settingsTestCustomProviderModel(provider, model) {
  const viewGeneration = _settingsState.customProviderModalView?.generation || 0;
  return _settingsWithCustomProviderAction(`model:test:${provider.id}:${model.id}`, async () => {
    if (_settingsIsCustomProviderModalViewActive(viewGeneration, provider.id)) {
      _settingsCustomProviderModalStatus('', t('settings.custom_providers.testing_model', { model: model.id }));
    }
    const res = await _settingsCallCustomProvider('customProviders.model.test', { providerId: provider.id, modelId: model.id });
    if (!res || !res.ok) {
      if (_settingsIsCustomProviderModalViewActive(viewGeneration, provider.id)) {
        _settingsCustomProviderModalStatus('error', (res && res.error) || t('settings.custom_providers.test_model_failed'));
      }
      return false;
    }
    const duration = Number.isFinite(res.durationMs) ? ` ${res.durationMs} ms` : '';
    if (_settingsIsCustomProviderModalViewActive(viewGeneration, provider.id)) {
      _settingsCustomProviderModalStatus('ok', `${t('settings.custom_providers.test_model_ok')}${duration}`);
    }
    return true;
  });
}

async function _settingsOpenCcswitchPreviewDialog() {
  const overlay = document.getElementById('settings-ccswitch-preview-modal');
  if (!overlay) return;
  const title = document.getElementById('settings-ccswitch-preview-modal-title');
  if (title) title.textContent = t('settings.ccswitch.preview_title');
  const closeBtn = document.getElementById('settings-ccswitch-preview-close-btn');
  if (closeBtn && !closeBtn.dataset.bound) {
    closeBtn.dataset.bound = '1';
    closeBtn.addEventListener('click', () => _settingsCloseModal(overlay));
  }
  // Fresh dialog: start at the provider list, forget any in-progress detail view.
  _settingsState.ccswitchPreviewSelectedProvider = null;
  _settingsState.ccswitchPreviewSelectedModels = [];
  const gen = ++_settingsState.ccswitchPreviewGeneration;
  _settingsRenderCcswitchPreviewDialog('loading');
  _settingsOpenModal(overlay);
  const res = await window.cogseed.invoke('customProviders.ccswitch.preview');
  if (gen !== _settingsState.ccswitchPreviewGeneration || !overlay.classList.contains('open')) return;
  _settingsState.ccswitchPreviewRows = (res && res.ok && Array.isArray(res.items)) ? res.items : [];
  _settingsState.ccswitchPreviewUnsupported = (res && res.ok && Array.isArray(res.unsupported)) ? res.unsupported : [];
  _settingsRenderCcswitchPreviewDialog('providers');
}

// ── Step 1: provider list. Clicking a row drills into its model scan. ──
function _settingsCcswitchRenderProviderList() {
  const overlay = document.getElementById('settings-ccswitch-preview-modal');
  const body = document.getElementById('settings-ccswitch-preview-modal-body');
  const actions = document.getElementById('settings-ccswitch-preview-modal-actions');
  const status = document.getElementById('settings-ccswitch-preview-modal-status');
  if (!overlay || !body || !actions || !status) return;
  body.innerHTML = '';
  status.textContent = '';
  status.className = 'form-msg';
  const rows = _settingsState.ccswitchPreviewRows || [];

  if (!rows.length) {
    const plugIcon = (typeof window !== 'undefined' && typeof window.uiIconHtml === 'function')
      ? window.uiIconHtml('plug', 'ui-icon settings-ccswitch-empty-icon')
      : '';
    body.innerHTML = `
      <div class="settings-ccswitch-empty">
        ${plugIcon}
        <span>${escapeHtml(t('settings.ccswitch.preview_empty'))}</span>
      </div>`;
  } else {
    const sub = document.createElement('div');
    sub.className = 'settings-ccswitch-sub';
    sub.textContent = t('settings.ccswitch.provider_step_sub', { count: String(rows.length) });
    body.appendChild(sub);

    const list = document.createElement('div');
    list.className = 'settings-ccswitch-list';
    const arrowIcon = (typeof window !== 'undefined' && typeof window.uiIconHtml === 'function')
      ? window.uiIconHtml('chevron-right', 'ui-icon settings-ccswitch-row-chevron')
      : '›';
    rows.forEach((row) => {
      const item = document.createElement('div');
      item.className = 'settings-ccswitch-row settings-ccswitch-provider-row';
      item.setAttribute('role', 'button');
      item.tabIndex = 0;
      const metaBits = [];
      if (row.baseUrl) metaBits.push(String(row.baseUrl));
      const masked = row.apiKeyMasked || row.maskedKey;
      if (masked) metaBits.push(String(masked));
      const modelCount = Array.isArray(row.models) ? row.models.length : 0;
      item.innerHTML = `
        <span class="settings-ccswitch-row-main">
          <span class="settings-ccswitch-row-top">
            <span class="settings-ccswitch-row-name">${escapeHtml(row.name || row.externalId)}</span>
            <span class="account-type-badge">${escapeHtml(_settingsCustomProviderProtocolLabel(row.protocol))}</span>
            ${modelCount > 0 ? `<span class="settings-ccswitch-row-count">${escapeHtml(t('settings.custom_providers.model_count', { count: String(modelCount) }))}</span>` : ''}
          </span>
          <span class="settings-ccswitch-row-meta">${escapeHtml(metaBits.join(' · '))}</span>
        </span>
        ${row.needsKey || row.missingKey ? `<span class="settings-ccswitch-row-warn">${escapeHtml(t('settings.ccswitch.missing_key'))}</span>` : ''}
        ${arrowIcon}
      `;
      const enter = () => {
        _settingsState.ccswitchPreviewSelectedProvider = row;
        _settingsState.ccswitchPreviewSelectedModels = [];
        _settingsRenderCcswitchPreviewDialog('provider-detail');
      };
      item.addEventListener('click', enter);
      item.addEventListener('keydown', (e) => {
        if (e.isComposing || e.keyCode === 229) return;
        if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); enter(); }
      });
      list.appendChild(item);
    });
    body.appendChild(list);

    const unsupported = _settingsState.ccswitchPreviewUnsupported || [];
    if (unsupported.length) {
      const hint = document.createElement('div');
      hint.className = 'settings-ccswitch-unsupported';
      hint.title = unsupported.map((u) => `${u.name || u.externalId}: ${u.reason || ''}`).join('\n');
      hint.textContent = t('settings.ccswitch.unsupported_hint', { count: String(unsupported.length) });
      body.appendChild(hint);
    }
  }

  actions.innerHTML = '';
  const cancelBtn = _settingsElementFromSharedMarkup(uiButton({ label: t('common.close') }));
  if (!cancelBtn) return;
  cancelBtn.addEventListener('click', () => _settingsCloseModal(overlay));
  actions.appendChild(cancelBtn);
}

// ── Step 2: one provider's detected models; check the ones to add. ──
function _settingsCcswitchRenderProviderDetail(provider) {
  const overlay = document.getElementById('settings-ccswitch-preview-modal');
  const body = document.getElementById('settings-ccswitch-preview-modal-body');
  const actions = document.getElementById('settings-ccswitch-preview-modal-actions');
  const status = document.getElementById('settings-ccswitch-preview-modal-status');
  if (!overlay || !body || !actions || !status) return;
  body.innerHTML = '';
  status.textContent = '';
  status.className = 'form-msg';

  const backBtn = _settingsElementFromSharedMarkup(uiButton({
    label: t('settings.ccswitch.back'),
    icon: 'chevron-left',
    role: 'ghost',
    className: 'settings-ccswitch-back-btn',
  }));
  if (!backBtn) return;
  backBtn.addEventListener('click', () => {
    _settingsState.ccswitchPreviewSelectedProvider = null;
    _settingsState.ccswitchPreviewSelectedModels = [];
    _settingsRenderCcswitchPreviewDialog('providers');
  });
  body.appendChild(backBtn);

  const head = document.createElement('div');
  head.className = 'settings-ccswitch-provider-head';
  const metaBits = [];
  if (provider.baseUrl) metaBits.push(String(provider.baseUrl));
  const masked = provider.apiKeyMasked || provider.maskedKey;
  if (masked) metaBits.push(String(masked));
  head.innerHTML = `
    <div class="settings-ccswitch-provider-title-row">
      <span class="settings-ccswitch-provider-name">${escapeHtml(provider.name || provider.externalId)}</span>
      <span class="account-type-badge">${escapeHtml(_settingsCustomProviderProtocolLabel(provider.protocol))}</span>
      ${provider.needsKey || provider.missingKey ? `<span class="settings-ccswitch-row-warn">${escapeHtml(t('settings.ccswitch.missing_key'))}</span>` : ''}
    </div>
    <div class="settings-ccswitch-provider-meta">${escapeHtml(metaBits.join(' · '))}</div>
  `;
  body.appendChild(head);

  const models = Array.isArray(provider.models) ? provider.models : [];
  if (!models.length) {
    const empty = document.createElement('div');
    empty.className = 'settings-ccswitch-no-models';
    empty.textContent = t('settings.ccswitch.no_models');
    body.appendChild(empty);
  } else {
    const sub = document.createElement('div');
    sub.className = 'settings-ccswitch-sub';
    // Probe succeeded → live model list; failed → config hints (unverified).
    sub.textContent = provider.modelsProbe === false
      ? t('settings.ccswitch.models_step_sub_fallback', { count: String(models.length) })
      : t('settings.ccswitch.models_step_sub', { count: String(models.length) });
    body.appendChild(sub);

    const list = document.createElement('div');
    list.className = 'settings-ccswitch-list';
    models.forEach((model) => {
      const id = String(model && typeof model === 'object' ? (model.id || model.name || '') : model || '');
      if (!id) return;
      const selected = _settingsState.ccswitchPreviewSelectedModels.includes(id);
      const item = document.createElement('label');
      item.className = 'settings-ccswitch-model-row' + (selected ? ' is-selected' : '');
      item.innerHTML = `
        <input type="checkbox" class="settings-ccswitch-model-check" ${selected ? 'checked' : ''} />
        <span class="settings-ccswitch-model-id">${escapeHtml(id)}</span>
      `;
      const cb = item.querySelector('.settings-ccswitch-model-check');
      cb?.addEventListener('change', () => {
        if (cb.checked) {
          if (!_settingsState.ccswitchPreviewSelectedModels.includes(id)) _settingsState.ccswitchPreviewSelectedModels.push(id);
          item.classList.add('is-selected');
        } else {
          _settingsState.ccswitchPreviewSelectedModels = _settingsState.ccswitchPreviewSelectedModels.filter((m) => m !== id);
          item.classList.remove('is-selected');
        }
        _settingsSyncCcswitchPreviewUi();
      });
      list.appendChild(item);
    });
    body.appendChild(list);
  }

  actions.innerHTML = '';
  const cancelBtn = _settingsElementFromSharedMarkup(uiButton({ label: t('common.close') }));
  if (!cancelBtn) return;
  cancelBtn.addEventListener('click', () => _settingsCloseModal(overlay));
  actions.appendChild(cancelBtn);
  if (models.length) {
    const addBtn = _settingsElementFromSharedMarkup(uiButton({
      label: t('settings.ccswitch.add_models_with_count', { count: '0' }),
      role: 'primary',
      disabled: true,
      attrs: { id: 'settings-ccswitch-preview-sync-btn' },
    }));
    if (!addBtn) return;
    addBtn.addEventListener('click', async () => {
      if (addBtn.disabled) return;
      const modelIds = _settingsState.ccswitchPreviewSelectedModels;
      if (!modelIds.length) return;
      addBtn.disabled = true;
      addBtn.classList.add('is-loading');
      status.textContent = t('settings.ccswitch.syncing');
      status.className = 'form-msg';
      // ONE provider instance per import: the provider carries exactly the
      // user-selected models (not the full probed list), and the configured
      // list gets a single default entry whose model picker offers those
      // models to switch between.
      const syncRes = await window.cogseed.invoke('customProviders.ccswitch.sync', {
        externalIds: [provider.externalId],
        modelsByExternalId: { [provider.externalId]: modelIds },
        // The probe pins the real API base (CC Switch bare-host URLs lack /v1).
        baseUrlsByExternalId: { [provider.externalId]: provider.baseUrl },
        // Probed model abilities (context window, vision) ride along —
        // aggregator endpoints volunteer them; plain OpenAI-compatible ones
        // have none and this stays empty.
        abilitiesByExternalId: { [provider.externalId]: provider.modelAbilities || {} },
      });
      if (!syncRes || !syncRes.ok) {
        addBtn.classList.remove('is-loading');
        status.textContent = (syncRes && syncRes.error) || t('settings.ccswitch.sync_failed');
        status.className = 'form-msg error';
        _settingsSyncCcswitchPreviewUi();
        return;
      }
      await _settingsRefreshCustomProviders();
      await _settingsRefreshEntries();
      const cp = _settingsState.customProviders.find((p) => p.source === 'ccswitch' && p.externalId === provider.externalId);
      if (!cp) {
        addBtn.classList.remove('is-loading');
        status.textContent = t('settings.ccswitch.sync_failed');
        status.className = 'form-msg error';
        _settingsSyncCcswitchPreviewUi();
        return;
      }
      const providerId = `cp:${cp.id}`;
      const defaultModel = modelIds[0];
      // Drop every other entry of this provider (including leftovers from
      // earlier imports), keep exactly one default entry.
      for (const entry of _settingsState.entries) {
        if (entry.provider === providerId && entry.model !== defaultModel) {
          await window.cogseed.invoke('auth.removeEntry', { entryId: entry.entryId });
        }
      }
      // Idempotent: sync already auto-bound the first model; this is a no-op
      // when it exists.
      await window.cogseed.invoke('auth.addEntry', { provider: providerId, model: defaultModel, profileId: providerId });
      await _settingsReload();
      _settingsCloseModal(overlay);
      _settingsSetStatus('settings-picker-status', 'ok', t('settings.ccswitch.sync_ok'));
    });
    actions.appendChild(addBtn);
  }
  _settingsSyncCcswitchPreviewUi();
}

// Refresh count + import button from the current detail-view selection.
function _settingsSyncCcswitchPreviewUi() {
  const body = document.getElementById('settings-ccswitch-preview-modal-body');
  const actions = document.getElementById('settings-ccswitch-preview-modal-actions');
  if (!body || !actions) return;
  const selected = _settingsState.ccswitchPreviewSelectedModels.length;
  const addBtn = actions.querySelector('#settings-ccswitch-preview-sync-btn');
  if (addBtn) {
    addBtn.disabled = selected === 0;
    addBtn.classList.toggle('is-disabled', selected === 0);
    const label = addBtn.querySelector('.ui-button__label');
    if (label) label.textContent = t('settings.ccswitch.add_models_with_count', { count: String(selected) });
    else addBtn.textContent = t('settings.ccswitch.add_models_with_count', { count: String(selected) });
  }
}

function _settingsRenderCcswitchPreviewDialog(mode) {
  const overlay = document.getElementById('settings-ccswitch-preview-modal');
  const body = document.getElementById('settings-ccswitch-preview-modal-body');
  const actions = document.getElementById('settings-ccswitch-preview-modal-actions');
  const status = document.getElementById('settings-ccswitch-preview-modal-status');
  if (!overlay || !body || !actions || !status) return;

  if (mode === 'loading') {
    body.innerHTML = `<div class="settings-ccswitch-loading">${escapeHtml(t('settings.ccswitch.loading'))}</div>`;
    actions.innerHTML = '';
    status.textContent = '';
    status.className = 'form-msg';
    return;
  }

  const provider = _settingsState.ccswitchPreviewSelectedProvider;
  if (provider) {
    _settingsCcswitchRenderProviderDetail(provider);
  } else {
    _settingsCcswitchRenderProviderList();
  }
}

function _settingsSyncCustomModelFields(providerId) {
  const provider = _settingsState.providers.find((p) => p.id === providerId);
  const box = document.getElementById('settings-custom-model-fields');
  if (!box) return;
  box.hidden = !(provider && provider.manualModel);
}

async function _settingsGetModels(providerId) {
  if (!providerId) return [];
  if (_settingsState.modelsCache[providerId]) return _settingsState.modelsCache[providerId];
  const res = await window.cogseed.invoke('auth.listModels', { provider: providerId });
  const list = (res && res.ok && Array.isArray(res.models)) ? res.models : [];
  _settingsState.modelsCache[providerId] = list;
  return list;
}

// ── Picker (provider + model + add button) ──
// The provider dropdown ends with two action rows (instead of a separate
// "custom endpoints" card): "Custom providers" opens the add-provider
// dialog, "CC Switch import" opens the CC Switch preview/import dialog.
// These are pseudo-options — picking one restores the previously selected
// provider and runs the action.
const _PICKER_ACTION_CUSTOM_PROVIDERS = '__picker-action-custom-providers__';
const _PICKER_ACTION_CCSWITCH_IMPORT  = '__picker-action-ccswitch-import__';

function _settingsPickerActionForValue(val) {
  if (val === _PICKER_ACTION_CUSTOM_PROVIDERS) return 'custom-providers';
  if (val === _PICKER_ACTION_CCSWITCH_IMPORT) return 'ccswitch-import';
  return null;
}

async function _settingsHandlePickerProviderAction(action) {
  const sel = _settingsState.pickerProviderSel;
  const restore = _settingsState.pickerProviderValueBeforeAction || '';
  // Always restore the trigger (back to placeholder when nothing was selected
  // yet) so the pseudo-action rows never stick as the visible value.
  if (sel) sel.setValue(restore);
  _settingsState.pickerProviderValueBeforeAction = restore || '';
  _settingsSyncCustomModelFields(restore);
  if (action === 'custom-providers') {
    _settingsOpenCustomProviderModal();
  } else if (action === 'ccswitch-import') {
    _settingsOpenCcswitchPreviewDialog();
  }
}

async function _settingsRenderPicker() {
  const providerEl = document.getElementById('settings-picker-provider');
  const modelEl    = document.getElementById('settings-picker-model');
  if (!providerEl || !modelEl) return;

  const providerOptions = _settingsState.providers.filter(_settingsIsCatalogProviderEnabled).map((p) => {
    const baseLabel = p.label || p.id;
    const label = p.recommended ? `${baseLabel} ${t('settings.picker.recommended_suffix')}` : baseLabel;
    let authHint = '';
    if (p.supportsOAuth && p.supportsApiKey)       authHint = t('settings.oauth.support_api_and_oauth');
    else if (p.supportsOAuth && !p.supportsApiKey) authHint = t('settings.oauth.support_oauth_only');
    else if (p.supportsApiKey)                     authHint = t('settings.oauth.support_api_only');
    // subscriptionNote is the "wrong-account → 401 wastes the key"
    // class of critical prerequisite, so it goes first; the auth
    // capability hint comes second. Join with ' · ' when both exist.
    // subscriptionNote is an i18n key (see the field comment in
    // provider_catalog.ts) — translated on render.
    const subNote = p.subscriptionNote ? t(p.subscriptionNote) : '';
    const hint = [subNote, authHint].filter(Boolean).join(' · ');
    return { value: p.id, label, hint };
  });
  providerOptions.push(
    { value: _PICKER_ACTION_CUSTOM_PROVIDERS, label: t('settings.picker.custom_providers'), hint: t('settings.picker.custom_providers_hint') },
    { value: _PICKER_ACTION_CCSWITCH_IMPORT, label: t('settings.picker.ccswitch_import'), hint: t('settings.picker.ccswitch_import_hint') },
  );

  const prevProvider = _settingsState.pickerProviderSel?.getValue()
    || providerEl.dataset.value
    || '';
  if (!_settingsState.pickerProviderSel || _settingsState.pickerProviderEl !== providerEl) {
    _settingsState.pickerProviderEl = providerEl;
    _settingsState.pickerProviderSel = _aiSelectMount(providerEl, {
      placeholder: t('settings.picker.select_provider'),
      searchable: true,
      labelledBy: 'settings-picker-provider-label',
    });
    _settingsState.pickerProviderSel.onChange(async (val) => {
      const action = _settingsPickerActionForValue(val);
      if (action) {
        await _settingsHandlePickerProviderAction(action);
        return;
      }
      _settingsState.pickerProviderValueBeforeAction = val;
      _settingsSyncCustomModelFields(val);
      await _settingsPopulatePickerModel(val, '');
      _settingsSetStatus('settings-picker-status', '', '');
    });
  }
  _settingsState.pickerProviderSel.setOptions(providerOptions, {
    value: prevProvider,
    placeholder: t('settings.picker.select_provider'),
  });
  // Track the current real provider so picking an action row can restore it.
  const currentValue = _settingsState.pickerProviderSel.getValue();
  if (currentValue && !_settingsPickerActionForValue(currentValue)) {
    _settingsState.pickerProviderValueBeforeAction = currentValue;
  }
  _settingsSyncCustomModelFields(currentValue);

  const prevModel = _settingsState.pickerModelSel?.getValue()
    || modelEl.dataset.value
    || '';
  if (!_settingsState.pickerModelSel || _settingsState.pickerModelEl !== modelEl) {
    _settingsState.pickerModelEl = modelEl;
    _settingsState.pickerModelSel = _aiSelectMount(modelEl, {
      placeholder: t('settings.picker.pick_provider_first'),
      searchable: true,
      labelledBy: 'settings-picker-model-label',
    });
    _settingsState.pickerModelSel.onChange((val) => {
      _settingsSetStatus('settings-picker-status', '', '');
    });
  }
  await _settingsPopulatePickerModel(
    _settingsState.pickerProviderSel.getValue(),
    prevModel,
  );

  const addBtn = document.getElementById('settings-add-entry-btn');
  if (addBtn && _settingsState.addBtnEl !== addBtn) {
    _settingsState.addBtnEl = addBtn;
    addBtn.addEventListener('click', _settingsClickAddEntry);
    for (const id of ['settings-custom-label-input', 'settings-custom-base-url-input', 'settings-custom-model-input', 'settings-custom-api-key-input']) {
      const input = document.getElementById(id);
      if (!input || input.dataset.boundCustomModel) continue;
      input.dataset.boundCustomModel = '1';
      input.addEventListener('keydown', (e) => {
        if (e.isComposing || e.keyCode === 229) return;
        if (e.key === 'Enter') { _settingsClickAddEntry(); e.preventDefault(); }
      });
    }
  }
}

async function _settingsPopulatePickerModel(providerId, selected) {
  const sel = _settingsState.pickerModelSel;
  if (!sel) return;
  const requestGeneration = ++_settingsState.pickerModelRequestGeneration;
  const provider = _settingsState.providers.find((p) => p.id === providerId);
  if (provider && provider.id === 'openai-compatible') {
    sel.setLoading?.(false);
    sel.setOptions([], { value: '', placeholder: t('settings.picker.manual_model_in_form') });
    return;
  }
  if (provider && provider.manualModel && provider.providerKind !== 'custom') {
    sel.setLoading?.(false);
    sel.setOptions([], { value: '', placeholder: t('settings.picker.manual_model_in_form') });
    return;
  }
  sel.setLoading?.(Boolean(providerId));
  const models = await _settingsGetModels(providerId);
  const activeProviderId = _settingsState.pickerProviderSel?.getValue() || '';
  if (
    requestGeneration !== _settingsState.pickerModelRequestGeneration
    || activeProviderId !== providerId
    || sel !== _settingsState.pickerModelSel
  ) return;
  sel.setLoading?.(false);
  sel.setOptions(
    models.map((m) => ({ value: m.id, label: m.name || m.id })),
    { value: selected || '', placeholder: providerId ? t('settings.picker.select_model') : t('settings.picker.pick_provider_first') },
  );
}

async function _settingsAddManualModelEntry(provider) {
  const labelEl = document.getElementById('settings-custom-label-input');
  const baseUrlEl = document.getElementById('settings-custom-base-url-input');
  const modelEl = document.getElementById('settings-custom-model-input');
  const keyEl = document.getElementById('settings-custom-api-key-input');
  const label = (labelEl?.value || '').trim();
  const baseUrl = (baseUrlEl?.value || '').trim();
  const model = (modelEl?.value || '').trim();
  const apiKey = (keyEl?.value || '').trim();
  if (!baseUrl) { _settingsSetStatus('settings-picker-status', 'error', t('settings.modal.base_url_required')); return; }
  if (!model) { _settingsSetStatus('settings-picker-status', 'error', t('settings.modal.model_required')); return; }
  if (!apiKey) { _settingsSetStatus('settings-picker-status', 'error', t('settings.paste_key_first')); return; }

  _settingsSetStatus('settings-picker-status', '', t('settings.save_loading'));
  const addRes = await window.cogseed.invoke('auth.addApiKey', {
    provider: provider.id,
    apiKey,
    label: label || undefined,
    baseUrl,
  });
  if (!addRes || !addRes.ok) {
    _settingsSetStatus('settings-picker-status', 'error', (addRes && addRes.error) || t('settings.save_failed'));
    return;
  }
  const entryRes = await window.cogseed.invoke('auth.addEntry', {
    provider: provider.id,
    model,
    profileId: addRes.profileId,
  });
  if (!entryRes || !entryRes.ok) {
    _settingsSetStatus('settings-picker-status', 'error', (entryRes && entryRes.error) || t('settings.add_entry_failed'));
    return;
  }
  _settingsSetStatus('settings-picker-status', 'ok', t('settings.save_ok'));
  if (keyEl) keyEl.value = '';
  await _settingsReload();
}

async function _settingsClickAddEntry() {
  const providerId = _settingsState.pickerProviderSel?.getValue() || '';
  let modelId    = _settingsState.pickerModelSel?.getValue() || '';
  if (!providerId) { _settingsSetStatus('settings-picker-status', 'error', t('settings.picker.error_provider_needed')); return; }

  const provider = _settingsState.providers.find((p) => p.id === providerId);
  if (!provider) { _settingsSetStatus('settings-picker-status', 'error', t('settings.picker.error_provider_missing')); return; }
  if (!_settingsIsCatalogProviderEnabled(provider)) {
    _settingsSetStatus('settings-picker-status', 'error', t('settings.picker.error_provider_disabled'));
    return;
  }
  if (provider.id === 'openai-compatible') {
    if (typeof window.openCustomProviderEditor === 'function') window.openCustomProviderEditor({ protocol: 'openai' });
    else _settingsOpenCustomProviderModal({ protocol: 'openai' });
    return;
  }
  if (provider.providerKind === 'custom') {
    if (!modelId) { _settingsSetStatus('settings-picker-status', 'error', t('settings.picker.error_model_needed')); return; }
    const profileId = provider.profiles && provider.profiles[0] && provider.profiles[0].profileId;
    if (!profileId) { _settingsSetStatus('settings-picker-status', 'error', t('settings.picker.error_provider_missing')); return; }
    _settingsSetStatus('settings-picker-status', 'busy', t('settings.save_loading'));
    const entryRes = await window.cogseed.invoke('auth.addEntry', { provider: provider.id, model: modelId, profileId });
    if (!entryRes || !entryRes.ok) {
      _settingsSetStatus('settings-picker-status', 'error', (entryRes && entryRes.error) || t('settings.add_entry_failed'));
      return;
    }
    _settingsSetStatus('settings-picker-status', 'ok', t('settings.save_ok'));
    await _settingsReload();
    return;
  }
  if (provider.manualModel) {
    await _settingsAddManualModelEntry(provider);
    return;
  }
  if (!modelId) { _settingsSetStatus('settings-picker-status', 'error', t('settings.picker.error_model_needed')); return; }

  _settingsSetStatus('settings-picker-status', '', '');
  _settingsChooseAccountMethod(provider, modelId);
}

// ── Method chooser + credential forms ──

function _settingsChooseAccountMethod(provider, modelId) {

  const hasApi   = !!provider.supportsApiKey;
  const hasOAuth = !!provider.supportsOAuth;

  if (hasApi && hasOAuth) {
    // Present the two-tile chooser first.
    const overlay = document.getElementById('add-account-modal');
    const title   = document.getElementById('add-account-title');
    const body    = document.getElementById('add-account-body');
    const actions = document.getElementById('add-account-actions');
    if (!overlay || !title || !body || !actions) return;

    title.textContent = t('settings.modal.add_account_title_with_provider', { provider: provider.label || provider.id });
    body.innerHTML = `
      <div class="method-chooser">
        <div class="method-tile" data-method="api_key">
          <div class="method-title">${escapeHtml(t('settings.modal.method_api_title'))}</div>
          <div class="method-hint">${escapeHtml(t('settings.modal.method_api_hint'))}</div>
        </div>
        <div class="method-tile" data-method="oauth">
          <div class="method-title">${escapeHtml(t('settings.modal.method_oauth_title'))}</div>
          <div class="method-hint">${escapeHtml(t('settings.modal.method_oauth_hint'))}</div>
        </div>
      </div>
    `;
    actions.innerHTML = '';
    const cancelBtn = _settingsElementFromSharedMarkup(uiButton({ label: t('common.cancel') }));
    if (!cancelBtn) return;
    cancelBtn.onclick = () => _settingsCloseModal(overlay);
    actions.appendChild(cancelBtn);

    body.querySelector('.method-chooser').addEventListener('click', (e) => {
      const tile = e.target.closest('.method-tile');
      if (!tile) return;
      const method = tile.dataset.method;
      _settingsCloseModal(overlay);
      if (method === 'api_key') _settingsShowApiKeyForm(provider, modelId);
      else _settingsStartOAuthFlow(provider, modelId);
    });

    _settingsOpenModal(overlay);
    return;
  }

  if (hasOAuth && !hasApi) { _settingsStartOAuthFlow(provider, modelId); return; }
  _settingsShowApiKeyForm(provider, modelId);
}

function _settingsShowApiKeyForm(provider, modelId) {
  const overlay = document.getElementById('add-account-modal');
  const title   = document.getElementById('add-account-title');
  const body    = document.getElementById('add-account-body');
  const actions = document.getElementById('add-account-actions');
  if (!overlay || !title || !body || !actions) return;

  title.textContent = t('settings.modal.api_key_form_title', { provider: provider.label || provider.id });
  // docs_prefix has `{url}` which we fill with a marked-up span; escape the
  // surrounding text but keep the span as raw HTML.
  const docsUrlMarkup = `<span class="form-hint-url">${escapeHtml(provider.docsUrl || '')}</span>`;
  const docsRaw = t('settings.modal.docs_prefix', { url: '\u0001URL\u0001' });
  const docsHtml = provider.docsUrl
    ? `<div class="form-hint">${escapeHtml(docsRaw).replace(escapeHtml('\u0001URL\u0001'), docsUrlMarkup)}</div>`
    : '';
  const subNoteHtml = provider.subscriptionNote
    ? `<div class="form-hint form-hint-warn">${escapeHtml(t(provider.subscriptionNote))}</div>`
    : '';
  const manualModelHtml = provider.manualModel ? `
    <div class="form-row">
      <label for="settings-api-base-url-input">${escapeHtml(t('settings.modal.base_url'))}</label>
      ${uiInput({ id: 'settings-api-base-url-input', type: 'url', className: 'api-base-url-input', placeholder: 'https://api.example.com/v1', attrs: { autocomplete: 'off', spellcheck: 'false' } })}
    </div>
    <div class="form-row">
      <label for="settings-api-model-input">${escapeHtml(t('settings.modal.model_id'))}</label>
      ${uiInput({ id: 'settings-api-model-input', className: 'api-model-input', placeholder: 'gpt-4o-mini', attrs: { autocomplete: 'off', spellcheck: 'false' } })}
    </div>
  ` : '';
  body.innerHTML = `
    ${subNoteHtml}
    <div class="form-row">
      <label for="settings-api-label-input">${escapeHtml(t('settings.modal.label'))}</label>
      ${uiInput({ id: 'settings-api-label-input', className: 'api-label-input', placeholder: t('settings.modal.label_placeholder'), attrs: { autocomplete: 'off', spellcheck: 'false' } })}
    </div>
    ${manualModelHtml}
    <div class="form-row">
      <label for="settings-api-key-input">API Key</label>
      ${uiInput({ id: 'settings-api-key-input', type: 'password', className: 'api-key-input', placeholder: 'sk-…', attrs: { autocomplete: 'off', spellcheck: 'false' } })}
    </div>
    ${docsHtml}
    <div class="form-msg"></div>
  `;
  actions.innerHTML = '';

  const labelInput = body.querySelector('.api-label-input');
  const keyInput   = body.querySelector('.api-key-input');
  const baseUrlInput = body.querySelector('.api-base-url-input');
  const modelInput = body.querySelector('.api-model-input');
  const msg        = body.querySelector('.form-msg');

  const cancelBtn = _settingsElementFromSharedMarkup(uiButton({ label: t('common.cancel') }));
  const saveBtn = _settingsElementFromSharedMarkup(uiButton({ label: t('settings.save'), role: 'primary' }));
  if (!cancelBtn || !saveBtn) return;
  cancelBtn.onclick = () => _settingsCloseModal(overlay);
  const save = async () => {
    const label  = (labelInput.value || '').trim();
    const apiKey = (keyInput.value || '').trim();
    const customBaseUrl = baseUrlInput ? (baseUrlInput.value || '').trim() : '';
    const customModelId = modelInput ? (modelInput.value || '').trim() : modelId;
    if (provider.manualModel && !customBaseUrl) { msg.textContent = t('settings.modal.base_url_required'); msg.className = 'form-msg error'; return; }
    if (provider.manualModel && !customModelId) { msg.textContent = t('settings.modal.model_required'); msg.className = 'form-msg error'; return; }
    if (!apiKey) { msg.textContent = t('settings.paste_key_first'); msg.className = 'form-msg error'; return; }
    saveBtn.disabled = true;
    msg.textContent = t('settings.save_loading'); msg.className = 'form-msg';
    _settingsLog.info('add api key', { provider: provider.id, model: customModelId, has_label: !!label, has_base_url: !!customBaseUrl });
    const addRes = await window.cogseed.invoke('auth.addApiKey', {
      provider: provider.id,
      apiKey,
      label: label || undefined,
      ...(customBaseUrl ? { baseUrl: customBaseUrl } : {}),
    });
    if (!addRes || !addRes.ok) {
      saveBtn.disabled = false;
      msg.textContent = (addRes && addRes.error) || t('settings.save_failed');
      msg.className = 'form-msg error';
      _settingsLog.warn('add api key failed', { provider: provider.id, error: addRes && addRes.error });
      return;
    }
    const entryRes = await window.cogseed.invoke('auth.addEntry', {
      provider: provider.id,
      model: customModelId,
      profileId: addRes.profileId,
    });
    saveBtn.disabled = false;
    if (!entryRes || !entryRes.ok) {
      msg.textContent = (entryRes && entryRes.error) || t('settings.add_entry_failed');
      msg.className = 'form-msg error';
      return;
    }
    _settingsCloseModal(overlay);
    await _settingsReload();
  };
  saveBtn.onclick = save;
  // IME guard (CLAUDE.md §8): Enter on these inputs advances focus / saves;
  // skip while a Chinese / Japanese / Korean candidate is being composed.
  labelInput.addEventListener('keydown', (e) => {
    if (e.isComposing || e.keyCode === 229) return;
    if (e.key === 'Enter') { (baseUrlInput || modelInput || keyInput).focus(); e.preventDefault(); }
  });
  if (baseUrlInput) baseUrlInput.addEventListener('keydown', (e) => {
    if (e.isComposing || e.keyCode === 229) return;
    if (e.key === 'Enter') { (modelInput || keyInput).focus(); e.preventDefault(); }
  });
  if (modelInput) modelInput.addEventListener('keydown', (e) => {
    if (e.isComposing || e.keyCode === 229) return;
    if (e.key === 'Enter') { keyInput.focus(); e.preventDefault(); }
  });
  keyInput.addEventListener('keydown', (e) => {
    if (e.isComposing || e.keyCode === 229) return;
    if (e.key === 'Enter') { save(); e.preventDefault(); }
  });

  actions.appendChild(cancelBtn);
  actions.appendChild(saveBtn);
  _settingsOpenModal(overlay);
  setTimeout(() => labelInput.focus(), 0);
}

function _settingsOpenModal(overlay) {
  if (overlay.classList.contains('open')) return;
  overlay.classList.add('open');
  // Esc 分层：焦点在「Esc=还原字段」的输入框（data-esc-resets）上时让给
  // 字段自己的处理器（还原后 blur）——本监听在 capture 阶段先于字段执行，
  // 不豁免的话一次 Esc 会把整个弹窗关掉，字段还原永远不可达。第二次 Esc
  // （焦点已离开输入框）才关弹窗，与 context-menu 的菜单/弹窗分层同语义。
  const onKey = (e) => {
    if (e.key !== 'Escape') return;
    if (e.target && e.target.dataset && e.target.dataset.escResets === '1') return;
    _settingsCloseModal(overlay);
  };
  overlay._onKey = onKey;
  document.addEventListener('keydown', onKey, true);
}

function _settingsCloseModal(overlay) {
  overlay.classList.remove('open');
  if (overlay._onKey) {
    document.removeEventListener('keydown', overlay._onKey, true);
    delete overlay._onKey;
  }
  if (overlay.id === 'settings-custom-provider-modal') {
    const secret = document.getElementById('settings-custom-provider-api-key');
    if (secret) {
      secret.value = '';
      secret.type = 'password';
    }
    const body = document.getElementById('settings-custom-provider-modal-body');
    const actions = document.getElementById('settings-custom-provider-modal-actions');
    const status = document.getElementById('settings-custom-provider-modal-status');
    if (body) body.innerHTML = '';
    if (actions) actions.innerHTML = '';
    if (status) {
      status.textContent = '';
      status.className = 'form-msg';
    }
    ++_settingsState.customProviderModalGeneration;
    _settingsState.customProviderModalView = null;
  }
}

// ── OAuth flow modal ──

let _oauthFlowPollTimer = null;
let _oauthFlowId        = null;
let _oauthFlowTarget    = null; // { provider, modelId }

async function _settingsStartOAuthFlow(provider, modelId) {
  const overlay   = document.getElementById('oauth-flow-modal');
  const title     = document.getElementById('oauth-flow-title');
  const body      = document.getElementById('oauth-flow-body');
  const closeBtn  = document.getElementById('oauth-flow-close-btn');
  if (!overlay || !title || !body || !closeBtn) return;

  // OAuth back-end may be different from the user-picked provider (e.g.
  // openai → openai-codex). `oauthProvider` is the id we actually log into.
  const oauthProviderId = provider.oauthProvider || provider.id;
  const aliased = oauthProviderId !== provider.id;

  _oauthFlowTarget = { provider, modelId, oauthProviderId };
  title.textContent = t('settings.oauth.title_prefix', { provider: provider.label || provider.id });
  const aliasTip = aliased
    ? `<div class="oauth-flow-hint">${escapeHtml(t('settings.oauth.alias_tip', { provider: oauthProviderId }))}</div>`
    : '';
  body.innerHTML = `<div class="oauth-flow-stage">${escapeHtml(t('settings.oauth.starting'))}</div>${aliasTip}`;
  overlay.classList.add('open');

  const closeFlow = () => {
    if (_oauthFlowPollTimer) { clearInterval(_oauthFlowPollTimer); _oauthFlowPollTimer = null; }
    if (_oauthFlowId) {
      window.cogseed.invoke('auth.cancelOAuthFlow', { flowId: _oauthFlowId }).catch(() => {});
    }
    _oauthFlowId = null;
    _oauthFlowTarget = null;
    overlay.classList.remove('open');
    document.removeEventListener('keydown', onKey, true);
  };
  const onKey = (e) => { if (e.key === 'Escape') closeFlow(); };
  closeBtn.onclick = closeFlow;
  document.addEventListener('keydown', onKey, true);

  _settingsLog.info('oauth start', { provider: oauthProviderId });
  const startRes = await window.cogseed.invoke('auth.startOAuth', { provider: oauthProviderId });
  if (!startRes || !startRes.ok) {
    body.innerHTML = `<div class="oauth-flow-stage error">${escapeHtml((startRes && startRes.error) || t('settings.oauth.start_failed'))}</div>`;
    _settingsLog.warn('oauth start failed', { provider: oauthProviderId, error: startRes && startRes.error });
    return;
  }
  _oauthFlowId = startRes.flowId;

  let lastKind = '';
  _oauthFlowPollTimer = setInterval(async () => {
    if (!_oauthFlowId) return;
    const res = await window.cogseed.invoke('auth.pollOAuthFlow', { flowId: _oauthFlowId });
    if (!res || !res.ok) return;
    const status = res.status || {};
    if (status.kind === lastKind && status.kind !== 'done' && status.kind !== 'error') return;
    lastKind = status.kind;
    _oauthFlowRender(provider, status, closeFlow);
  }, 400);
}

function _oauthFlowRender(provider, status, closeFlow) {
  const body = document.getElementById('oauth-flow-body');
  if (!body) return;

  if (status.kind === 'starting' || status.kind === 'progress') {
    body.innerHTML = `<div class="oauth-flow-stage">${escapeHtml(status.message || t('settings.oauth.processing'))}</div>`;
    return;
  }

  if (status.kind === 'awaiting_auth') {
    const url = status.url || '';
    const instructions = status.instructions || '';
    // Device-code flows (e.g. MiniMax) don't run a local callback server,
    // so the "paste callback URL" box doesn't apply — the user_code in
    // instructions is what carries the flow forward.
    const usesCallbackServer = status.usesCallbackServer !== false;
    const topHint = usesCallbackServer
      ? t('settings.oauth.top_hint_browser')
      : t('settings.oauth.top_hint_page');
    const subHint = usesCallbackServer
      ? t('settings.oauth.sub_hint_callback')
      : t('settings.oauth.sub_hint_devicecode');
    body.innerHTML = `
      <div class="oauth-flow-stage">${escapeHtml(topHint)}</div>
      <div class="oauth-flow-hint">${escapeHtml(subHint)}</div>
      <div class="oauth-flow-actions">
        ${uiButton({ label: t('settings.oauth.reopen'), className: 'oauth-open-btn' })}
        ${uiButton({ label: t('settings.oauth.copy_link'), className: 'oauth-copy-btn' })}
      </div>
      ${(!usesCallbackServer && instructions) ? `<div class="oauth-flow-tip oauth-flow-tip-multiline">${escapeHtml(instructions)}</div>` : ''}
      ${usesCallbackServer ? `
      <div class="oauth-manual-row">
        ${uiInput({ id: 'settings-oauth-manual-input', className: 'oauth-manual-input', placeholder: t('settings.oauth.manual_placeholder'), attrs: { autocomplete: 'off', spellcheck: 'false' } })}
        ${uiButton({ label: t('settings.oauth.submit'), className: 'oauth-manual-submit-btn' })}
      </div>` : ''}
    `;
    body.querySelector('.oauth-open-btn').onclick = () => {
      window.cogseed.invoke('auth.openExternal', { url }).catch(() => {});
    };
    body.querySelector('.oauth-copy-btn').onclick = async () => {
      try { await navigator.clipboard.writeText(url); } catch (_) {}
    };
    if (usesCallbackServer) {
      const input = body.querySelector('.oauth-manual-input');
      const submit = async () => {
        const val = (input.value || '').trim();
        if (!val) return;
        body.innerHTML = `<div class="oauth-flow-stage">${escapeHtml(t('settings.oauth.submitting'))}</div>`;
        await window.cogseed.invoke('auth.submitOAuthInput', { flowId: _oauthFlowId, value: val });
      };
      body.querySelector('.oauth-manual-submit-btn').onclick = submit;
      input.addEventListener('keydown', (e) => {
        if (e.isComposing || e.keyCode === 229) return;
        if (e.key === 'Enter') { submit(); e.preventDefault(); }
      });
    }
    return;
  }

  if (status.kind === 'awaiting_input') {
    const prompt = status.prompt || {};
    const msg = prompt.message || t('settings.oauth.enter_prompt_fallback');
    const placeholder = prompt.placeholder || '';
    body.innerHTML = `
      <div class="oauth-flow-stage">${escapeHtml(msg)}</div>
      <div class="form-row">
        ${uiInput({ id: 'settings-oauth-input', className: 'oauth-input', placeholder, attrs: { autocomplete: 'off', spellcheck: 'false' } })}
      </div>
      <div class="oauth-flow-actions">
        ${uiButton({ label: t('settings.oauth.submit'), role: 'primary', className: 'oauth-submit-btn' })}
      </div>
    `;
    const input = body.querySelector('.oauth-input');
    const submit = async () => {
      const val = input.value || '';
      if (!val && !prompt.allowEmpty) return;
      body.innerHTML = `<div class="oauth-flow-stage">${escapeHtml(t('settings.oauth.submitting'))}</div>`;
      await window.cogseed.invoke('auth.submitOAuthInput', { flowId: _oauthFlowId, value: val });
    };
    body.querySelector('.oauth-submit-btn').onclick = submit;
    input.addEventListener('keydown', (e) => {
      if (e.isComposing || e.keyCode === 229) return;
      if (e.key === 'Enter') { submit(); e.preventDefault(); }
    });
    setTimeout(() => input.focus(), 0);
    return;
  }

  if (status.kind === 'done') {
    const target = _oauthFlowTarget;
    const profileId = status.profileId || '';
    body.innerHTML = `<div class="oauth-flow-stage ok">${escapeHtml(t('settings.oauth.success_writing'))}</div>`;
    if (_oauthFlowPollTimer) { clearInterval(_oauthFlowPollTimer); _oauthFlowPollTimer = null; }
    (async () => {
      if (target && target.modelId && profileId) {
        // profileId is namespaced with the OAuth back-end provider (e.g.
        // `openai-codex:default`), so the entry must use the same provider
        // or addEntry will reject it as a cross-provider mismatch.
        const entryProvider = target.oauthProviderId || target.provider.id;
        // The user picked a model from the user-facing provider (e.g.
        // `openai`), but OAuth's back-end (e.g. `openai-codex`) may expose
        // a different model list. Remap to a supported model if needed, or
        // the chat-time call will throw "model not found".
        let model = target.modelId;
        if (entryProvider !== target.provider.id) {
          const modelsRes = await window.cogseed.invoke('auth.listModels', { provider: entryProvider });
          const supported = (modelsRes && modelsRes.ok && Array.isArray(modelsRes.models)) ? modelsRes.models : [];
          const hit = supported.find(m => m.id === model);
          if (!hit && supported.length) model = supported[0].id;
        }
        await window.cogseed.invoke('auth.addEntry', {
          provider: entryProvider,
          model,
          profileId,
        });
      }
      closeFlow();
      await _settingsReload();
    })();
    return;
  }

  if (status.kind === 'error') {
    body.innerHTML = `<div class="oauth-flow-stage error">${escapeHtml(status.error || t('settings.oauth.auth_failed'))}</div>`;
    if (_oauthFlowPollTimer) { clearInterval(_oauthFlowPollTimer); _oauthFlowPollTimer = null; }
    return;
  }
}

// ── Entries list (priority, drag-reorderable) ──

function _settingsRenderEntries() {
  const container = document.getElementById('settings-entries');
  if (!container) return;
  container.innerHTML = '';

  if (!_settingsState.entries.length) {
    container.innerHTML = `<div class="settings-empty" data-i18n="settings.entries.empty">${escapeHtml(t('settings.entries.empty'))}</div>`;
    return;
  }

  _settingsState.entries.forEach((entry, idx) => {
    container.appendChild(_settingsRenderEntryRow(entry, idx));
  });
}

// ── 内置预设详情 + 本地覆盖（窗口 / 最大输出）─────────────────────────────
// 内置 provider 的模型清单来自产品预设（或 Server 目录），用户既看不到也改不了；
// 而运行时预算（上下文压缩阈值、max_tokens）就挂在这些数字上。这个面板把「预设值
// vs 生效值」摊开，并允许按模型写本地覆盖（cloud/config/model-overrides.json）。
// 覆盖只影响本机生效值，不改预设、不改 Server 配置。

function _settingsFormatAbilityPair(windowValue, outputValue) {
  return t('settings.preset.value_pair', {
    window: _settingsFormatTokenLimit(windowValue) || '—',
    output: _settingsFormatTokenLimit(outputValue) || '—',
  });
}

async function _settingsOpenPresetDetail(entry) {
  const overlay = document.getElementById('settings-custom-provider-modal');
  const title = document.getElementById('settings-custom-provider-modal-title');
  const body = document.getElementById('settings-custom-provider-modal-body');
  const actions = document.getElementById('settings-custom-provider-modal-actions');
  if (!overlay || !title || !body || !actions || !entry?.provider) return;
  const provider = { id: entry.provider, name: entry.providerLabel || entry.provider };
  _settingsSetCustomProviderModalView('preset-detail', provider, null, false);
  title.textContent = `${entry.providerLabel || entry.provider} · ${t('settings.preset.title')}`;
  body.innerHTML = `<p class="settings-custom-provider-modal-subtitle">${escapeHtml(t('settings.preset.subtitle'))}</p>`
    + `<div class="settings-preset-list" id="settings-preset-list"><div class="settings-empty">${escapeHtml(t('common.loading'))}</div></div>`;
  actions.innerHTML = '';
  const closeButton = document.createElement('button');
  closeButton.className = 'btn';
  closeButton.textContent = t('common.close');
  closeButton.addEventListener('click', () => _settingsCloseModal(overlay));
  actions.appendChild(closeButton);
  _settingsCustomProviderModalStatus('', '');
  if (!overlay.classList.contains('open')) _settingsOpenModal(overlay);
  await _settingsRenderPresetDetail(entry);
}

async function _settingsRenderPresetDetail(entry) {
  const listEl = document.getElementById('settings-preset-list');
  if (!listEl) return;
  const res = await _settingsCallCustomProvider('modelOverrides.list', { provider: entry.provider });
  // 面板可能已被关掉/换页：只在还停在预设详情时写 DOM。
  if (!listEl.isConnected) return;
  if (!res || res.ok === false) {
    listEl.innerHTML = '';
    const error = document.createElement('div');
    error.className = 'settings-empty';
    error.textContent = (res && res.error) || t('settings.preset.load_failed');
    listEl.appendChild(error);
    return;
  }
  const models = Array.isArray(res.models) ? res.models : [];
  const caps = res.caps || {};
  listEl.innerHTML = '';
  if (!models.length) {
    const empty = document.createElement('div');
    empty.className = 'settings-empty';
    empty.textContent = t('settings.preset.empty');
    listEl.appendChild(empty);
    return;
  }
  for (const model of models) listEl.appendChild(_settingsPresetModelRow(entry, model, caps));
}

function _settingsPresetModelRow(entry, model, caps) {
  const row = document.createElement('div');
  row.className = 'settings-preset-row' + (model.overridden ? ' is-overridden' : '');
  row.dataset.modelId = model.id;

  const head = document.createElement('div');
  head.className = 'settings-preset-row-head';
  const nameEl = document.createElement('div');
  nameEl.className = 'settings-preset-row-name';
  const strong = document.createElement('strong');
  strong.textContent = model.name || model.id;
  const idEl = document.createElement('span');
  idEl.className = 'settings-preset-row-id';
  idEl.textContent = model.id;
  nameEl.appendChild(strong);
  nameEl.appendChild(idEl);
  head.appendChild(nameEl);

  const values = document.createElement('div');
  values.className = 'settings-preset-row-values';
  const presetEl = document.createElement('span');
  presetEl.className = 'settings-preset-value';
  presetEl.textContent = `${t('settings.preset.column_preset')} ${_settingsFormatAbilityPair(model.preset?.contextWindow, model.preset?.maxTokens)}`;
  values.appendChild(presetEl);
  if (model.overridden) {
    const effectiveEl = document.createElement('span');
    effectiveEl.className = 'settings-preset-value is-effective';
    effectiveEl.textContent = `${t('settings.preset.column_effective')} ${_settingsFormatAbilityPair(model.effective?.contextWindow, model.effective?.maxTokens)}`;
    values.appendChild(effectiveEl);
    const badge = document.createElement('span');
    badge.className = 'settings-preset-badge';
    badge.textContent = t('settings.preset.overridden');
    values.appendChild(badge);
  }
  head.appendChild(values);
  row.appendChild(head);

  const rowActions = document.createElement('div');
  rowActions.className = 'settings-preset-row-actions';
  rowActions.appendChild(_settingsCustomProviderActionButton(
    'settings',
    model.overridden ? t('settings.preset.edit') : t('settings.preset.override'),
    'btn btn-sm',
    () => _settingsTogglePresetEditor(row, entry, model, caps),
  ));
  if (model.overridden) {
    rowActions.appendChild(_settingsCustomProviderActionButton(
      'refresh',
      t('settings.preset.reset'),
      'btn btn-sm',
      () => _settingsResetPresetOverride(entry, model),
    ));
  }
  row.appendChild(rowActions);
  return row;
}

function _settingsTogglePresetEditor(row, entry, model, caps) {
  const existing = row.querySelector('.settings-preset-editor');
  if (existing) { existing.remove(); return; }
  const editor = document.createElement('div');
  editor.className = 'settings-preset-editor';
  const windowId = `settings-preset-window-${model.id}`;
  const outputId = `settings-preset-output-${model.id}`;
  const maxWindow = Number(caps.contextWindow) || _CUSTOM_PROVIDER_MAX_CONTEXT_WINDOW;
  const maxOutput = Number(caps.maxTokens) || _CUSTOM_PROVIDER_MAX_OUTPUT_TOKENS;
  editor.innerHTML = '<div class="settings-preset-editor-fields">'
    + window.uiField({
      id: windowId,
      label: t('settings.preset.context_window'),
      hint: t('settings.preset.caps_hint', { max: String(maxWindow) }),
      control: {
        kind: 'input',
        type: 'number',
        value: model.effective?.contextWindow == null ? '' : String(model.effective.contextWindow),
        attrs: { min: '1', max: String(maxWindow), step: '1' },
      },
    })
    + window.uiField({
      id: outputId,
      label: t('settings.preset.max_tokens'),
      hint: t('settings.preset.caps_hint', { max: String(maxOutput) }),
      control: {
        kind: 'input',
        type: 'number',
        value: model.effective?.maxTokens == null ? '' : String(model.effective.maxTokens),
        attrs: { min: '1', max: String(maxOutput), step: '1' },
      },
    })
    + '</div>'
    + `<div class="settings-preset-editor-error form-msg"></div>`
    + `<div class="settings-preset-editor-actions">`
    + window.uiButton({ label: t('common.save'), role: 'primary', size: 'sm', className: 'settings-preset-save' })
    + window.uiButton({ label: t('common.cancel'), role: 'secondary', size: 'sm', className: 'settings-preset-cancel' })
    + window.uiButton({ label: t('settings.preset.reset'), role: 'ghost', size: 'sm', className: 'settings-preset-reset' })
    + '</div>';
  row.appendChild(editor);
  const errorEl = editor.querySelector('.settings-preset-editor-error');
  const setError = (text) => { if (errorEl) errorEl.textContent = text || ''; };
  editor.querySelector('.settings-preset-cancel')?.addEventListener('click', () => editor.remove());
  editor.querySelector('.settings-preset-reset')?.addEventListener('click', () => _settingsResetPresetOverride(entry, model));
  editor.querySelector('.settings-preset-save')?.addEventListener('click', async () => {
    // 按 DOM 顺序取两个输入（模型 id 可能含 '/' 或 '.'，不做 id 选择器拼接）。
    const inputs = Array.from(editor.querySelectorAll('.ui-input'));
    const rawWindow = String(inputs[0]?.value || '').trim();
    const rawOutput = String(inputs[1]?.value || '').trim();
    const parsedWindow = rawWindow ? Number(rawWindow) : null;
    const parsedOutput = rawOutput ? Number(rawOutput) : null;
    if (parsedWindow !== null && (!Number.isSafeInteger(parsedWindow) || parsedWindow <= 0 || parsedWindow > maxWindow)) {
      setError(t('settings.preset.error_window', { max: String(maxWindow) }));
      return;
    }
    if (parsedOutput !== null && (!Number.isSafeInteger(parsedOutput) || parsedOutput <= 0 || parsedOutput > maxOutput)) {
      setError(t('settings.preset.error_output', { max: String(maxOutput) }));
      return;
    }
    const effectiveWindow = parsedWindow ?? model.preset?.contextWindow;
    const effectiveOutput = parsedOutput ?? model.preset?.maxTokens;
    if (Number.isFinite(effectiveWindow) && Number.isFinite(effectiveOutput) && effectiveOutput > effectiveWindow) {
      setError(t('settings.preset.error_order'));
      return;
    }
    setError('');
    const saved = await _settingsCallCustomProvider('modelOverrides.set', {
      provider: entry.provider,
      model: model.id,
      contextWindow: parsedWindow,
      maxTokens: parsedOutput,
    });
    if (!saved || saved.ok === false) {
      setError((saved && saved.error) || t('settings.preset.save_failed'));
      return;
    }
    _settingsCustomProviderModalStatus('ok', t('settings.preset.saved'));
    await _settingsReload();
    const refreshed = _settingsState.entries.find((e) => e.entryId === entry.entryId) || entry;
    await _settingsRenderPresetDetail(refreshed);
  });
}

async function _settingsResetPresetOverride(entry, model) {
  const res = await _settingsCallCustomProvider('modelOverrides.clear', { provider: entry.provider, model: model.id });
  if (!res || res.ok === false) {
    _settingsCustomProviderModalStatus('error', (res && res.error) || t('settings.preset.save_failed'));
    return;
  }
  _settingsCustomProviderModalStatus('ok', t('settings.preset.reset_done'));
  await _settingsReload();
  const refreshed = _settingsState.entries.find((e) => e.entryId === entry.entryId) || entry;
  await _settingsRenderPresetDetail(refreshed);
}

function _settingsEntryModelState(entry, list) {
  const unavailable = entry.modelAvailable === false;
  return {
    unavailable,
    options: list.map(m => ({ value: m.id, label: m.name || m.id })),
    value: unavailable ? '' : entry.model,
    placeholder: unavailable
      ? t('settings.entries.model_unavailable')
      : (entry.modelName || entry.model),
  };
}

function _settingsRenderEntryRow(entry, idx) {
  const row = document.createElement('div');
  row.className = 'entry-row' + (idx === 0 ? ' is-default' : '');
  row.dataset.entryId = entry.entryId;
  row.draggable = true;

  const rank = document.createElement('div');
  rank.className = 'entry-rank';
  rank.textContent = idx === 0 ? t('settings.entries.default_tag') : `#${idx + 1}`;
  row.appendChild(rank);

  const main = document.createElement('div');
  main.className = 'entry-main';
  const primary = document.createElement('div');
  primary.className = 'entry-primary';
  primary.innerHTML = `
    <span class="entry-provider">${escapeHtml(entry.providerLabel || entry.provider)}</span>
  `;
  main.appendChild(primary);

  // Inline model picker — lets users switch the entry's model without
  // deleting + re-adding. auth.listModels is the complete whitelist; a saved
  // model that left the catalog remains visible only as a remediation row and
  // is never injected back into these options.
  const modelEl = document.createElement('div');
  modelEl.className = 'ai-select ai-select-compact entry-model-select';
  const initialModelState = _settingsEntryModelState(entry, []);
  const modelUnavailable = initialModelState.unavailable;
  const modelSel = _aiSelectMount(modelEl, {
    placeholder: initialModelState.placeholder,
  });
  // Prevent drag from starting when interacting with the picker.
  modelEl.addEventListener('mousedown', (e) => e.stopPropagation());
  modelEl.setAttribute('draggable', 'false');
  (async () => {
    const res = await window.cogseed.invoke('auth.listModels', { provider: entry.provider });
    const list = (res && res.ok && Array.isArray(res.models)) ? res.models : [];
    const modelState = _settingsEntryModelState(entry, list);
    modelSel.setOptions(modelState.options, {
      value: modelState.value,
      placeholder: modelState.placeholder,
    });
    modelSel.onChange(async (val) => {
      if (!val || val === entry.model) return;
      const up = await window.cogseed.invoke('auth.updateEntryModel', { entryId: entry.entryId, model: val });
      if (!up || !up.ok) {
        await uiAlert((up && up.error) || t('settings.entries.switch_model_failed'));
        modelSel.setValue(entry.model);
        return;
      }
      await _settingsReload();
    });
  })();

  const meta = document.createElement('div');
  meta.className = 'entry-meta';
  const badge = document.createElement('span');
  if (entry.profileType === 'oauth') {
    badge.className = 'account-type-badge oauth' + (entry.oauthExpired ? ' expired' : '');
    badge.textContent = entry.oauthExpired ? t('settings.entries.oauth_expired') : t('settings.entries.oauth_badge');
  } else if (entry.profileType === 'managed') {
    badge.className = 'account-type-badge';
    badge.textContent = 'CogSeed';
  } else {
    badge.className = 'account-type-badge';
    badge.textContent = 'API Key';
  }
  meta.appendChild(badge);

  // API-key profiles get an editable capsule: masked with dots by default,
  // the eye button reveals the real key, typing + blur/Enter saves it.
  if (entry.profileType !== 'oauth' && entry.profileType !== 'managed') {
    // Dot mask is long enough to fill at least a third of the capsule.
    const STAR_MASK = '••••••••••••••••••••••••••••••••';
    const capsule = document.createElement('div');
    capsule.className = 'entry-api-key-capsule';
    capsule.setAttribute('draggable', 'false');
    capsule.innerHTML = `${uiInput({
      id: `settings-entry-api-key-${entry.entryId}`,
      type: 'password',
      className: 'entry-api-key-input',
      value: STAR_MASK,
      attrs: { autocomplete: 'off', spellcheck: 'false' },
    })}${uiIconButton({
      label: t('settings.entries.api_key_show'),
      icon: 'eye',
      className: 'entry-api-key-toggle',
    })}`;
    meta.appendChild(capsule);

    const input = capsule.querySelector('.entry-api-key-input');
    const toggle = capsule.querySelector('.entry-api-key-toggle');
    let revealed = false;
    let revealedKey = '';

    const hideKey = () => {
      revealed = false;
      revealedKey = '';
      input.type = 'password';
      input.value = STAR_MASK;
      const label = t('settings.entries.api_key_show');
      toggle.title = label;
      toggle.setAttribute('aria-label', label);
    };

    toggle.addEventListener('click', async () => {
      if (revealed) { hideKey(); return; }
      const res = await window.cogseed.invoke('auth.revealApiKey', { profileId: entry.profileId });
      const key = res && res.ok ? String(res.apiKey || '') : '';
      if (!key) {
        await uiAlert((res && res.error) || t('settings.entries.api_key_reveal_failed'));
        return;
      }
      revealed = true;
      revealedKey = key;
      input.type = 'text';
      input.value = key;
      const label = t('settings.entries.api_key_hide');
      toggle.title = label;
      toggle.setAttribute('aria-label', label);
    });

    // Interacting with the capsule must not start the row's drag-reorder.
    capsule.addEventListener('mousedown', (e) => e.stopPropagation());

    const commitKey = async () => {
      const value = String(input.value || '').trim();
      if (value === STAR_MASK) { hideKey(); return; }
      if (!value) { hideKey(); return; }
      if (revealed && value === revealedKey) { hideKey(); return; }
      const up = await window.cogseed.invoke('auth.updateApiKey', { profileId: entry.profileId, apiKey: value });
      if (!up || !up.ok) {
        await uiAlert((up && up.error) || t('settings.entries.api_key_update_failed'));
        hideKey();
        return;
      }
      hideKey();
      await _settingsReload();
    };

    input.addEventListener('focus', () => {
      // Typing replaces the dot mask instead of appending to it.
      if (!revealed && input.value === STAR_MASK) input.value = '';
    });
    input.addEventListener('blur', () => { void commitKey(); });
    input.addEventListener('keydown', (e) => {
      if (e.isComposing || e.keyCode === 229) return;
      if (e.key === 'Enter') input.blur();
      if (e.key === 'Escape') { hideKey(); input.blur(); }
    });
  }
  main.appendChild(meta);

  const status = document.createElement('div');
  status.className = 'entry-status';
  if (modelUnavailable) {
    status.className += ' error';
    status.textContent = t('settings.entries.model_unavailable');
  }
  main.appendChild(status);
  row.appendChild(main);

  const actions = document.createElement('div');
  actions.className = 'entry-actions';

  if (entry.providerKind === 'custom' || String(entry.provider || '').startsWith('cp:')) {
    const customProviderId = String(entry.provider || '').startsWith('cp:')
      ? String(entry.provider).slice(3)
      : String(entry.provider || '');
    const customProvider = _settingsCurrentCustomProvider(customProviderId);
    if (customProvider) {
      actions.appendChild(_settingsCustomProviderActionButton(
        'settings',
        t('settings.custom_providers.manage'),
        'icon-btn settings-entry-custom-provider-manage',
        () => _settingsOpenCustomProviderDetails(customProvider),
      ));
    }
  } else {
    // 内置预设行此前没有入口（只有自定义供应商有齿轮），预设的模型参数既看不到
    // 也改不了——2026-09-14 排查 DeepSeek 直连时正是卡在这里。齿轮打开「预设
    // 详情」：每个模型一行，展示预设值/生效值，并允许本地覆盖窗口与最大输出。
    actions.appendChild(_settingsCustomProviderActionButton(
      'settings',
      t('settings.preset.manage'),
      'icon-btn settings-entry-preset-manage',
      () => _settingsOpenPresetDetail(entry),
    ));
  }

  const testBtn = _settingsElementFromSharedMarkup(uiButton({
    label: t('settings.entries.test'),
    size: 'sm',
    className: 'icon-btn',
  }));
  const delBtn = _settingsElementFromSharedMarkup(uiButton({
    label: t('common.delete'),
    role: 'danger',
    size: 'sm',
    className: 'icon-btn danger',
  }));
  if (!testBtn || !delBtn) return row;
  testBtn.onclick = () => _settingsTestEntry(entry, status);
  actions.appendChild(testBtn);
  delBtn.onclick = () => _settingsRemoveEntry(entry);
  actions.appendChild(delBtn);

  // Model picker sits to the left of the settings (gear) button.
  actions.prepend(modelEl);

  row.appendChild(actions);

  _settingsAttachReorderDnd(row, {
    kind: 'chat',
    id: entry.entryId,
    getIds: () => _settingsState.entries.map((e) => e.entryId),
    ipcName: 'auth.reorderEntries',
    onSuccess: () => _settingsReload(),
  });

  return row;
}

// Shared row drag-and-drop reorder. `kind` discriminates between the three
// lists (chat / search / image) so a drag started in one list can't drop
// into another — without the check, dragover would still highlight foreign
// rows and the drop handler would feed a stranger's id to the wrong reorder
// IPC. `getIds` is read at drop time (not bound at attach time) so each row
// sees the current state's id order even after re-renders.
async function _settingsAttachReorderDnd(row, opts) {
  const { kind, id, getIds, ipcName, onSuccess } = opts;
  row.draggable = true;
  const handle = document.createElement('div');
  handle.className = 'entry-drag-handle';
  handle.title = t('settings.entries.drag_title');
  handle.textContent = '⋮⋮';
  row.prepend(handle);
  row.addEventListener('dragstart', (e) => {
    _settingsState.dragState = { kind, id };
    row.classList.add('dragging');
    e.dataTransfer.effectAllowed = 'move';
    try { e.dataTransfer.setData('text/plain', id); } catch (_) {}
  });
  row.addEventListener('dragend', () => {
    row.classList.remove('dragging');
    row.parentElement?.querySelectorAll('.entry-row').forEach((r) => r.classList.remove('drop-before', 'drop-after'));
    _settingsState.dragState = null;
  });
  row.addEventListener('dragover', (e) => {
    const ds = _settingsState.dragState;
    if (!ds || ds.kind !== kind) return;
    e.preventDefault();
    e.dataTransfer.dropEffect = 'move';
    const rect = row.getBoundingClientRect();
    const before = (e.clientY - rect.top) < rect.height / 2;
    row.classList.toggle('drop-before', before);
    row.classList.toggle('drop-after', !before);
  });
  row.addEventListener('dragleave', () => {
    row.classList.remove('drop-before', 'drop-after');
  });
  row.addEventListener('drop', async (e) => {
    const ds = _settingsState.dragState;
    if (!ds || ds.kind !== kind) return;
    e.preventDefault();
    row.classList.remove('drop-before', 'drop-after');
    const srcId = ds.id;
    if (srcId === id) return;
    const rect = row.getBoundingClientRect();
    const before = (e.clientY - rect.top) < rect.height / 2;
    const ids = [...getIds()];
    const srcIdx = ids.indexOf(srcId);
    if (srcIdx < 0) return;
    ids.splice(srcIdx, 1);
    let refIdx = ids.indexOf(id);
    if (refIdx < 0) refIdx = ids.length;
    ids.splice(before ? refIdx : refIdx + 1, 0, srcId);
    const res = await window.cogseed.invoke(ipcName, { orderedIds: ids });
    if (res && res.ok) {
      await onSuccess(res);
    } else {
      await uiAlert((res && res.error) || t('settings.entries.reorder_failed'));
    }
  });
}

async function _settingsTestEntry(entry, statusEl) {
  _settingsSetRowStatus(statusEl, 'busy', t('settings.entries.testing'), 'entry-status');
  // Custom providers use a synthetic `cp:<id>` profile that has no entry in
  // the profile store — route their tests through the custom-provider
  // channel instead of auth.testConnection (which would say "profile not found").
  const isCustom = String(entry.provider || '').startsWith('cp:');
  const res = isCustom
    ? await window.cogseed.invoke('customProviders.model.test', {
        providerId: String(entry.provider).slice(3),
        modelId: entry.model,
      })
    : await window.cogseed.invoke('auth.testConnection', {
        provider: entry.provider,
        model: entry.model,
        profileId: entry.profileId,
      });
  if (res && res.ok) {
    const ms = typeof res.durationMs === 'number' ? `${res.durationMs}ms` : '';
    _settingsSetRowStatus(statusEl, 'ok', t('settings.entries.conn_ok', { ms }).trim(), 'entry-status');
  } else {
    const msg = (res && res.error) || t('settings.entries.conn_failed');
    _settingsSetRowStatus(statusEl, 'error', msg.slice(0, 160), 'entry-status');
  }
}

async function _settingsRemoveEntry(entry) {
  const title = `${entry.providerLabel || entry.provider} · ${entry.modelName || entry.model} · ${entry.profileLabel}`;
  if (!(await uiConfirm(t('settings.entries.delete_confirm', { title })))) return;
  _settingsLog.info('remove entry', {
    entry_id: entry.entryId,
    provider: entry.provider,
    model: entry.model,
  });
  const res = await window.cogseed.invoke('auth.removeEntry', { entryId: entry.entryId });
  if (!res || !res.ok) {
    _settingsLog.warn('remove entry failed', { entry_id: entry.entryId, error: res && res.error });
    await uiAlert((res && res.error) || t('settings.entries.delete_failed'));
    return;
  }
  await _settingsReload();
}

// ── Helpers ──

async function _settingsReload() {
  _settingsState.modelsCache = {};
  await Promise.all([_settingsRefreshProviders(), _settingsRefreshEntries(), _settingsRefreshCommanderBackend(), _settingsRefreshAuthProfilesStatus(), _settingsRefreshCustomProviders()]);
  await _settingsRenderPicker();
  _settingsRenderEntries();
  _settingsRenderCommanderBackend();
  _settingsRenderAuthProfilesRecovery();
  _settingsRenderCustomProviders();
  // The priority list just changed — re-check the model-guard flag so the
  // top banner and gated actions unlock (or re-lock, after removing the
  // last entry) without waiting for a reload.
  if (typeof refreshModelGuard === 'function') {
    refreshModelGuard().catch(() => {});
  }
}

function _settingsSetStatus(id, kind, text) {
  const el = document.getElementById(id);
  if (!el) return;
  el.textContent = text || '';
  el.className = 'settings-status' + (kind ? ` ${kind}` : '');
}

function _settingsSetRowStatus(el, kind, text, baseCls = 'account-row-status') {
  if (!el) return;
  el.textContent = text || '';
  el.className = baseCls + (kind ? ` ${kind}` : '');
}

// ── Search API key section ──────────────────────────────────────────────
//
// Shape mirrors the chat-entries list visually but uses simpler rows
// (provider + label + delete). Provider list is fixed (Tavily / Serper /
// Brave Search API / Baidu AI Search); see search-adapters.ts for the
// canonical registry.

const _SEARCH_PROVIDER_OPTIONS = [
  { id: 'tavily',            label: 'Tavily', docs: 'https://tavily.com/' },
  { id: 'serper',            label: 'Serper', docs: 'https://serper.dev/' },
  { id: 'brave-search',      label: 'Brave', docs: 'https://brave.com/search/api/' },
  { id: 'baidu-ai-search',   label: 'Baidu', docs: 'https://cloud.baidu.com/doc/qianfan-api/s/em82g4tlk' },
  { id: 'metaso',            label: 'Metaso', docs: 'https://metaso.cn/' },
];

function _searchProviderLabel(id) {
  const hit = _SEARCH_PROVIDER_OPTIONS.find((p) => p.id === id);
  return hit ? hit.label : id;
}

async function _settingsRefreshSearchProfiles() {
  const res = await window.cogseed.invoke('searchAuth.list');
  _settingsState.searchProfiles = (res && res.ok && Array.isArray(res.profiles)) ? res.profiles : [];
}

function _settingsRenderSearchSection() {
  _settingsRenderSearchPicker();
  _settingsRenderSearchEntries();
}

function _settingsRenderSearchPicker() {
  const el = document.getElementById('settings-search-provider');
  if (!el) return;
  if (!_settingsState.searchProviderSel) {
    _settingsState.searchProviderSel = _aiSelectMount(el, {
      placeholder: t('settings.search.pick_provider'),
    });
  }
  // setOptions on every call — the second arg refreshes the placeholder so a
  // mid-session language switch updates the dropdown header text.
  const prev = _settingsState.searchProviderSel.getValue();
  _settingsState.searchProviderSel.setOptions(
    _SEARCH_PROVIDER_OPTIONS.map((p) => ({ value: p.id, label: p.label, hint: p.docs })),
    { value: prev || '', placeholder: t('settings.search.pick_provider') },
  );
  const addBtn = document.getElementById('settings-search-add-btn');
  if (addBtn && !addBtn.dataset.bound) {
    addBtn.dataset.bound = '1';
    addBtn.addEventListener('click', _settingsClickAddSearchKey);
  }
}

async function _settingsClickAddSearchKey() {
  const provider = _settingsState.searchProviderSel?.getValue() || '';
  const input = document.getElementById('settings-search-key-input');
  const apiKey = (input?.value || '').trim();
  if (!provider) { _settingsSetStatus('settings-search-status', 'error', t('settings.search.error_provider_needed')); return; }
  if (!apiKey)   { _settingsSetStatus('settings-search-status', 'error', t('settings.search.error_key_needed')); return; }
  _settingsSetStatus('settings-search-status', 'busy', t('settings.search.adding'));
  try {
    const res = await window.cogseed.invoke('searchAuth.add', { provider, apiKey, label: 'default' });
    if (!res || !res.ok) {
      _settingsSetStatus('settings-search-status', 'error', (res && res.error) || t('settings.search.add_failed'));
      return;
    }
    if (input) input.value = '';
    _settingsSetStatus('settings-search-status', 'ok', t('settings.search.add_ok'));
    await _settingsRefreshSearchProfiles();
    _settingsRenderSearchEntries();
  } catch (err) {
    _settingsSetStatus('settings-search-status', 'error', (err && err.message) || String(err));
  }
}

function _settingsRenderSearchEntries() {
  const container = document.getElementById('settings-search-entries');
  if (!container) return;
  container.innerHTML = '';
  const list = _settingsState.searchProfiles || [];
  if (!list.length) {
    container.innerHTML = `<div class="settings-empty">${escapeHtml(t('settings.search.empty'))}</div>`;
    return;
  }
  list.forEach((p, idx) => {
    const row = document.createElement('div');
    row.className = 'entry-row' + (idx === 0 ? ' is-default' : '');
    row.dataset.profileId = p.id;

    const rank = document.createElement('div');
    rank.className = 'entry-rank';
    rank.textContent = idx === 0 ? t('settings.search.active_tag') : `#${idx + 1}`;
    row.appendChild(rank);

    const main = document.createElement('div');
    main.className = 'entry-main';
    const primary = document.createElement('div');
    primary.className = 'entry-primary';
    primary.innerHTML = `
      <span class="entry-provider">${escapeHtml(_searchProviderLabel(p.provider))}</span>
      <span class="entry-sep">·</span>
      <span class="entry-account-chip">@ ${escapeHtml(p.label || 'default')}</span>
      ${p.apiKeyMasked ? `<span class="account-mask">${escapeHtml(p.apiKeyMasked)}</span>` : ''}
    `;
    main.appendChild(primary);
    row.appendChild(main);

    const actions = document.createElement('div');
    actions.className = 'entry-actions';
    const delBtn = _settingsElementFromSharedMarkup(uiButton({
      label: t('settings.delete'),
      role: 'danger',
      size: 'sm',
    }));
    if (!delBtn) return;
    delBtn.addEventListener('click', async () => {
      const ok = await uiConfirm(t('settings.search.confirm_delete', { provider: _searchProviderLabel(p.provider) }));
      if (!ok) return;
      const res = await window.cogseed.invoke('searchAuth.remove', { id: p.id });
      if (res && res.ok) {
        await _settingsRefreshSearchProfiles();
        _settingsRenderSearchEntries();
      }
    });
    actions.appendChild(delBtn);
    row.appendChild(actions);

    _settingsAttachReorderDnd(row, {
      kind: 'search',
      id: p.id,
      getIds: () => (_settingsState.searchProfiles || []).map((x) => x.id),
      ipcName: 'searchAuth.reorder',
      onSuccess: async () => {
        await _settingsRefreshSearchProfiles();
        _settingsRenderSearchEntries();
      },
    });

    container.appendChild(row);
  });
}

// ── Image generation API key section ────────────────────────────────────
//
// Multi-model providers are flattened into individual choices. The picker
// shows DouBao · Seedream 5.0 Lite / Pro directly, while the main process
// still persists provider=doubao plus the selected model id.

const _IMAGE_PROVIDER_OPTIONS = [
  { id: 'openai',  label: 'OpenAI · GPT Image 2', docs: 'https://platform.openai.com/api-keys' },
  { id: 'google',  label: 'Google · Nano Banana 2', docs: 'https://aistudio.google.com/app/apikey' },
  { id: 'doubao',  label: 'DouBao · Seedream', docs: 'https://console.volcengine.com/ark/region:ark+cn-beijing/apiKey' },
];

function _imageProviderLabel(id) {
  const hit = _IMAGE_PROVIDER_OPTIONS.find((p) => p.id === id);
  return hit ? hit.label : id;
}

async function _settingsRefreshImageProfiles() {
  const res = await window.cogseed.invoke('imageAuth.list');
  _settingsState.imageProfiles = (res && res.ok && Array.isArray(res.profiles)) ? res.profiles : [];
}

function _settingsRenderImageSection() {
  _settingsRenderImagePicker();
  _settingsRenderImageEntries();
}

function _settingsRenderImagePicker() {
  const el = document.getElementById('settings-image-provider');
  if (!el) return;
  if (!_settingsState.imageProviderSel) {
    _settingsState.imageProviderSel = _aiSelectMount(el, {
      placeholder: t('settings.image.pick_provider'),
    });
  }
  const prev = _settingsState.imageProviderSel.getValue();
  _settingsState.imageProviderSel.setOptions(
    _IMAGE_PROVIDER_OPTIONS.map((p) => ({ value: p.id, label: p.label, hint: p.docs })),
    { value: prev || '', placeholder: t('settings.image.pick_provider') },
  );
  const addBtn = document.getElementById('settings-image-add-btn');
  if (addBtn && !addBtn.dataset.bound) {
    addBtn.dataset.bound = '1';
    addBtn.addEventListener('click', _settingsClickAddImageKey);
  }
}

async function _settingsClickAddImageKey() {
  const provider = _settingsState.imageProviderSel?.getValue() || '';
  const input = document.getElementById('settings-image-key-input');
  const apiKey = (input?.value || '').trim();
  if (!provider) { _settingsSetStatus('settings-image-status', 'error', t('settings.image.error_provider_needed')); return; }
  if (!apiKey)   { _settingsSetStatus('settings-image-status', 'error', t('settings.image.error_key_needed')); return; }
  _settingsSetStatus('settings-image-status', 'busy', t('settings.image.adding'));
  try {
    const res = await window.cogseed.invoke('imageAuth.add', { provider, model, apiKey, label: 'default' });
    if (!res || !res.ok) {
      _settingsSetStatus('settings-image-status', 'error', (res && res.error) || t('settings.image.add_failed'));
      return;
    }
    if (input) input.value = '';
    _settingsSetStatus('settings-image-status', 'ok', t('settings.image.add_ok'));
    await _settingsRefreshImageProfiles();
    _settingsRenderImageEntries();
  } catch (err) {
    _settingsSetStatus('settings-image-status', 'error', (err && err.message) || String(err));
  }
}

function _settingsRenderImageEntries() {
  const container = document.getElementById('settings-image-entries');
  if (!container) return;
  container.innerHTML = '';
  const list = _settingsState.imageProfiles || [];
  if (!list.length) {
    container.innerHTML = `<div class="settings-empty">${escapeHtml(t('settings.image.empty'))}</div>`;
    return;
  }
  list.forEach((p, idx) => {
    const row = document.createElement('div');
    row.className = 'entry-row' + (idx === 0 ? ' is-default' : '');
    row.dataset.profileId = p.id;

    const rank = document.createElement('div');
    rank.className = 'entry-rank';
    rank.textContent = idx === 0 ? t('settings.image.active_tag') : `#${idx + 1}`;
    row.appendChild(rank);

    const main = document.createElement('div');
    main.className = 'entry-main';
    const primary = document.createElement('div');
    primary.className = 'entry-primary';
    primary.innerHTML = `
      <span class="entry-provider">${escapeHtml(_imageProviderLabel(p.provider))}</span>
      <span class="entry-sep">·</span>
      <span class="entry-account-chip">@ ${escapeHtml(p.label || 'default')}</span>
      ${p.apiKeyMasked ? `<span class="account-mask">${escapeHtml(p.apiKeyMasked)}</span>` : ''}
    `;
    main.appendChild(primary);
    row.appendChild(main);

    const actions = document.createElement('div');
    actions.className = 'entry-actions';
    const delBtn = _settingsElementFromSharedMarkup(uiButton({
      label: t('settings.delete'),
      role: 'danger',
      size: 'sm',
    }));
    if (!delBtn) return;
    delBtn.addEventListener('click', async () => {
      const ok = await uiConfirm(t('settings.image.confirm_delete', { provider: _imageProviderLabel(p.provider, p.model) }));
      if (!ok) return;
      const res = await window.cogseed.invoke('imageAuth.remove', { id: p.id });
      if (res && res.ok) {
        await _settingsRefreshImageProfiles();
        _settingsRenderImageEntries();
      }
    });
    actions.appendChild(delBtn);
    row.appendChild(actions);

    _settingsAttachReorderDnd(row, {
      kind: 'image',
      id: p.id,
      getIds: () => (_settingsState.imageProfiles || []).map((x) => x.id),
      ipcName: 'imageAuth.reorder',
      onSuccess: async () => {
        await _settingsRefreshImageProfiles();
        _settingsRenderImageEntries();
      },
    });

    container.appendChild(row);
  });
}

// ── Text-to-speech API key section ─────────────────────────────────────────

async function _settingsRefreshTtsProfiles() {
  const res = await window.cogseed.invoke('ttsAuth.list');
  if (!res || !res.ok) return;
  _settingsState.ttsPresets = Array.isArray(res.presets) ? res.presets : [];
  _settingsState.ttsProfiles = Array.isArray(res.profiles) ? res.profiles : [];
  const providerEl = document.getElementById('settings-tts-provider');
  if (providerEl && !_settingsState.ttsProviderSel) {
    _settingsState.ttsProviderSel = _aiSelectMount(providerEl, { placeholder: t('settings.tts.pick_provider') });
    _settingsState.ttsProviderSel.onChange((id) => {
      _settingsTtsPrefillProvider(id);
      _settingsTtsApplyProviderFields(id);
      _settingsSetStatus('settings-tts-status', '', '');
    });
  }
  if (_settingsState.ttsProviderSel) {
    const prev = _settingsState.ttsProviderSel.getValue();
    _settingsState.ttsProviderSel.setOptions(
      (_settingsState.ttsPresets || []).map((p) => ({ value: p.id, label: p.label, hint: p.docs })),
      { value: prev || '', placeholder: t('settings.tts.pick_provider') },
    );
    _settingsTtsApplyProviderFields(_settingsState.ttsProviderSel.getValue());
  }
  const addBtn = document.getElementById('settings-tts-add-btn');
  if (addBtn && !addBtn.dataset.bound) {
    addBtn.dataset.bound = '1';
    addBtn.addEventListener('click', _settingsClickAddTts);
  }
  _settingsRenderTtsEntries();
}

function _settingsTtsPreset(providerId) {
  return (_settingsState.ttsPresets || []).find((p) => p.id === providerId);
}

function _ttsProviderLabel(id) {
  const hit = (_settingsState.ttsPresets || []).find((p) => p.id === id);
  return hit ? hit.label : (id || 'custom');
}

function _settingsTtsPrefillProvider(providerId) {
  const preset = _settingsTtsPreset(providerId);
  const baseInput = document.getElementById('settings-tts-base-input');
  const modelInput = document.getElementById('settings-tts-model-input');
  const voiceInput = document.getElementById('settings-tts-voice-input');
  const resInput = document.getElementById('settings-tts-doubao-resource');
  if (baseInput) baseInput.value = preset?.baseUrl || '';
  if (modelInput) modelInput.value = preset?.defaultModel || '';
  if (voiceInput) {
    voiceInput.value = '';
    voiceInput.placeholder = preset?.defaultVoice || 'alloy';
  }
  if (resInput) resInput.value = preset?.defaultResourceId || '';
}

function _settingsTtsSetRowHidden(selector, hidden) {
  document.querySelectorAll(selector).forEach((el) => {
    el.hidden = !!hidden;
    el.style.display = hidden ? 'none' : '';
    el.setAttribute('aria-hidden', hidden ? 'true' : 'false');
  });
}

function _settingsTtsApplyProviderFields(providerId) {
  const preset = _settingsTtsPreset(providerId);
  const isCustom = providerId === 'custom';
  const needsVoice = !!providerId && !preset?.defaultVoice;
  _settingsTtsSetRowHidden('#settings-tts-key-row', false);
  _settingsTtsSetRowHidden('.tts-row-base, .tts-row-model', !isCustom);
  _settingsTtsSetRowHidden('.tts-row-voice', !needsVoice);
  _settingsTtsSetRowHidden('.tts-row-doubao-res', true);
}

async function _settingsClickAddTts() {
  const provider = _settingsState.ttsProviderSel?.getValue() || '';
  if (!provider) { _settingsSetStatus('settings-tts-status', 'error', t('settings.tts.error_provider_needed')); return; }
  const preset = _settingsTtsPreset(provider);
  const apiKey = (document.getElementById('settings-tts-key-input')?.value || '').trim();
  const voice = (document.getElementById('settings-tts-voice-input')?.value || '').trim();
  if (!apiKey) { _settingsSetStatus('settings-tts-status', 'error', t('settings.tts.error_key_needed')); return; }

  let payload;
  if (provider === 'doubao') {
    const resourceId = (document.getElementById('settings-tts-doubao-resource')?.value || '').trim();
    payload = { provider, apiKey, voice: voice || (preset?.defaultVoice || ''), resourceId };
  } else {
    const baseUrl = (document.getElementById('settings-tts-base-input')?.value || '').trim() || (preset?.baseUrl || '');
    const model = (document.getElementById('settings-tts-model-input')?.value || '').trim() || (preset?.defaultModel || '');
    const finalVoice = voice || (preset?.defaultVoice || '');
    if (!baseUrl) { _settingsSetStatus('settings-tts-status', 'error', t('settings.tts.error_base_needed')); return; }
    if (!model) { _settingsSetStatus('settings-tts-status', 'error', t('settings.tts.error_model_needed')); return; }
    if (!finalVoice) { _settingsSetStatus('settings-tts-status', 'error', t('settings.tts.error_voice_needed')); return; }
    payload = { provider, baseUrl, model, apiKey, voice: finalVoice };
  }

  _settingsSetStatus('settings-tts-status', 'busy', t('settings.tts.adding'));
  try {
    const res = await window.cogseed.invoke('ttsAuth.add', payload);
    if (!res || !res.ok) {
      _settingsSetStatus('settings-tts-status', 'error', (res && res.error) || t('settings.tts.add_failed'));
      return;
    }
    const keyInput = document.getElementById('settings-tts-key-input');
    if (keyInput) keyInput.value = '';
    _settingsSetStatus('settings-tts-status', 'ok', t('settings.tts.add_ok'));
    await _settingsRefreshTtsProfiles();
  } catch (err) {
    _settingsSetStatus('settings-tts-status', 'error', (err && err.message) || String(err));
  }
}

function _settingsRenderTtsEntries() {
  const container = document.getElementById('settings-tts-entries');
  if (!container) return;
  container.innerHTML = '';
  const list = _settingsState.ttsProfiles || [];
  if (!list.length) {
    container.innerHTML = `<div class="settings-empty">${escapeHtml(t('settings.tts.empty'))}</div>`;
    return;
  }
  list.forEach((p, idx) => {
    const row = document.createElement('div');
    row.className = 'entry-row' + (idx === 0 ? ' is-default' : '');
    row.dataset.profileId = p.id;

    const rank = document.createElement('div');
    rank.className = 'entry-rank';
    rank.textContent = idx === 0 ? t('settings.tts.active_tag') : `#${idx + 1}`;
    row.appendChild(rank);

    const main = document.createElement('div');
    main.className = 'entry-main';
    const primary = document.createElement('div');
    primary.className = 'entry-primary';
    const detail = p.provider === 'doubao' ? (p.resourceId || '') : (p.model || '');
    primary.innerHTML = `
      <span class="entry-provider">${escapeHtml(_ttsProviderLabel(p.provider))}</span>
      ${detail ? `<span class="entry-sep">·</span><span class="entry-model">${escapeHtml(detail)}</span>` : ''}
      ${p.voice ? `<span class="entry-sep">·</span><span class="entry-model">${escapeHtml(p.voice)}</span>` : ''}
      <span class="entry-sep">·</span>
      <span class="entry-account-chip">@ ${escapeHtml(p.label || 'default')}</span>
      ${p.apiKeyMasked ? `<span class="account-mask">${escapeHtml(p.apiKeyMasked)}</span>` : ''}
    `;
    main.appendChild(primary);
    row.appendChild(main);

    const actions = document.createElement('div');
    actions.className = 'entry-actions';
    const delBtn = _settingsElementFromSharedMarkup(uiButton({
      label: t('settings.delete'),
      role: 'danger',
      size: 'sm',
    }));
    if (!delBtn) return;
    delBtn.addEventListener('click', async () => {
      const ok = await uiConfirm(t('settings.tts.confirm_delete', { provider: _ttsProviderLabel(p.provider) }));
      if (!ok) return;
      const res = await window.cogseed.invoke('ttsAuth.remove', { id: p.id });
      if (res && res.ok) await _settingsRefreshTtsProfiles();
    });
    actions.appendChild(delBtn);
    row.appendChild(actions);

    _settingsAttachReorderDnd(row, {
      kind: 'tts',
      id: p.id,
      getIds: () => (_settingsState.ttsProfiles || []).map((x) => x.id),
      ipcName: 'ttsAuth.reorder',
      onSuccess: async () => {
        await _settingsRefreshTtsProfiles();
        _settingsRenderTtsEntries();
      },
    });

    container.appendChild(row);
  });
}
