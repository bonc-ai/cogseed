import { useRef, useState } from 'react';
import { controlTaskBrowser, type BrowserAction, type TaskBrowser } from '../api/runCenter';
import type { useI18n } from '../i18n';
import { SharedButton } from './SharedFormControls';

export function BrowserTaskActions({ taskId, browser, t, refresh }: {
  taskId: string; browser: TaskBrowser; t: ReturnType<typeof useI18n>['t']; refresh: () => void;
}) {
  const [pending, setPending] = useState<BrowserAction>();
  const [failed, setFailed] = useState(false);
  const busy = useRef(false);

  async function act(action: BrowserAction) {
    if (busy.current) return;
    busy.current = true;
    setPending(action);
    setFailed(false);
    try {
      await controlTaskBrowser(taskId, browser.version, action);
      refresh();
    } catch {
      setFailed(true);
    } finally {
      busy.current = false;
      setPending(undefined);
    }
  }

  function button(action: BrowserAction, label: string) {
    return <SharedButton label={t('rendererNext.browser.' + label)} attrs={{ 'data-browser-action': action }}
      role={action === 'browser-return' || browser.phase === 'waiting' ? 'primary' : 'secondary'}
      size="sm" disabled={!!pending} loading={pending === action} onClick={() => void act(action)} />;
  }

  return <>
    <span role="status" className="thread-execution-status" style={{ overflowWrap: 'anywhere' }}>
      {t('rendererNext.browser.' + browser.phase)} {browser.site}
    </span>
    {browser.phase === 'running' && button('browser-view', 'view')}
    {browser.phase === 'waiting' && button('browser-take', 'take')}
    {browser.phase === 'manual' && <>
      {button('browser-take', 'show')}
      {button('browser-return', 'return')}
    </>}
    {browser.phase === 'expired' && button('browser-reopen', 'reopen')}
    {failed && <span role="alert">{t('rendererNext.browser.failed')}</span>}
  </>;
}
