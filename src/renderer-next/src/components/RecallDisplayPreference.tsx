import { useSyncExternalStore } from 'react';
import type { useI18n } from '../i18n';

type T = ReturnType<typeof useI18n>['t'];
const preference = 'cogseed.recall-card.visible';
const sessionPrefix = 'cogseed.recall-card.hidden.';
const listeners = new Set<() => void>();
function subscribe(listener: () => void) {
  listeners.add(listener);
  window.addEventListener('storage', listener);
  return () => { listeners.delete(listener); window.removeEventListener('storage', listener); };
}
function notify() { listeners.forEach(listener => listener()); }
function globallyVisible() {
  try { return localStorage.getItem(preference) !== 'off'; } catch { return true; }
}
function setVisible(visible: boolean) {
  try { localStorage.setItem(preference, visible ? 'on' : 'off'); } catch { return; }
  notify();
}
function hideSession(cid: string) {
  try { sessionStorage.setItem(sessionPrefix + cid, '1'); } catch { return; }
  notify();
}
export function useRecallCardVisible(cid?: string) {
  return useSyncExternalStore(subscribe, () => {
    if (!globallyVisible()) return false;
    try { return !cid || sessionStorage.getItem(sessionPrefix + cid) !== '1'; } catch { return true; }
  });
}
export function RecallDisplaySettings({ t }: { t: T }) {
  const visible = useSyncExternalStore(subscribe, globallyVisible);
  return <section className="recall-display-settings">
    <label><span><strong>{t('recall.showReferences', '显示引用资产')}</strong>
      <small>{t('recall.showReferencesHint', '在会话回复下显示关联的知识和认知资产。')}</small></span>
      <input type="checkbox" role="switch" checked={visible} onChange={e => setVisible(e.target.checked)} />
    </label>
  </section>;
}
export function RecallCardDismiss({ t, cid }: { t: T; cid?: string }) {
  return <details className="recall-dismiss" onClick={e => e.stopPropagation()}>
    <summary aria-label={t('recall.hideCard', '隐藏引用卡片')} title={t('recall.hideCard', '隐藏引用卡片')}>×</summary>
    <div className="recall-dismiss-options">
      {cid && <button type="button" onClick={() => hideSession(cid)}>{t('recall.hideSession', '本会话不再显示')}</button>}
      <button type="button" onClick={() => setVisible(false)}>{t('recall.hideAlways', '以后都不显示')}</button>
    </div>
  </details>;
}
