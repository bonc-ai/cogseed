// SPDX-FileCopyrightText: 2026 CogSeed contributors
// SPDX-License-Identifier: MIT

// Settings-side owner for execution and collaboration administration. The
// Run Center consumes the same schema-v1 projections for monitoring only;
// gateway, Worktree, diagnostics, Agent, and channel management live here.
(function initCogSeedRunCenterSettings(root) {
  'use strict';

  const state = {
    active: false,
    bound: false,
    loadPromise: null,
    loadRevision: 0,
    registry: null,
    registryLoading: false,
    registryError: '',
    registryRevision: 0,
    gatewayBusy: {},
    gatewayErrors: {},
    worktrees: null,
    worktreesLoading: false,
    worktreesError: '',
    worktreeNotice: '',
    worktreeRevision: 0,
    worktreeBranch: '',
    worktreeBaseRef: 'HEAD',
    worktreeBusy: '',
    worktreeRowErrors: {},
    diagnostics: null,
    diagnosticsLoading: false,
    diagnosticsError: '',
    diagnosticsRevision: 0,
    pendingAnchor: '',
    remoteNodes: [],
    remoteError: '',
    remoteRevision: 0,
    remoteDialog: null,
  };

  const log = typeof createLogger === 'function'
    ? createLogger('run-center-settings')
    : { warn() {} };

  function list(value) { return Array.isArray(value) ? value : []; }

  function escapeText(value) {
    return String(value == null ? '' : value)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  function text(key, fallback, params) {
    const value = typeof t === 'function' ? t(key, params) : key;
    return value && value !== key ? value : fallback || key;
  }

  function icon(name, className) {
    return typeof root.uiIconHtml === 'function' ? root.uiIconHtml(name, className) : '';
  }

  function button(options) {
    return typeof root.uiButton === 'function' ? root.uiButton(options) : '';
  }

  function empty(options) {
    return typeof root.uiEmptyState === 'function' ? root.uiEmptyState(options) : '';
  }

  function host(id) { return document.getElementById(id); }

  // SERVICE-PV-001: owner-specific content in the existing configuration
  // surface. Shared controls and modal own all structure and keyboard behavior.
  function serviceText(key, params) { return text(`remote_service.${key}`, '', params); }

  function serviceError(error) {
    const code = String(error?.message || error || '');
    if (/preview|snapshot|changed|stale/.test(code)) return serviceText('stale');
    if (/account|session|login|hub/.test(code)) return serviceText('account_required');
    if (/contact/.test(code)) return serviceText('contact_required');
    if (/workspace|root|directory/.test(code)) return serviceText('workspace_error');
    if (/target|native|agent|bot/.test(code)) return serviceText('target_error');
    return serviceText('failed');
  }

  function remoteSection() {
    const rows = state.remoteNodes.map(node => `<article class="run-center-settings-runtime-row"><div><strong>${escapeText(node.label || node.id)}</strong><small>${escapeText(node.endpoint)}</small></div>${button({
      label: serviceText('details'), size: 'sm', attrs: { 'data-remote-node-detail': node.id },
    })}</article>`).join('');
    return `<section class="run-center-settings-subsection"><header><h3>${escapeText(text('dashboard.remote_section', 'Remote nodes'))}</h3>${button({ label: text('dashboard.add_remote'), size: 'sm', attrs: { 'data-remote-node-add': true } })}</header>${state.remoteError
      ? `<p role="alert">${escapeText(state.remoteError)}</p>` : rows || empty({ kind: 'quiet', title: text('dashboard.remote_empty', 'No remote nodes'), hint: serviceText('no_nodes') })}</section>`;
  }

  async function refreshRemoteNodes() {
    const revision = ++state.remoteRevision;
    try {
      const result = await invoke('p3394.remote.list');
      if (!state.active || revision !== state.remoteRevision) return;
      if (result?.ok === false) throw new Error(result.error);
      state.remoteNodes = list(result?.nodes); state.remoteError = '';
    } catch (error) {
      if (!state.active || revision !== state.remoteRevision) return;
      state.remoteNodes = []; state.remoteError = serviceError(error);
    }
    if (state.active && revision === state.remoteRevision) renderRegistry();
  }

  function ownerModal(options) {
    state.remoteDialog?.close(null, 'replaced');
    const modal = root.uiFormModal({ closeLabel: text('common.close', 'Close'), cancelLabel: text('common.cancel', 'Cancel'),
      busyLabel: serviceText('busy'), ...options });
    state.remoteDialog = modal;
    modal.submitKey = options.submitKey || 'remote_service.preview';
    modal.setSubmitKey = key => { modal.submitKey = key; modal.update({ submitLabel: text(key) }); };
    modal.refreshLocale = () => {
      modal.update({ ...(options.titleKey ? { title: text(options.titleKey) } : {}), closeLabel: text('common.close', 'Close'),
        cancelLabel: text('common.cancel', 'Cancel'), busyLabel: serviceText('busy'), submitLabel: text(modal.submitKey) });
      modal.dialog.querySelectorAll('[data-service-field]').forEach(field => {
        const label = field.querySelector('label, .ui-field__label');
        if (label) label.textContent = serviceText(field.dataset.serviceField);
      });
      modal.dialog.querySelectorAll('[data-service-copy]').forEach(el => { el.textContent = serviceText(el.dataset.serviceCopy); });
      modal.dialog.querySelectorAll('[data-remote-service-action]').forEach(el => {
        const key = el.dataset.remoteServiceAction === 'import' ? 'import_receipt' : el.dataset.remoteServiceAction;
        el.querySelector('.ui-button__label').textContent = serviceText(key);
      });
      modal.dialog.querySelectorAll('select option[value=""]').forEach(el => { el.textContent = serviceText('choose'); });
      if (modal.feedbackError) modal.setFeedback(serviceError(modal.feedbackError));
      if (modal.feedbackKey) modal.setFeedback(serviceText(modal.feedbackKey));
      modal.renderPreview?.();
    };
    modal.then(() => { if (state.remoteDialog === modal) state.remoteDialog = null; });
    return modal;
  }

  function serviceField(id, key, value, options = {}) {
    return labeledServiceField(key, { id, required: options.required, control: { kind: 'input', value, ...options } });
  }

  function labeledServiceField(key, options) {
    return root.uiField({ ...options, label: serviceText(key), showRequirement: false })
      .replace('<div class="ui-field', `<div data-service-field="${escapeText(key)}" class="ui-field`);
  }

  async function openRemoteNode(id) {
    const creating = !id;
    const node = creating ? { label: '', endpoint: '', enabled: true } : state.remoteNodes.find(row => row.id === id);
    if (!node || !state.active) return;
    const fields = [serviceField('remote-label', 'node_label', node.label || ''),
      serviceField('remote-endpoint', 'endpoint', node.endpoint, { required: true, type: 'url' }),
      serviceField('remote-token', 'token', '', { required: creating, type: 'password', attrs: { autocomplete: 'off' } }),
      serviceField('remote-identity', 'identity', node.expected_identity || '')];
    const modal = ownerModal({ title: creating ? text('dashboard.add_remote') : node.label || text('dashboard.remote_section', 'Remote nodes'),
      submitKey: 'common.save', submitLabel: text('common.save', 'Save'), bodyHtml: root.uiForm({ fields: [...fields, {
        html: `<p data-service-copy="connection_only">${escapeText(serviceText('connection_only'))}</p>` + (creating ? '' : button({ label: text('dashboard.test'), attrs: { 'data-remote-node-test': id } })
          + button({ label: serviceText('pair'), disabled: !node.enabled, attrs: { 'data-remote-service-action': 'pair' } })
          + button({ label: serviceText('grant'), disabled: !node.enabled, attrs: { 'data-remote-service-action': 'grant' } })
          + button({ label: serviceText('import_receipt'), disabled: !node.enabled, attrs: { 'data-remote-service-action': 'import' } })),
      }] }), onSubmit: async () => {
        modal.setBusy(true); modal.feedbackError = null; modal.feedbackKey = null; modal.setFeedback('');
        try {
          const token = modal.dialog.querySelector('#remote-token').value;
          const result = await invoke(creating ? 'p3394.remote.add' : 'p3394.remote.update', { ...(creating ? {} : { id }), label: modal.dialog.querySelector('#remote-label').value,
            endpoint: modal.dialog.querySelector('#remote-endpoint').value, expected_identity: modal.dialog.querySelector('#remote-identity').value,
            ...(token ? { token } : {}) });
          if (result?.ok === false) throw new Error(result.error);
          modal.close(); if (state.active) await refreshRemoteNodes();
        } catch (error) { modal.feedbackError = error; modal.setFeedback(serviceError(error)); }
        finally { modal.setBusy(false); }
      } });
    modal.dialog.addEventListener('click', event => {
      if (event.target.closest('[data-remote-node-test]')) {
        modal.setBusy(true); modal.feedbackError = null; modal.setFeedback('');
        void invoke('p3394.remote.test', { id }).then(result => {
          if (result?.ok === false) throw new Error('remote_test_failed');
          modal.setFeedback(text('dashboard.test_ok', '', { id: result?.peer_agent_id || node.expected_identity || '' }));
        }).catch(() => modal.setFeedback(text('dashboard.test_failed'))).finally(() => modal.setBusy(false));
        return;
      }
      const action = event.target.closest('[data-remote-service-action]');
      if (!action || action.disabled) return;
      modal.close(); void openServiceForm(node, action.dataset.remoteServiceAction);
    });
  }

  async function openServiceForm(node, mode) {
    const titleKey = `remote_service.${mode === 'pair' ? 'pair' : mode === 'import' ? 'import_receipt' : 'grant'}`;
    const modal = ownerModal({ title: text(titleKey), titleKey,
      submitLabel: serviceText('preview'), bodyHtml: root.uiForm({ fields: [{ html: `<p>${escapeText(serviceText('loading'))}</p>` }] }) });
    modal.setBusy(true);
    let options;
    try {
      const result = await invoke('p3394.remote.service.options', { nodeId: node.id });
      if (state.remoteDialog !== modal || !state.active) return;
      if (result?.ok === false) throw new Error(result.error);
      options = result.options;
      if (!options) throw new Error('service_scope_unavailable');
      // Display only this connection's pins. Main still independently validates
      // the selected pin/receipt; this filter is presentation, never authority.
      options = { ...options, pins: list(options.pins).filter(pin => pin.endpoint === node.endpoint) };
    } catch (error) { modal.feedbackError = error; modal.setFeedback(serviceError(error)); modal.setBusy(false); return; }
    let preview = null, revision = 0;
    const select = (id, key, entries) => labeledServiceField(key, { id, required: true,
      control: { kind: 'select', native: true, ariaLabel: serviceText(key), value: '',
        options: [{ value: '', label: serviceText('choose') }, ...entries] } });
    const showReceipt = (grantId, scopeDigest, receipt) => {
      modal.renderPreview = null;
      modal.submitKey = 'common.done';
      modal.update({ submitLabel: text('common.done', 'Done'), onSubmit: () => modal.close(), bodyHtml: root.uiForm({ fields: [{
        html: `<p data-service-copy="receipt_saved">${escapeText(serviceText('receipt_saved'))}</p><dl><dt data-service-copy="grant_id">${escapeText(serviceText('grant_id'))}</dt><dd>${escapeText(grantId)}</dd><dt data-service-copy="scope_digest">${escapeText(serviceText('scope_digest'))}</dt><dd>${escapeText(scopeDigest)}</dd></dl>`,
      }, ...(receipt ? [{ html: labeledServiceField('signed_receipt', { id: 'service-signed-receipt',
        control: { kind: 'textarea', readOnly: true, value: JSON.stringify(receipt, null, 2) } }) }] : [])] }) });
    };
    if (mode === 'import') {
      modal.submitKey = 'remote_service.import_receipt';
      modal.update({ submitLabel: serviceText('import_receipt'), bodyHtml: root.uiForm({ fields: [
        select('service-receipt-pin', 'caller', list(options.pins).map(p => ({ value: p.id, label: `${p.accountId} / ${p.botId}` }))),
        labeledServiceField('signed_receipt', { id: 'service-receipt-json', required: true,
          control: { kind: 'textarea', value: '' } }),
        { html: `<p data-service-copy="import_hint">${escapeText(serviceText('import_hint'))}</p>` },
      ] }), onSubmit: async () => {
        modal.setBusy(true); modal.feedbackError = null; modal.feedbackKey = null; modal.setFeedback('');
        try {
          const pinId = modal.dialog.querySelector('#service-receipt-pin').value;
          const receipt = JSON.parse(modal.dialog.querySelector('#service-receipt-json').value);
          const result = await invoke('p3394.remote.service.importReceipt', { pinId, receipt });
          if (state.remoteDialog !== modal || !state.active) return;
          if (result?.ok === false) throw new Error(result.error);
          showReceipt(result.grantId, result.scopeDigest);
        } catch (error) { modal.feedbackError = error; modal.setFeedback(serviceError(error)); }
        finally { modal.setBusy(false); }
      } });
      modal.setBusy(false);
      if (!list(options.pins).length) (modal.feedbackKey = 'scope_required', modal.setFeedback(serviceText('scope_required')));
      return;
    }
    const fields = mode === 'grant' ? [
      select('service-pin', 'caller', list(options.pins).map(p => ({ value: p.id, label: `${p.accountId} / ${p.botId}` }))),
      select('service-target', 'target', list(options.agents).map(b => ({ value: b.agentId, label: `${b.name} (${b.agentId})` }))),
      serviceField('service-workspace', 'workspace', '', { required: true }),
      serviceField('service-expiry', 'expiry', '', { required: true, placeholder: '2030-01-01T00:00:00.000Z' }),
      { html: `<p data-service-copy="capability">${escapeText(serviceText('capability'))}</p>` },
    ] : [
      select('service-account', 'peer_account', list(options.contacts).map(c => ({ value: c.accountId, label: `${c.name || c.accountId} (${c.accountId})` }))),
      serviceField('service-peer-bot', 'peer_bot', '', { required: true }),
      serviceField('service-application', 'application', '', { required: true }),
      labeledServiceField('public_key', { id: 'service-public-key', required: true, control: { kind: 'textarea', value: '' } }),
    ];
    const readSelection = () => {
      const value = id => modal.dialog.querySelector(`#${id}`).value.trim();
      return mode === 'grant' ? { pinId: value('service-pin'), targetBotId: value('service-target'),
        capability: 'workspace.summary.read.v1', workspace: value('service-workspace'), expiresAt: value('service-expiry') }
        : { remoteNodeId: node.id, peerAccountId: value('service-account'), peerBotId: value('service-peer-bot'),
          applicationId: value('service-application'), publicKey: value('service-public-key') };
    };
    const bodyHtml = root.uiForm({ fields: [...fields, { html: '<div data-service-preview role="status" aria-live="polite"></div>' }] });
    modal.renderPreview = () => {
      const shown = preview?.value;
      if (!shown) return;
      const details = mode === 'grant' ? [shown.callerAccountId, shown.callerBotId, shown.targetName,
        shown.targetBotId, serviceText('capability'), shown.workspaceRoot, shown.expiresAt]
        : [shown.peerAccountId, shown.peerBotId, shown.applicationId, shown.publicKeyFingerprint, shown.endpoint];
      modal.dialog.querySelector('[data-service-preview]').textContent = details.filter(Boolean).join('\n');
    };
    modal.update({ bodyHtml, onSubmit: async () => {
      const selection = readSelection(), key = JSON.stringify(selection), captured = revision;
      const confirming = preview && preview.key === key;
      modal.setBusy(true); modal.feedbackError = null; modal.feedbackKey = null; modal.setFeedback('');
      try {
        const channel = mode === 'grant' ? `p3394.remote.service.${confirming ? 'confirm' : 'preview'}`
          : `p3394.remote.service.${confirming ? 'pairConfirm' : 'pairPreview'}`;
        const result = await invoke(channel, confirming ? { ...selection, expectedPreviewSnapshot: preview.value.snapshot, confirmation: 'owner-confirmed' } : selection);
        if (state.remoteDialog !== modal || !state.active || revision !== captured) return;
        if (result?.ok === false) throw new Error(result.error);
        if (confirming) {
          if (mode === 'grant') showReceipt(result.grant?.id, result.grant?.scopeDigest, result.receipt);
          else { modal.close(); await refreshRemoteNodes(); }
          return;
        }
        if (!result.preview?.snapshot) throw new Error('service_preview_unavailable');
        preview = { key, value: result.preview };
        modal.renderPreview();
        modal.setSubmitKey('remote_service.confirm');
      } catch (error) {
        preview = null; modal.setSubmitKey('remote_service.preview'); modal.feedbackError = error; modal.setFeedback(serviceError(error));
      } finally { modal.setBusy(false); }
    } });
    const invalidate = () => {
      revision++; preview = null;
      modal.dialog.querySelector('[data-service-preview]').textContent = '';
      modal.setSubmitKey('remote_service.preview');
    };
    modal.dialog.querySelector('form').addEventListener('input', invalidate);
    modal.dialog.querySelector('form').addEventListener('change', invalidate);
    modal.setBusy(false);
    if (mode === 'grant' && (!list(options.pins).length || !list(options.agents).length)) (modal.feedbackKey = 'scope_required', modal.setFeedback(serviceText('scope_required')));
    if (mode === 'pair' && !list(options.contacts).length) (modal.feedbackKey = 'contact_required', modal.setFeedback(serviceText('contact_required')));
  }

  function invoke(channel, payload) {
    if (!root.cogseed?.invoke) return Promise.reject(new Error('IPC unavailable'));
    return root.cogseed.invoke(channel, payload);
  }

  function runtimeCli(runtime) {
    if (!runtime || runtime.sourceKind !== 'local-cli') return '';
    const value = String(runtime.runtimeKind || '').trim().toLocaleLowerCase();
    return /^[a-z0-9_-]+$/.test(value) ? value : '';
  }

  function activeTasksForCli(projection, cli) {
    return list(projection?.agents).reduce((count, agent) => {
      const match = String(agent?.runtimeKind || '').match(/^(?:cli|p3394-gateway):([a-z0-9_-]+)$/i);
      return count + (match?.[1]?.toLocaleLowerCase() === cli ? Number(agent?.stats?.active || 0) : 0);
    }, 0);
  }

  function gatewayRows(projection) {
    return list(projection?.runtimes).map((runtime) => {
      const cli = runtimeCli(runtime);
      return {
        runtimeId: String(runtime?.runtimeId || ''),
        displayName: String(runtime?.displayName || runtime?.runtimeKind || ''),
        sourceKind: String(runtime?.sourceKind || ''),
        runtimeKind: String(runtime?.runtimeKind || ''),
        installed: runtime?.installed === true,
        online: runtime?.online === true,
        enabled: runtime?.enabled === true,
        supported: runtime?.health !== 'unsupported',
        dispatchable: runtime?.dispatchable === true,
        health: String(runtime?.health || 'unknown'),
        cli,
        gatewayRunning: runtime?.gatewayRunning === true,
        gatewayControllable: runtime?.gatewayControllable === true,
        activeTaskCount: cli ? activeTasksForCli(projection, cli) : 0,
      };
    });
  }

  function canRemoveWorktree(item) {
    return !!(item
      && item.verifiable === true
      && item.dirty === false
      && typeof item.path === 'string'
      && item.path
      && typeof item.branch === 'string'
      && item.branch
      && typeof item.name === 'string'
      && item.name.startsWith('cogseed-worktree-'));
  }

  function worktreeErrorMessage(error) {
    const code = String(error?.code || error?.message || '');
    const suffix = code.startsWith('E_WORKTREE_')
      ? code.slice('E_WORKTREE_'.length).toLocaleLowerCase() : '';
    if (suffix) {
      const key = `run_center.worktree_error_${suffix}`;
      const translated = text(key, '');
      if (translated && translated !== key) return translated;
    }
    return text('run_center.worktree_error_unknown', 'The Worktree operation stopped safely.');
  }

  const SENSITIVE_DIAGNOSTIC_KEY = /(?:prompt|content|payload|output|credential|secret|token|password|argument|tool.?args?|path|working.?dir|endpoint|url)/i;
  const SENSITIVE_DIAGNOSTIC_TEXT = /(?:\/Users\/|\/home\/|[A-Za-z]:\\Users\\|https?:\/\/|\bBearer\s+|\b(?:api[_-]?key|token|password|secret)\s*[:=]|\bsk-[A-Za-z0-9_-]{12,})/i;

  function sanitizeDiagnostics(value, depth = 0) {
    if (depth > 8) return undefined;
    if (Array.isArray(value)) {
      return value.map((item) => sanitizeDiagnostics(item, depth + 1)).filter((item) => item !== undefined);
    }
    if (value && typeof value === 'object') {
      const clean = {};
      for (const [key, entry] of Object.entries(value)) {
        if (SENSITIVE_DIAGNOSTIC_KEY.test(key)) continue;
        const next = sanitizeDiagnostics(entry, depth + 1);
        if (next !== undefined) clean[key] = next;
      }
      return clean;
    }
    if (typeof value === 'string' && SENSITIVE_DIAGNOSTIC_TEXT.test(value)) return '[redacted]';
    if (['string', 'number', 'boolean'].includes(typeof value) || value === null) return value;
    return undefined;
  }

  function mountOwnedSurfaces() {
    // The former execution-region DOM was retired. Keep this bounded owner
    // entry inside the existing Configuration pane, without restoring those
    // regions or a navigation item. Legacy hosts remain supported below.
    if (!host('run-center-settings-gateways') && !host('remote-nodes-settings-host')) {
      const configuration = document.querySelector('[data-settings-pane="configuration"]');
      if (configuration) {
        const remote = document.createElement('div');
        remote.id = 'remote-nodes-settings-host'; remote.className = 'settings-group ui-settings-section';
        configuration.appendChild(remote);
      }
    }
    const agentsHost = host('run-center-settings-agents-host');
    const agentsPanel = host('panel-agents');
    if (agentsHost && agentsPanel && agentsPanel.parentElement !== agentsHost) {
      agentsPanel.classList.add('settings-embedded-panel');
      agentsHost.appendChild(agentsPanel);
    }
    const channelsHost = host('run-center-settings-channels-host');
    const touchpoints = document.querySelector('.touchpoint-settings-shell');
    if (channelsHost && touchpoints && touchpoints.parentElement !== channelsHost) {
      touchpoints.classList.add('settings-embedded-touchpoints');
      channelsHost.appendChild(touchpoints);
    }
  }

  function renderRegistry() {
    const target = host('run-center-settings-gateways');
    if (!target) {
      const remote = host('remote-nodes-settings-host');
      if (remote) remote.innerHTML = remoteSection();
      return;
    }
    const projection = state.registry;
    if (state.registryLoading && !projection) {
      target.innerHTML = empty({ kind: 'quiet', title: text('settings.execution.gateways_loading', 'Loading gateways…') });
      return;
    }
    if (state.registryError && !projection) {
      target.innerHTML = empty({
        kind: 'actionable',
        title: text('settings.execution.gateways_failed', 'Gateways are unavailable'),
        hint: state.registryError,
        icon: 'warning',
        action: {
          label: text('run_center.retry_load', 'Try again'),
          icon: 'refresh',
          attrs: { 'data-run-center-settings-gateways-retry': true },
        },
      });
      return;
    }
    const rows = gatewayRows(projection);
    const channels = list(projection?.channels);
    const warning = state.registryError
      ? `<div class="run-center-settings-warning" role="status">${icon('warning')}<span>${escapeText(text('settings.execution.stale', 'Showing the latest safe data. Refresh failed.', { error: state.registryError }))}</span></div>`
      : state.registryLoading
        ? `<div class="run-center-settings-refreshing" role="status">${escapeText(text('settings.execution.refreshing', 'Refreshing…'))}</div>` : '';
    const runtimeList = rows.length ? `<div class="run-center-settings-runtime-list">${rows.map((runtime) => {
      const busyAction = runtime.cli ? state.gatewayBusy[runtime.cli] : '';
      const locked = runtime.activeTaskCount > 0;
      const disabled = !runtime.cli || !runtime.gatewayControllable || locked || !!busyAction;
      const action = runtime.gatewayRunning ? 'stop' : 'start';
      const actionLabel = busyAction
        ? text(busyAction === 'start' ? 'run_center.agent_gateway_connecting' : 'run_center.agent_gateway_disconnecting', 'Working…')
        : text(runtime.gatewayRunning ? 'agents.gateway_stop' : 'agents.gateway_start', runtime.gatewayRunning ? 'Stop' : 'Start');
      const detail = locked
        ? text('run_center.agent_gateway_busy_help', 'An active task is using this gateway.')
        : !runtime.installed
          ? text('run_center.agent_gateway_not_installed_help', 'Install this executor first.')
          : !runtime.supported
            ? text('run_center.agent_gateway_unsupported_help', 'This gateway is unsupported.')
            : text('run_center.agent_gateway_help', 'Managed P3394 gateway control.');
      const status = text(`run_center.agent_health_${runtime.health}`, runtime.health);
      const control = runtime.cli ? button({
        label: actionLabel,
        role: runtime.gatewayRunning ? 'danger' : 'secondary',
        size: 'sm',
        loading: !!busyAction,
        disabled,
        attrs: {
          'data-run-center-settings-gateway': runtime.cli,
          'data-run-center-settings-gateway-action': action,
          'aria-label': text('run_center.agent_gateway_toggle_aria', `${actionLabel} ${runtime.displayName}`, { name: runtime.displayName }),
        },
      }) : '';
      const rowError = runtime.cli && state.gatewayErrors[runtime.cli]
        ? `<div class="run-center-settings-row-error" role="alert">${escapeText(state.gatewayErrors[runtime.cli])}</div>` : '';
      return `<article class="run-center-settings-runtime-row" data-runtime-id="${escapeText(runtime.runtimeId)}"><div><strong>${escapeText(runtime.displayName)}</strong><span>${escapeText(status)} · ${escapeText(runtime.dispatchable ? text('settings.execution.dispatchable', 'Runnable') : text('settings.execution.not_dispatchable', 'Not runnable'))}</span><small>${escapeText(detail)}</small></div><div class="run-center-settings-runtime-actions"><span>${escapeText(text(runtime.gatewayRunning ? 'run_center.agent_gateway_connected' : 'run_center.agent_gateway_disconnected', runtime.gatewayRunning ? 'On' : 'Off'))}</span>${control}</div>${rowError}</article>`;
    }).join('')}</div>` : empty({ kind: 'quiet', title: text('settings.execution.no_runtimes', 'No external executors detected') });
    const channelList = channels.length ? `<ul class="run-center-settings-channel-list">${channels.map((channel) => `<li><span>${icon('message-square')}</span><div><strong>${escapeText(channel.displayName || channel.channelId)}</strong><small>${escapeText(channel.platform || '')}</small></div><span class="run-center-agent-health is-${escapeText(channel.health || 'unknown')}">${escapeText(text(`run_center.agent_health_${channel.health}`, channel.health || 'unknown'))}</span></li>`).join('')}</ul>`
      : empty({ kind: 'quiet', title: text('settings.execution.no_channels', 'No message channels configured') });
    target.innerHTML = `${warning}<div class="run-center-settings-subsection"><header><h3>${escapeText(text('settings.execution.gateway_list', 'Managed gateways'))}</h3>${button({ label: text('common.refresh', 'Refresh'), size: 'sm', icon: 'refresh', attrs: { 'data-run-center-settings-gateways-retry': true } })}</header>${runtimeList}</div><div class="run-center-settings-subsection"><header><h3>${escapeText(text('settings.execution.channel_list', 'Message channel status'))}</h3></header>${channelList}</div>${remoteSection()}`;
  }

  function renderWorktrees() {
    const target = host('run-center-settings-worktrees');
    if (!target) return;
    const projection = state.worktrees;
    if (state.worktreesLoading && !projection) {
      target.innerHTML = empty({ kind: 'quiet', title: text('run_center.worktrees_loading', 'Loading Worktrees…') });
      return;
    }
    if (state.worktreesError && !projection) {
      target.innerHTML = empty({
        kind: 'actionable',
        title: text('settings.execution.worktrees_failed', 'Worktrees are unavailable'),
        hint: state.worktreesError,
        icon: 'warning',
        action: { label: text('run_center.retry_load', 'Try again'), icon: 'refresh', attrs: { 'data-run-center-settings-worktrees-retry': true } },
      });
      return;
    }
    const items = list(projection?.worktrees);
    const form = typeof root.uiForm === 'function' && typeof root.uiField === 'function'
      ? root.uiForm({
          ariaLabel: text('run_center.worktree_create_title', 'Create isolated Worktree'),
          columns: 2,
          fields: [
            root.uiField({
              id: 'run-center-settings-worktree-branch',
              label: text('run_center.worktree_branch', 'Branch'),
              required: true,
              control: { value: state.worktreeBranch, placeholder: text('run_center.worktree_branch_placeholder', 'dev/your-name'), disabled: !!state.worktreeBusy, attrs: { maxlength: 200, 'data-run-center-settings-worktree-branch': true } },
            }),
            root.uiField({
              id: 'run-center-settings-worktree-base',
              label: text('run_center.worktree_base', 'Base ref'),
              control: { value: state.worktreeBaseRef, placeholder: 'HEAD', disabled: !!state.worktreeBusy, attrs: { maxlength: 300, 'data-run-center-settings-worktree-base': true } },
            }),
          ],
          actions: [{
            label: text(state.worktreeBusy === 'create' ? 'run_center.worktree_creating' : 'run_center.worktree_create', 'Create Worktree'),
            role: 'primary',
            icon: 'plus',
            loading: state.worktreeBusy === 'create',
            disabled: !!state.worktreeBusy,
            attrs: { 'data-run-center-settings-worktree-create': true },
          }],
        }) : '';
    const rows = items.length ? `<ul class="run-center-settings-worktree-list">${items.map((item) => {
      const removable = canRemoveWorktree(item);
      const busy = state.worktreeBusy === item.path;
      const status = item.verifiable
        ? text(item.dirty ? 'run_center.worktree_dirty' : 'run_center.worktree_clean', item.dirty ? 'Dirty' : 'Clean')
        : text('run_center.worktree_unverified', 'Unverified');
      const rowError = state.worktreeRowErrors[item.path]
        ? `<div class="run-center-settings-row-error" role="alert">${escapeText(state.worktreeRowErrors[item.path])}</div>` : '';
      return `<li><div class="run-center-settings-worktree-heading"><span>${icon('git-branch')}</span><div><strong>${escapeText(item.branch || item.name)}</strong><small>${escapeText(item.name || '')}${item.head ? ` · ${escapeText(String(item.head).slice(0, 12))}` : ''}</small></div><span class="${removable ? 'is-clean' : 'is-blocked'}">${escapeText(status)}</span></div><code>${escapeText(item.path || '')}</code><div class="run-center-settings-worktree-actions">${button({
        label: text(busy ? 'run_center.worktree_removing' : 'run_center.worktree_remove', 'Remove Worktree'),
        role: 'danger',
        size: 'sm',
        icon: 'trash',
        loading: busy,
        disabled: !!state.worktreeBusy || !removable,
        attrs: {
          'data-run-center-settings-worktree-remove': item.path,
          'data-run-center-settings-worktree-branch': item.branch,
        },
      })}</div>${rowError}</li>`;
    }).join('')}</ul>` : empty({ kind: 'quiet', title: text('run_center.worktree_empty', 'No CogSeed-managed Worktrees') });
    const warning = state.worktreesError
      ? `<div class="run-center-settings-warning" role="status">${icon('warning')}<span>${escapeText(state.worktreesError)}</span>${button({ label: text('run_center.retry_load', 'Try again'), size: 'sm', attrs: { 'data-run-center-settings-worktrees-retry': true } })}</div>` : '';
    target.innerHTML = `${projection ? `<div class="run-center-settings-repository"><span>${escapeText(text('run_center.worktree_repository', 'Current repository'))}</span><strong>${escapeText(projection.repository?.branch || text('run_center.worktree_detached', 'Detached HEAD'))}</strong><code>${escapeText(projection.repository?.path || '')}</code></div>` : ''}<div data-run-center-settings-worktree-form>${form}</div>${warning}${state.worktreeNotice ? `<div class="run-center-settings-success" role="status">${escapeText(state.worktreeNotice)}</div>` : ''}${rows}<div class="run-center-settings-safety">${icon('shield')}<span>${escapeText(text('run_center.worktree_safety', 'Only verified, clean, managed Worktrees can be removed. Active-process safety is rechecked before removal.'))}</span></div>`;
  }

  function renderDiagnostics() {
    const target = host('run-center-settings-diagnostics');
    if (!target) return;
    const data = state.diagnostics;
    if (state.diagnosticsLoading && !data) {
      target.innerHTML = empty({ kind: 'quiet', title: text('run_center.diagnostics_loading', 'Loading diagnostics…') });
      return;
    }
    if (state.diagnosticsError && !data) {
      target.innerHTML = empty({
        kind: 'actionable',
        title: text('run_center.diagnostics_load_failed', 'Diagnostics are unavailable'),
        hint: state.diagnosticsError,
        icon: 'warning',
        action: { label: text('run_center.retry_load', 'Try again'), icon: 'refresh', attrs: { 'data-run-center-settings-diagnostics-retry': true } },
      });
      return;
    }
    const metric = (label, value) => `<div><span>${escapeText(text(label, label))}</span><strong>${escapeText(value == null ? '—' : value)}</strong></div>`;
    const warning = state.diagnosticsError
      ? `<div class="run-center-settings-warning" role="status">${icon('warning')}<span>${escapeText(text('settings.execution.stale', 'Showing the latest safe data. Refresh failed.', { error: state.diagnosticsError }))}</span></div>` : '';
    const content = data ? `<div class="run-center-diagnostic-metrics">${metric('run_center.diagnostic_tasks', data.taskCount)}${metric('run_center.diagnostic_sessions', data.sessionCount)}${metric('run_center.diagnostic_active', data.activeTaskCount)}${metric('run_center.diagnostic_attention', data.attentionTaskCount)}</div><div class="run-center-settings-diagnostics-actions">${button({ label: text('common.refresh', 'Refresh'), size: 'sm', icon: 'refresh', loading: state.diagnosticsLoading, attrs: { 'data-run-center-settings-diagnostics-retry': true } })}${button({ label: text('run_center.diagnostics_export', 'Export sanitized JSON'), role: 'primary', size: 'sm', icon: 'download', attrs: { 'data-run-center-settings-diagnostics-export': true } })}</div><div class="run-center-settings-safety">${icon('shield')}<span>${escapeText(text('run_center.diagnostics_privacy', 'The export excludes private content, credentials, arguments, output, and paths.'))}</span></div>` : '';
    target.innerHTML = `${warning}${content}`;
  }

  function renderAll() {
    mountOwnedSurfaces();
    renderRegistry();
    renderWorktrees();
    renderDiagnostics();
  }

  async function refreshRegistry() {
    const revision = ++state.registryRevision;
    state.registryLoading = true;
    state.registryError = '';
    renderRegistry();
    try {
      const projection = await invoke('cogseed.agent.list');
      if (!state.active || revision !== state.registryRevision) return;
      state.registry = projection;
      state.registryError = '';
    } catch (error) {
      if (!state.active || revision !== state.registryRevision) return;
      state.registryError = error?.message || String(error);
      log.warn('agent registry refresh failed', { error: state.registryError });
    } finally {
      if (state.active && revision === state.registryRevision) {
        state.registryLoading = false;
        renderRegistry();
      }
    }
  }

  async function refreshWorktrees() {
    const revision = ++state.worktreeRevision;
    state.worktreesLoading = true;
    state.worktreesError = '';
    renderWorktrees();
    try {
      const projection = await invoke('cogseed.worktree.list');
      if (!state.active || revision !== state.worktreeRevision) return;
      state.worktrees = projection;
      state.worktreesError = '';
    } catch (error) {
      if (!state.active || revision !== state.worktreeRevision) return;
      state.worktreesError = worktreeErrorMessage(error);
      log.warn('worktree refresh failed', { error: error?.message || String(error) });
    } finally {
      if (state.active && revision === state.worktreeRevision) {
        state.worktreesLoading = false;
        renderWorktrees();
      }
    }
  }

  async function refreshDiagnostics() {
    const revision = ++state.diagnosticsRevision;
    state.diagnosticsLoading = true;
    state.diagnosticsError = '';
    renderDiagnostics();
    try {
      const diagnostics = await invoke('cogseed.dashboard.diagnostics');
      if (!state.active || revision !== state.diagnosticsRevision) return;
      state.diagnostics = sanitizeDiagnostics(diagnostics);
      state.diagnosticsError = '';
    } catch (error) {
      if (!state.active || revision !== state.diagnosticsRevision) return;
      state.diagnosticsError = error?.message || String(error);
      log.warn('diagnostics refresh failed', { error: state.diagnosticsError });
    } finally {
      if (state.active && revision === state.diagnosticsRevision) {
        state.diagnosticsLoading = false;
        renderDiagnostics();
      }
    }
  }

  async function refreshAgentManagement() {
    if (typeof loadAgents !== 'function') return;
    try {
      await loadAgents(false);
      if (typeof refreshSelectedAgentDetail === 'function') await refreshSelectedAgentDetail();
    } catch (error) {
      log.warn('agent management refresh failed', { error: error?.message || String(error) });
    }
  }

  /** 网关启停失败的**可执行**原因（真机修复总结 F-02b）：主进程回的是稳定
   *  错误码（p3394_cli_not_found / _registration_timeout / _bridge_unavailable
   *  / _gateway_script_missing），此前一律显示「切换失败」——用户看不出是
   *  CLI 没装、桥没起还是内置脚本缺失。未知码保留通用文案并附码，便于排查。 */
  function gatewayErrorText(error) {
    const raw = String(error || '').trim();
    const code = raw.split(':')[0].trim();
    const known = {
      p3394_cli_not_found: 'run_center.agent_gateway_error_cli_not_found',
      p3394_gateway_registration_timeout: 'run_center.agent_gateway_error_registration_timeout',
      p3394_bridge_unavailable: 'run_center.agent_gateway_error_bridge_unavailable',
      p3394_gateway_script_missing: 'run_center.agent_gateway_error_script_missing',
    };
    const key = known[code];
    if (key) return text(key, 'Could not turn the external channel on or off.');
    const generic = text('run_center.agent_gateway_failed', 'Could not change this gateway.');
    return /^p3394_[a-z0-9_]+$/.test(code) ? `${generic} (${code})` : generic;
  }

  async function toggleGateway(cli, action) {
    const safeCli = String(cli || '').trim().toLocaleLowerCase();
    if (!/^[a-z0-9_-]+$/.test(safeCli) || state.gatewayBusy[safeCli]) return;
    const runtime = gatewayRows(state.registry).find((item) => item.cli === safeCli);
    const expectedAction = runtime?.gatewayRunning ? 'stop' : 'start';
    if (!runtime || action !== expectedAction || !runtime.gatewayControllable || runtime.activeTaskCount > 0) return;
    state.gatewayBusy = { ...state.gatewayBusy, [safeCli]: action };
    const nextErrors = { ...state.gatewayErrors };
    delete nextErrors[safeCli];
    state.gatewayErrors = nextErrors;
    renderRegistry();
    try {
      const result = await invoke(action === 'start' ? 'p3394.external.start' : 'p3394.external.stop', { cli: safeCli });
      if (!result?.ok) throw new Error(String(result?.error || 'gateway_action_failed'));
      if (state.active) await refreshRegistry();
    } catch (error) {
      if (state.active) {
        state.gatewayErrors = {
          ...state.gatewayErrors,
          [safeCli]: gatewayErrorText(error?.message || String(error)),
        };
        log.warn('gateway action failed', { cli: safeCli, action, error: error?.message || String(error) });
      }
    } finally {
      const busy = { ...state.gatewayBusy };
      delete busy[safeCli];
      state.gatewayBusy = busy;
      if (state.active) renderRegistry();
    }
  }

  async function createWorktree() {
    if (state.worktreeBusy) return;
    const branch = state.worktreeBranch.trim();
    if (!branch) {
      state.worktreesError = text('run_center.worktree_branch_required', 'Enter a branch name.');
      renderWorktrees();
      host('run-center-settings-worktree-branch')?.focus?.();
      return;
    }
    state.worktreeBusy = 'create';
    state.worktreesError = '';
    state.worktreeNotice = '';
    renderWorktrees();
    try {
      await invoke('cogseed.worktree.create', { branch, baseRef: state.worktreeBaseRef.trim() || 'HEAD' });
      if (!state.active) return;
      state.worktreeBranch = '';
      state.worktreeNotice = text('run_center.worktree_created', 'Worktree created locally.');
      await refreshWorktrees();
    } catch (error) {
      if (state.active) state.worktreesError = worktreeErrorMessage(error);
    } finally {
      state.worktreeBusy = '';
      if (state.active) renderWorktrees();
    }
  }

  async function removeWorktree(path, branch) {
    if (state.worktreeBusy) return;
    const item = list(state.worktrees?.worktrees).find((entry) => entry.path === path && entry.branch === branch);
    if (!canRemoveWorktree(item)) return;
    if (!root.confirm?.(text('run_center.worktree_remove_confirm', `Remove the clean Worktree for “${branch}”?`, { branch }))) return;
    state.worktreeBusy = path;
    state.worktreeNotice = '';
    const nextErrors = { ...state.worktreeRowErrors };
    delete nextErrors[path];
    state.worktreeRowErrors = nextErrors;
    renderWorktrees();
    try {
      await invoke('cogseed.worktree.remove', { path, expectedBranch: branch });
      if (!state.active) return;
      state.worktreeNotice = text('run_center.worktree_removed', 'Worktree removed; the branch was kept.');
      await refreshWorktrees();
    } catch (error) {
      if (state.active) {
        state.worktreeRowErrors = { ...state.worktreeRowErrors, [path]: worktreeErrorMessage(error) };
      }
    } finally {
      state.worktreeBusy = '';
      if (state.active) renderWorktrees();
    }
  }

  function exportDiagnostics() {
    if (!state.diagnostics) return;
    const safe = sanitizeDiagnostics(state.diagnostics);
    const payload = JSON.stringify({ format: 'cogseed-run-center-diagnostics', ...safe }, null, 2);
    const url = URL.createObjectURL(new Blob([`${payload}\n`], { type: 'application/json' }));
    const anchor = document.createElement('a');
    anchor.href = url;
    anchor.download = `cogseed-run-center-diagnostics-${new Date().toISOString().slice(0, 10)}.json`;
    anchor.click();
    root.setTimeout(() => URL.revokeObjectURL(url), 0);
  }

  function bind() {
    const container = host('settings-execution-collaboration') || host('remote-nodes-settings-host');
    if (!container || state.bound) return;
    state.bound = true;
    container.addEventListener('click', (event) => {
      const control = event.target?.closest?.('[data-remote-node-add], [data-remote-node-detail], [data-run-center-settings-gateways-retry], [data-run-center-settings-gateway], [data-run-center-settings-worktrees-retry], [data-run-center-settings-worktree-create], [data-run-center-settings-worktree-remove], [data-run-center-settings-diagnostics-retry], [data-run-center-settings-diagnostics-export]');
      if (!control) return;
      if (control.dataset.remoteNodeAdd !== undefined) { void openRemoteNode(); return; }
      if (control.dataset.remoteNodeDetail) { void openRemoteNode(control.dataset.remoteNodeDetail); return; }
      if (control.dataset.runCenterSettingsGatewaysRetry !== undefined) { refreshRegistry(); return; }
      if (control.dataset.runCenterSettingsGateway !== undefined) {
        toggleGateway(control.dataset.runCenterSettingsGateway, control.dataset.runCenterSettingsGatewayAction);
        return;
      }
      if (control.dataset.runCenterSettingsWorktreesRetry !== undefined) { refreshWorktrees(); return; }
      if (control.dataset.runCenterSettingsWorktreeCreate !== undefined) { createWorktree(); return; }
      if (control.dataset.runCenterSettingsWorktreeRemove !== undefined) {
        removeWorktree(control.dataset.runCenterSettingsWorktreeRemove, control.dataset.runCenterSettingsWorktreeBranch);
        return;
      }
      if (control.dataset.runCenterSettingsDiagnosticsRetry !== undefined) { refreshDiagnostics(); return; }
      if (control.dataset.runCenterSettingsDiagnosticsExport !== undefined) exportDiagnostics();
    });
    container.addEventListener('submit', (event) => {
      if (!event.target?.closest?.('[data-run-center-settings-worktree-form]')) return;
      event.preventDefault();
      createWorktree();
    });
    container.addEventListener('input', (event) => {
      if (event.target?.matches?.('[data-run-center-settings-worktree-branch]')) {
        state.worktreeBranch = event.target.value || '';
        if (!event.isComposing) state.worktreesError = '';
      }
      if (event.target?.matches?.('[data-run-center-settings-worktree-base]')) {
        state.worktreeBaseRef = event.target.value || '';
      }
    });
    root.addEventListener?.('i18n-change', () => {
      if (state.active) { renderAll(); state.remoteDialog?.refreshLocale?.(); }
    });
  }

  const ANCHORS = Object.freeze({
    agents: 'settings-execution-agents',
    gateways: 'settings-execution-gateways',
    channels: 'settings-execution-gateways',
    touchpoints: 'settings-execution-gateways',
    worktrees: 'settings-execution-worktrees',
    diagnostics: 'settings-execution-diagnostics',
    models: 'settings-model-authorizations',
  });

  function focusAnchor(anchor) {
    const id = ANCHORS[anchor] || ANCHORS.agents;
    const target = host(id);
    if (!target) return;
    target.scrollIntoView?.({ block: 'start', behavior: root.matchMedia?.('(prefers-reduced-motion: reduce)')?.matches ? 'auto' : 'smooth' });
    target.focus?.({ preventScroll: true });
  }

  async function load(options = {}) {
    state.active = true;
    state.pendingAnchor = options.anchor || state.pendingAnchor || root.__settingsConfigurationAnchor || '';
    mountOwnedSurfaces();
    bind();
    renderAll();
    if (!state.loadPromise) {
      const revision = ++state.loadRevision;
      const pending = Promise.all([
        refreshAgentManagement(),
        refreshRegistry(),
        refreshRemoteNodes(),
        refreshWorktrees(),
        refreshDiagnostics(),
      ]).finally(() => {
        if (state.loadRevision === revision && state.loadPromise === pending) state.loadPromise = null;
      });
      state.loadPromise = pending;
    }
    await state.loadPromise;
    if (state.active) root.setTimeout(() => focusAnchor(state.pendingAnchor), 0);
  }

  function activate(anchor) {
    state.active = true;
    state.pendingAnchor = anchor || state.pendingAnchor || '';
    void load({ anchor: state.pendingAnchor });
  }

  function deactivate() {
    state.active = false;
    state.remoteRevision++;
    state.remoteDialog?.close(null, 'deactivated');
    state.loadRevision += 1;
    state.loadPromise = null;
    state.registryRevision += 1;
    state.worktreeRevision += 1;
    state.diagnosticsRevision += 1;
    state.registryLoading = false;
    state.worktreesLoading = false;
    state.diagnosticsLoading = false;
    state.gatewayBusy = {};
    state.worktreeBusy = '';
  }

  root.CogSeedRunCenterSettings = Object.freeze({
    activate,
    deactivate,
    load,
    refreshRegistry,
    refreshWorktrees,
    refreshDiagnostics,
    gatewayRows,
    canRemoveWorktree,
    sanitizeDiagnostics,
    focusAnchor,
    __state: state,
  });
})(window);
