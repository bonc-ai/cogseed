// EduSeed 智教助手 —— 挑战草稿卡（CogSeed 插件 UI：只渲染与确认，不计算、不写库）
// 数据：URL query payload = { draft, quality, degraded, degraded_reason, feature_mode }
// 动作：确认发布 → postMessage 给智能体执行 publish-from-draft；去修改/取消只发消息。
(function () {
  'use strict';
  var body = document.getElementById('d-body');
  var titleEl = document.getElementById('d-title');
  var subEl = document.getElementById('d-sub');
  var publishBtn = document.getElementById('d-publish');
  var editBtn = document.getElementById('d-edit');
  var cancelBtn = document.getElementById('d-cancel');

  function esc(s) {
    return String(s == null ? '' : s)
      .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
  }
  function parsePayload() {
    var raw = new URLSearchParams(location.search).get('payload');
    if (!raw) return null;
    try { return JSON.parse(raw); } catch (e) { return null; }
  }
  function post(message) {
    try { parent.postMessage(Object.assign({ __cogseedPlugin: true }, message), '*'); } catch (e) {}
  }
  function resize() {
    try {
      var h = Math.max(document.documentElement.scrollHeight, document.body ? document.body.scrollHeight : 0);
      if (h > 0) post({ type: 'resize', height: h });
    } catch (e) {}
  }
  function list(items, cls) {
    return (items || []).map(function (item) {
      var text = item && typeof item === 'object' ? (item.message || item.rule || JSON.stringify(item)) : String(item);
      return '<li class="' + cls + '">' + esc(text) + '</li>';
    }).join('');
  }

  function render() {
    var payload = parsePayload();
    if (!payload || !payload.draft) { body.innerHTML = '<div class="ed-error-box">缺少草稿数据（payload.draft）</div>'; return; }
    var draft = payload.draft;
    var quality = payload.quality || {};
    var blocking = quality.blocking || [];
    var warnings = quality.warnings || [];
    titleEl.textContent = draft.title || '挑战草稿';
    subEl.textContent = '质量分 ' + (quality.score == null ? '-' : quality.score) + ' / 100 · ' +
      (payload.degraded ? '已降级模板草稿' : '结构化草稿') +
      (draft.rubricDimensions ? ' · 评分维度 ' + draft.rubricDimensions.length + ' 个' : '');
    var rows = [
      ['标题', draft.title], ['截止', draft.deadline], ['难度', draft.difficulty],
      ['交付物', draft.deliverables], ['必需交付物', draft.requiredDeliverables],
      ['目标', draft.objective]
    ].map(function (pair) {
      return '<div class="ed-kv"><span class="ed-kv-label">' + esc(pair[0]) + '</span><span>' + esc(pair[1] || '-') + '</span></div>';
    }).join('');
    body.innerHTML = rows +
      (blocking.length ? '<div class="ed-error-box" style="margin-top:8px">阻断项（修正后才能发布）：<ul>' + list(blocking, '') + '</ul></div>' : '') +
      (warnings.length ? '<div class="ed-confirm-rows" style="margin-top:8px">提示（不阻断）：<ul>' + list(warnings, '') + '</ul></div>' : '') +
      (payload.degraded && payload.degraded_reason ? '<div class="ed-error-box">' + esc(payload.degraded_reason) + '</div>' : '');
    if (blocking.length) {
      publishBtn.disabled = true;
      publishBtn.textContent = '存在阻断项，暂不可发布';
    }
  }

  publishBtn.addEventListener('click', function () {
    var payload = parsePayload();
    if (!payload || !payload.draft) return;
    post({ type: 'confirm', op: 'publish-from-draft', payload: payload.draft });
    publishBtn.disabled = true;
    publishBtn.textContent = '已确认，等待智能体发布…';
  });
  editBtn.addEventListener('click', function () { post({ type: 'cancel', op: 'draft-edit' }); });
  cancelBtn.addEventListener('click', function () { post({ type: 'cancel', op: 'draft-cancel' }); });

  window.addEventListener('load', resize);
  if (typeof ResizeObserver !== 'undefined') { try { new ResizeObserver(resize).observe(document.documentElement); } catch (e) {} }
  render();
})();
