import { useCallback, useEffect, useState } from 'react';
import { z } from 'zod';
import { invokeContract } from './api/bridge';

type Tables = Record<string, Record<string, string>>;
type Boot = { lang?: string; tables?: Tables };

declare global {
  interface Window {
    __cogseedI18nBoot?: Boot | null;
  }
}

function boot(): Boot | null {
  return window.__cogseedI18nBoot ?? null;
}

let additionalTables: Tables = {};
let pendingLocales: Promise<void> | undefined;

/** The preload supplies only the initial language and fallback. Fetch the
 * remaining tables on the first switch, before applying the new language. */
export async function ensureRendererLocale(lang: string): Promise<void> {
  if (boot()?.tables?.[lang] || additionalTables[lang]) return;
  if (!pendingLocales) {
    pendingLocales = invokeContract({
      channel: 'config.getLocales',
      result: z.object({ tables: z.record(z.record(z.string())) }),
    }, {}).then(({ tables }) => { additionalTables = tables; })
      .finally(() => { pendingLocales = undefined; });
  }
  await pendingLocales;
  if (!additionalTables[lang]) throw new Error('UI language table is unavailable');
}

function initialLang(): string {
  return boot()?.lang || (document.documentElement.lang || navigator.language || 'en').split('-')[0];
}

export function useI18n() {
  const [lang, setLang] = useState(initialLang);
  useEffect(() => {
    const onChange = (event: Event) => {
      const next = (event as CustomEvent<{ lang?: string }>).detail?.lang;
      if (next) setLang(next);
    };
    window.addEventListener('i18n-change', onChange);
    return () => window.removeEventListener('i18n-change', onChange);
  }, []);

  const t = useCallback((key: string, fallback?: string, vars?: Record<string, string | number>): string => {
    const tables = boot()?.tables ?? {};
    const table = tables[lang] ?? additionalTables[lang] ?? {};
    const english = tables.en?.[key] ?? additionalTables.en?.[key];
    let raw = table[key] ?? (lang === 'zh' ? fallback ?? english : english ?? fallback) ?? key;
    if (vars) raw = raw.replace(/\{(\w+)\}/g, (match, name: string) => vars[name] != null ? String(vars[name]) : match);
    return raw;
  }, [lang]);

  return { lang, t };
}
