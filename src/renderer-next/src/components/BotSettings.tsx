import { useMemo, useRef, useState } from 'react';
import { z } from 'zod';
import { appearanceModes, getAppearance, isAppearanceMode, setAppearance } from '../appearance';
import { invokeContract } from '../api/bridge';
import { ensureRendererLocale, type useI18n } from '../i18n';
import { Icon } from './Icon';
import { NavigationTabs } from './NavigationTabs';
import { BotSettingsConfiguration } from './BotSettingsConfiguration';
import {
  BotSettingsAbout, BotSettingsAccount, BotSettingsData, BotSettingsGeneral, BotSettingsUsage,
} from './BotSettingsPanels';
import { BotSettingsSecurity } from './SecuritySettings';
import { SettingsActionError, SettingsRow, SettingsSection } from './DesktopSettingsControls';
import { SharedField } from './SharedFormControls';
import './bot-settings.css';

const tabs = [
  ['data', 'Data'],
  ['configuration', 'Configuration'],
  ['account', 'Account'],
  ['usage', 'Account and usage'],
  ['general', 'General'],
  ['appearance', 'Appearance'],
  ['security', 'Security and trust'],
  ['about', 'About'],
] as const;
type SettingsTab = typeof tabs[number][0];
const uiLanguage = z.enum(['zh', 'en', 'ja', 'pt']);
const names: Record<z.infer<typeof uiLanguage>, string> = {
  zh: '简体中文',
  en: 'English',
  ja: '日本語',
  pt: 'Português',
};

function SettingsLanguage({ lang, t }: ReturnType<typeof useI18n>) {
  const pending = useRef(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState(false);
  const title = t('settings.language.title', 'Language');

  async function saveLanguage(value: string) {
    const parsed = uiLanguage.safeParse(value);
    if (!parsed.success || parsed.data === lang || pending.current) return;
    pending.current = true;
    setSaving(true);
    setError(false);
    try {
      await ensureRendererLocale(parsed.data);
      const result = await invokeContract({
        channel: 'config.setUiLanguage',
        result: z.object({ uiLanguage }),
      }, { uiLanguage: parsed.data });
      if (result.uiLanguage !== parsed.data) {
        setError(true);
        return;
      }
      document.documentElement.lang = result.uiLanguage;
      window.dispatchEvent(new CustomEvent('i18n-change', { detail: { lang: result.uiLanguage } }));
    } catch {
      setError(true);
    } finally {
      pending.current = false;
      setSaving(false);
    }
  }

  return <>
    <SettingsRow title={title}>
      <select aria-label={title} data-bot-language value={lang} disabled={saving} aria-busy={saving || undefined}
        onChange={event => void saveLanguage(event.target.value)}>
        {uiLanguage.options.map(value => <option key={value} value={value}>{names[value]}</option>)}
      </select>
    </SettingsRow>
    {error && <SettingsActionError t={t} language />}
  </>;
}

function SettingsAppearance({ t }: Pick<ReturnType<typeof useI18n>, 't'>) {
  const [mode, setMode] = useState(getAppearance);
  const [saveFailed, setSaveFailed] = useState(false);
  const label = t('settings.appearance.theme', 'Theme');
  const labels = {
    light: t('settings.appearance.light', 'Light'),
    dark: t('settings.appearance.dark', 'Dark'),
    system: t('settings.appearance.system', 'Follow system'),
  };

  return <SettingsSection>
    <SettingsRow title={label}>
      <SharedField kind="select" id="bot-appearance-theme" ariaLabel={label} value={mode}
        options={appearanceModes.map(value => ({ value, label: labels[value] }))}
        onChange={value => {
          if (!isAppearanceMode(value)) return;
          setSaveFailed(!setAppearance(value));
          setMode(value);
        }} />
    </SettingsRow>
    {saveFailed && <SettingsActionError t={t} />}
  </SettingsSection>;
}

export function BotSettings({ lang, t, onNavigate, onBack, initialTab, initialSkillId }: ReturnType<typeof useI18n> & {
  onNavigate?: (module: string) => void;
  onBack?: () => void;
  initialTab?: string;
  initialSkillId?: string;
}) {
  const [selected, setSelected] = useState<SettingsTab>(
    tabs.some(([value]) => value === initialTab) ? initialTab as SettingsTab : 'general');
  const title = t('settings.title', 'Settings');
  const items = useMemo(() => tabs.map(([value, fallback]) => ({
    value,
    label: t(`settings.tab.${value}`, fallback),
    attrs: {
      id: `bot-settings-tab-${value}`,
      'aria-controls': 'bot-settings-panel',
      'data-bot-settings-tab': value,
    },
  })), [t]);
  const active = items.find(item => item.value === selected)!;

  return <section className="desktop-settings" aria-labelledby="bot-settings-title">
    <header className="desktop-settings-header">
      {onBack && <button type="button" className="text-button desktop-settings-back" data-bot-settings-back onClick={onBack}>
        <Icon name="chevron-left" />{t('settings.back_to_app', 'Back to app')}
      </button>}
      <h1 id="bot-settings-title">{title}</h1>
    </header>
    <div className="module-layout desktop-settings-layout">
      <NavigationTabs label={title} value={selected} items={items} onChange={setSelected} />
      <section className="module-content desktop-settings-panel" id="bot-settings-panel"
        role="tabpanel" tabIndex={0} data-bot-settings-panel={selected} aria-labelledby={`bot-settings-tab-${selected}`}>
        <h2>{active.label}</h2>
        {selected === 'data' && <BotSettingsData t={t} lang={lang} onNavigate={onNavigate} />}
        {selected === 'configuration' && <BotSettingsConfiguration t={t} onNavigate={onNavigate} />}
        {selected === 'account' && <BotSettingsAccount t={t} />}
        {selected === 'usage' && <BotSettingsUsage t={t} onNavigate={onNavigate} onConfigure={() => setSelected('configuration')} />}
        {selected === 'general' && <BotSettingsGeneral t={t} language={<SettingsLanguage lang={lang} t={t} />} />}
        {selected === 'appearance' && <SettingsAppearance t={t} />}
        {selected === 'security' && <BotSettingsSecurity t={t} initialSkillId={initialSkillId} />}
        {selected === 'about' && <BotSettingsAbout t={t} />}
      </section>
    </div>
  </section>;
}
