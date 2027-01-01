// Labels and artwork for existing routes. The shell controls which entries are visible.
export interface AppRailItem {
  module: string;
  id: string;
  icon: string;
  labelKey: string;
  fallback: string;
  badgeId?: string;
}

export const APP_RAIL_ITEMS: readonly AppRailItem[] = [
  { module: 'task', id: 'task-nav-btn', icon: 'message-square', labelKey: 'rail.task', fallback: '任务', badgeId: 'commander-running-chip' },
  { module: 'contacts', id: 'contacts-btn', icon: 'users', labelKey: 'sidebar.contacts', fallback: '通讯录', badgeId: 'contacts-nav-badge' },
  { module: 'workspace', id: 'workspace-btn', icon: 'folder', labelKey: 'sidebar.workspace', fallback: '空间中心' },
  { module: 'kb', id: 'kb-btn', icon: 'book-open', labelKey: 'sidebar.kb', fallback: '知识库' },
  { module: 'recall', id: 'recall-btn', icon: 'git-branch', labelKey: 'sidebar.recall', fallback: '认知资产' },
  { module: 'auto', id: 'auto-btn', icon: 'clock', labelKey: 'sidebar.auto', fallback: '自动化' },
  { module: 'connections', id: 'connectors-btn', icon: 'plug', labelKey: 'rendererNext.nav.connections', fallback: '连接与技能' },
  { module: 'run-center', id: 'run-center-btn', icon: 'activity', labelKey: 'rendererNext.runCenter.title', fallback: '运行中心', badgeId: 'run-center-global-badge' },
];
