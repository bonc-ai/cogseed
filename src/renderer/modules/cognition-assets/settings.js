/* 运行总控台：KSTAR 夜间子链的设置、模型顺序与运行结果。由 app.js 委托动作调用。 */
(function () {
  'use strict';
  const NS = window.CogAssets;
  if (!NS) return;

  // Model rows are a business-owned composition (COG-PV-020), using shared
  // controls and modal lifecycle. The backend owns the configured model set.
  let catalog = { status: 'idle', models: [] };
  let catalogRead = 0;
  let saving = false;
  let picker = null;
  let pickerError = '';
  let pendingModel = '';
  let modelDrag = null;
  let windowSaving = false;
  let windowError = '';
  let windowInvalid = false;
  let windowDraft = null;
  let runFilter = 'all';
  let selectedRunId = '';
  const RUN_FILTERS = ['all', 'awaiting', 'blocked', 'failed'];
  function getRunFilter() { return RUN_FILTERS.includes(runFilter) ? runFilter : 'all'; }
  function setRunFilter(value) {
    const next = String(value || '');
    if (!RUN_FILTERS.includes(next) || next === runFilter) return;
    runFilter = next;
    NS.notify();
  }
  function getSelectedRunId() { return selectedRunId; }
  function setSelectedRunId(value) {
    const next = String(value || '');
    if (next === selectedRunId) return;
    selectedRunId = next;
    NS.notify();
    if (next && next !== NS.store.nightly?.lastRun?.runId) void NS.actions.loadNightlyRun(next);
  }
  function nightlyState() {
    const S = NS.store;
    return {
      known: !S.nightlyError && !!S.nightly,
      settings: S.nightly?.settings || {},
      window: S.nightly?.window || {},
      runtime: S.nightly?.runtime || { running: false, total: 0, done: 0, stopRequested: false },
      lastRun: S.nightly?.lastRun || null,
      recentRuns: Array.isArray(S.nightly?.recentRuns) ? S.nightly.recentRuns : [],
      modelSelection: S.nightly?.modelSelection || null,
      model: S.nightly?.model || null,
    };
  }
  function settingCard({ title, hint, hintInline, controls, bodyHtml, id, className, attrs }) {
    const { esc } = NS;
    const hintHtml = !hint ? '' : hintInline
      ? `<span class="ca-setting-head-hint">${esc(hint)}</span>`
      : `<p class="note">${esc(hint)}</p>`;
    return window.uiCard({
      tag: 'section',
      className: `ca-setting-card${className ? ` ${className}` : ''}`,
      attrs: { ...(id ? { id, tabindex: '-1' } : {}), ...(attrs || {}) },
      bodyHtml: `<div class="ca-setting-head"><div class="ca-setting-head-copy"><div class="tt">${esc(title)}${hintInline ? hintHtml : ''}</div>${hintInline ? '' : hintHtml}</div><div class="ca-setting-head-ctl">${controls || ''}</div></div>${bodyHtml ? `<div class="ca-setting-body">${bodyHtml}</div>` : ''}`,
    });
  }
  const keyOf = (model) => JSON.stringify([model.provider, model.model]);
  function candidates() { return (nightlyState().settings.modelCandidates || []).map(item => ({ provider: item.provider, model: item.model })); }
  function effectiveModels() {
    const selected = candidates();
    if (!selected.length) return catalog.models.slice(0, 1);
    return selected.map(item => catalog.models.find(model => keyOf(model) === keyOf(item)) || {
      ...item, label: `${item.provider} · ${item.model}`, configured: false,
    });
  }
  async function loadModels(force = false) {
    if (!force && catalog.status !== 'idle') return;
    const generation = ++catalogRead;
    const selection = nightlyState().modelSelection;
    if (!force && Array.isArray(selection?.configured)) {
      catalog = { status: 'ready', models: selection.configured };
      NS.notify();
      renderPicker();
      return;
    }
    catalog = { ...catalog, status: 'loading' };
    NS.notify();
    renderPicker();
    try {
      const result = await window.cogseed.invoke('kstar.nightly.status', {});
      if (!result?.ok || !Array.isArray(result.modelSelection?.configured)) throw new Error('model directory unavailable');
      if (generation !== catalogRead) return;
      catalog = { status: 'ready', models: result.modelSelection.configured };
    } catch {
      if (generation !== catalogRead) return;
      catalog = { ...catalog, status: 'error' };
    }
    NS.notify();
    renderPicker();
  }
  function modelNote(item) {
    if (item.available === false) return NS.T('cognition.settings_nightly_model_unavailable', '系统配置中已停用或移除');
    if (item.configured === false) return NS.T('cognition.settings_nightly_model_legacy', '已不在设置列表，保留原配置');
    return '';
  }
  function modelIdentity(item) {
    const label = item.label || `${item.provider} · ${item.model}`;
    const divider = label.indexOf(' · ');
    return { title: divider < 0 ? item.model : label.slice(divider + 3),
      provider: divider < 0 ? item.provider : label.slice(0, divider) };
  }
  function modelCard({ title, provider, label, icon = 'cpu', status = '', actions = '', action = null, note = '', leading = '' }) {
    const { esc } = NS;
    const heading = action ? window.uiButton({ label: title, role: 'ghost', className: 'ca-nightly-model-hit', ...action })
      : `<strong class="ca-nightly-model-name">${esc(title)}</strong>`;
    return window.uiCard({ tag: 'div', className: 'ca-nightly-model-card', readonly: !action,
      attrs: { 'aria-label': label, ...(action ? {} : { 'data-readonly': 'true' }) },
      bodyHtml: `${leading}<span class="ui-resource-card__icon">${window.uiIconHtml(icon)}</span><div class="ca-nightly-model-copy">${heading}<span class="ca-nightly-model-provider">${esc(provider)}</span>${note ? `<span class="ca-nightly-model-note">${esc(note)}</span>` : ''}</div><div class="ca-nightly-model-trailing">${status}${actions}</div>`,
    });
  }
  function modelControls() {
    const { T, esc } = NS;
    const state = nightlyState();
    const selected = candidates();
    const models = effectiveModels();
    const blocked = saving || !state.known;
    const rows = models.map((item, index) => {
      const identity = modelIdentity(item);
      const role = index === 0 ? T('cognition.settings_model_role_first', '首选')
        : T('cognition.settings_model_role_backup', '备用 {number}', { number: String(index) });
      const sortable = selected.length > 1 && !blocked;
      const rank = sortable
        ? window.uiButton({
          label: String(index + 1), size: 'sm', className: 'ca-model-rank', disabled: blocked,
          attrs: {
            'data-model-sort-handle': '', 'data-model-key': keyOf(item), 'data-index': String(index),
            'aria-label': T('cognition.settings_nightly_model_drag_label', '拖动或按上下键调整 {model} 顺序', { model: identity.title }),
          },
        })
        : `<span class="ca-model-rank" aria-hidden="true">${index + 1}</span>`;
      const remove = selected.length ? window.uiButton({
        label: '×', role: 'ghost', className: 'ca-model-x', disabled: blocked,
        attrs: { 'data-act': 'nightly-model-remove', 'data-index': String(index), 'aria-label': `${T('cognition.settings_nightly_model_remove', '移除')} · ${identity.title}` },
      }) : '';
      const note = modelNote(item);
      return `<li class="ca-model-row" data-model-sort-index="${index}"${sortable ? ' draggable="true"' : ''}>${rank}<span class="ca-model-copy"><strong>${esc(identity.title)}</strong><span>${esc(identity.provider)}</span>${note ? `<span class="ca-model-note">${esc(note)}</span>` : ''}</span><span class="ca-model-trailing">${window.uiStatusPill({ label: role, tone: index === 0 && selected.length ? 'success' : 'neutral' })}${remove}</span></li>`;
    }).join('');
    const stateText = catalog.status === 'error' ? T('cognition.settings_nightly_model_error', '模型列表读取失败，已保存的顺序保持不变。')
      : catalog.status !== 'ready' ? T('cognition.settings_nightly_model_loading', '正在读取系统模型列表…')
      : !models.length ? T('cognition.nightly_model_empty', '夜间整理需要已配置的模型；请先在「设置 → 配置」中添加。') : '';
    const add = window.uiButton({
      label: T('cognition.settings_nightly_model_add_row', '添加模型'), icon: 'plus', size: 'sm', className: 'ca-model-add',
      disabled: blocked || catalog.status !== 'ready' || !catalog.models.length || models.length >= 32,
      attrs: { 'data-act': 'nightly-model-add', 'aria-haspopup': 'dialog' },
    });
    return `<section class="ca-run-panel" data-settings-models${saving ? ' aria-busy="true"' : ''}>
      <div class="ca-run-panel-head"><div class="ca-run-panel-title"><span class="ca-run-panel-icon" aria-hidden="true">${window.uiIconHtml('cpu')}</span><h4>${esc(T('cognition.settings_model_title', '模型顺序'))}</h4></div><p class="ca-run-panel-meta">${esc(T('cognition.settings_model_order_hint', '首选失败时按顺序尝试备用'))}</p></div>
      ${rows ? `<ol class="ca-model-list">${rows}</ol>` : ''}
      ${add}
      <div class="ca-run-panel-foot"><p class="note">${esc(T('cognition.settings_model_drag_hint', '拖动模型行可调整顺序。'))}</p><div class="ca-model-footer">${catalog.status === 'error' ? window.uiButton({
        label: T('cognition.settings_nightly_model_retry', '重试读取'), role: 'ghost', className: 'ca-link-btn', disabled: saving,
        attrs: { 'data-act': 'nightly-model-retry' },
      }) : ''}${selected.length ? window.uiButton({
        label: T('cognition.settings_nightly_model_reset', '恢复跟随系统'), role: 'ghost', className: 'ca-link-btn', disabled: blocked,
        attrs: { 'data-act': 'nightly-model-reset' },
      }) : ''}</div></div>
      ${stateText ? `<p class="note" role="status">${esc(stateText)}</p>` : ''}
      ${saving ? `<p class="note" role="status">${esc(T('cognition.settings_nightly_model_saving', '正在保存…'))}</p>` : ''}
    </section>`;
  }
  function pickerBody() {
    const { T, esc } = NS;
    const models = effectiveModels();
    return `<div class="ca-nightly-model-picker" aria-busy="${saving}"><ul class="ca-nightly-model-list">${catalog.models.map(item => {
      const added = models.some(model => keyOf(model) === keyOf(item));
      const note = added ? T('cognition.settings_nightly_model_added', '已添加') : modelNote(item);
      const selectable = !added && item.available;
      const busy = saving && pendingModel === keyOf(item);
      const status = busy ? window.uiStatusPill({ label: T('cognition.settings_nightly_model_saving', '正在保存…'), tone: 'neutral' })
        : note ? window.uiStatusPill({ label: added ? note : T('cognition.settings_nightly_model_unavailable_short', '不可用'), tone: added ? 'success' : 'attention', check: added }) : window.uiIconHtml('plus', 'ca-nightly-model-chevron');
      return `<li>${modelCard({ ...modelIdentity(item), label: item.label,
        status, note: !added && note ? note : '',
        action: selectable ? { disabled: saving || catalog.status !== 'ready' || models.length >= 32,
          loading: busy, attrs: { 'data-model-key': keyOf(item), 'aria-label': `${item.label} — ${T('cognition.settings_nightly_model_add_row', '添加模型')}` } } : null })}</li>`;
    }).join('')}</ul>${pickerError ? `<p class="ui-form-modal__feedback" role="alert">${esc(pickerError)}</p>` : ''}${catalog.status === 'error' ? `<p role="alert">${esc(T('cognition.settings_nightly_model_error', '模型列表读取失败，已保存的顺序保持不变。'))}</p>` : ''}</div>`;
  }
  function renderPicker() {
    if (!picker) return;
    const { T } = NS;
    const focused = picker.dialog.querySelector(':focus')?.dataset.modelKey;
    picker.dialog.querySelector('.ui-modal__title').textContent = T('cognition.settings_nightly_model_choose', '选择模型');
    picker.dialog.querySelector('[data-ui-modal-close]').setAttribute('aria-label', T('common.close', '关闭'));
    picker.dialog.querySelector('.ui-modal__body').innerHTML = pickerBody();
    if (saving) picker.dialog.focus();
    else if (focused || pickerError) Array.from(picker.dialog.querySelectorAll('[data-model-key]')).find(node => node.dataset.modelKey === (focused || pendingModel))?.focus();
  }
  async function saveModels(selected) {
    saving = true;
    NS.notify();
    renderPicker();
    try { await NS.actions.updateNightlySettings({ modelCandidates: selected.map(item => ({ provider: item.provider, model: item.model })) }); }
    finally { saving = false; NS.notify(); }
  }
  function clearModelDrag(root) {
    modelDrag = null;
    root?.querySelectorAll?.('[data-model-sort-index]')?.forEach(row => row.classList.remove('is-dragging', 'is-drop-before', 'is-drop-after'));
  }
  function focusModelHandle(root, key) {
    Array.from(root?.querySelectorAll?.('[data-model-sort-handle]') || []).find(node => node.dataset.modelKey === key)?.focus();
  }
  async function moveModel(sourceKey, targetKey, after, root, expectedOrder) {
    if (saving || !nightlyState().known) return;
    const selected = candidates();
    const order = selected.map(keyOf);
    if (expectedOrder && JSON.stringify(order) !== JSON.stringify(expectedOrder)) return;
    const from = order.indexOf(sourceKey);
    const target = order.indexOf(targetKey);
    if (from < 0 || target < 0 || from === target) return;
    const [moved] = selected.splice(from, 1);
    const targetIndex = selected.findIndex(item => keyOf(item) === targetKey);
    selected.splice(targetIndex + (after ? 1 : 0), 0, moved);
    if (JSON.stringify(selected.map(keyOf)) === JSON.stringify(order)) return;
    try { await saveModels(selected); }
    catch { await NS.alertUser(NS.T('cognition.settings_nightly_model_save_error', '未能保存模型列表，请重试。')); }
    finally { focusModelHandle(root, sourceKey); }
  }
  function modelDragStart(event, root) {
    const row = event.target?.closest?.('[data-model-sort-index]');
    const selected = candidates();
    const index = Number(row?.dataset.modelSortIndex);
    if (!row?.draggable || saving || !nightlyState().known || !Number.isInteger(index) || !selected[index]) return;
    modelDrag = { key: keyOf(selected[index]), order: selected.map(keyOf) };
    row.classList.add('is-dragging');
    if (event.dataTransfer) { event.dataTransfer.effectAllowed = 'move'; event.dataTransfer.setData('text/plain', 'cogseed-model-order'); }
  }
  function modelDragOver(event, root) {
    if (!modelDrag) return;
    const row = event.target?.closest?.('[data-model-sort-index]');
    if (!row || !root?.contains?.(row)) return;
    event.preventDefault();
    if (event.dataTransfer) event.dataTransfer.dropEffect = 'move';
    root.querySelectorAll('[data-model-sort-index]').forEach(node => node.classList.remove('is-drop-before', 'is-drop-after'));
    const targetIndex = Number(row.dataset.modelSortIndex);
    const sourceIndex = modelDrag.order.indexOf(modelDrag.key);
    if (targetIndex !== sourceIndex) row.classList.add(sourceIndex < targetIndex ? 'is-drop-after' : 'is-drop-before');
  }
  async function modelDrop(event, root) {
    if (!modelDrag) return;
    const row = event.target?.closest?.('[data-model-sort-index]');
    if (!row || !root?.contains?.(row)) { clearModelDrag(root); return; }
    event.preventDefault();
    const drag = modelDrag;
    const selected = candidates();
    const target = selected[Number(row.dataset.modelSortIndex)];
    const after = drag.order.indexOf(drag.key) < Number(row.dataset.modelSortIndex);
    clearModelDrag(root);
    if (target) await moveModel(drag.key, keyOf(target), after, root, drag.order);
  }
  async function modelSortKeydown(event, root) {
    if (event.isComposing || event.keyCode === 229 || !['ArrowUp', 'ArrowDown'].includes(event.key)) return;
    const handle = event.target?.closest?.('[data-model-sort-handle]');
    if (!handle || handle.disabled) return;
    const selected = candidates();
    const from = selected.findIndex(item => keyOf(item) === handle.dataset.modelKey);
    const direction = event.key === 'ArrowUp' ? -1 : 1;
    const target = selected[from + direction];
    event.preventDefault();
    if (from >= 0 && target) await moveModel(keyOf(selected[from]), keyOf(target), direction > 0, root);
  }
  async function openModelPicker(root) {
    if (picker || catalog.status !== 'ready') return;
    pickerError = '';
    const modal = window.uiModal({ title: NS.T('cognition.settings_nightly_model_choose', '选择模型'),
      closeLabel: NS.T('common.close', '关闭'), size: 'md', bodyHtml: pickerBody(), initialFocus: '[data-model-key]:not([disabled])' });
    picker = modal;
    const onChoose = async event => {
      const control = event.target.closest('[data-model-key]');
      if (!control || control.disabled || saving) return;
      const item = catalog.models.find(model => keyOf(model) === control.dataset.modelKey);
      const selected = effectiveModels();
      if (!item?.available || selected.some(model => keyOf(model) === keyOf(item)) || selected.length >= 32) return;
      pendingModel = keyOf(item);
      pickerError = '';
      try {
        await saveModels([...selected, item]);
        modal.close(null, 'saved');
      } catch {
        pickerError = NS.T('cognition.settings_nightly_model_save_error', '未能保存模型列表，请重试。');
        renderPicker();
      }
    };
    modal.dialog.addEventListener('click', onChoose);
    await modal;
    modal.dialog.removeEventListener('click', onChoose);
    if (picker === modal) picker = null;
    root?.querySelector('[data-act="nightly-model-add"]')?.focus();
  }
  async function modelAction(action, element, root) {
    if (action === 'nightly-model-retry') { await loadModels(true); return; }
    if (saving || !nightlyState().known) return;
    if (action === 'nightly-model-add') { await openModelPicker(root); return; }
    const selected = candidates();
    const index = Number(element.dataset.index);
    if (action === 'nightly-model-reset') selected.length = 0;
    else {
      if (!Number.isInteger(index) || index < 0 || index >= selected.length) return;
      if (action === 'nightly-model-remove') selected.splice(index, 1);
      else if (action === 'nightly-model-up' || action === 'nightly-model-down') {
        const target = index + (action === 'nightly-model-up' ? -1 : 1);
        if (target < 0 || target >= selected.length) return;
        [selected[index], selected[target]] = [selected[target], selected[index]];
      } else return;
    }
    await saveModels(selected);
  }
  window.addEventListener?.('cogseed:model-entries-changed', () => {
    if (NS.store.nightly) NS.store.nightly = { ...NS.store.nightly, modelSelection: null };
    if (NS.store.route?.name === 'settings' || picker) void loadModels(true);
    else { ++catalogRead; catalog.status = 'idle'; }
  });
  window.addEventListener?.('i18n-change', renderPicker);
  function timezoneLabel() {
    try {
      const zone = Intl.DateTimeFormat().resolvedOptions().timeZone || '';
      const offset = -new Date().getTimezoneOffset();
      const sign = offset >= 0 ? '+' : '-';
      const absolute = Math.abs(offset);
      const formatted = `UTC${sign}${String(Math.floor(absolute / 60)).padStart(2, '0')}:${String(absolute % 60).padStart(2, '0')}`;
      return zone ? `${zone}（${formatted}）` : formatted;
    } catch {
      return '';
    }
  }

  function windowSpan(startValue, endValue) {
    const { T } = NS;
    const minutes = value => {
      const [h, m] = String(value || '').split(':').map(Number);
      return Number.isFinite(h) && Number.isFinite(m) ? h * 60 + m : null;
    };
    const start = minutes(startValue), end = minutes(endValue);
    if (start == null || end == null || start === end) {
      return { text: T('cognition.settings_window_duration_unknown', '时长待核对'), overnight: false, valid: false };
    }
    const overnight = end < start;
    const span = overnight ? 1440 - start + end : end - start;
    const hours = Math.floor(span / 60), rest = span % 60;
    return {
      text: rest
        ? T('cognition.settings_window_duration_minutes', '{hours} 小时 {minutes} 分钟', { hours: String(hours), minutes: String(rest) })
        : T('cognition.settings_window_duration_hours', '{hours} 小时', { hours: String(hours) }),
      overnight,
      valid: true,
    };
  }

  function dayLabel(date) {
    const { T } = NS;
    const sameDay = (a, b) => a.getFullYear() === b.getFullYear() && a.getMonth() === b.getMonth() && a.getDate() === b.getDate();
    const now = new Date();
    if (sameDay(date, now)) return T('cognition.settings_window_day_today', '今天');
    if (sameDay(date, new Date(now.getTime() + 86400000))) return T('cognition.settings_window_day_tomorrow', '明天');
    return T('cognition.settings_window_day_dated', '{month} 月 {day} 日', { month: String(date.getMonth() + 1), day: String(date.getDate()) });
  }

  function nextRunParts(windowState) {
    const { T } = NS;
    if (windowState?.withinWindow) return { label: T('cognition.nightly_window_due', '本次窗口内，可立即运行。'), time: '' };
    const date = windowState?.nextRunAt ? new Date(windowState.nextRunAt) : null;
    if (!date || Number.isNaN(date.getTime())) return { label: T('cognition.settings_window_next_unknown', '下次运行时间待核对。'), time: '' };
    return { label: dayLabel(date), time: `${String(date.getHours()).padStart(2, '0')}:${String(date.getMinutes()).padStart(2, '0')}` };
  }

  function nextRunText(parts) {
    return parts.time ? `${parts.label} ${parts.time}` : parts.label;
  }

  function nextRunValue(windowState) {
    const { T } = NS;
    const parts = nextRunParts(windowState);
    if (parts.time) return `${parts.label} ${parts.time}`;
    if (windowState?.withinWindow) return parts.label;
    return T('cognition.settings_window_next_unknown_short', '待核对');
  }

  function previewNextText(startValue) {
    const { T } = NS;
    const [h, m] = String(startValue || '').split(':').map(Number);
    if (!Number.isFinite(h) || !Number.isFinite(m)) return T('cognition.settings_window_next_unknown', '下次运行时间待核对。');
    const now = new Date();
    const target = new Date(now);
    target.setHours(h, m, 0, 0);
    if (target <= now) target.setDate(target.getDate() + 1);
    return `${dayLabel(target)} ${String(target.getHours()).padStart(2, '0')}:${String(target.getMinutes()).padStart(2, '0')}`;
  }

  function windowControls() {
    const { T, esc } = NS;
    const state = nightlyState();
    const settings = state.settings;
    const windowState = state.window;
    const known = state.known;
    const disabled = windowSaving || !known;
    const start = windowDraft?.start ?? settings.nightlyStart ?? (known ? '02:00' : '');
    const end = windowDraft?.end ?? settings.nightlyEnd ?? (known ? '06:00' : '');
    const span = windowSpan(start, end);
    const next = known ? nextRunValue(windowState) : T('cognition.settings_window_next_unknown_short', '待核对');
    const field = (labelKey, fallback, name, value) => `<label class="ca-run-field"><span>${esc(T(labelKey, fallback))}</span>${window.uiInput({
      id: `ca-window-${name}`, type: 'time', value, disabled, invalid: windowInvalid,
      ...(windowError ? { describedBy: 'ca-window-error' } : {}),
      attrs: { 'data-window-field': name, 'aria-label': T(labelKey, fallback) },
    })}</label>`;
    return `<section class="ca-run-panel" data-settings-window>
      <div class="ca-run-panel-head"><div class="ca-run-panel-title"><span class="ca-run-panel-icon" aria-hidden="true">${window.uiIconHtml('clock')}</span><h4>${esc(T('cognition.settings_window_title', '每日运行窗口'))}</h4></div>${known ? '' : `<p class="ca-run-panel-meta">${esc(T('cognition.settings_policy_unknown', '状态未知'))}</p>`}</div>
      <div class="ca-run-lines">
        <div class="ca-run-line">
          <div class="ca-run-fields">${field('cognition.settings_window_start', '开始时间', 'start', start)}<span class="ca-run-to">${esc(T('cognition.settings_window_to', '至'))}</span>${field('cognition.settings_window_end', '结束时间', 'end', end)}</div>
          <p class="ca-run-read">${esc(T('cognition.settings_window_duration_label', '共'))} <span data-window-duration>${esc(span.text)}</span><span class="ca-run-sep">·</span><span data-window-wrap>${esc(span.overnight ? T('cognition.settings_window_overnight', '跨夜到次日') : T('cognition.settings_window_same_day', '不跨夜'))}</span></p>
          <p class="ca-run-note" title="${esc(timezoneLabel())}">${esc(`${T('cognition.settings_window_cadence', '每天运行一次')} · ${T('cognition.settings_window_timezone_follow', '时区跟随系统')}`)}</p>
        </div>
        <div class="ca-run-line">
          <p class="ca-run-read">${esc(T('cognition.settings_window_next_label', '下次运行'))} <b data-window-next>${esc(next)}</b></p>
          <p class="ca-run-note">${esc(T('cognition.nightly_window_rule', '应用需保持运行；关闭自动运行后仍可手动运行。修改从下一轮生效。'))}</p>
          <div class="ca-run-acts">${window.uiButton({
            label: T('cognition.settings_window_reset', '恢复默认'), role: 'ghost', className: 'ca-link-btn', disabled,
            attrs: { 'data-act': 'nightly-window-reset' },
          })}${window.uiButton({
            label: windowSaving ? T('cognition.settings_window_saving', '保存中…') : T('cognition.settings_window_save', '保存'),
            role: 'primary', size: 'sm', disabled, attrs: { 'data-act': 'nightly-window-save' },
          })}</div>
        </div>
      </div>
      <p class="note ca-run-error" id="ca-window-error" role="alert" data-window-error ${windowError ? '' : 'hidden'}>${esc(windowError)}</p>
    </section>`;
  }

  function runSettingsCard(options) {
    const { T } = NS;
    return settingCard({
      title: T('cognition.settings_run_section_title', '运行设置'),
      hint: T('cognition.settings_run_section_hint', '决定什么时候运行，以及按什么顺序尝试模型。'),
      id: options?.id,
      bodyHtml: `<div class="ca-run-panels">${windowControls()}${modelControls()}</div>`,
    });
  }

  async function saveWindow(startValue, endValue, successMessage) {
    const { T } = NS;
    const start = String(startValue || '').trim();
    const end = String(endValue || '').trim();
    const timePattern = /^(?:[01]\d|2[0-3]):[0-5]\d$/;
    if (!timePattern.test(start) || !timePattern.test(end)) {
      windowInvalid = true;
      windowError = T('cognition.settings_window_invalid', '请填写 HH:mm 格式的时间。');
      NS.notify();
      return;
    }
    if (start === end) {
      windowInvalid = true;
      windowError = T('cognition.settings_window_same', '开始和结束时间不能相同，请调整其中一个。');
      NS.notify();
      return;
    }
    windowSaving = true;
    windowError = '';
    windowInvalid = false;
    NS.notify();
    try {
      await NS.actions.updateNightlySettings({ nightlyStart: start, nightlyEnd: end }, { silent: true });
      windowDraft = null;
      NS.toast(successMessage || T('cognition.settings_window_saved', '已保存，下一轮生效。'), 'success');
    } catch {
      windowError = T('cognition.settings_window_save_failed', '未能保存时间，请重试。');
    } finally {
      windowSaving = false;
      NS.notify();
    }
  }

  async function windowAction(action, el, root) {
    if (windowSaving || !nightlyState().known) return;
    const container = el?.closest?.('[data-settings-window]') || root?.querySelector?.('[data-settings-window]') || (typeof document !== 'undefined' ? document : null);
    const read = name => container?.querySelector?.(`[data-window-field="${name}"]`)?.value
      ?? root?.querySelector?.(`[data-window-field="${name}"]`)?.value
      ?? windowDraft?.[name];
    if (action === 'nightly-window-reset') {
      await saveWindow('02:00', '06:00', NS.T('cognition.settings_window_reset_done', '已恢复默认，下一轮生效。'));
      return;
    }
    if (action === 'nightly-window-save') {
      windowDraft = { start: String(read('start') ?? ''), end: String(read('end') ?? '') };
      await saveWindow(windowDraft.start, windowDraft.end);
    }
  }

  function windowInput(event) {
    const field = String(event?.target?.dataset?.windowField || '');
    if (field !== 'start' && field !== 'end') return;
    const { T } = NS;
    windowDraft = { ...(windowDraft || {}), [field]: String(event.target.value || '') };
    windowError = '';
    windowInvalid = false;
    const group = event.target.closest?.('[data-settings-window]');
    group?.querySelectorAll?.('[data-window-field]')?.forEach(input => { input.removeAttribute('aria-invalid'); input.removeAttribute('aria-describedby'); });
    const node = group?.querySelector?.('[data-window-error]');
    if (node) { node.textContent = ''; node.hidden = true; }
    const start = group?.querySelector?.('[data-window-field="start"]')?.value ?? windowDraft.start;
    const end = group?.querySelector?.('[data-window-field="end"]')?.value ?? windowDraft.end;
    const span = windowSpan(start, end);
    const duration = group?.querySelector?.('[data-window-duration]');
    if (duration) duration.textContent = span.text;
    const wrap = group?.querySelector?.('[data-window-wrap]');
    if (wrap) wrap.textContent = span.overnight ? T('cognition.settings_window_overnight', '跨夜到次日') : T('cognition.settings_window_same_day', '不跨夜');
    const next = group?.querySelector?.('[data-window-next]');
    if (next) next.textContent = previewNextText(start);
  }

  NS.assetSettings = { loadModels, modelControls, modelAction,
    modelDragStart, modelDragOver, modelDrop, clearModelDrag, modelSortKeydown,
    settingCard, runSettingsCard,
    windowControls, windowAction, windowInput, nextRunParts, nextRunText, nextRunValue,
    nightlyState, getRunFilter, setRunFilter, getSelectedRunId, setSelectedRunId };
})();
