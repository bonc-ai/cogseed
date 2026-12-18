/* ============================================================================
 * 认知资产 · 引导层（cognition-assets/app.js）
 *
 * 唯一职责：把 core + views 接到真实 DOM 上。
 *  - 挂载：渲染进 #panel-recall > #ca-root；
 *  - 事件：全面板一个委托层（data-act / data-go），新交互只登记一处；
 *  - 生命周期：面板首次激活时拉数据；概览页按需拉认知树。
 * ========================================================================== */
(function () {
  'use strict';

  const NS = window.CogAssets;
  if (!NS) return;
  const { store: S, router, actions: A, T } = NS;

  let booted = false;
  const currentRun = () => S.route.name === 'activity' && S.route.activityRunId
    ? { activityRunId: S.route.activityRunId } : {};

  const skillCandidateFilter = (skill) => skill
    && skill.source === 'custom'
    && skill.cognitionOwned !== true
    && skill.category !== 'external'
    && !skill.ownerAgent;

  /** 认知技能页一次取齐四块：归属、技能列表、演进、使用。
   *  演进与使用是次要数据，失败时降级为空，不阻塞归属列表。 */
  async function loadSkillHomeState() {
    const [homeResponse, listResponse, evolutionResponse, usageResponse] = await Promise.all([
      window.cogseed.invoke('cognition.twoHomes.read', { home: 'skill' }).catch((error) => ({ error })),
      window.cogseed.invoke('skills.list').catch(() => ({ skills: [] })),
      window.cogseed.invoke('skills.evolution.list', {}).catch(() => ({ proposals: [] })),
      window.cogseed.invoke('cognition.skillUsage', {}).catch(() => ({ report: null })),
    ]);
    if (homeResponse?.error) {
      S.skillHome = { loaded: true, loading: false, items: [], error: String(homeResponse.error?.message || homeResponse.error) };
    } else {
      const payload = homeResponse && homeResponse.ok && homeResponse.result ? homeResponse.result : homeResponse;
      S.skillHome = { ...(payload || {}), loaded: true, loading: false };
    }
    const all = Array.isArray(listResponse?.skills) ? listResponse.skills : [];
    S.skillCandidates = { items: all.filter(skillCandidateFilter), loaded: true, loading: false };
    S.skillEvolution = {
      items: Array.isArray(evolutionResponse?.proposals) ? evolutionResponse.proposals : [],
      loaded: true, loading: false,
    };
    S.skillUsage = { report: usageResponse?.report || null, loaded: true, loading: false };
  }

  /** 写操作集合：点击后按钮进入 pending（禁用+变淡），完成或重画后还原。 */
  const WRITE_ACTIONS = new Set([
    'refresh', 'cand-adopt-with-form', 'cand-decide', 'formation-recheck',

    'source-action',
    // 治理待办就地处断：全部经 cognition.inbox.resolve，由 core.actions 转发，
    // 不在渲染层写数据。



    'nightly-toggle', 'nightly-run-now', 'nightly-run-stop', 'nightly-model-remove', 'nightly-model-up', 'nightly-model-down', 'nightly-model-reset', 'nightly-window-save', 'nightly-window-reset',
    // 认知技能归属：只改标记与本体指针，不新建技能存储。
    'skill-cognition-mark', 'skill-evolution-rollback', 'skill-evolution-confirm', 'skill-evolution-promote',

    // 「记一条」保存：走 recall.candidates.save 产生候选。
  ]);

  /* ────────────────────────── 事件委托 ────────────────────────── */

  function readCandidateForm(anchorEl) {
    // 就近读取：从被点的按钮
    // 向上找最近的表单卡；无锚点时退回全局第一张（兼容旧调用）。
    const card = anchorEl && anchorEl.closest
      ? anchorEl.closest('.ca-candidate-detail') || anchorEl.closest('.ca-activity-detail')?.querySelector('.ca-candidate-detail')
      : document.querySelector('.ca-candidate-detail');
    if (!card) return null;
    // 只读候选（无任何表单控件）时返回 null：调用方按「未携带编辑」处理，
    // 防止一次「保存并使用」用空串覆盖已有内容。
    if (!card.querySelector('[data-f]')) return null;
    const value = (name) => {
      const el = card.querySelector(`[data-f="${name}"]`);
      return el ? String(el.value || '') : '';
    };
    return {
      suggestedType: String(card.dataset.candType || ''),
      suggestedScope: value('scope'),
      summary: value('summary'),
      judgment: value('judgment'),
      ...(card.querySelector('[data-f="contentCategory"]') ? { contentCategory: value('contentCategory') } : {}),
      ...(card.querySelector('[data-f="value"]') ? { value: value('value') } : {}),
      ...(card.querySelector('[data-f="uncertainty"]') ? { uncertainty: value('uncertainty') } : {}),
      ...(card.querySelector('[data-f="applicable"]') ? { applicableWhen: value('applicable').split(/\r?\n/).map(v => v.trim()).filter(Boolean) } : {}),
      ...(card.querySelector('[data-f="forbidden"]') ? { forbiddenWhen: value('forbidden').split(/\r?\n/).map(v => v.trim()).filter(Boolean) } : {}),
    };
  }

  // 侧栏页签（specs/008-shell-rail-layout）：页签导航迁出 #ca-root，root 上的
  // 委托够不到，这里在侧栏宿主上单独挂点击 / 键盘激活 / 方向键漫游。
  function bindSidebarTabs(host) {
    if (!host || typeof host.addEventListener !== 'function') return;
    host.addEventListener('click', (event) => {
      const tab = event.target.closest && event.target.closest('.ca-tab[data-act="tab"]');
      if (!tab || tab.getAttribute('aria-disabled') === 'true') return;
      router.go({ name: tab.dataset.id || '' });
    });
    host.addEventListener('keydown', (event) => {
      const tab = event.target.closest && event.target.closest('.ca-tab');
      if (!tab || tab.getAttribute('aria-disabled') === 'true') return;
      if (event.key === 'Enter' || event.key === ' ') {
        event.preventDefault();
        tab.click();
        return;
      }
      if (!['ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) return;
      const items = Array.from(host.querySelectorAll('.ca-tab'));
      const idx = items.indexOf(tab);
      if (idx < 0) return;
      event.preventDefault();
      const step = event.key === 'ArrowDown' || event.key === 'ArrowRight' ? 1 : -1;
      const next = event.key === 'Home' ? 0
        : event.key === 'End' ? items.length - 1
          : (idx + step + items.length) % items.length;
      if (items[next] && typeof items[next].focus === 'function') items[next].focus();
    });
  }

  function bindEvents(root) {
    const fetchSkillHomeState = async () => {
      await loadSkillHomeState();
      NS.render();
    };
    const reloadSkillHomeState = async () => {
      S.skillHome = { ...(S.skillHome || {}), loaded: false, loading: true };
      S.skillCandidates = { ...(S.skillCandidates || {}), loaded: false, loading: true };
      S.skillEvolution = { ...(S.skillEvolution || {}), loaded: false, loading: true };
      S.skillUsage = { ...(S.skillUsage || {}), loaded: false, loading: true };
      NS.render();
      await fetchSkillHomeState();
    };
    // 技能详情在窄屏从右侧栏变成抽屉；跨过断点时重画一次。媒体查询状态
    // 可能在 change 回调之后才更新，延后一拍再读。
    if (typeof window.matchMedia === 'function') {
      const skillMedia = window.matchMedia('(max-width: 1100px), (max-height: 500px)');
      skillMedia.addEventListener?.('change', () => {
        if (S.route.name !== 'skill') return;
        setTimeout(() => { if (S.route.name === 'skill') NS.render(); }, 60);
      });
    }
    // 技能库是懒加载特性：从认知技能页跳过去前先确保 skills.js 已装载。
    const openSkillLibrary = (skillId) => {
      if (!skillId) return;
      if (typeof window.openSkillLibraryById === 'function') {
        window.openSkillLibraryById(skillId);
        return;
      }
      if (typeof window.loadRendererFeature !== 'function') return;
      void window.loadRendererFeature('skills').then(() => {
        if (typeof window.openSkillLibraryById === 'function') window.openSkillLibraryById(skillId);
      });
    };
    const openCognitionSkillCreate = () => {
      const showCreate = () => {
        // 创建弹窗属于连接页的 DOM；先切到技能库，否则弹窗挂在隐藏容器里。
        if (typeof setView === 'function') setView('skills');
        if (typeof window.openSkillModalForCognition === 'function') window.openSkillModalForCognition();
        else if (typeof window.openSkillModal === 'function') window.openSkillModal();
      };
      if (typeof window.openSkillModalForCognition === 'function' || typeof window.openSkillModal === 'function') {
        showCreate();
        return;
      }
      if (typeof window.loadRendererFeature !== 'function') return;
      void window.loadRendererFeature('skills').then(showCreate);
    };
    root.addEventListener('click', async (event) => {
      const openMore = root.querySelector && root.querySelector('.ca-more-wrap [data-asset-more]');
      if (openMore && !openMore.hidden && !event.target.closest('.ca-more-wrap')) {
        openMore.hidden = true;
        const trigger = openMore.closest('.ca-more-wrap')?.querySelector('[data-act="toggle-asset-more"]');
        if (trigger) { trigger.classList.remove('is-open'); trigger.setAttribute('aria-expanded', 'false'); }
      }
      const assetRow = event.target.closest('[data-go-asset]');
      if (assetRow) {
        if (S.route.name === 'activity' && NS.activityController && !(await NS.activityController.guardNavigation())) return;
        router.go({ name: 'ontology', objectId: assetRow.dataset.goAsset });
        return;
      }
      const el = event.target.closest('[data-act]');
      if (!el || el.getAttribute('aria-disabled') === 'true') return;
      const act = el.dataset.act;
      if (act === 'activity-history') event.preventDefault();
      const id = el.dataset.id || '';
      if (NS.activityController && await NS.activityController.handleClick(el)) return;
      if (S.route.name === 'activity' && NS.activityController
        && ['tab', 'go-back', 'go-review', 'go-organize-settings', 'open-asset', 'go-inbox-asset', 'open-conversation', 'open-review-source', 'open-cleanup', 'open-cleanup-report', 'open-candidate', 'cand-decide'].includes(act)
        && !(await NS.activityController.guardNavigation())) return;
      const isWrite = WRITE_ACTIONS.has(act);
      if (isWrite) {
        el.classList.add('is-pending');
        el.setAttribute('disabled', 'disabled');
        el.setAttribute('aria-busy', 'true');
      }
      try {
        switch (act) {
          case 'go-back': {
            // 「返回」回到上一个界面：页面级导航一律压栈，栈里有来路就直接
            // router.back()——从系统活动点「看报告」进报告页，返回就回系统
            // 活动。栈空（深链进入/整页刷新丢栈）时按详情类型归位到对应主
            // 页面兜底（资产详情保留分类筛选）。
            if (Array.isArray(S.backStack) && S.backStack.length) {
              router.back();
              break;
            }
            const name = S.route.candidateId ? 'review'
              : (S.route.captureId || S.route.name === 'activity' || S.route.name === 'settings') ? 'activity'
                : 'overview';
            const category = name === 'overview' ? String(S.route.category || '') : '';
            router.go({ name, category });
            break;
          }
          case 'toggle-asset-more': {
            const wrap = el.closest('.ca-more-wrap');
            const menu = wrap ? wrap.querySelector('[data-asset-more]') : null;
            if (menu) {
              menu.hidden = !menu.hidden;
              el.classList.toggle('is-open', !menu.hidden);
              el.setAttribute('aria-expanded', menu.hidden ? 'false' : 'true');
            }
            break;
          }
          case 'refresh':
            await NS.reload();
            break;
          // 旧个人本体候选先转入 Recall 共同审核；不再直写 USER.md / MEMORY.md。
          case 'tab': router.go({ name: id }); break;
          case 'open-skill': router.go({ name: 'skill', skillId: id }); break;
          case 'close-skill': router.go({ name: 'skill', skillId: '' }); break;
          case 'skill-cognition-mark': {
            if (!id) break;
            const response = await window.cogseed.invoke('cognition.skills.mark', { skillId: id, source: 'manual' });
            if (!response || response.ok !== true) throw new Error(T('cognition.skill_mark_failed', '纳入认知技能失败'));
            NS.toast(T('cognition.skill_mark_done', '已纳入认知技能'));
            await reloadSkillHomeState();
            break;
          }
          case 'skill-cognition-manage':
            openSkillLibrary(id);
            break;
          case 'skill-cognition-new':
            openCognitionSkillCreate();
            break;
          case 'skill-evolution-confirm': {
            if (!id || !el.dataset.proposal) break;
            const confirmed = await uiConfirm({
              message: T('cognition.skill_evolution_confirm_message', '确认创建这个技能包？确认后仍需晋升才安装。'),
              okLabel: T('cognition.skill_evolution_confirm', '确认创建'),
              cancelLabel: T('common.cancel', '取消'),
            });
            if (!confirmed) break;
            const response = await window.cogseed.invoke('skills.evolution.confirm', {
              skillId: id, proposalId: el.dataset.proposal, acknowledgedAt: new Date().toISOString(),
            });
            if (!response?.result?.confirmed) {
              throw new Error(T('cognition.skill_evolution_confirm_failed', '确认失败：{reason}', {
                reason: response?.result?.reason || '',
              }));
            }
            NS.toast(T('cognition.skill_evolution_confirmed', '已确认'));
            await reloadSkillHomeState();
            break;
          }
          case 'skill-evolution-promote': {
            if (!id || !el.dataset.proposal) break;
            const confirmed = await uiConfirm({
              message: T('cognition.skill_evolution_promote_message', '把已确认的技能包安装到本机？会生成版本记录。'),
              okLabel: T('cognition.skill_evolution_promote', '晋升'),
              cancelLabel: T('common.cancel', '取消'),
            });
            if (!confirmed) break;
            const response = await window.cogseed.invoke('skills.evolution.promote', {
              skillId: id, proposalId: el.dataset.proposal, acknowledgedAt: new Date().toISOString(),
            });
            if (!response?.result?.promoted) {
              throw new Error(T('cognition.skill_evolution_promote_failed', '晋升失败：{reason}', {
                reason: response?.result?.reason || '',
              }));
            }
            NS.toast(T('cognition.skill_evolution_promoted_toast', '已安装'));
            await reloadSkillHomeState();
            break;
          }
          case 'skill-evolution-rollback': {
            if (!id || !el.dataset.proposal) break;
            const confirmed = await uiConfirm({
              message: T('cognition.skill_rollback_confirm', '退回这个技能到晋升前的版本？这次晋升会被标记为已回退。'),
              okLabel: T('cognition.skill_rollback_ok', '退回'),
              cancelLabel: T('common.cancel', '取消'),
            });
            if (!confirmed) break;
            const response = await window.cogseed.invoke('skills.evolution.rollback', {
              skillId: id, proposalId: el.dataset.proposal,
            });
            if (!response?.ok || !response.rolledBack) {
              throw new Error(T('cognition.skill_rollback_failed', '退回失败：{reason}', {
                reason: response?.reason || '',
              }));
            }
            NS.toast(T('cognition.skill_rollback_done', '已退回上一版'));
            await reloadSkillHomeState();
            break;
          }
          case 'filter-cat': router.go({ name: 'overview', category: id }); break;
          case 'go-review': router.go({ name: 'activity' }); break;
          case 'go-processed': router.go({ name: 'activity', activityView: 'done', activityDone: '1' }); break;
          case 'go-run-review': {
            const runId = id || S.nightly?.lastRun?.runId;
            if (runId) router.go({ name: 'activity', activityRunId: String(runId) });
            break;
          }
          case 'go-configure-model': {
            // configuration_required 的处理出口：模型配置在应用设置页
            // 「设置 → 配置」的模型区。与 model-chip.js / kb-workbench.js 同一条缝：
            // 设置页懒加载，tab 与锚点必须挂在 setView 上，否则落到默认的「数据」tab。
            if (typeof window.setView === 'function') {
              window.setView('settings', undefined, { settingsTab: 'configuration', settingsAnchor: 'models' });
            }
            if (typeof window.activateSettingsTab === 'function') {
              window.activateSettingsTab('configuration', { anchor: 'models' });
            }
            break;
          }
          case 'go-organize-settings': {
            router.go({ name: 'settings' });
            const focusOrganize = () => {
              const node = document.getElementById('ca-settings-organize');
              if (!node) return;
              node.scrollIntoView({ block: 'start' });
              if (typeof node.focus === 'function') node.focus({ preventScroll: true });
            };
            if (typeof window.requestAnimationFrame === 'function') window.requestAnimationFrame(() => window.requestAnimationFrame(focusOrganize));
            else focusOrganize();
            break;
          }
          case 'go-run-settings': case 'go-receipt': {
            const anchorId = act === 'go-run-settings' ? 'ca-settings-run' : 'ca-settings-recent-run';
            const node = document.getElementById(anchorId);
            if (node) {
              node.scrollIntoView({ block: 'start' });
              if (typeof node.focus === 'function') node.focus({ preventScroll: true });
            }
            break;
          }
          case 'nightly-model-add': case 'nightly-model-remove': case 'nightly-model-up':
          case 'nightly-model-down': case 'nightly-model-reset': case 'nightly-model-retry':
            await NS.assetSettings.modelAction(act, el, root);
            break;
          case 'nightly-window-save': case 'nightly-window-reset':
            await NS.assetSettings.windowAction(act, el, root);
            break;
          case 'nightly-run-filter':
            NS.assetSettings.setRunFilter(el.dataset.filter || 'all');
            break;
          case 'nightly-toggle': {
            // 自动运行总开关：只门控定时循环，手动运行不受影响。
            const on = !(S.nightly?.settings && S.nightly.settings.enabled !== false);
            if (on) {
              const ok = await NS.confirmUser(T('cognition.nightly_enable_confirm', '开启自动运行？系统会在每日窗口内查看近期会话、巡检已有本体与认知技能，生成的建议和发现都先进入待确认，会消耗模型额度。'));
              if (!ok) break;
            }
            const previous = S.nightly;
            if (S.nightly) S.nightly = { ...S.nightly, settings: { ...S.nightly.settings, enabled: on } };
            NS.notify();
            try {
              await A.updateNightlySettings({ enabled: on });
            } catch (error) {
              S.nightly = previous;
              NS.notify();
              throw error;
            }
            break;
          }
          case 'nightly-run-stop': await A.stopNightlyRun(); break;
          case 'nightly-run-now': {
            await A.runNightlyNow();
            break;
          }
          case 'open-review-source': {
            const [kind, targetId] = String(el.dataset.evidenceKey || '').split(':');
            const activity = ['candidate', 'asset'].includes(kind) && S.route.name === 'activity';
            const library = kind === 'asset' && S.route.name === 'overview';
            if (!targetId || (!activity && !library)) break;
            const result = await NS.api.call('recall.reviewEvidence.read', kind === 'candidate' ? { candidateId: targetId } : { assetId: targetId });
            const evidence = result.items?.find(item => item.ref?.id === id && item.ref?.kind === el.dataset.sourceKind);
            S.reviewEvidence = S.reviewEvidence || {};
            S.reviewEvidence[el.dataset.evidenceKey] = { loaded: true, items: result.items || [] };
            NS.notify();
            if (evidence?.state !== 'available' || !(evidence.openTarget || evidence.conversationId)) throw new Error(T('cognition.activity_source_changed', '来源内容发生变化，需要重新核对原文。'));
            const target = evidence.openTarget || { conversationId: evidence.conversationId };
            if (target.attachmentName) {
              const file = await window.cogseed.invoke('attachments.absPath', { cid: target.conversationId, name: target.attachmentName });
              if (!file?.ok || typeof openChatFileViewer !== 'function') throw new Error(T('cognition.source_unavailable_label', '来源记录不可用'));
              NS.activityController?.closeForSourcePreview();
              await openChatFileViewer(file.path, target.attachmentName, { cid: target.conversationId });
            } else NS.openConversation(target.conversationId);
            break;
          }
          case 'open-conversation': NS.openConversation(id); break;
          case 'asset-versions-retry': await NS.loadAssetVersions(id, true); break;
          case 'activity-row': { const row = (S.activityRows || []).find(item => item.key === id); if (row) router.go(Object.assign({ name: 'activity', activityView: S.route.activityView || 'attention' }, currentRun(), row.route)); break; }
          case 'activity-page': router.go({ name: 'activity', ...currentRun(), activityView: S.route.activityView, activityQuery: S.route.activityQuery, activityPage: id }, { replace: true }); break;
          case 'open-candidate': router.go({ name: 'activity', ...currentRun(), candidateId: id }); break;
          case 'open-ontology': await NS.openPersonalOntology({ moduleId: el.dataset.moduleId || '', recordId: el.dataset.recordId || '', recordVersion: el.dataset.recordVersion || '' }); break;
          case 'open-asset': router.go({ name: 'ontology', objectId: id }); break;
          case 'open-overview': router.go({ name: 'overview' }); break;
          case 'cand-adopt-with-form': await A.adoptCandidate(id, readCandidateForm(el) || undefined); break;
          case 'cand-decide': await A.decideCandidate(id, el.dataset.action); break;
          case 'go-inbox-asset': router.go({ name: 'ontology', objectId: id }); break;
          case 'open-kstar-episode': {
            // 再点同一 chip 或点「收起」（id 空）即收起；展开时拉详情。
            // 就地展开不动宿主页：保持当前 name 与全部详情上下文（候选/资产/采集/
            // 版本/经验键），只切 kstarEpisodeId——此前 name 硬编码 overview，
            // 在候选详情点复盘 chip 会整页跳走。
            const prev = String(S.route.kstarEpisodeId || '');
            const next = String(el.dataset.id || '');
            const open = next && next !== prev ? next : '';
            router.go({
              name: String(S.route.name || 'overview'),
              assetId: String(S.route.assetId || ''),
              candidateId: String(S.route.candidateId || ''),
              captureId: String(S.route.captureId || ''),
              kstarEpisodeId: open,
            }, { replace: true });
            if (open) void NS.loadKstarEpisode(open);
            break;
          }
          case 'source-action': await A.sourceAction(el.dataset.kind || '', id, el.dataset.action); break;
          default: break;
        }
      } catch (error) {
        // 带错误码的走候选/晋升码表翻译；手动沉淀类错误走 capture 文案；
        // 都不是则透出原始消息（不吞失败）。
        const message = error && error.code && NS.recallErrorText
          ? NS.recallErrorText(error)
          : (NS.captureErrorText ? NS.captureErrorText(error) : String((error && error.message) || error));
        await NS.alertUser(message);
      } finally {
        // reload 重画后原元素已脱离文档，清理无害；未重画时恢复可点。
        if (isWrite) { el.classList.remove('is-pending'); el.removeAttribute('disabled'); el.removeAttribute('aria-busy'); }
      }
    });
    document.addEventListener('keydown', async (event) => {
      if (event.isComposing || event.keyCode === 229) return;
      if (event.key === 'Escape') {
        const more = root.querySelector && root.querySelector('.ca-more-wrap [data-asset-more]');
        if (more && !more.hidden) {
          more.hidden = true;
          const trigger = more.closest('.ca-more-wrap')?.querySelector('[data-act="toggle-asset-more"]');
          if (trigger) { trigger.classList.remove('is-open'); trigger.setAttribute('aria-expanded', 'false'); trigger.focus(); }
          event.preventDefault();
          return;
        }
      }
      const overlay = document.querySelector?.('.ui-modal:not([hidden]), .ca-modal:not([hidden]), .chat-file-viewer.is-open');
      const overlayOpen = !!overlay && (typeof overlay.getClientRects !== 'function' || (!overlay.closest?.('[hidden]') && overlay.getClientRects().length > 0));
      if (event.key === 'Escape' && !event.defaultPrevented && !overlayOpen && S.route.assetId
        && S.route.name === 'overview') router.back();
    });
    root.addEventListener('change', (event) => {
      const overflowTarget = event.target.closest?.('[data-overflow-target-field]');
      if (overflowTarget) {
        NS.assetSettings.selectOverflowTarget(String(overflowTarget.dataset.overflowKey || ''), String(overflowTarget.value || ''));
      }
    });
    // 鼠标进出示一条跟随光标的黑底提示——树上节点密度高，常显标签会糊。
    const treeTip = () => document.getElementById('ca-tree-tip');
    root.addEventListener('mouseover', (event) => {
      const spot = event.target.closest && event.target.closest('.spot[data-title]');
      const tip = treeTip();
      if (!tip) return;
      if (!spot) { tip.classList.remove('show'); return; }
      const sub = spot.dataset.sub || '';
      tip.textContent = spot.dataset.title + (sub ? ` — ${sub}` : '');
      tip.classList.add('show');
    /* 坐标相对树画布；.ca-scroll 有 contain:paint，不能使用 fixed 视口坐标。 */
      const stage = tip.closest('.tree-stage');
      if (!stage) return;
      const stageRect = stage.getBoundingClientRect();
      const rect = tip.getBoundingClientRect();
      tip.style.left = `${Math.min(event.clientX - stageRect.left + 14, stageRect.width - rect.width - 12)}px`;
      tip.style.top = `${Math.max(8, event.clientY - stageRect.top - 40)}px`;
    });
    root.addEventListener('mouseout', (event) => {
      const spot = event.target.closest && event.target.closest('.spot[data-title]');
      if (!spot) return;
      const tip = treeTip();
      if (tip) tip.classList.remove('show');
    });
    // div[role=button] 控件（行、chip 单选、tab、折叠头）不含原生 button 的
    // 键盘激活，Enter/Space 在委托层统一转成 click，保持键盘可达。
    root.addEventListener('input', event => {
      if (event.target?.matches?.('[data-window-field]')) { NS.assetSettings.windowInput(event); return; }
      if (NS.activityController?.handleInput(event)) return;
      if (event.isComposing || event.target?.id !== 'ca-activity-search') return;
      router.go({ name: 'activity', ...currentRun(), activityView: S.route.activityView, activityDone: S.route.activityDone, activityQuery: event.target.value }, { replace: true });
    });
    root.addEventListener('change', event => {
      // 原生下拉的最终选择也写入草稿，覆盖只派发 change 的输入路径。
      if (event.target?.matches?.('.ca-activity-detail select[data-f]')) NS.activityController?.handleInput(event);
      if (event.target?.matches?.('[data-nightly-run-select]')) NS.assetSettings.setSelectedRunId(event.target.value);
    });
    root.addEventListener('dragstart', event => NS.assetSettings.modelDragStart(event, root));
    root.addEventListener('dragover', event => NS.assetSettings.modelDragOver(event, root));
    root.addEventListener('drop', event => { void NS.assetSettings.modelDrop(event, root); });
    root.addEventListener('dragend', () => NS.assetSettings.clearModelDrag(root));
    root.addEventListener('keydown', event => { void NS.assetSettings.modelSortKeydown(event, root); });
    root.addEventListener('keydown', async (event) => {
      if (NS.activityController && await NS.activityController.handleKeydown(event)) return;
      if (event.isComposing || event.keyCode === 229 || (event.key !== 'Enter' && event.key !== ' ')) return;
      const el = event.target.closest && event.target.closest('[data-act][role="button"], [data-go-asset][role="button"], tr[data-act="activity-row"]');
      if (!el || el.getAttribute('aria-disabled') === 'true') return;
      event.preventDefault();
      el.click();
    });
    // tab 行方向键漫游：←/→ 移动焦点，
    // Home/End 跳首尾；tab 是 div[role=button]，无原生方向键语义。
    // 挂 root 委托——bindEvents 先于持久壳首次构建执行，挂 .ca-tabs 会落空。
    root.addEventListener('keydown', (event) => {
      if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) return;
      const tabsNav = event.target.closest && event.target.closest('.ca-tabs');
      if (!tabsNav || !(event.target.closest && event.target.closest('.ca-tab'))) return;
      const items = Array.from(tabsNav.querySelectorAll('.ca-tab:not([aria-disabled="true"])'));
      const idx = items.indexOf(document.activeElement);
      if (idx < 0) return;
      event.preventDefault();
      const next = event.key === 'Home' ? 0
        : event.key === 'End' ? items.length - 1
          : (idx + (event.key === 'ArrowRight' ? 1 : -1) + items.length) % items.length;
      if (items[next] && typeof items[next].focus === 'function') items[next].focus();
    });
  }

  /* ────────────────────────── 生命周期 ────────────────────────── */

  // 整理进度的 4s 轮询已删：captures 写入经
  // recall store 广播 cognition:changed，订阅中枢直接重拉 captures 区块，
  // 状态推进实时到达，不再定时问。

  function panelVisible() {
    const panel = document.getElementById('panel-recall');
    if (!panel) return false;
    return panel.classList.contains('active') && !panel.hidden;
  }

  // 夜间演进状态由 cognition:changed 事件驱动；运行结束（running:true→false）
  // 时汇总提示一次。不做定时轮询。
  let nightlyWasRunning = false;
  let nightlyLastRunId = '';
  function announceNightlyRun(run) {
    const c = run.counts || {};
    const empty = String(run.status || '') === 'completed'
      && !(Number(c.conversations) > 0) && !(Number(c.candidates) > 0) && !(Number(c.failed) > 0);
    if (empty) {
      NS.toast(T('cognition.nightly_done_empty_toast', '夜间整理完成：本轮没有新的会话可检查，也没有形成新建议。'), 'success');
      return;
    }
    NS.toast(T('cognition.nightly_done_toast', '夜间整理完成：查看 {conversations} 场对话，形成 {candidates} 条建议，巡检发现 {findings} 项，{awaiting} 条待确认。', {
      conversations: String(Number(c.conversations) || 0),
      candidates: String(Number(c.candidates) || 0),
      findings: String(Number(c.findings) || 0),
      awaiting: String(Number(c.awaiting) || 0),
    }), Number(c.failed) > 0 ? 'warning' : 'success');
  }
  function syncNightlyState() {
    const running = Boolean(S.nightly?.runtime?.running);
    const lastRun = S.nightly?.lastRun;
    const runId = String(lastRun?.runId || '');
    const manualRunId = String(S.nightlyManualRunId || '');
    // 手动运行按 runId 对账：本次点击的运行进入 lastRun 即回执，不依赖界面
    // 先观察到 running:true（秒级完成的运行会错过那次翻转）。
    const settled = !running && lastRun && (nightlyWasRunning || (manualRunId && runId === manualRunId));
    if (settled && runId !== nightlyLastRunId) {
      nightlyLastRunId = runId;
      announceNightlyRun(lastRun);
    }
    if (manualRunId && !running && runId === manualRunId) S.nightlyManualRunId = '';
    nightlyWasRunning = running;
  }

  async function boot() {
    if (booted) return;
    const root = document.getElementById('ca-root');
    if (!root) return;
    booted = true;
    bindEvents(root);
    bindSidebarTabs(document.getElementById('sidebar-recall-nav'));
    // 焦点保持：内容区整体重绘后键盘焦点会
    // 静默落到 body，键盘用户得重新 Tab 整页。渲染前记录焦点控件的定位特征
    // （DOM id/data-key/data-act/data-go-asset），渲染后按特征找回同一控件；找不到时
    // 回落到当前页第一个可聚焦控件——焦点永不落 body。
    // 一次路由加载会连续 notify 每个区块；合并到一帧只做一次整页重建。
    let scheduledRender = 0;
    NS.onChange(() => {
      if (scheduledRender) return;
      const render = () => {
        scheduledRender = 0;
        const active = document.activeElement;
        const hadActivityDrawer = !!root.querySelector('.ca-activity-detail.is-drawer-open');
        const inScroll = active && active.closest && active.closest('#ca-scroll');
        const signature = inScroll ? {
          domId: active.id || '',
          act: active.dataset ? active.dataset.act || '' : '',
          id: active.dataset ? active.dataset.id || '' : '',
          goAsset: active.dataset ? active.dataset.goAsset || '' : '',
          dataKey: active.dataset ? active.dataset.key || (active.closest('[data-key]') && active.closest('[data-key]').dataset.key) || '' : '',
        } : null;
        NS.render();
        // Rendering resolves the default selection on first entry and filtering.
        if (panelVisible() && S.route.name === 'activity' && !S.route.captureId) {
          const id = S.route.candidateId || S.activityDetailTarget?.candidateId;
          if (id) void NS.loadReviewEvidence('candidate', id);
        }
        const scroll = document.getElementById('ca-scroll');
        if (!scroll) return;
        const drawer = scroll.querySelector('.ca-activity-detail.is-drawer-open');
        const scope = drawer || scroll;
        const focusable = el => !!el && !el.disabled && el.getAttribute('aria-disabled') !== 'true'
          && !el.closest('[hidden], [inert]') && el.getClientRects().length > 0;
        const first = selector => Array.from(scope.querySelectorAll(selector)).find(focusable);
        // A native focused button may blur as soon as a decision disables it,
        // before this render captures its signature. Keep modal focus legal
        // across that await and after the saved action disappears from the DOM.
        if (!signature) {
          if (!panelVisible() || (!drawer && !hadActivityDrawer)) return;
          if (drawer?.contains(document.activeElement)) return;
          const fallback = drawer ? first('[data-act="activity-close"], button:not(:disabled)')
            : first('[data-act="activity-select"][aria-pressed="true"]') || first('[data-act="activity-select"]') || first('button, [role="button"]');
          fallback?.focus({ preventScroll: true });
          return;
        }
        let next = null;
        if (signature.domId) next = scope.querySelector(`#${CSS.escape(signature.domId)}`);
        if (!next && signature.dataKey) {
          const group = scope.querySelector(`[data-key="${CSS.escape(signature.dataKey)}"]`);
          if (group) next = group.querySelector('button');
        }
        if (!next && signature.goAsset) next = scope.querySelector(`[data-go-asset="${CSS.escape(signature.goAsset)}"]`);
        if (!next && signature.act) {
          const candidates = Array.from(scope.querySelectorAll(`[data-act="${CSS.escape(signature.act)}"]`)).filter(focusable);
          next = candidates.find((el) => !signature.id || (el.dataset && el.dataset.id === signature.id)) || candidates[0];
        }
        if (!focusable(next)) next = drawer ? first('[data-act="activity-close"], button:not(:disabled)')
          : hadActivityDrawer ? first('[data-act="activity-select"][aria-pressed="true"]') || first('[data-act="activity-select"]') || first('button, [role="button"]')
            : first('button, [role="button"]');
        if (next && typeof next.focus === 'function') next.focus({ preventScroll: true });
      };
      if (typeof requestAnimationFrame === 'function') scheduledRender = requestAnimationFrame(render);
      else { scheduledRender = 1; Promise.resolve().then(render); }
    });
    // 认知树按容器实测像素作画（原型 drawTree 同款）：宽度变了必须重画，
    // 否则 viewBox 与容器对不上，树会被拉伸。rAF 合帧 + 抖动守卫避免拖拽
    // 窗口时每像素一次全量重绘。
    let treeResizeFrame = 0;
    let lastTreeWidth = 0;
    window.addEventListener('resize', () => {
      if (S.route.name !== 'tree') return;
      const svg = document.getElementById('ca-tree-svg');
      const width = svg ? svg.clientWidth : 0;
      if (!width || width === lastTreeWidth) return;
      lastTreeWidth = width;
      if (treeResizeFrame) cancelAnimationFrame(treeResizeFrame);
      treeResizeFrame = requestAnimationFrame(() => { treeResizeFrame = 0; NS.render(); });
    });
    NS.render();
    // 订阅主进程认知变更广播（唯一刷新入口，重写）：可见性判定
    // 由 MutationObserver 注入，后台窗口零 IPC，回前台 flush 挂起区块。
    NS.setupChangeRail(panelVisible);
    await NS.loadRoute();
  }

  // Route readiness is separate from the application-wide refresh state.
  NS.onChange(() => { if (booted && panelVisible()) void NS.loadRoute(); });

  function scheduleBoot() {
    const panel = document.getElementById('panel-recall');
    if (!panel) return;
    const observer = new MutationObserver(() => {
      if (panelVisible()) {
        boot();
        // 面板回到前台：补拉隐藏期间挂起的区块（cognition:changed 中枢记账）。
        void NS.flushPendingRefresh();
      }
    });
    observer.observe(panel, { attributes: true, attributeFilter: ['class', 'hidden'], childList: true, subtree: false });
    // 面板可能已经处于激活态（深链进来）。
    if (panelVisible()) boot();
  }

  // 范围编辑器和受限候选详情按需读取 Agent / 空间名称；普通浏览资产时
  // 不额外加载目录，候选卡只有在确实展示这些权限边界时才读一次。
  let scopeOptionsRouteKey = '';
  NS.onChange(() => {
    if (!panelVisible()) return;
    const candidateRoute = S.route.name === 'activity';
    const needsCandidateDirectory = candidateRoute && (Array.isArray(S.candidates) ? S.candidates : []).some((candidate) => {
      const policy = candidate && candidate.scopePolicy && typeof candidate.scopePolicy === 'object' ? candidate.scopePolicy : {};
      return (Array.isArray(policy.agentIds) && policy.agentIds.length > 0)
        || (Array.isArray(policy.workspaceIds) && policy.workspaceIds.length > 0);
    });
    const nextKey = needsCandidateDirectory
      ? `candidate:${S.route.name}:${String(S.route.candidateId || S.route.captureId || '')}` : '';
    if (nextKey === scopeOptionsRouteKey) return;
    scopeOptionsRouteKey = nextKey;
    if (nextKey) void A.loadAssetScopeOptions();
  });

  // 详情页兜底加载上下文：返回栈回退/深链进入时没有经过 open-capture-detail
  // 分流，这里按当前路由补拉（loadCaptureContext 内部有缓存判重）。
  let skillRouteActive = false;
  NS.onChange(() => {
    if (!panelVisible()) return;
    // 每次重新进入 SKILL 页都重读归属与候选，避免创建/纳入后返回仍看旧列表。
    const onSkillRoute = S.route.name === 'skill';
    if (onSkillRoute && !skillRouteActive) {
      S.skillHome = { ...(S.skillHome || {}), loaded: false };
      S.skillCandidates = { ...(S.skillCandidates || {}), loaded: false };
      S.skillEvolution = { ...(S.skillEvolution || {}), loaded: false };
      S.skillUsage = { ...(S.skillUsage || {}), loaded: false };
    }
    skillRouteActive = onSkillRoute;
    if (S.route.name === 'settings') {
      void NS.assetSettings.loadModels();
    }
    syncNightlyState();
    const captureId = String(S.route.captureId || '');
    if (captureId && (!S.captureContext || S.captureContext.captureId !== captureId)) {
      void NS.loadCaptureContext(captureId);
    }
    const candidate = S.candidates.find(item => item.id === (S.route.candidateId || S.activityDetailTarget?.candidateId));
    if (S.route.name === 'activity' && candidate?.ontologyFormation) void NS.loadActivityOntology();
    const candidateAssetId = candidate?.promotedAssetId || candidate?.targetAssetId;
    if (S.route.name === 'activity' && candidateAssetId) {
      if (S.assetVersions?.assetId !== candidateAssetId) void NS.loadAssetVersions(candidateAssetId);
      void NS.loadAssetEvidence(candidateAssetId);
    }
    const approval = (S.assetApprovals || []).find(item => String(item.id) === String(S.route.approvalId || S.activityDetailTarget?.approvalId || ''));
    if (S.route.name === 'activity' && approval && (!S.assetVersions || S.assetVersions.assetId !== approval.assetId)) {
      void NS.loadAssetVersions(approval.assetId);
      void NS.loadAssetEvidence(approval.assetId);
    }
    if (S.route.name === 'skill'
      && (!S.skillHome?.loaded || !S.skillEvolution?.loaded || !S.skillUsage?.loaded)
      && !S.skillHome?.loading) {
      S.skillHome = { ...(S.skillHome || {}), loading: true };
      S.skillCandidates = { ...(S.skillCandidates || {}), loading: true };
      S.skillEvolution = { ...(S.skillEvolution || {}), loading: true };
      S.skillUsage = { ...(S.skillUsage || {}), loading: true };
      void loadSkillHomeState().finally(() => NS.render());
    }
    // 候选详情的 kse 证据 chip 也读取真实目标摘要，不能只覆盖资产详情。
    const candidateId = String(S.route.candidateId || '');
    if (candidateId) {
      const cand = S.candidates.find((c) => String(c.id) === candidateId);
      if (cand) {
        const candRefs = [...(cand.sourceRefs || []), ...(cand.evidenceRefs || [])];
        void NS.loadConversationTitlesByIds(candRefs);
      }
    }
  });

  /** 静默刷新指示：同页 reload（操作后/轮询）期间顶部走一条细进度条。
   *  首载不走这里（那时是骨架）；放在 render 之后执行，避免给旧 DOM 挂类。 */
  function syncRefreshIndicator() {
    const app = document.querySelector('#ca-root .ca-app');
    if (!app) return;
    app.classList.toggle('is-refreshing', Boolean(S.loading && S.loaded));
  }
  NS.onChange(() => { requestAnimationFrame(syncRefreshIndicator); });

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', scheduleBoot, { once: true });
  } else {
    scheduleBoot();
  }

  // 语言切换：视图全部在渲染时取文案。持久壳的页签标题也是渲染产物，
  // 传 rebuild 让壳整体重建跟上新语言（旧实现曾在 skills-bindings.js 里
  // 重画，随瘦身丢失）。
  window.addEventListener('i18n-change', () => { if (booted) NS.render({ rebuild: true }); });
})();
