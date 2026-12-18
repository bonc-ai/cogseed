// Legacy rail scope tests still exercise collapse, compact mode and keyboard focus.
(() => {
  if (typeof window === 'undefined' || typeof document === 'undefined') return;
  // ── 收起 / 展开侧边栏（specs/008-shell-rail-layout, D13）────────────────
  // 收起按钮在侧栏顶部行内；收起后展开入口在当前页面 header 的外壳位
  // （每个页面一份，无 id），统一按 `data-shell-action` 委托处理。按钮都是
  // header 行的真实子元素，不会被 macOS 原生拖拽区吞掉。
  const COLLAPSE_KEY = 'cogseed:sidebar-collapsed';
  const compactTaskViewport = window.matchMedia('(max-width: 640px)');
  let preferredCollapsed = false;
  const isTaskSidebar = () => document.body.classList.contains('assistant-shell-enabled')
    && document.body.dataset.shellModule === 'task';

  // `shell-sidebar-hidden`: this module's sidebar is collapsed, so
  // page headers show their shell slot with the expand entry. Modules without
  // a sidebar (`shell-no-sidebar`) show the slot too, minus the expand entry.
  // The collapse preference itself stays one global value.
  function syncCollapseButton(collapsed) {
    const noSidebar = document.body.classList.contains('shell-no-sidebar');
    document.body.classList.toggle('shell-sidebar-hidden', collapsed && !noSidebar);
    const task = document.getElementById('task-nav-btn');
    if (task && isTaskSidebar()) {
      task.setAttribute('aria-controls', 'conversation-list');
      task.setAttribute('aria-expanded', String(!collapsed));
    } else if (task) {
      task.removeAttribute('aria-controls');
      task.removeAttribute('aria-expanded');
    }
  }

  // Hover flyout: while collapsed, hovering the active rail entry shows the
  // sidebar as an overlay; it closes shortly after the pointer leaves both.
  const PEEK_CLOSE_DELAY = 250;
  let peekTimer = 0;

  function setPeek(on) {
    if (peekTimer) { clearTimeout(peekTimer); peekTimer = 0; }
    document.body.classList.toggle('sidebar-peek', on);
  }

  function initPeek() {
    document.addEventListener('mouseover', (event) => {
      const body = document.body;
      if (isTaskSidebar()) return;
      if (!body.classList.contains('sidebar-collapsed') || body.matches('.shell-no-sidebar, .sidebar-compact')) return;
      const t = event.target;
      if (!t || typeof t.closest !== 'function') return;
      const overTrigger = !!t.closest('.app-rail-btn.is-active[data-rail-module]');
      const overSidebar = !!t.closest('.sidebar');
      if (overTrigger || (overSidebar && body.classList.contains('sidebar-peek'))) {
        if (peekTimer) { clearTimeout(peekTimer); peekTimer = 0; }
        body.classList.add('sidebar-peek');
      } else if (body.classList.contains('sidebar-peek') && !peekTimer) {
        peekTimer = setTimeout(() => setPeek(false), PEEK_CLOSE_DELAY);
      }
    });
    document.documentElement.addEventListener('mouseleave', () => setPeek(false));
  }

  function showCollapsed(collapsed) {
    document.body.classList.toggle('sidebar-collapsed', collapsed);
    syncCollapseButton(collapsed);
  }

  function syncSidebarShellState() {
    const body = document.body;
    const compact = compactTaskViewport.matches && body.dataset.shellModule === 'task';
    const focusWasInSidebar = compact && document.activeElement?.closest('.sidebar');
    body.classList.toggle('sidebar-compact', compact);
    if (compact || isTaskSidebar()) setPeek(false);
    showCollapsed(compact || preferredCollapsed);
    if (focusWasInSidebar) focusVisibleExpand();
  }

  window.syncSidebarShellState = syncSidebarShellState;

  // Keyboard users keep their place: focus follows the toggle to the control
  // that undoes it.
  function focusVisibleExpand() {
    if (isTaskSidebar()) {
      document.getElementById('task-nav-btn')?.focus();
      return;
    }
    const expand = Array.from(document.querySelectorAll('.panel.active [data-shell-action="expand-sidebar"]'))
      .find((el) => el.getClientRects().length > 0);
    expand?.focus();
  }

  // Personal tasks use the existing rail button and the same sidebar node.
  // Compact opening is transient; it must not overwrite desktop preference.
  window.setTaskSidebarOpen = (open) => {
    if (!isTaskSidebar()) return;
    const collapse = !open;
    if (!document.body.classList.contains('sidebar-compact')) {
      preferredCollapsed = collapse;
      try { localStorage.setItem(COLLAPSE_KEY, collapse ? '1' : '0'); } catch (_) {}
    }
    setPeek(false);
    showCollapsed(collapse);
    if (collapse) focusVisibleExpand();
  };

  function initCollapse() {
    try { preferredCollapsed = localStorage.getItem(COLLAPSE_KEY) === '1'; } catch (_) {}
    syncSidebarShellState();
    compactTaskViewport.addEventListener('change', syncSidebarShellState);
    document.addEventListener('click', (event) => {
      const control = event.target && typeof event.target.closest === 'function'
        ? event.target.closest('[data-shell-action="collapse-sidebar"], [data-shell-action="expand-sidebar"]')
        : null;
      if (!control) return;
      const collapse = control.dataset.shellAction === 'collapse-sidebar';
      if (!document.body.classList.contains('sidebar-compact')) {
        preferredCollapsed = collapse;
        try { localStorage.setItem(COLLAPSE_KEY, collapse ? '1' : '0'); } catch (_) {}
      }
      setPeek(false);
      showCollapsed(collapse);
      if (collapse) focusVisibleExpand();
      else document.getElementById('sidebar-collapse-btn')?.focus();
    });
  }

  // 启动自愈：折叠态不应再占据布局宽度。若 class 与真实渲染宽度不一致
  // （半程状态 / 早前异常残留），页面资源加载完成后按 class 重新落实一次。
  // 仅按宽度判定，正常路径宽度与 class 一致则无任何动作，不影响既有交互。
  window.addEventListener('load', () => {
    const sidebar = document.querySelector('.sidebar');
    if (!sidebar) return;
    const collapsed = document.body.classList.contains('sidebar-collapsed');
    const w = sidebar.getBoundingClientRect().width;
    if ((collapsed && w > 1) || (!collapsed && w < 100)) {
      setPeek(false);
      showCollapsed(collapsed);
    }
  });

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', initCollapse, { once: true });
    document.addEventListener('DOMContentLoaded', initPeek, { once: true });
  } else {
    initCollapse();
    initPeek();
  }
})();
