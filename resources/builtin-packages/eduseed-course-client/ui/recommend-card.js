// EduSeed 智教助手 —— 能力推荐卡片（CogSeed 插件 UI：只渲染与确认，不计算、不写库）
//
// 数据来源：URL query `payload`（云端 GET /api/v1/challenges/recommendations 的 data 原样）。
// 动作：点「领取并下载」→ postMessage 给对话，由智能体执行 claim-challenge；
//       「换一批」/「看全部挑战」也只发消息，不在页面内直接调接口。
(function () {
  'use strict';

  var body = document.getElementById('r-body');
  var titleEl = document.getElementById('r-title');
  var subEl = document.getElementById('r-sub');
  var refreshBtn = document.getElementById('r-refresh');
  var viewAllBtn = document.getElementById('r-view-all');

  var FAMILY_LABELS = {
    F1: '问题定义', F2: 'AI 协作', F3: '工程交付',
    F4: '探索研究', F5: '表达传播', F6: '复盘迁移'
  };

  // 领取状态持久化：卡片是一次性 artifact，动作发回对话后本 iframe 会被
  // 重新挂载；只改当前 DOM 会在重渲染后丢失。这里按 student_id 隔离存
  // localStorage，避免同一台机器多个账号串“已领取”状态。
  var CLAIM_STATE_PREFIX = 'eduseed.claimed.v1:';
  var BUSY_TIMEOUT_MS = 120000;

  function claimStateKey(payload) {
    var owner = payload && (payload.student_id || payload.studentId);
    return CLAIM_STATE_PREFIX + String(owner || 'anonymous');
  }

  function readClaimed(payload) {
    try {
      var raw = window.localStorage.getItem(claimStateKey(payload));
      var map = raw ? JSON.parse(raw) : null;
      return map && typeof map === 'object' ? map : {};
    } catch (e) {
      return {};
    }
  }

  function writeClaimed(payload, map) {
    try {
      var ids = Object.keys(map || {});
      // 只保留最近 200 条，避免长期使用后本地状态无限增长。
      if (ids.length > 200) {
        ids.sort(function (a, b) { return (map[b].at || 0) - (map[a].at || 0); });
        var trimmed = {};
        ids.slice(0, 200).forEach(function (id) { trimmed[id] = map[id]; });
        map = trimmed;
      }
      window.localStorage.setItem(claimStateKey(payload), JSON.stringify(map));
    } catch (e) {}
  }

  function markClaimed(payload, item) {
    var map = readClaimed(payload);
    map[String(item.challengeId)] = {
      title: item.title || '',
      at: Date.now()
    };
    writeClaimed(payload, map);
    return map;
  }

  /** 无学习证据时平台只能按课程顺序返回同一批，刷新没有意义。 */
  function canRefresh(payload) {
    if (!payload) return false;
    if (payload.mode && payload.mode !== 'starting') return true;
    var basis = payload.basis || {};
    return Number(basis.attempts) > 0 || Number(basis.evidence) > 0 || Number(basis.confidence) > 0;
  }

  function esc(s) {
    return String(s == null ? '' : s)
      .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
  }

  function parsePayload() {
    var q = new URLSearchParams(location.search);
    var raw = q.get('payload');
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

  function familyText(list) {
    return (list || []).map(function (f) { return FAMILY_LABELS[f] || f; }).join('、');
  }

  function render() {
    var payload = parsePayload();
    // 兼容两种上游形状：平台 raw data 的 items；插件 runtime 包装后的 recommendations。
    if (payload && !Array.isArray(payload.items) && Array.isArray(payload.recommendations)) {
      payload = Object.assign({}, payload, { items: payload.recommendations });
    }
    if (!payload || !Array.isArray(payload.items)) {
      body.innerHTML = '<div class="ed-error-box">缺少推荐数据（payload.items / payload.recommendations）</div>';
      return;
    }
    // 产品口径固定 3 条：即使旧 payload / 模型传了 5 条，卡片也只展示前 3 条。
    if (payload.items.length > 3) {
      payload = Object.assign({}, payload, { items: payload.items.slice(0, 3) });
    }
    var mode = payload.mode || '';
    var modeText = mode === 'starting'
      ? '数据不足，先做这几关打底（推荐会随学习变准）'
      : mode === 'partial'
        ? '基于你已提交的部分挑战给出建议'
        : '基于你当前 6 族能力画像排序';
    titleEl.textContent = mode === 'starting' ? '起步建议' : '为你推荐';

    var claimedMap = readClaimed(payload);
    var hasClaimed = false;

    // 无学习证据时「换一批」只是重复请求同一批 course_order，禁用并说明原因。
    var refreshable = canRefresh(payload);
    refreshBtn.disabled = !refreshable;
    refreshBtn.textContent = refreshable ? '换一批' : '暂无更多推荐';
    refreshBtn.setAttribute('aria-disabled', refreshable ? 'false' : 'true');
    refreshBtn.title = refreshable ? '' : '还没有提交记录，先完成/提交一关，推荐才有新变化';

    if (!payload.items.length) {
      body.innerHTML = '<div class="ed-loading">暂时没有可推荐的挑战，点「看全部挑战」。</div>';
      return;
    }

    body.innerHTML = payload.items.map(function (item, idx) {
      var reasons = (item.reasons || []).map(function (r) {
        return '<li>' + esc(r.text || r.kind || '') + '</li>';
      }).join('');
      var proficiency = item.currentProficiency == null ? '数据不足' : ('当前 ' + item.currentProficiency + '%');
      var claimed = !!(claimedMap[String(item.challengeId)] && claimedMap[String(item.challengeId)].at);
      if (claimed) hasClaimed = true;
      return '' +
        '<div class="ed-confirm-rows" style="margin-bottom:12px">' +
        '  <div class="ed-confirm-op"><span class="ed-chip">推荐 ' + (idx + 1) + '</span>' +
        '    <strong style="margin-left:8px">' + esc(item.title) + '</strong></div>' +
        '  <div class="ed-kv"><span class="ed-kv-label">目标能力</span><span>' + esc(familyText(item.targetFamilies)) + '</span></div>' +
        '  <div class="ed-kv"><span class="ed-kv-label">难度 / 预计投入</span><span>' + esc(item.difficulty || '-') + ' · ' + esc(item.estimatedHours || '-') + ' 小时</span></div>' +
        '  <div class="ed-kv"><span class="ed-kv-label">截止</span><span>' + esc(item.deadline || '未设置') + '</span></div>' +
        '  <div class="ed-kv"><span class="ed-kv-label">你的水平</span><span>' + esc(proficiency) + '</span></div>' +
        (reasons ? '  <div class="ed-kv"><span class="ed-kv-label">为什么推你</span><ul style="margin:0;padding-left:18px">' + reasons + '</ul></div>' : '') +
        (item.evidence && item.evidence.missing && item.evidence.missing.length
          ? '  <div class="ed-kv"><span class="ed-kv-label">证据提示</span><span>缺 ' + esc(item.evidence.missing.join('、')) + '（只影响画像可信度，不做检测）</span></div>'
          : '') +
        '  <div style="margin-top:8px"><button class="ed-btn ed-btn-primary" type="button" data-claim="' + idx + '"' +
        (claimed ? ' disabled aria-disabled="true"' : '') + '>' + (claimed ? '已领取' : '领取并下载') + '</button></div>' +
        '</div>';
    }).join('');

    subEl.textContent = hasClaimed
      ? modeText + ' · 已领取的挑战会保持标记，可直接去工作区继续'
      : modeText + ' · 点「领取并下载」才会写入平台';

    Array.prototype.forEach.call(document.querySelectorAll('[data-claim]'), function (btn) {
      btn.addEventListener('click', function () {
        var idx = Number(btn.getAttribute('data-claim'));
        var item = payload.items[idx];
        if (!item) return;
        // 先持久化再发动作：iframe 重挂载后仍能显示“已领取”。
        markClaimed(payload, item);
        post({
          type: 'confirm',
          op: 'claim-challenge',
          payload: {
            challengeId: item.challengeId,
            challengeTitle: item.title,
            source: 'recommendation',
            recommendationRank: idx + 1
          }
        });
        Array.prototype.forEach.call(document.querySelectorAll('[data-claim="' + idx + '"]'), function (el) {
          el.disabled = true;
          el.textContent = '已领取，正在下载资料包…';
        });
      });
    });
  }

  function markBusy(btn, label) {
    if (!btn) return;
    btn.disabled = true;
    var old = btn.textContent;
    btn.textContent = label;
    // 兜底：实际刷新可能 30s+，这里不能比请求先超时，否则用户会重复点。
    setTimeout(function () {
      try { if (btn.isConnected && !btn.dataset.locked) { btn.disabled = false; btn.textContent = old; } } catch (e) {}
    }, BUSY_TIMEOUT_MS);
  }

  refreshBtn.addEventListener('click', function () {
    if (refreshBtn.disabled) return;
    markBusy(refreshBtn, '正在换一批…');
    post({ type: 'action', action: 'refresh-recommendation' });
  });
  // 2026-11-11：看全部是“动作”，不是“取消”。过去发 type:'cancel' 会被提示词当成
  // plugin-cancel（停止当前动作），语义冲突；统一走 action → plugin-action。
  viewAllBtn.addEventListener('click', function () {
    markBusy(viewAllBtn, '正在打开…');
    post({ type: 'action', action: 'view-all-challenges' });
  });

  window.addEventListener('load', resize);
  if (typeof ResizeObserver !== 'undefined') {
    try { new ResizeObserver(resize).observe(document.documentElement); } catch (e) {}
  }
  render();
})();
