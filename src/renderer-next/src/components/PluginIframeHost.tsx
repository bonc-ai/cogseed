import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { invokePluginMethod, readPluginInfo } from '../api/pluginUi';
import type { PackageUiRow } from '../api/packages';
import type { useI18n } from '../i18n';
import { Icon } from './Icon';

type T = ReturnType<typeof useI18n>['t'];
type FrameInfo = { entry: string; commands: string[]; origin: string; url: string; version?: string };
type LoadState = 'loading' | 'ready' | 'unavailable' | 'error';

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function frameInfo(name: string, version: string | undefined, ui: { entry: string; commands: string[] }): FrameInfo {
  const origin = `cogseed-plugin://${name.toLowerCase()}`;
  const segments = ui.entry.split('/');
  if (!/^[a-z0-9][a-z0-9._-]*$/i.test(name) || name.includes('..')
    || !segments.every(segment => segment && segment !== '.' && segment !== '..' && !/[\\\0]/.test(segment))) {
    throw new Error('Invalid plugin UI entry');
  }
  return { ...ui, version, origin, url: `${origin}/${segments.map(encodeURIComponent).join('/')}` };
}

export function PluginIframeHost({ pkg, t, accountGeneration }: {
  pkg: PackageUiRow;
  t: T;
  accountGeneration: { current: number };
}) {
  const [state, setState] = useState<LoadState>('loading');
  const [error, setError] = useState('');
  const [info, setInfo] = useState<FrameInfo | null>(null);
  const [loaded, setLoaded] = useState(false);
  const [height, setHeight] = useState(360);
  const [reload, setReload] = useState(0);
  const iframeRef = useRef<HTMLIFrameElement>(null);
  const translate = useRef(t);
  translate.current = t;
  const generation = accountGeneration.current;
  const { name, enabled, has_ui: hasUi } = pkg;

  useEffect(() => {
    let current = true;
    const isCurrent = () => current && accountGeneration.current === generation;
    setInfo(null);
    setLoaded(false);
    setError('');
    setHeight(360);
    if (!enabled || !hasUi) return;
    setState('loading');
    void readPluginInfo(name).then(result => {
      if (!isCurrent()) return;
      if (result.name !== name || !result.enabled || !result.ui || result.ui.entryAvailable === false) {
        setState('unavailable');
        return;
      }
      setInfo(frameInfo(name, result.version, result.ui));
      setState('ready');
    }).catch(cause => {
      if (!isCurrent()) return;
      setState('error');
      setError(errorText(cause));
    });
    return () => { current = false; };
  }, [accountGeneration, enabled, generation, hasUi, name, reload]);

  useLayoutEffect(() => {
    const frame = iframeRef.current;
    const target = frame?.contentWindow;
    if (!frame || !target || !enabled || !info) return;
    let active = true;
    const pending = new Set<string>();
    const isCurrent = () => active && accountGeneration.current === generation && iframeRef.current === frame;
    const reply = (id: string, ok: boolean, value: unknown) => {
      if (!isCurrent()) return;
      target.postMessage({
        __cogseedPlugin: true, type: 'invoke-result', id, ok,
        ...(ok ? { result: value } : { error: typeof value === 'string' ? value : 'plugin invoke failed' }),
      }, info.origin);
    };
    const onMessage = (event: MessageEvent) => {
      if (!isCurrent() || event.source !== target || event.origin !== info.origin) return;
      const data = event.data as { __cogseedPlugin?: unknown; type?: unknown; id?: unknown; method?: unknown; params?: unknown; height?: unknown } | null;
      if (data?.__cogseedPlugin !== true) return;
      if (data.type === 'resize') {
        if (typeof data.height === 'number' && Number.isFinite(data.height) && data.height > 0) {
          setHeight(Math.round(Math.max(80, Math.min(1600, data.height))));
        }
        return;
      }
      if (data.type !== 'invoke') return;
      const { id, method, params } = data;
      if (typeof id !== 'string' || !/^[A-Za-z0-9._:-]{1,120}$/.test(id) || pending.has(id)) return;
      if (method !== 'get-info' && method !== 'runtime') {
        reply(id, false, translate.current('rendererNext.plugins.uiMethodDenied', '插件界面不能调用此方法。'));
        return;
      }
      const command = method === 'runtime' && params && typeof params === 'object'
        ? (params as Record<string, unknown>).command : undefined;
      if (method === 'runtime' && (typeof command !== 'string' || !info.commands.includes(command))) {
        reply(id, false, translate.current('rendererNext.plugins.uiCommandDenied', '插件未声明此命令。'));
        return;
      }
      pending.add(id);
      void (async () => {
        try {
          const gate = await readPluginInfo(name);
          if (!isCurrent()) return;
          if (gate.name !== name || !gate.enabled || gate.version !== info.version
            || gate.ui?.entry !== info.entry || gate.ui.entryAvailable === false) {
            reply(id, false, translate.current('rendererNext.plugins.uiUnavailable', '插件界面不可用。'));
            return;
          }
          const result = await invokePluginMethod(name, method, method === 'runtime' ? params : undefined);
          reply(id, true, result.result);
        } catch (cause) {
          reply(id, false, errorText(cause));
        } finally {
          pending.delete(id);
        }
      })();
    };
    window.addEventListener('message', onMessage);
    return () => {
      active = false;
      window.removeEventListener('message', onMessage);
    };
  }, [accountGeneration, enabled, generation, info, name]);

  const pageState = !enabled ? 'disabled' : !hasUi ? 'unavailable' : state;
  return (
    <section className="plugin-ui-host" data-plugin-ui-host data-plugin-ui-package={name} aria-labelledby="plugin-iframe-title">
      <div className="plugin-ui-head"><h4 id="plugin-iframe-title">{t('rendererNext.plugins.uiTitle', '插件界面')}</h4></div>
      {pageState === 'loading' || (pageState === 'ready' && !loaded)
        ? <div className="state-row" role="status"><Icon name="loader" />{t('rendererNext.plugins.uiLoading', '正在加载…')}</div>
        : null}
      {pageState === 'error' && <div className="state-card plugin-error" role="alert" data-plugin-ui-error>
        <Icon name="x-circle" /><div><strong>{t('rendererNext.plugins.uiFailed', '界面加载失败')}</strong><p>{error}</p></div>
        <button type="button" className="text-button" onClick={() => setReload(value => value + 1)}>{t('rendererNext.retry', '重试')}</button>
      </div>}
      {pageState === 'disabled' && <p className="section-empty" data-plugin-ui-unavailable="disabled">{t('rendererNext.plugins.uiDisabledHint', '重新启用插件后可加载其界面。')}</p>}
      {pageState === 'unavailable' && <p className="section-empty" data-plugin-ui-unavailable="no-entry">{t('rendererNext.plugins.uiUnavailable', '插件未声明可用界面')}</p>}
      {pageState === 'ready' && info && <iframe
        ref={iframeRef}
        className="plugin-ui-frame"
        data-plugin-ui-frame
        data-plugin-ui-origin={info.origin}
        title={t('rendererNext.plugins.uiFrameTitle', '插件 {name}', { name: pkg.display_name || name })}
        src={info.url}
        sandbox="allow-scripts allow-same-origin"
        style={{ height }}
        onLoad={() => setLoaded(true)}
        onError={() => { setState('error'); setError(t('rendererNext.plugins.uiFrameFailed', '插件页面无法加载。')); }}
      />}
    </section>
  );
}
